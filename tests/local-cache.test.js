import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import vm from "node:vm";
import { holidaySpansForClient } from "../lib/billing-calendar/index.js";
import { captureLoadedCode, createLocalCache, supportsOptions } from "../lib/local-cache.js";
import { createParallelReader } from "../lib/parallel-read.js";
import { localDayStart, mergePricing } from "../lib/pricing.js";
import * as sessionUsage from "../lib/session-usage.js";
import { applyUsageEvent, cacheHitOf, emptyUsageState } from "../lib/usage.js";

// These tests drive the registered RPC routes over real temporary files. The
// DSH stand-in reports the same file-identity revision as the JSONL provider,
// so replacement, truncation and timestamp changes behave as they do on disk.
const hostSource = await fs.readFile(new URL("../lib/index.js", import.meta.url), "utf8");
const entry = new URL("../lib/index.js", import.meta.url).href;
const CODE = captureLoadedCode(entry);
const NOW = Date.UTC(2026, 11, 3, 12);
const DAY = 86_400_000;
const PACKAGES = ["@deepseek-ai/dsh-session", "@deepseek-ai/dsh-session-data-persisted", "@deepseek-ai/dsh-session-persistence-jsonl"]
	.map((name) => ({ name, version: "0.3.0-rc.4", scope: "installation" }));

const schema = () => new Proxy(function () {}, { get: (_target, key) => key === "then" ? undefined : schema(), apply: () => schema() });
function loadApply(overrides) {
	const context = {
		z: schema(), zod: schema(), ...sessionUsage, createParallelReader, localDayStart, mergePricing, holidaySpansForClient,
		applyUsageEvent, cacheHitOf, emptyUsageState, Response, AbortController, TextDecoder, URL,
		setTimeout, clearTimeout, process: { env: {} }, fetch() { throw new Error("no network"); }, ...overrides
	};
	vm.runInNewContext(hostSource.replace(/^import .*;\r?\n/gm, "").replace("export { apply, Config };", "")
		.replace("export default plugin;", "").replace(/^export /gm, "").replace("import.meta.url", JSON.stringify(entry)) + "\nglobalThis.__apply = apply;", context, { filename: "lib/index.js" });
	return context.__apply;
}

const header = (time = NOW, model = "deepseek-flash") => ({ type: "request/header", time, data: { header: { config: { provider: "deepseek-official", model } } } });
const usage = (input, output, time = NOW, turn = 1, model = "deepseek-flash") => ({ type: "assistant/message", time, data: { turn, step: 1,
	usage: { inputTokens: input, outputTokens: output }, message: { source: { kind: "model", provider: "deepseek-official", model } }, stream: [] } });
const revisionOf = (stat) => [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");

async function workspace(t) {
	const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "dus-local-cache-")));
	const root = path.join(base, "sessions"), cacheDir = path.join(base, "cache");
	await fs.mkdir(root);
	await fs.mkdir(cacheDir);
	t.after(() => fs.rm(base, { recursive: true, force: true }));
	const space = {
		base, root, cacheDir,
		file: (id) => path.join(root, id, "session.log"),
		async put(id, events, extra = {}) {
			await fs.mkdir(path.join(root, id), { recursive: true });
			await fs.writeFile(space.file(id), JSON.stringify({ header: { id, createdAt: NOW, isSeeded: false, ...extra }, inherited: 0, events }));
		},
		async store() {
			const names = (await fs.readdir(cacheDir).catch(() => [])).filter((name) => name.endsWith(".json"));
			assert.ok(names.length <= 1, "one store per root");
			return names.length ? path.join(cacheDir, names[0]) : null;
		},
		async rows() {
			const store = await space.store();
			return store ? JSON.parse((await fs.readFile(store, "utf8")).slice(65)).rows : [];
		}
	};
	return space;
}

/** One Host process: fresh plugin state and a fresh persistence instance identity. */
async function startHost(space, options = {}) {
	const live = new Map();
	const host = { opens: [], lookups: new Set(), live, now: options.now ?? NOW, timeZone: options.timeZone ?? "Europe/Paris", onList: null, onOpen: null, caches: [], acceleration: undefined };
	const load = async (file) => JSON.parse(await fs.readFile(file, "utf8"));
	const listRows = async () => {
		const rows = [];
		for (const name of await fs.readdir(space.root)) {
			const file = space.file(name);
			const stat = await fs.stat(file, { bigint: true }).catch(() => null);
			if (stat) rows.push({ header: (await load(file)).header, formatStatus: "current", revision: revisionOf(stat),
				sizeBytes: Number(stat.size), location: { kind: "jsonl", path: file } });
		}
		return rows;
	};
	const persistence = {
		identity: Symbol("persistence"),
		async list() {
			await host.onList?.();
			const rows = await listRows();
			return options.row ? rows.map(options.row) : rows;
		},
		async stat(id) { return (await persistence.list()).find((row) => row.header.id === id); }
	};
	const services = {
		sessions: { get: (id) => live.get(id), list: () => [...live.values()], messageProjections: options.projections ?? [{ type: "surface/edit" }] },
		sessionPersistence: persistence,
		sessionProjections: {},
		pluginPackages: { resolution: { entries: options.packages ?? PACKAGES } },
		sessionData: { async open(id) {
			host.opens.push(id);
			await host.onOpen?.(id);
			// Like DSH, find the log by its stored identity, not by a path from the caller.
			const row = (await listRows()).find((candidate) => candidate.header.id === id);
			const log = await load(row.location.path);
			if (log.corrupt) throw new Error("corrupt log");
			return { header: log.header, inheritedEventCount: log.inherited, async readEvents() { return log.events.map((event, seq) => ({ ...event, seq })); }, async close() {} };
		} },
		sessionQuery: {
			listSessions: async () => (await persistence.list()).map((row) => ({ header: row.header })),
			async observeSession(id) {
				const session = live.get(id);
				if (!session) throw new Error("not live");
				return { source: "live", cursor: session.seq - 1, header: session.header, inheritedEventCount: 0,
					events: session.events.map((event, seq) => ({ ...event, seq })), [Symbol.dispose]() {} };
			}
		},
		subagents: { listDescendants: async () => [] }
	};
	const routes = new Map(), disposers = [];
	const connection = {
		connection: { fetch: { register(route) { routes.set(route.path, route); return () => {}; } } },
		get: (name) => { host.lookups.add(name); return services[name]; },
		effect(effect) { const dispose = effect(); if (typeof dispose === "function") disposers.push(dispose); }
	};
	class HostDate extends Date {
		constructor(...args) { super(...(args.length ? args : [host.now])); }
		static now() { return host.now; }
	}
	const enabled = options.enabled ?? true;
	await loadApply({ Date: HostDate, captureLoadedCode: (url) => options.code ?? captureLoadedCode(url), createLocalCache(...args) {
		const cache = createLocalCache(...args, ...(options.limits ? [{ openMs: 2_000, lookupMs: 15_000, sourceMs: 15_000, rows: 4096, ...options.limits }] : [])); if (cache) host.caches.push(cache); return cache; } })({
		sessionProjections: { register() {} }, inject(_names, callback) { callback(connection); }
	}, {
		enableCost: true, cnyEnabled: true, usdEnabled: true, peakHours: [9, 10, 11, 14, 15, 16, 17], balance: { enabled: false },
		localCache: { enabled, sourceRoot: space.root, cacheDir: space.cacheDir }, ...options.config
	});
	let rpc = 0;
	host.services = services;
	host.request = async (scopes, { signal, sessionId = "a", force = true } = {}) => {
		const daily = scopes === "daily", endpoint = daily ? "getSessionDailyCost" : "getUsageScopes";
		const response = await routes.get(`/api/usage-scope/${endpoint}`).fetch(new Request(`http://localhost/api/usage-scope/${endpoint}`, {
			method: "POST", headers: { "content-type": "application/json" }, signal,
			body: JSON.stringify({ type: "client-request", rpcId: String(++rpc), method: `usage-scope/${endpoint}`,
				payload: { force, timeZone: host.timeZone, sessionId, ...(daily ? {} : { scopes }) } })
		}));
		const { generatedAt: _generatedAt, ...value } = (await response.json()).result.value;
		// Shown next to the values, never part of them.
		if (value.local) { host.acceleration = value.local.acceleration; delete value.local.acceleration; }
		return value;
	};
	host.local = async (requestOptions) => (await host.request(["local"], requestOptions)).local;
	host.idle = () => Promise.all(host.caches.map((cache) => cache.idle()));
	host.stop = async () => { await host.idle(); for (const dispose of disposers.splice(0)) dispose(); };
	return host;
}

/** Run one Host over the current files, and compare it with a Host that has no cache. */
async function runHost(space, options = {}) {
	const plain = await startHost(space, { ...options, enabled: false });
	const expected = await plain.local();
	await plain.stop();
	const host = await startHost(space, options);
	const actual = await host.local();
	assert.deepEqual(actual, expected, "Local equals an uncached calculation");
	await host.stop();
	return { value: actual, opens: host.opens.sort() };
}

async function seeded(t) {
	const space = await workspace(t);
	await space.put("a", [header(), usage(100, 10)]);
	await space.put("b", [header(), usage(200, 20)]);
	await space.put("old", [header(NOW - 30 * DAY), usage(4000, 400, NOW - 30 * DAY)]);
	await space.put("empty", []);
	return space;
}
const ALL = ["a", "b", "empty", "old"];

test("Local cache is off by default and touches neither sources nor storage", async (t) => {
	const space = await seeded(t);
	assert.equal(createLocalCache(undefined, {}, () => null, CODE), null);
	assert.equal(createLocalCache({ enabled: false, sourceRoot: space.root, cacheDir: space.cacheDir }, {}, () => null, CODE), null);
	assert.equal(createLocalCache({ enabled: "true", sourceRoot: space.root, cacheDir: space.cacheDir }, {}, () => null, CODE), null);
	assert.equal(createLocalCache({ enabled: true, sourceRoot: "sessions", cacheDir: space.cacheDir }, {}, () => null, CODE), null, "relative roots are refused");
	assert.equal(createLocalCache({ enabled: true, sourceRoot: space.root }, {}, () => null, CODE), null, "no implicit store location");
	for (const config of [{ localCache: undefined }, { localCache: { enabled: false } }]) {
		const host = await startHost(space, { config });
		assert.equal((await host.local()).tokens.uncachedInput, 300);
		assert.equal(host.caches.length, 0);
		await host.stop();
	}
	assert.deepEqual(await fs.readdir(space.cacheDir), []);
});

test("Local cache reports whether it is in use and why not", async (t) => {
	const space = await seeded(t);
	const other = path.join(space.cacheDir, "..", "other"), link = path.join(space.cacheDir, "..", "link");
	await fs.mkdir(other);
	await fs.symlink(space.root, link, "junction");
	const paths = { enabled: true, sourceRoot: space.root, cacheDir: space.cacheDir };
	for (const [localCache, options, state] of [
		[paths, {}, "on"],
		[{ ...paths, sourceRoot: "sessions" }, {}, "sourceRoot"],
		[{ ...paths, sourceRoot: undefined }, {}, "sourceRoot"],
		[{ ...paths, sourceRoot: path.join(other, "missing") }, {}, "sourceRoot"],
		[{ ...paths, sourceRoot: link }, {}, "sourceRoot"],
		[{ ...paths, cacheDir: undefined }, {}, "cacheDir"],
		[{ ...paths, cacheDir: path.join(other, "missing") }, {}, "cacheDir"],
		[{ ...paths, cacheDir: space.root }, {}, "overlap"],
		[{ ...paths, sourceRoot: other }, {}, "profile"],
		[paths, { code: false }, "restart"],
		[paths, { code: { digest: async () => null } }, "restart"],
		[paths, { packages: [] }, "host"],
		[paths, { packages: PACKAGES.map((entry) => ({ ...entry, version: "0.3.0-rc.3" })) }, "host"],
		[paths, { row: (r) => ({ ...r, revision: "opaque" }) }, "none"],
		[paths, { row: (r) => ({ ...r, formatStatus: "historical" }) }, "none"]
	]) {
		const host = await startHost(space, { ...options, config: { localCache } });
		assert.equal((await host.local()).tokens.uncachedInput, 300);
		assert.deepEqual(host.acceleration, { restartCache: state });
		await host.stop();
	}
	const off = await startHost(space, { enabled: false });
	await off.local();
	assert.equal(off.acceleration, undefined);
	await off.stop();
	// A store that cannot be written is reported by the next refresh.
	const store = await space.store();
	await fs.rm(store);
	await fs.mkdir(store);
	const unsaved = await startHost(space);
	await unsaved.local();
	await unsaved.idle();
	await unsaved.local();
	assert.deepEqual(unsaved.acceleration, { restartCache: "unsaved" });
	await unsaved.stop();
});

test("Local cache answers an unchanged restart without DSH reads and with identical output", async (t) => {
	const space = await seeded(t);
	const built = await runHost(space);
	assert.deepEqual(built.opens, ALL);
	assert.equal(built.value.tokens.uncachedInput, 300);
	assert.equal(built.value.status, "ready");
	assert.equal((await space.rows()).length, 4);
	const restarted = await runHost(space);
	assert.deepEqual(restarted.opens, []);
	assert.deepEqual(restarted.value, built.value);
});

test("Local cache never answers Session or Tree and serves the legacy daily route consistently", async (t) => {
	const space = await seeded(t);
	await runHost(space);
	const host = await startHost(space), plain = await startHost(space, { enabled: false });
	assert.deepEqual(await host.request("daily"), await plain.request("daily"));
	assert.deepEqual(host.opens, []);
	assert.deepEqual(await host.request(["session"]), await plain.request(["session"]));
	assert.deepEqual(host.opens, ["a"], "a daily summary cannot supply lifetime usage");
	assert.deepEqual(await host.request(["session", "tree", "local"]), await plain.request(["session", "tree", "local"]));
	await host.stop(); await plain.stop();
});

test("Local cache rereads exactly the logs whose bytes changed between processes", async (t) => {
	const space = await seeded(t);
	await runHost(space);
	await space.put("a", [header(), usage(100, 10), usage(300, 30, NOW, 2)]);
	assert.deepEqual((await runHost(space)).opens, ["a"], "append");
	assert.deepEqual((await runHost(space)).opens, [], "the rebuilt row is reusable");

	const stamp = new Date(NOW);
	await fs.utimes(space.file("b"), stamp, stamp);
	await runHost(space);
	const before = await fs.stat(space.file("b"));
	await space.put("b", [header(), usage(900, 20)]);
	await fs.utimes(space.file("b"), stamp, stamp);
	const overwritten = await fs.stat(space.file("b"));
	assert.equal(overwritten.size, before.size);
	assert.equal(overwritten.mtimeMs, before.mtimeMs);
	const replaced = await runHost(space);
	assert.deepEqual(replaced.opens, ["b"], "same length and modification time");
	assert.equal(replaced.value.tokens.uncachedInput, 1300);

	await fs.rm(path.join(space.root, "a"), { recursive: true });
	await space.put("c", [header(), usage(7, 1)]);
	const membership = await runHost(space);
	assert.deepEqual(membership.opens, ["c"], "delete and add");
	assert.equal(membership.value.tokens.uncachedInput, 907);
	assert.equal((await space.rows()).length, 4, "a departed Session leaves the store");

	// The same bytes at another path are another source.
	const copy = await fs.readFile(space.file("b"));
	await fs.rm(path.join(space.root, "b"), { recursive: true });
	await fs.mkdir(path.join(space.root, "moved"));
	await fs.writeFile(space.file("moved"), copy);
	assert.deepEqual((await runHost(space)).opens, ["b"], "relocated log");

	// Restored content is matched again only because its bytes are the same.
	const saved = await fs.readFile(space.file("c"));
	await fs.writeFile(space.file("c"), saved);
	assert.deepEqual((await runHost(space)).opens, [], "rewritten identical bytes");
});

test("Local cache handles day and time-zone changes without reusing another day's amount", async (t) => {
	const space = await seeded(t);
	await space.put("late", [header(), usage(50, 5, Date.UTC(2026, 11, 3, 23, 30))]);
	await runHost(space);
	for (const [label, options] of [
		["next day", { now: NOW + DAY }], ["back again", {}], ["zone ahead", { timeZone: "Pacific/Kiritimati" }],
		["zone behind", { timeZone: "Pacific/Pago_Pago" }], ["a month later", { now: NOW + 30 * DAY }], ["the old day", { now: NOW - 30 * DAY }]
	]) {
		const { opens } = await runHost(space, options);
		assert.ok(!opens.includes("empty"), `${label}: a log without usage stays valid`);
		assert.deepEqual((await runHost(space, options)).opens, [], `${label}: restart`);
	}
	const month = await startHost(space, { now: NOW + 60 * DAY });
	assert.equal((await month.local()).sessionCount, 0);
	assert.deepEqual(month.opens, [], "logs far from the day need no read");
	await month.stop();
});

test("Local cache retires every row when pricing, settings, runtime or projections change", async (t) => {
	const space = await seeded(t);
	const price = { cacheHit: 1, cacheMiss: 2, output: 3 };
	const band = { peak: price, valley: price };
	// Equal to the current list price, so the merged tables are identical; the
	// override still replaces the price that applied historically.
	const latest = structuredClone(mergePricing(undefined)["deepseek-flash"]);
	for (const options of [
		{}, { config: { peakHours: [] } }, { config: { usdEnabled: false } },
		{ config: { overridePricing: { "deepseek-flash": { cny: band, usd: band } } } },
		{}, { config: { overridePricing: { "deepseek-flash": latest } } },
		{ packages: [...PACKAGES, { name: "@deepseek-ai/dsh-session-query", version: "0.3.0-rc.5", scope: "installation" }] },
		{ packages: [...PACKAGES, { name: "other-plugin", version: "1.0.0", scope: "profile" }] },
		{ projections: [] }
	]) {
		assert.deepEqual((await runHost(space, options)).opens, ALL, JSON.stringify(options).slice(0, 80));
		assert.deepEqual((await runHost(space, options)).opens, []);
	}
	// A release before the minimum neither reads nor replaces the saved rows.
	const saved = await fs.readFile(await space.store(), "utf8");
	const release = (version) => PACKAGES.map((entry) => ({ ...entry, version }));
	for (const changed of PACKAGES) {
		const packages = PACKAGES.map((entry) => entry === changed ? { ...entry, version: "0.3.0-rc.3" } : entry);
		assert.deepEqual((await runHost(space, { projections: [], packages })).opens, ALL, changed.name);
	}
	assert.equal(await fs.readFile(await space.store(), "utf8"), saved);
	assert.deepEqual((await runHost(space, { projections: [] })).opens, []);
	// A later release starts its own rows and then uses them.
	for (const version of ["0.3.0-rc.5", "0.4.0"]) {
		const next = { projections: [], packages: release(version) };
		assert.deepEqual((await runHost(space, next)).opens, ALL, version);
		assert.deepEqual((await runHost(space, next)).opens, [], version);
	}
});

test("the experimental options need DSH 0.3.0-rc.4 or later", () => {
	for (const version of ["0.3.0-rc.4", "0.3.0-rc.5", "0.3.0-rc.10", "0.3.0", "0.3.0+build", "0.3.1-rc.1", "0.4.0-beta.1", "0.10.0", "1.0.0"]) {
		assert.equal(supportsOptions(version), true, version);
	}
	for (const version of ["0.3.0-rc.3", "0.3.0-rc", "0.3.0-beta.9", "0.2.2-rc.5", "0.2.10", "0.3", "", "latest", null, undefined]) {
		assert.equal(supportsOptions(version), false, String(version));
	}
});

test("Local cache stays off when the runtime cannot be identified", async (t) => {
	const space = await seeded(t);
	for (const packages of [[], PACKAGES.slice(1), PACKAGES.map(({ name }) => ({ name, scope: "installation" }))]) {
		assert.deepEqual((await runHost(space, { packages })).opens, ALL);
	}
	const host = await startHost(space);
	host.services.pluginPackages = undefined;
	assert.equal((await host.local()).tokens.uncachedInput, 300);
	await host.stop();
	assert.equal(await space.store(), null);
});

test("Local cache preserves unknown, incomplete and reasoning states", async (t) => {
	const space = await workspace(t);
	await space.put("a", [header(NOW, "unpriced"), usage(100, 10, NOW, 1, "unpriced")]);
	assert.equal((await runHost(space)).value.status, "unknown");
	const unpriced = await runHost(space);
	assert.deepEqual(unpriced.opens, []);
	assert.equal(unpriced.value.pricingKnown, false);
	assert.equal(unpriced.value.usageKnown, true);
	const reasoning = usage(5, 5);
	reasoning.data.usage.reasoningTokens = 3;
	const malformed = usage(5, 5);
	malformed.data.usage.inputTokens = -1;
	await space.put("reasoning", [header(), reasoning]);
	await space.put("malformed", [header(), malformed]);
	await runHost(space);
	const restored = await runHost(space);
	assert.deepEqual(restored.opens, []);
	assert.equal(restored.value.usageKnown, false);
});

test("Local cache treats a damaged or foreign store as empty and repairs it", async (t) => {
	const space = await seeded(t);
	await runHost(space);
	const store = await space.store();
	const good = await fs.readFile(store, "utf8");
	const sealed = (change) => { const value = JSON.parse(good.slice(65)); change(value); const body = JSON.stringify(value);
		return `${createHash("sha256").update(body).digest("hex")}\n${body}`; };
	for (const [label, content] of [
		["empty", ""], ["truncated", good.slice(0, good.length / 2)], ["binary", "\0".repeat(200)],
		["bit flip", good.replace(/,300?0?,|,200,/, (match) => match.replace(/\d/, "9"))], ["no newline", good.slice(0, 64) + good.slice(65)],
		["oversized", good + " ".repeat(4 * 1024 * 1024)], ["other schema", sealed((v) => { v.schema = 99; })],
		["other context", sealed((v) => { v.context = "0".repeat(64); })], ["negative tokens", sealed((v) => { v.rows[0][5][2] = -1; })],
		["string amount", sealed((v) => { v.rows[0][5][0] = "1"; })], ["short row", sealed((v) => { v.rows[0].pop(); })],
		["not rows", sealed((v) => { v.rows = {}; })], ["null", sealed((v) => { v.rows = [null]; })]
	]) {
		assert.notEqual(content, good, label);
		await fs.writeFile(store, content);
		assert.deepEqual((await runHost(space)).opens, ALL, label);
		assert.deepEqual((await runHost(space)).opens, [], `${label}: repaired`);
	}
	await fs.rm(space.cacheDir, { recursive: true });
	assert.deepEqual((await runHost(space)).opens, ALL, "missing");
});

test("Local cache only accepts a listing that attests the physical file", async (t) => {
	const space = await seeded(t);
	const other = path.join(space.base, "outside.log");
	await fs.writeFile(other, await fs.readFile(space.file("a")));
	for (const [label, row] of [
		["opaque revision", (r) => ({ ...r, revision: createHash("sha256").update(r.revision).digest("hex") })],
		["other file", (r) => ({ ...r, location: { kind: "jsonl", path: other } })],
		["relative path", (r) => ({ ...r, location: { kind: "jsonl", path: path.relative(process.cwd(), r.location.path) } })],
		["no location", ({ location: _location, ...r }) => r],
		["other provider", (r) => ({ ...r, location: { ...r.location, kind: "sqlite" } })],
		["historical format", (r) => ({ ...r, formatStatus: "migration-required" })],
		["no size", ({ sizeBytes: _size, ...r }) => r]
	]) {
		assert.deepEqual((await runHost(space, { row })).opens, ALL, label);
		assert.deepEqual((await runHost(space, { row })).opens, ALL, `${label}: never reused`);
		assert.equal((await space.rows()).length, 0, label);
	}
	// A refused revision is examined once, not on every refresh.
	const open = fs.open;
	t.after(() => { fs.open = open; });
	const refusing = await startHost(space, { row: (r) => ({ ...r, revision: "opaque" }) });
	await refusing.local(); await refusing.idle();
	let touched = 0;
	fs.open = (file, ...rest) => { if (String(file).startsWith(space.root)) touched++; return open(file, ...rest); };
	await refusing.local(); await refusing.stop();
	fs.open = open;
	assert.equal(touched, 0);
	// The same rows cannot use a store that a qualifying listing produced.
	await runHost(space);
	assert.deepEqual((await runHost(space, { row: (r) => ({ ...r, revision: "opaque" }) })).opens, ALL);
});

test("Local cache refuses linked sources and overlapping directories", async (t) => {
	const space = await seeded(t);
	await runHost(space);
	const link = path.join(space.base, "alias");
	await fs.link(space.file("a"), link);
	assert.deepEqual((await runHost(space)).opens, ["a"], "a hard-linked log is not a sole source");
	await fs.unlink(link);
	const real = path.join(space.base, "elsewhere");
	await fs.rename(path.join(space.root, "b"), real);
	await fs.symlink(real, path.join(space.root, "b"), "junction");
	assert.ok((await runHost(space)).opens.includes("b"), "a junction leaves the authorized root");
	assert.ok((await runHost(space)).opens.includes("b"));
	await fs.unlink(path.join(space.root, "b"));
	await fs.rename(real, path.join(space.root, "a", "nested"));
	await fs.symlink(path.join(space.root, "a", "nested"), path.join(space.root, "b"), "junction");
	for (let run = 0; run < 2; run++) assert.deepEqual((await runHost(space)).opens, ["b"], "an alias inside the root is refused too");
	const alias = path.join(space.base, "root-alias");
	await fs.symlink(space.root, alias, "junction");
	for (const name of ["c1", "c2", "c3"]) await fs.mkdir(path.join(space.base, name));
	for (const localCache of [
		{ enabled: true, sourceRoot: alias, cacheDir: path.join(space.base, "c1") },
		{ enabled: true, sourceRoot: space.root, cacheDir: path.join(space.root, "a") },
		{ enabled: true, sourceRoot: space.root, cacheDir: space.base },
		{ enabled: true, sourceRoot: path.join(space.base, "missing"), cacheDir: path.join(space.base, "c2") }
	]) {
		for (let run = 0; run < 2; run++) {
			const host = await startHost(space, { config: { localCache } });
			assert.equal((await host.local()).tokens.uncachedInput, 300);
			await host.stop();
			assert.deepEqual(host.opens.sort(), ALL);
		}
	}
	const narrow = { config: { localCache: { enabled: true, sourceRoot: path.join(space.root, "a"), cacheDir: path.join(space.base, "c3") } } };
	for (const opens of [ALL, ALL.slice(1)]) {
		const host = await startHost(space, narrow);
		assert.equal((await host.local()).tokens.uncachedInput, 300);
		await host.stop();
		assert.deepEqual(host.opens.sort(), opens, "only logs inside the named root are summarized");
	}
});

test("Local cache gives live ownership precedence and never saves a live value for a stored log", async (t) => {
	const space = await seeded(t);
	const attach = (host, input) => {
		const events = [header(), usage(input, 1)];
		host.live.set("a", { header: { id: "a", createdAt: NOW, isSeeded: false }, events, inheritedEventCount: 0, get seq() { return events.length; },
			async readEvents(from, to) { return events.slice(from, to).map((event, index) => ({ ...event, seq: from + index })); } });
	};
	// The cache reads the projection list after the listing and before any
	// Session read. Attach the Session as live exactly there.
	const attachAfterListing = async () => {
		const host = await startHost(space);
		const projections = host.services.sessions.messageProjections;
		Object.defineProperty(host.services.sessions, "messageProjections", { get() { attach(host, 5000); return projections; } });
		const value = await host.local();
		assert.equal(value.status, "ready");
		assert.equal(value.tokens.uncachedInput, 5200);
		await host.stop();
		assert.ok(!host.opens.includes("a"));
	};
	await attachAfterListing();
	assert.equal((await runHost(space)).value.tokens.uncachedInput, 300, "the stored log keeps its own value");
	await attachAfterListing();
	assert.deepEqual((await runHost(space)).opens, [], "a matching summary was superseded, not replaced");

	const host = await startHost(space);
	attach(host, 1000);
	assert.equal((await host.local()).tokens.uncachedInput, 1200, "live value wins over a matching summary");
	host.live.delete("a");
	assert.equal((await host.local()).tokens.uncachedInput, 300, "detach restores the stored value");
	await host.stop();
	assert.deepEqual((await runHost(space)).opens, []);
});

test("Local cache reads a source again and saves no superseded row when it changes before validation", async (t) => {
	const space = await seeded(t);
	const host = await startHost(space);
	let lists = 0;
	host.onList = async () => { if (++lists === 2) await space.put("a", [header(), usage(1000, 100)]); };
	assert.equal((await host.local()).tokens.uncachedInput, 1200, "only the current value is published");
	const opens = Object.groupBy(host.opens, (id) => id);
	assert.deepEqual(Object.keys(opens).filter((id) => opens[id].length > 1), ["a"], "unchanged logs are not read again");
	await host.stop();
	const next = await runHost(space);
	assert.equal(next.value.tokens.uncachedInput, 1200);
	assert.deepEqual(next.opens, [], "the replaced log is saved with its current value");

	// The same change after a summary was matched on restart.
	const restarted = await startHost(space);
	lists = 0;
	restarted.onList = async () => { if (++lists === 2) await space.put("b", [header(), usage(9000, 900)]); };
	assert.equal((await restarted.local()).tokens.uncachedInput, 10_000);
	assert.deepEqual(restarted.opens, ["b"], "matched logs stay matched in the second pass");
	restarted.onList = null;
	await restarted.stop();
	const final = await runHost(space);
	assert.equal(final.value.tokens.uncachedInput, 10_000);
	assert.deepEqual(final.opens, []);
});

test("Local cache lets repeated interrupted calculations converge", async (t) => {
	const space = await workspace(t);
	const ids = Array.from({ length: 12 }, (_, index) => "s" + String(index).padStart(2, "0"));
	for (const id of ids) await space.put(id, [header(), usage(1, 1)]);
	const seen = [];
	for (let attempt = 0; attempt < 2; attempt++) {
		const host = await startHost(space);
		const controller = new AbortController();
		host.onOpen = () => { if (host.opens.length === 5) { controller.abort(); return new Promise(() => {}); } };
		assert.equal((await host.local({ signal: controller.signal })).status, "unavailable");
		seen.push(...host.opens);
		await new Promise((resolve) => setTimeout(resolve, 20));
		await host.stop();
		assert.equal((await space.rows()).length, 4 * (attempt + 1), "each attempt keeps the logs it finished");
	}
	const { value, opens } = await runHost(space);
	assert.equal(value.sessionCount, 12);
	assert.equal(opens.length, 4);
});

test("Local cache does not count a member deleted before validation", async (t) => {
	const space = await seeded(t);
	await runHost(space);
	const host = await startHost(space);
	let lists = 0;
	host.onList = async () => { if (++lists === 2) await fs.rm(path.join(space.root, "b"), { recursive: true }); };
	for (const value of [await host.local(), await host.local()]) {
		assert.equal(value.tokens.uncachedInput, 100, "the deleted member is not counted");
		assert.equal(value.sessionCount, 1);
		host.onList = null;
	}
	await host.stop();
	assert.equal((await space.rows()).length, 3);
});

test("Local cache rejects a digest when its file changes or is swapped while being read", async (t) => {
	const space = await seeded(t);
	await space.put("a", [header(), usage(100, 10), ...Array.from({ length: 6000 }, () => ({ type: "note", time: NOW, data: "x".repeat(100) }))]);
	await runHost(space);
	const open = fs.open;
	t.after(() => { fs.open = open; });
	for (const change of [
		async () => { const handle = await open(space.file("a"), "r+"); await handle.write("Y", 700_000); await handle.close(); },
		async () => { await fs.appendFile(space.file("a"), " "); }
	]) {
		const original = await fs.readFile(space.file("a"));
		const host = await startHost(space);
		let armed = true;
		fs.open = async (file, ...rest) => {
			const handle = await open(file, ...rest);
			if (!armed || path.normalize(String(file)) !== space.file("a") || rest[0] !== "r") return handle;
			armed = false;
			const read = handle.read.bind(handle);
			let reads = 0;
			handle.read = async (...args) => { const result = await read(...args); if (++reads === 1) await change(); return result; };
			return handle;
		};
		const value = await host.local();
		assert.equal(armed, false, "the source was hashed");
		assert.ok(host.opens.includes("a") || value.status === "unavailable", "the summary was not used");
		fs.open = open;
		await host.stop();
		await fs.writeFile(space.file("a"), original);
		await runHost(space);
	}
});

test("Local cache keeps reads bounded by cancellation, deadline and teardown", async (t) => {
	const space = await seeded(t);
	await runHost(space);
	const open = fs.open;
	t.after(() => { fs.open = open; });
	const host = await startHost(space);
	let closed = 0, opened = 0, release;
	const gate = new Promise((resolve) => { release = resolve; });
	fs.open = async (file, ...rest) => {
		const handle = await open(file, ...rest);
		if (!String(file).startsWith(space.root)) return handle;
		opened++;
		const read = handle.read.bind(handle), close = handle.close.bind(handle);
		handle.read = async (...args) => { await gate; return read(...args); };
		handle.close = async () => { closed++; return close(); };
		return handle;
	};
	const controller = new AbortController();
	const pending = host.local({ signal: controller.signal });
	while (!opened) await new Promise((resolve) => setTimeout(resolve, 5));
	controller.abort();
	assert.equal((await pending).status, "unavailable", "a stalled hash cannot hold the caller");
	fs.open = open;
	assert.equal((await host.local()).tokens.uncachedInput, 300, "a new request does not wait for the stalled one");
	release();
	while (closed < opened) await new Promise((resolve) => setTimeout(resolve, 5));
	await host.stop();
	assert.deepEqual((await runHost(space)).opens, []);

	await fs.rm(space.cacheDir, { recursive: true });
	const stopping = await startHost(space);
	await stopping.local();
	for (const cache of stopping.caches) cache.stop();
	await stopping.idle();
	assert.equal(await space.store(), null, "teardown abandons an unfinished save");
	assert.equal((await stopping.local()).tokens.uncachedInput, 300);
	await stopping.stop();
});

test("Local cache survives failed writes, abandoned temporary files and simultaneous Hosts", async (t) => {
	const space = await seeded(t);
	const rename = fs.rename;
	t.after(() => { fs.rename = rename; });
	const host = await startHost(space);
	fs.rename = async () => { throw Object.assign(new Error("busy"), { code: "EPERM" }); };
	assert.equal((await host.local()).tokens.uncachedInput, 300);
	await host.idle();
	assert.deepEqual(await fs.readdir(space.cacheDir), [], "a failed replacement removes its temporary file");
	fs.rename = rename;
	assert.equal((await host.local()).tokens.uncachedInput, 300);
	await host.stop();
	assert.equal((await space.rows()).length, 4, "the next refresh retries the save");
	assert.deepEqual(host.opens.sort(), ALL, "retrying a save needs no DSH read");

	const name = path.basename(await space.store(), ".json");
	const stale = path.join(space.cacheDir, `${name}.1.dead.tmp`), recent = path.join(space.cacheDir, `${name}.2.live.tmp`), foreign = path.join(space.cacheDir, "unrelated.tmp");
	for (const file of [stale, recent, foreign]) await fs.writeFile(file, "partial");
	const past = new Date(Date.now() - DAY);
	await fs.utimes(stale, past, past); await fs.utimes(foreign, past, past);
	await space.put("a", [header(), usage(101, 10)]);
	assert.deepEqual((await runHost(space)).opens, ["a"]);
	const left = await fs.readdir(space.cacheDir);
	assert.ok(!left.includes(path.basename(stale)) && left.includes(path.basename(recent)) && left.includes("unrelated.tmp"));

	await space.put("b", [header(), usage(222, 20)]);
	const hosts = await Promise.all([startHost(space), startHost(space), startHost(space, { now: NOW + DAY })]);
	const values = await Promise.all(hosts.map((each) => each.local()));
	assert.deepEqual(values.map((value) => value.tokens.uncachedInput), [323, 323, 0]);
	await Promise.all(hosts.map((each) => each.stop()));
	assert.equal((await runHost(space)).value.tokens.uncachedInput, 323);
});

test("Local cache leaves a failed corpus unavailable and does not hide a corrupt log", async (t) => {
	const space = await seeded(t);
	await runHost(space);
	const log = JSON.parse(await fs.readFile(space.file("b"), "utf8"));
	await fs.writeFile(space.file("b"), JSON.stringify({ ...log, corrupt: true }));
	for (let run = 0; run < 2; run++) {
		const { value, opens } = await runHost(space);
		assert.equal(value.status, "unavailable");
		assert.deepEqual(opens, ["b"]);
	}
});

test("Local cache stores no identifiers, paths, models or lifetime totals", async (t) => {
	const space = await seeded(t);
	await space.put("private-session-name", [header(), usage(123, 45)], { cwd: path.join(space.base, "secret-project"), title: "private title" });
	await runHost(space);
	const text = await fs.readFile(await space.store(), "utf8");
	for (const secret of ["private", "secret", "deepseek", "session", space.base, JSON.stringify(space.base).slice(1, -1), "4000", "0.3.0"]) {
		assert.ok(!text.includes(secret), secret);
	}
	assert.equal(path.basename(await space.store()).length, "local-today-".length + 32 + ".json".length);
});

test("Local cache binds rows to the code that produced them", async (t) => {
	const space = await seeded(t);
	const plugin = path.join(space.base, "plugin"), url = pathToFileURL(path.join(plugin, "index.js")).href;
	await fs.mkdir(path.join(plugin, "nested"), { recursive: true });
	const part = path.join(plugin, "nested", "part.js");
	await fs.writeFile(path.join(plugin, "index.js"), "entry");
	await fs.writeFile(part, "one");
	// A later process start: every file is older than the process.
	const later = () => Date.now() + 60_000;
	const first = captureLoadedCode(url, later(), new Map());
	const digest = await first.digest();
	assert.match(digest, /^[0-9a-f]{64}$/);
	assert.equal(await captureLoadedCode(url, later(), new Map()).digest(), digest);
	assert.equal(await captureLoadedCode(url, 0, new Map()).digest(), null, "a file changed while the process runs may not be the loaded one");
	const late = path.join(space.base, "late"), lateUrl = pathToFileURL(path.join(late, "index.js")).href, unread = new Map();
	assert.equal(captureLoadedCode(lateUrl, later(), unread), null);
	await fs.cp(plugin, late, { recursive: true });
	assert.equal(captureLoadedCode(lateUrl, later(), unread), null, "a failed first capture leaves the loaded code unknown");
	assert.equal(createLocalCache({ enabled: true, sourceRoot: space.root, cacheDir: space.cacheDir }, {}, () => null, null), null);

	// The files are replaced after loading, before the first calculation.
	const outdated = captureLoadedCode(url, later(), new Map());
	await fs.writeFile(part, "second");
	assert.equal((await runHost(space, { code: outdated })).value.tokens.uncachedInput, 300);
	assert.equal(await space.store(), null, "old code cannot save rows under the new code's identity");
	const current = captureLoadedCode(url, later(), new Map());
	assert.notEqual(await current.digest(), digest);

	// Rows of the first version are not used by the second, in either order.
	assert.deepEqual((await runHost(space, { code: first })).opens, ALL);
	assert.deepEqual((await runHost(space, { code: first })).opens, []);
	assert.deepEqual((await runHost(space, { code: current })).opens, ALL);
	assert.deepEqual((await runHost(space, { code: first })).opens, ALL);

	// A copy can carry old timestamps, but it is still not the loaded file.
	const copied = captureLoadedCode(url, later(), new Map());
	const other = path.join(space.base, "other.js");
	await fs.writeFile(other, "third version");
	await fs.copyFile(other, part);
	assert.equal(await copied.digest(), null);

	// Another module may still be the old one after any change in one process.
	const processCode = new Map();
	assert.match(await captureLoadedCode(url, later(), processCode).digest(), /^[0-9a-f]{64}$/);
	assert.match(await captureLoadedCode(url, later(), processCode).digest(), /^[0-9a-f]{64}$/);
	const original = captureLoadedCode(url, later(), new Map());
	await fs.rename(plugin, plugin + ".old");
	await fs.cp(plugin + ".old", plugin, { recursive: true });
	assert.equal(captureLoadedCode(url, later(), processCode), null);
	await fs.rm(plugin, { recursive: true });
	await fs.rename(plugin + ".old", plugin);
	assert.match(await original.digest(), /^[0-9a-f]{64}$/, "the original files are back unchanged");
	assert.equal(captureLoadedCode(url, later(), processCode), null, "putting the files back does not identify the loaded modules");
});

test("Local cache does not use code replaced while its process runs", async (t) => {
	const space = await workspace(t);
	const plugin = path.join(space.base, "plugin");
	await fs.mkdir(plugin);
	await fs.copyFile(new URL("../lib/local-cache.js", import.meta.url), path.join(plugin, "local-cache.js"));
	// The capturing module stays loaded while its entry module is replaced.
	await fs.writeFile(path.join(plugin, "index.js"), "import { captureLoadedCode } from './local-cache.js'; export const code = captureLoadedCode(import.meta.url);");
	const script = path.join(space.base, "run.mjs");
	await fs.writeFile(script, "import fs from 'node:fs/promises'; const at = new URL('./plugin/index.js', import.meta.url);"
		+ "const first = await (await import(at)).code.digest(); await fs.appendFile(at, '\\n// changed');"
		+ "const second = (await import(at + '?replaced')).code;"
		+ "const copy = await import(new URL('./plugin/local-cache.js?copy', import.meta.url)); console.log(JSON.stringify([typeof first, second, copy.captureLoadedCode(at.href)]));");
	await new Promise((resolve) => setTimeout(resolve, 20));
	const { stdout } = await promisify(execFile)(process.execPath, [script]);
	assert.deepEqual(JSON.parse(stdout), ["string", null, null]);
});

test("Local cache falls back when its storage or a source does not answer", async (t) => {
	const space = await seeded(t);
	await runHost(space);
	const { realpath } = fs;
	t.after(() => { fs.realpath = realpath; });
	let release, waits = 0;
	const gate = new Promise((resolve) => { release = resolve; });
	fs.realpath = async (target, ...rest) => {
		if (target === space.cacheDir) { waits++; await gate; }
		return realpath(target, ...rest);
	};
	const host = await startHost(space, { limits: { openMs: 30 } });
	assert.equal((await host.local()).tokens.uncachedInput, 300);
	assert.deepEqual(host.opens.sort(), ALL);
	assert.equal((await host.local()).tokens.uncachedInput, 300);
	assert.equal(waits, 1, "later calculations do not queue behind the stalled one");
	release();
	await new Promise((resolve) => setTimeout(resolve, 20));
	assert.equal((await host.local()).tokens.uncachedInput, 300);
	assert.equal(waits, 2, "the cache is tried again once storage answers");
	await host.stop();

	fs.realpath = (target, ...rest) => target === space.file("a") ? new Promise(() => {}) : realpath(target, ...rest);
	const slow = await startHost(space, { limits: { lookupMs: 600, sourceMs: 60 } });
	assert.equal((await slow.local()).tokens.uncachedInput, 300);
	assert.deepEqual(slow.opens, ["a"], "only the unanswered log is read by DSH");
	const started = performance.now();
	assert.equal((await slow.local()).tokens.uncachedInput, 300);
	assert.ok(performance.now() - started < 400, "the wait is not repeated");
	await slow.stop();

	// Many slow logs, more than the workers that were running at the deadline.
	for (let index = 0; index < 8; index++) await space.put("m" + index, [header(), usage(1, 1)]);
	fs.realpath = realpath;
	await runHost(space);
	fs.realpath = (target, ...rest) => String(target).startsWith(space.root + path.sep) ? new Promise(() => {}) : realpath(target, ...rest);
	const many = await startHost(space, { limits: { lookupMs: 600, sourceMs: 60 } });
	assert.equal((await many.local()).tokens.uncachedInput, 308);
	const again = performance.now();
	assert.equal((await many.local()).tokens.uncachedInput, 308);
	assert.ok(performance.now() - again < 400);
	await many.stop();

	// A caller that gives up says nothing about the storage.
	let stall = true;
	fs.realpath = (target, ...rest) => stall && String(target).startsWith(space.root + path.sep) ? new Promise(() => {}) : realpath(target, ...rest);
	const cancelled = await startHost(space);
	const controller = new AbortController();
	setTimeout(() => controller.abort(), 60);
	assert.equal((await cancelled.local({ signal: controller.signal })).status, "unavailable");
	stall = false;
	assert.equal((await cancelled.local()).tokens.uncachedInput, 308);
	assert.deepEqual(cancelled.opens, []);
	await cancelled.stop();
});

test("Local cache writes nothing after teardown and creates no directory", async (t) => {
	const space = await seeded(t);
	const { readdir } = fs;
	t.after(() => { fs.readdir = readdir; });
	let release, reached;
	const gate = new Promise((resolve) => { release = resolve; }), saving = new Promise((resolve) => { reached = resolve; });
	fs.readdir = async (target, ...rest) => {
		if (target === space.cacheDir) { reached(); await gate; }
		return readdir(target, ...rest);
	};
	const host = await startHost(space);
	await host.local();
	await saving;
	for (const cache of host.caches) cache.stop();
	release();
	await host.idle();
	fs.readdir = readdir;
	assert.deepEqual(await fs.readdir(space.cacheDir), []);
	await host.stop();

	// Stopping in the middle of the hashes starts no further one.
	for (let index = 0; index < 20; index++) await space.put("s" + index, [header(), usage(0, 0)]);
	const { open } = fs;
	t.after(() => { fs.open = open; });
	const busy = await startHost(space);
	let opened = 0;
	fs.open = (file, ...rest) => {
		if (String(file).startsWith(space.root) && ++opened === 2) for (const cache of busy.caches) cache.stop();
		return open(file, ...rest);
	};
	assert.equal((await busy.local()).tokens.uncachedInput, 300);
	await busy.idle();
	await new Promise((resolve) => setTimeout(resolve, 50));
	fs.open = open;
	assert.equal(opened, 2);
	await busy.stop();
	for (let index = 0; index < 20; index++) await fs.rm(path.join(space.root, "s" + index), { recursive: true });

	for (const cacheDir of [path.join(space.root, "dus", "cache"), path.join(space.base, "absent")]) {
		const refused = await startHost(space, { config: { localCache: { enabled: true, sourceRoot: space.root, cacheDir } } });
		assert.equal((await refused.local()).tokens.uncachedInput, 300);
		await refused.stop();
	}
	assert.deepEqual((await fs.readdir(space.root)).sort(), ALL);
	assert.equal((await fs.readdir(space.base)).includes("absent"), false);
});

test("Local cache does not hash logs that its row limit cannot keep", async (t) => {
	const space = await seeded(t);
	const host = await startHost(space, { limits: { rows: 2 } });
	await host.local(); await host.idle();
	assert.equal((await space.rows()).length, 2);
	const { open } = fs;
	t.after(() => { fs.open = open; });
	let hashed = 0;
	fs.open = (file, ...rest) => { if (String(file).startsWith(space.root)) hashed++; return open(file, ...rest); };
	await host.local(); await host.stop();
	fs.open = open;
	assert.equal(hashed, 0);
});

test("Local cache does not consult the package service when it is off", async (t) => {
	const space = await seeded(t);
	for (const enabled of [false, true]) {
		const host = await startHost(space, { enabled });
		await host.local(); await host.stop();
		assert.equal(host.lookups.has("pluginPackages"), enabled);
	}
});

test("Local cache saves the other rows when one source never answers", async (t) => {
	const space = await seeded(t);
	const { realpath } = fs;
	t.after(() => { fs.realpath = realpath; });
	fs.realpath = (target, ...rest) => target === space.file("a") ? new Promise(() => {}) : realpath(target, ...rest);
	const host = await startHost(space, { limits: { sourceMs: 80 } });
	await host.local(); await host.idle();
	assert.equal((await space.rows()).length, 3);
	await space.put("new", [header(), usage(1, 1)]);
	assert.equal((await host.local()).tokens.uncachedInput, 301);
	await host.stop();
	assert.equal((await space.rows()).length, 4, "saving continues for later Sessions");
	fs.realpath = realpath;
	assert.deepEqual((await runHost(space)).opens, ["a"]);

	// Each unanswered log ends its worker, so abandoned work stays bounded.
	const other = await seeded(t);
	let attempts = 0;
	fs.realpath = (target, ...rest) => String(target).startsWith(other.root + path.sep) ? (attempts++, new Promise(() => {})) : realpath(target, ...rest);
	const none = await startHost(other, { limits: { sourceMs: 60 } });
	await none.local(); await none.idle();
	assert.equal(attempts, 2);
	await none.local(); await none.idle();
	assert.equal(attempts, 4, "the first two are not tried again");
	await none.local(); await none.stop();
	assert.equal(attempts, 4);
});

test("Local cache is not lost to one busy interval of the event loop", async (t) => {
	const space = await seeded(t);
	await runHost(space);
	const { realpath } = fs;
	t.after(() => { fs.realpath = realpath; });
	fs.realpath = async (target, ...rest) => {
		if (target === space.cacheDir) {
			fs.realpath = realpath;
			// Longer than the whole allowance, with the answer still to come.
			setImmediate(() => { const end = performance.now() + 300; while (performance.now() < end); });
			await new Promise((resolve) => setTimeout(resolve, 1));
		}
		return realpath(target, ...rest);
	};
	const host = await startHost(space, { limits: { openMs: 200 } });
	assert.equal((await host.local()).tokens.uncachedInput, 300);
	await host.stop();
	assert.deepEqual(host.opens, []);
});

test("Local cache never pairs a value with bytes written while they are hashed", async (t) => {
	const space = await seeded(t);
	const { open } = fs;
	t.after(() => { fs.open = open; });
	const file = space.file("a");
	const original = await fs.readFile(file, "utf8");
	const changed = original.replace('"inputTokens":100', '"inputTokens":900');
	assert.equal(changed.length, original.length);
	assert.notEqual(changed, original);
	fs.open = async (target, ...rest) => {
		const handle = await open(target, ...rest);
		if (target !== file) return handle;
		fs.open = open;
		const stat = handle.stat.bind(handle);
		handle.stat = async (...args) => {
			handle.stat = stat;
			const before = await stat(...args);
			const writer = await open(file, "r+");
			await writer.writeFile(changed);
			await writer.close();
			return before;
		};
		return handle;
	};
	const host = await startHost(space);
	assert.equal((await host.local()).tokens.uncachedInput, 300);
	await host.stop();
	assert.equal(fs.open, open, "the log changed while it was hashed");
	assert.equal((await space.rows()).length, 3);
	assert.equal((await runHost(space)).value.tokens.uncachedInput, 1100);
});

test("Local cache examines a refused log once per revision and keeps no listeners", async (t) => {
	const space = await seeded(t);
	await runHost(space);
	const link = path.join(space.base, "alias");
	await fs.link(space.file("a"), link);
	const { open } = fs;
	const { addEventListener, removeEventListener } = AbortSignal.prototype;
	t.after(() => { fs.open = open; });
	let opened = 0;
	fs.open = (file, ...rest) => { if (file === space.file("a")) opened++; return open(file, ...rest); };
	const host = await startHost(space);
	const parent = new AbortController();
	let listeners = 0, added = 0;
	parent.signal.addEventListener = function (...args) { listeners++; added++; return addEventListener.apply(this, args); };
	parent.signal.removeEventListener = function (...args) { listeners--; return removeEventListener.apply(this, args); };
	await host.local(); await host.idle();
	assert.equal(opened, 1);
	await host.local();
	assert.equal(opened, 1, "the refused revision is not opened again");
	await host.stop();

	const next = await startHost(space);
	const services = { ...next.services, persistence: next.services.sessionPersistence, packages: next.services.pluginPackages };
	const pass = await next.caches[0].begin(services);
	const records = new Map((await services.persistence.list()).map((row) => [row.header.id, row]));
	const listing = Object.assign(new Map([...records.keys()].map((id) => [id, { kind: "stored" }])), { records });
	const found = await pass.resolve(listing, "2026-12-03", "Europe/Paris", null, parent.signal);
	assert.equal(found.size, 3);
	assert.ok(added > 0);
	assert.equal(listeners, 0);
	await next.stop();
});
