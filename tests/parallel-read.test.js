import assert from "node:assert/strict";
import { fork } from "node:child_process";
import diagnostics from "node:diagnostics_channel";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import vm from "node:vm";
import { holidaySpansForClient } from "../lib/billing-calendar/index.js";
import { captureLoadedCode, createLocalCache } from "../lib/local-cache.js";
import { captureArchive, createParallelReader, MAX_READERS, readersFor } from "../lib/parallel-read.js";
import { localDayStart, mergePricing } from "../lib/pricing.js";
import * as sessionUsage from "../lib/session-usage.js";
import { applyUsageEvent, cacheHitOf, emptyUsageState } from "../lib/usage.js";

// These tests run real reader processes. Four small packages stand in for DSH:
// the Host services below and the readers load the same files, as they do in
// DSH. Every read leaves a mark that tells which side opened the log.
const hostSource = await fs.readFile(new URL("../lib/index.js", import.meta.url), "utf8");
const entry = new URL("../lib/index.js", import.meta.url).href;
const NOW = Date.UTC(2026, 11, 3, 12);
const DAY = 86_400_000;
const NAMES = { cordis: "@deepseek-ai/cordis", store: "@deepseek-ai/dsh-session-store",
	data: "@deepseek-ai/dsh-session-data-persisted", persistence: "@deepseek-ai/dsh-session-persistence-jsonl" };
const VERSIONS = { cordis: "4.2.1", store: "0.3.0-rc.4", data: "0.3.0-rc.4", persistence: "0.3.0-rc.4" };
const SOURCES = {
	cordis: `export class Context {
		services = {};
		get(name) { return this.services[name]; }
		plugin(plugin, config) { return { await: async () => { if (typeof plugin === "object") await plugin.apply(this, config); else new plugin(this, config); } }; }
	}`,
	store: `export class SessionStore { messageProjections = []; live = new Map(); constructor(ctx) { ctx.services.sessions = this; }
		get(id) { return this.live.get(id); } list() { return [...this.live.values()]; } }`,
	data: `import fs from "node:fs/promises";
	const isHost = !process.argv[1]?.endsWith("session-worker.js");
	export class PersistedSessionDataService {
		constructor(ctx) { this.ctx = ctx; ctx.services.sessionData = this; }
		async open(id, options) {
			if (options?.mode !== "read") throw new Error("only read opens are allowed");
			if (!isHost && process.env.DUS_TEST_SECRET) throw new Error("a reader needs no environment");
			const persistence = this.ctx.get("sessionPersistence");
			const ended = isHost ? globalThis.dusHostReads.begin(persistence.root) : () => {};
			try { return await this.read(id, persistence, ended, options.signal); } catch (error) { ended(); throw error; }
		}
		async read(id, persistence, ended, signal) {
			const file = await persistence.find(id);
			const log = JSON.parse(await fs.readFile(file, "utf8"));
			await fs.appendFile(persistence.root + "/../reads.txt", (isHost ? "host " : "reader ") + id + "\\n");
			if (log.corrupt) throw new Error("corrupt log");
			// Until the given texts are there, so that a test does not depend on speed.
			const after = [(isHost ? log.hostAfter : log.readerAfter) ?? []].flat();
			for (let seen = ""; !after.every((text) => seen.includes(text)); seen = await fs.readFile(persistence.root + "/../reads.txt", "utf8").catch(() => "")) {
				if (signal?.aborted) throw new Error("cancelled");
				await new Promise((resolve) => setTimeout(resolve, 20));
			}
			if (isHost && log.host === "hang") ended();
			if (isHost && log.host === "hang") await new Promise(() => {});
			// Like a decoder that does not notice a cancelled read.
			if (isHost && log.hostMs) await new Promise((resolve) => setTimeout(resolve, log.hostMs));
			if (!isHost) {
				if (log.reader === "late") await import("./late.js");
				if (log.reader === "memory") for (const all = [];;) all.push(new Array(1e6).fill(0.5));
				if (log.reader === "fail") throw new Error("only here");
				if (log.reader === "exit") process.exit(3);
				if (log.reader === "busy") { setInterval(() => {}, 1000); process.send({ busy: true }); await new Promise(() => {}); }
				if (log.reader === "hang") await new Promise(() => {});
				if (log.reader === "header") log.header.createdAt += 1;
				if (log.reader === "depth") log.header.delegationDepth = 1;
				if (log.readerMs) await new Promise((resolve) => setTimeout(resolve, log.readerMs));
				if (log.reader === "slow") await new Promise((resolve) => setTimeout(resolve, 150));
			}
			return { header: log.header, inheritedEventCount: log.inherited ?? 0, async readEvents() { return log.events.map((event, seq) => ({ ...event, seq })); },
				async close() { await fs.appendFile(persistence.root + "/../reads.txt", (isHost ? "host-closed " : "reader-closed ") + id + "\\n"); ended(); } };
		}
	}`,
	persistence: `import fs from "node:fs/promises"; import path from "node:path";
	export class JsonlSessionPersistence {
		identity = Symbol("persistence");
		constructor(ctx, { root, compression }) { this.root = root; this.compression = compression; ctx.services.sessionPersistence = this; }
		locate(header) { return { kind: "jsonl", path: path.join(this.root, header.cwd, header.id, this.compression === "zstd" ? "session.v4.jsonl.zstd" : "session.v4.jsonl") }; }
		async files() {
			const files = [];
			for (const project of await fs.readdir(this.root)) for (const id of await fs.readdir(path.join(this.root, project)))
				files.push([id, this.locate({ cwd: project, id }).path]);
			return files;
		}
		async find(id) { return (await this.files()).find(([found]) => found === id)[1]; }
		async list() {
			await this.onList?.();
			const rows = [];
			for (const [, file] of await this.files()) {
				const stat = await fs.stat(file, { bigint: true }).catch(() => null);
				if (stat) rows.push({ header: JSON.parse(await fs.readFile(file, "utf8")).header, formatStatus: "current",
					revision: [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":"), sizeBytes: Number(stat.size), location: { kind: "jsonl", path: file } });
			}
			return this.onRows?.(rows) ?? rows;
		}
		async stat(id) { return (await this.list()).find((row) => row.header.id === id); }
	}
	export const apply = (ctx, config) => { new JsonlSessionPersistence(ctx, config); };`
};

process.env.DUS_TEST_SECRET = "for the Host only";
const processes = new Set();
let started = 0, onStart = null;
diagnostics.channel("child_process").subscribe(({ process: child }) => {
	started += 1;
	processes.add(child);
	// A process that could not be created only reports "close".
	for (const event of ["exit", "close"]) child.once(event, () => processes.delete(child));
	onStart?.(child);
});
// Host reads that a reader made needless still finish after the calculation. They
// write marks, so the directory can only be removed once each has closed its log.
const hostReads = globalThis.dusHostReads = { open: new Map(), begin(root) {
	const key = Symbol(root);
	hostReads.open.set(key, root);
	return () => hostReads.open.delete(key);
} };
const hostReadsEnded = async (root) => {
	const count = () => [...hostReads.open.values()].filter((value) => value === root).length;
	for (let wait = 0; count() && wait < 500; wait += 1) await new Promise((resolve) => setTimeout(resolve, 10));
	assert.equal(count(), 0, "every Host read closes its log");
};
const allEnded = async () => {
	for (let wait = 0; processes.size && wait < 500; wait += 1) await new Promise((resolve) => setTimeout(resolve, 10));
	assert.equal(processes.size, 0, "no reader outlives its calculation");
};

// The stand-in packages are not in an application archive, unlike those of a Host.
// Most tests leave every log to the readers for as long as they run.
const LIMITS = { minBytes: 0, stallMs: 120_000, logMs: 1e6, passMs: 1e6, inFlight: 2, execArgv: [], capture: async () => ({ contains: () => true }),
	capacity: () => ({ processors: 64, free: 2 ** 40 }) };
const schema = () => new Proxy(function () {}, { get: (_target, key) => key === "then" ? undefined : schema(), apply: () => schema() });
const header = (time = NOW, model = "deepseek-flash") => ({ type: "request/header", time, data: { header: { config: { provider: "deepseek-official", model } } } });
const usage = (input, output, time = NOW, turn = 1) => ({ type: "assistant/message", time, data: { turn, step: 1,
	usage: { inputTokens: input, outputTokens: output }, message: { source: { kind: "model", provider: "deepseek-official", model: "deepseek-flash" } }, stream: [] } });

async function workspace(t) {
	const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "dus-parallel-")));
	// No retries: a file that is still in use here would be a fault.
	t.after(async () => { await allEnded(); await hostReadsEnded(root); await fs.rm(base, { recursive: true, force: true }); });
	const root = path.join(base, "sessions"), cacheDir = path.join(base, "cache");
	await fs.mkdir(root);
	await fs.mkdir(cacheDir);
	const packages = [];
	for (const [key, name] of Object.entries(NAMES)) {
		const packageDir = path.join(base, "node_modules", name);
		await fs.mkdir(packageDir, { recursive: true });
		await fs.writeFile(path.join(packageDir, "package.json"), JSON.stringify({ name, version: VERSIONS[key], type: "module", exports: { ".": "./index.js" } }));
		await fs.writeFile(path.join(packageDir, "index.js"), SOURCES[key]);
		packages.push({ name, version: VERSIONS[key], scope: "installation", packageDir });
	}
	packages.push({ name: "@deepseek-ai/dsh-session", version: "0.3.0-rc.4", scope: "installation", packageDir: base });
	const space = {
		base, root, cacheDir, packages, compression: "zstd",
		file: (id) => path.join(root, "project", id, space.compression === "zstd" ? "session.v4.jsonl.zstd" : "session.v4.jsonl"),
		/** The Host reads the logs with the latest `createdAt` first. */
		async put(id, events, { createdAt = NOW, ...extra } = {}) {
			await fs.mkdir(path.dirname(space.file(id)), { recursive: true });
			await fs.writeFile(space.file(id), JSON.stringify({ header: { id, createdAt, cwd: "project", isSeeded: false }, events, ...extra }));
		},
		/** Logs opened since the last call, by side. */
		async reads() {
			const marks = (await fs.readFile(path.join(base, "reads.txt"), "utf8").catch(() => "")).split("\n").filter(Boolean).map((line) => line.split(" "));
			await fs.rm(path.join(base, "reads.txt"), { force: true });
			const by = (side) => marks.filter(([mark]) => mark === side).map(([, id]) => id).sort();
			space.closed = by("reader-closed");
			return { host: by("host"), reader: by("reader") };
		}
	};
	return space;
}

async function seeded(t) {
	const space = await workspace(t);
	for (const [index, id] of ["a", "b", "c", "d", "e", "f"].entries()) await space.put(id, [header(), usage(100 * (index + 1), 10 + index)]);
	await space.put("old", [header(NOW - 30 * DAY), usage(4000, 400, NOW - 30 * DAY)]);
	return space;
}
const ALL = ["a", "b", "c", "d", "e", "f", "old"];

async function startHost(space, options = {}) {
	const load = (key) => import(pathToFileURL(path.join(space.base, "node_modules", NAMES[key], "index.js")).href);
	const { Context } = await load("cordis");
	const ctx = new Context();
	for (const key of ["store", "data"]) { const module = await load(key); await ctx.plugin(module.SessionStore ?? module.PersistedSessionDataService).await(); }
	await ctx.plugin(await load("persistence"), { root: space.root, compression: space.compression }).await();
	const { sessions, sessionData, sessionPersistence } = ctx.services;
	sessions.messageProjections.push(...(options.projections ?? []));
	const services = {
		sessions, sessionData, sessionPersistence, sessionProjections: {},
		pluginPackages: { resolution: { entries: options.packages === undefined ? space.packages : options.packages } },
		sessionQuery: { listSessions: async () => (await sessionPersistence.list()).map((row) => ({ header: row.header })), async observeSession() { throw new Error("not live"); } },
		subagents: { listDescendants: async () => [] }
	};
	Object.assign(services, options.services?.(services));
	const lookups = new Set(), routes = new Map(), disposers = [], caches = [];
	const connection = {
		connection: { fetch: { register(route) { routes.set(route.path, route); return () => {}; } } },
		get: (name) => { lookups.add(name); return services[name]; },
		effect(effect) { const dispose = effect(); if (typeof dispose === "function") disposers.push(dispose); },
		inject([name], callback) { callback({ get: connection.get, effect() {} }); }
	};
	class HostDate extends Date {
		constructor(...args) { super(...(args.length ? args : [NOW])); }
		static now() { return NOW; }
	}
	const context = {
		z: schema(), zod: schema(), ...sessionUsage, localDayStart, mergePricing, holidaySpansForClient, applyUsageEvent, cacheHitOf, emptyUsageState,
		Response, AbortController, TextDecoder, URL, setTimeout, clearTimeout, process: { env: {} }, fetch() { throw new Error("no network"); }, Date: HostDate,
		captureLoadedCode: (url) => options.code === undefined ? captureLoadedCode(url) : options.code,
		createLocalCache: (...args) => { const cache = createLocalCache(...args); if (cache) caches.push(cache); return cache; },
		// `record: undefined` keeps the default, which is shared in this process.
		createParallelReader: (count, code, pricing, notify) => (options.module ?? { createParallelReader }).createParallelReader(count, code, pricing, notify,
			{ ...LIMITS, record: "record" in options ? options.record : {}, ...options.limits })
	};
	vm.runInNewContext(hostSource.replace(/^import .*;\r?\n/gm, "").replace("export { apply, Config };", "")
		.replace("export default plugin;", "").replace(/^export /gm, "").replace("import.meta.url", JSON.stringify(entry)) + "\nglobalThis.__apply = apply;", context, { filename: "lib/index.js" });
	await context.__apply({ sessionProjections: { register() {} }, inject(_names, callback) { callback(connection); } }, {
		enableCost: true, cnyEnabled: true, usdEnabled: options.usd !== false, peakHours: [9, 10, 11, 14, 15, 16, 17], balance: { enabled: false }, overridePricing: options.overridePricing,
		readWorkers: options.workers ?? 2, localCache: { enabled: options.cache === true, sourceRoot: space.root, cacheDir: space.cacheDir }
	});
	let acceleration;
	const request = async (scopes, { signal, sessionId = "a", force = true } = {}) => {
		const response = await routes.get("/api/usage-scope/getUsageScopes").fetch(new Request("http://localhost/api/usage-scope/getUsageScopes", {
			method: "POST", headers: { "content-type": "application/json" }, signal,
			body: JSON.stringify({ type: "client-request", rpcId: "1", method: "usage-scope/getUsageScopes", payload: { force, timeZone: "Europe/Paris", sessionId, scopes } })
		}));
		const { value } = (await response.json()).result;
		// Shown next to the values, never part of them.
		if (value.local) { acceleration = value.local.acceleration; delete value.local.acceleration; }
		return value;
	};
	return { services, lookups, request, acceleration: () => acceleration, local: async (requestOptions) => (await request(["local"], requestOptions)).local,
		async stop() { for (const cache of caches) await cache.idle(); for (const dispose of disposers.splice(0)) dispose(); } };
}

/** The value of a Host without readers, over the same files. */
async function plain(space, options = {}) {
	const host = await startHost(space, { ...options, workers: 0 });
	const value = await host.local();
	await host.stop();
	await space.reads();
	return value;
}

test("parallel reads are off by default", async (t) => {
	const space = await seeded(t);
	const before = started;
	const host = await startHost(space, { workers: 0 });
	assert.equal((await host.local()).status, "ready");
	assert.deepEqual(await space.reads(), { host: ALL, reader: [] });
	assert.equal(started, before);
	assert.equal(host.lookups.has("pluginPackages"), false, "the package service is not consulted");
	for (const count of [undefined, 0, 1, -1, 2.5, "2", null]) assert.equal(createParallelReader(count, captureLoadedCode(entry), {}), null);
	assert.equal(createParallelReader(2, null, {}), null, "unknown running code disables readers");
	assert.match(hostSource, /readWorkers: z\.natural\(\)\.max\(16\)\.default\(1\)/);
});

test("the number of readers respects the hard limit, the processors and the free memory", async (t) => {
	const GiB = 2 ** 30, plenty = { processors: 64, free: 64 * GiB };
	assert.equal(MAX_READERS, 16);
	for (const [count, capacity, expected] of [
		[2, plenty, 2], [8, plenty, 8], [16, plenty, 16], [1000, plenty, 16],
		[16, { processors: 8, free: 64 * GiB }, 7], [4, { processors: 2, free: 64 * GiB }, 1], [4, { processors: 1, free: 64 * GiB }, 0],
		[16, { processors: 64, free: 3 * GiB }, 4], [8, { processors: 64, free: 2 * GiB - 1 }, 1], [8, { processors: 64, free: 0 }, 0]
	]) assert.equal(readersFor(count, capacity), expected, JSON.stringify([count, capacity]));

	const space = await seeded(t);
	const expected = await plain(space);
	for (const [workers, capacity, count, state] of [
		[16, { processors: 4, free: 64 * GiB }, 3, "used"], [4, { processors: 64, free: GiB }, 0, "capacity"]
	]) {
		const before = started;
		const host = await startHost(space, { workers, limits: { capacity: () => capacity } });
		assert.deepEqual(await host.local(), expected);
		assert.equal(started - before, count);
		assert.deepEqual(await space.reads(), count ? { host: [], reader: ALL } : { host: ALL, reader: [] });
		const shown = host.acceleration();
		// On a busy computer the others may have finished all logs before one starts.
		assert.ok(count ? shown.actual >= 1 && shown.actual <= count : shown.actual === 0);
		assert.deepEqual(shown, { parallelReads: state, configured: workers, effective: count, actual: shown.actual });
		await host.local();
		assert.deepEqual(host.acceleration(), shown, "a refresh from memory keeps the last state");
		await host.stop();
	}
});

test("sixteen readers share one calculation and end with it", async (t) => {
	const space = await seeded(t);
	// Every reader holds its first log until all sixteen have one.
	const ids = Array.from({ length: 16 }, (_value, index) => `w${index}`);
	for (const id of ids) await space.put(id, [header(), usage(300, 12)], { padding: "x".repeat(9000) });
	const expected = await plain(space);
	for (const id of ids) await space.put(id, [header(), usage(300, 12)], { padding: "x".repeat(9000), readerAfter: ids.map((other) => `reader ${other}\n`) });
	const before = started;
	const host = await startHost(space, { workers: 16, limits: { inFlight: 1 } });
	assert.deepEqual(await host.local(), expected);
	assert.equal(started - before, 16);
	assert.deepEqual(host.acceleration(), { parallelReads: "used", configured: 16, effective: 16, actual: 16 });
	await allEnded();
	await host.stop();
});

test("the response says why readers are not used", async (t) => {
	const space = await seeded(t);
	for (const [options, state] of [
		[{ code: null }, "restart"], [{ record: { archive: null } }, "restart"], [{ packages: [] }, "host"],
		[{ record: { archive: false } }, "host"], [{ limits: { minBytes: 1e9 } }, "idle"],
		// Readers that start, but never deliver a result.
		[{ limits: { execArgv: ["--no-such-option"] } }, "failed"], [{ limits: { capture: async () => ({ contains: () => false }) } }, "failed"]
	]) {
		const host = await startHost(space, options);
		assert.equal((await host.local()).status, "ready");
		assert.deepEqual((await space.reads()).reader, []);
		assert.deepEqual(host.acceleration(), { parallelReads: state, configured: 2, effective: state === "failed" ? 2 : 0, actual: 0 });
		await host.stop();
	}
	// The program file cannot be run, so no process exists that could be counted.
	const program = process.execPath, host = await startHost(space);
	process.execPath = path.join(space.base, "absent.exe");
	try { assert.equal((await host.local()).status, "ready"); } finally { process.execPath = program; }
	assert.deepEqual(host.acceleration(), { parallelReads: "failed", configured: 2, effective: 0, actual: 0 });
	await host.stop();
	// A DSH without the needed listing uses its older reads, which this one lacks.
	const older = await startHost(space, { cache: true, limits: { minBytes: 1e9 } });
	const { list } = older.services.sessions;
	older.services.sessions.list = undefined;
	await older.local();
	assert.deepEqual(older.acceleration(), { restartCache: "host", parallelReads: "host", configured: 2, effective: 0, actual: 0 });
	older.services.sessions.list = list;
	assert.equal((await older.local()).status, "ready");
	assert.deepEqual(older.acceleration(), { restartCache: "on", parallelReads: "idle", configured: 2, effective: 0, actual: 0 });
	await older.stop();
	await space.reads();
	for (const workers of [0, 1]) {
		const host = await startHost(space, { workers });
		await host.local();
		await space.reads();
		assert.equal(host.acceleration(), undefined, "nothing to say when readers are off");
		await host.stop();
	}
});

for (const compression of ["zstd", "none"]) test(`readers read every stored log and give the same total (${compression})`, async (t) => {
	const space = await workspace(t);
	space.compression = compression;
	for (const id of ALL) await space.put(id, [header(), usage(100 + id.charCodeAt(0), 10), usage(7, 3, NOW - 2 * DAY, 2)]);
	const expected = await plain(space);
	assert.equal(expected.sessionCount, ALL.length);
	const before = started;
	const host = await startHost(space);
	assert.deepEqual(await host.local(), expected);
	assert.deepEqual(await space.reads(), { host: [], reader: ALL });
	assert.deepEqual(space.closed, ALL, "every read is closed");
	assert.equal(started - before, 2);
	await allEnded();
	// The Host kept the folds: a refresh needs neither readers nor logs.
	assert.deepEqual(await host.local(), expected);
	assert.deepEqual(await space.reads(), { host: [], reader: [] });
	assert.equal(started - before, 2);
	await host.stop();
});

for (const [what, extra, options = {}] of [
	["fails only in a reader", { reader: "fail" }],
	["has another header in a reader", { reader: "header" }],
	["has another delegation depth in a reader", { reader: "depth" }],
	["contains an event of a projected type", { events: [header(), usage(300, 12), { type: "plugin/edit", time: NOW, data: {} }] }, { projections: [{ type: "plugin/edit" }] }]
]) test(`the Host reads a log that ${what}`, async (t) => {
	const space = await seeded(t);
	await space.put("c", [header(), usage(300, 12)], extra);
	const expected = await plain(space, options);
	const host = await startHost(space, options);
	assert.deepEqual(await host.local(), expected);
	const reads = await space.reads();
	assert.deepEqual(reads.host, ["c"]);
	assert.deepEqual(reads.reader, ALL);
	await host.stop();
});

test("a corrupt log keeps Local unavailable", async (t) => {
	const space = await seeded(t);
	await space.put("c", [], { corrupt: true });
	const host = await startHost(space);
	assert.equal((await host.local()).status, "unavailable");
	assert.deepEqual((await space.reads()).host, ["c"], "the Host made that decision itself");
	await host.stop();
});

test("a log outside the common root or in an old format is read by the Host", async (t) => {
	const space = await seeded(t);
	const expected = await plain(space);
	const host = await startHost(space);
	const { sessionPersistence } = host.services;
	sessionPersistence.onRows = (rows) => rows.map((row) => row.header.id === "b" ? { ...row, formatStatus: "migration-required" }
		: row.header.id === "d" ? { ...row, location: { kind: "sqlite", path: row.location.path } }
			: row.header.id === "f" ? { ...row, location: { kind: "jsonl", path: path.join(space.base, "elsewhere", "f", "session.v4.jsonl.zstd") } } : row);
	assert.deepEqual(await host.local(), expected);
	assert.deepEqual(await space.reads(), { host: ["b", "d", "f"], reader: ["a", "c", "e", "old"] });
	await host.stop();
});

test("a log listed under another file name is read by the Host", async (t) => {
	const space = await seeded(t);
	const expected = await plain(space);
	const host = await startHost(space);
	const { sessionPersistence } = host.services;
	const at = (row, file) => ({ ...row, location: { kind: "jsonl", path: file } });
	sessionPersistence.onRows = (rows) => rows.map((row) => row.header.id === "b" ? at(row, row.location.path.replace(/\.zstd$/, ""))
		: row.header.id === "e" ? at(row, path.join(space.root, "other", "e", "session.v4.jsonl.zstd")) : row);
	assert.deepEqual(await host.local(), expected);
	const { host: byHost, reader } = await space.reads();
	assert.deepEqual(byHost, ["b", "e"]);
	assert.equal(reader.includes("b"), false, "the other encoding is never sent to a reader");
	await host.stop();
});

const releaseOf = (space, version) => space.packages.map((entry) => entry.name === NAMES.cordis ? entry : { ...entry, version });

for (const version of ["0.3.0-rc.4", "0.3.0-rc.5", "0.4.0"]) test(`readers start on DSH ${version}`, async (t) => {
	const space = await seeded(t);
	const expected = await plain(space);
	const host = await startHost(space, { packages: releaseOf(space, version) });
	assert.deepEqual(await host.local(), expected);
	assert.deepEqual(await space.reads(), { host: [], reader: ALL });
	await host.stop();
});

test("unsupported Hosts, small corpora and changed plugin code use no readers", async (t) => {
	const space = await seeded(t);
	const expected = await plain(space);
	const code = captureLoadedCode(entry);
	const swap = (key, change) => space.packages.map((entry) => entry.name === NAMES[key] ? { ...entry, ...change } : entry);
	const foreign = (name) => ({ [name]: real }) => ({ [name]: new Proxy({}, { get: (_target, key) => typeof real[key] === "function" ? real[key].bind(real) : real[key] }) });
	for (const [what, options] of Object.entries({
		...Object.fromEntries(["store", "data", "persistence"].map((key) => [`${key} before the minimum version`, { packages: swap(key, { version: "0.3.0-rc.3" }) }])),
		...Object.fromEntries(["store", "data", "persistence"].map((key) => [`${key} without a version`, { packages: swap(key, { version: undefined }) }])),
		"a profile's own copy": { packages: swap("data", { scope: "profile" }) },
		"a missing package": { packages: space.packages.slice(1) },
		"no package table": { packages: null },
		"another persistence provider": { services: foreign("sessionPersistence") },
		"another session store": { services: ({ sessions }) => ({ sessions: { messageProjections: [], get: (id) => sessions.get(id), list: () => sessions.list() } }) },
		"another data service": { services: foreign("sessionData") },
		"a subclass of a DSH service": { services: ({ sessionData }) => { Object.setPrototypeOf(sessionData, class extends sessionData.constructor {}.prototype); } },
		"a replaced service method": { services: ({ sessionData }) => { sessionData.open = sessionData.open.bind(sessionData); } },
		"DSH outside an application archive": { limits: { capture: captureArchive } },
		"an unreadable archive": { limits: { capture: async () => { throw new Error("gone"); } } },
		"a small corpus": { limits: { minBytes: 1e9 } },
		"unknown running code": { code: null },
		"unreadable running code": { code: { ...code, digest: async () => null } }
	})) {
		const before = started;
		const host = await startHost(space, options);
		assert.deepEqual(await host.local(), expected, what);
		assert.equal(started, before, what);
		assert.deepEqual((await space.reads()).host, ALL, what);
		await host.stop();
	}
	// Readers load plugin files later than the Host did.
	const host = await startHost(space, { code: { ...code, unchanged: () => false } });
	assert.deepEqual(await host.local(), expected);
	assert.deepEqual(await space.reads(), { host: ALL, reader: [] }, "a reader with other plugin files gets no work");
	await host.stop();
});

test("the code check notices a plugin file replaced after loading", async (t) => {
	const base = await fs.mkdtemp(path.join(os.tmpdir(), "dus-parallel-code-"));
	t.after(() => fs.rm(base, { recursive: true, force: true }));
	const file = path.join(base, "index.js");
	await fs.writeFile(file, "1");
	const code = captureLoadedCode(pathToFileURL(file).href, Infinity, new Map());
	assert.equal(code.unchanged(), true);
	await fs.writeFile(file, "22");
	assert.equal(code.unchanged(), false);
	await fs.writeFile(path.join(base, "other.js"), "");
	assert.equal(code.unchanged(), false);
	await fs.rm(file);
	assert.equal(code.unchanged(), false);
});

test("a reader that dies returns its work to the Host", async (t) => {
	const space = await seeded(t);
	// Each reader gets one of the two largest logs. One ends and the other never answers.
	await space.put("c", [header(), usage(300, 12)], { reader: "exit", padding: "x".repeat(9000) });
	await space.put("a", [header(), usage(100, 10)], { reader: "hang", padding: "x".repeat(8000) });
	const expected = await plain(space);
	// Without any time limit, only the end of the first reader can return this work.
	const host = await startHost(space, { limits: { stallMs: 1e6, inFlight: 1 } });
	assert.deepEqual(await host.local(), expected);
	assert.ok((await space.reads()).host.includes("c"));
	await host.stop();
});

test("readers that stop answering are abandoned and the Host finishes", async (t) => {
	const space = await seeded(t);
	for (const id of ["a", "b", "c", "d"]) await space.put(id, [header(), usage(300, 12)], { reader: "hang" });
	const expected = await plain(space);
	const host = await startHost(space, { limits: { stallMs: 400 } });
	assert.deepEqual(await host.local(), expected);
	assert.deepEqual((await space.reads()).host.filter((id) => "abcd".includes(id)), ["a", "b", "c", "d"]);
	await allEnded();
	await host.stop();
});

test("the Host reads for itself while its readers make no progress", async (t) => {
	const space = await seeded(t);
	for (const id of ALL) await space.put(id, [header(), usage(300, 12)], { reader: "hang" });
	const expected = await plain(space);
	// Nothing but the time for one log can end this wait.
	const host = await startHost(space, { limits: { stallMs: 1e6, logMs: 200 } });
	assert.deepEqual(await host.local(), expected);
	assert.deepEqual((await space.reads()).host, ALL);
	await allEnded();
	await host.stop();
});

test("the Host joins a pass that takes long and shares its logs with the readers", async (t) => {
	const space = await seeded(t);
	const ids = Array.from({ length: 40 }, (_value, index) => `s${index}`);
	for (const id of ids) await space.put(id, [header(), usage(300, 12)]);
	const expected = await plain(space);
	// The Host is held back until a reader is there, however long that takes to start.
	for (const id of ids) await space.put(id, [header(), usage(300, 12)], { reader: "slow", hostMs: 150, hostAfter: "reader " });
	const host = await startHost(space, { limits: { passMs: 400 } });
	assert.deepEqual(await host.local(), expected);
	const { host: byHost, reader } = await space.reads();
	assert.ok(byHost.length > 0 && reader.length > 0);
	assert.deepEqual([...new Set([...byHost, ...reader])].sort(), [...ALL, ...ids].sort());
	// Twice are only the logs that readers held when the Host joined, and where both meet.
	assert.ok(byHost.length + reader.length <= ids.length + ALL.length + 8, `${byHost.length} + ${reader.length}`);
	await host.stop();
});

test("a reader may still answer before the Host has read the same log", async (t) => {
	const space = await seeded(t);
	// Each reader gets one of the two largest logs. Once one has "c", the other ends,
	// so the Host joins. Its read of "c" never returns, and only then the reader answers.
	const large = { padding: "x".repeat(9000) }, second = { padding: "x".repeat(8000) };
	await space.put("c", [header(), usage(300, 12)], large);
	await space.put("a", [header(), usage(100, 10)], second);
	const expected = await plain(space);
	await space.put("c", [header(), usage(300, 12)], { ...large, readerAfter: "host c\n", host: "hang" });
	await space.put("a", [header(), usage(100, 10)], { ...second, readerAfter: "reader c\n", reader: "exit" });
	const host = await startHost(space, { limits: { stallMs: 1e6, inFlight: 1 } });
	assert.deepEqual(await host.local(), expected);
	const reads = await space.reads();
	assert.ok(reads.host.includes("c") && reads.reader.includes("c"));
	await host.stop();
});

test("Host reads that a reader made needless do not block or fail the others", async (t) => {
	const space = await seeded(t);
	const expected = await plain(space);
	// The readers hold "a" to "d" and answer them while the Host reads them too.
	for (const [index, id] of ["a", "b", "c", "d"].entries()) await space.put(id, [header(), usage(100 * (index + 1), 10 + index)],
		{ padding: "x".repeat(9000), readerMs: index < 2 ? 1500 : 2300, hostMs: 1800 });
	const host = await startHost(space, { limits: { logMs: 900 } });
	// Only the Host can read this one, and its turn comes last.
	host.services.sessionPersistence.onRows = (rows) => rows.map((row) => row.header.id === "e" ? { ...row, formatStatus: "migration-required" } : row);
	assert.deepEqual(await host.local(), expected);
	await host.stop();
});

test("a needless Host read that never ends does not block later calculations", async (t) => {
	const space = await seeded(t);
	const third = { padding: "x".repeat(7000) };
	const large = (id) => ({ createdAt: NOW - 60_000, padding: "x".repeat(id === "a" ? 9000 : 8000) });
	for (const [id, input] of [["a", 100], ["c", 300]]) await space.put(id, [header(), usage(input, 10)], large(id));
	await space.put("e", [header(), usage(500, 14)], third);
	const expected = await plain(space);
	// Once two readers have "a" and "c", the third ends. The Host joins, opens both
	// and never returns from them. Only then the readers answer.
	for (const [id, input] of [["a", 100], ["c", 300]]) await space.put(id, [header(), usage(input, 10)], { ...large(id), readerAfter: `host ${id}\n`, host: "hang" });
	await space.put("e", [header(), usage(500, 14)], { ...third, reader: "exit", readerAfter: ["reader a\n", "reader c\n"] });
	const host = await startHost(space, { workers: 3, limits: { inFlight: 1 },
		services: () => ({ subagents: { listDescendants: async () => [{ kind: "child", id: "b", mode: "one-shot" }] } }) });
	assert.deepEqual(await host.local(), expected);
	const { host: byHost } = await space.reads();
	assert.ok(byHost.includes("a") && byHost.includes("c"));
	for (const id of ALL) await space.put(id, [header(), usage(300, 12)]);
	assert.equal((await host.request(["tree"], { sessionId: "d" })).tree.status, "ready");
	assert.equal((await host.local()).status, "ready");
	await host.stop();
});

test("answered logs leave the Host's queue to the logs that only it can read", async (t) => {
	const space = await seeded(t);
	const ids = Array.from({ length: 230 }, (_value, index) => `s${index}`), first = ["x", "y"];
	for (const id of ids) await space.put(id, [header(), usage(300, 12)]);
	await space.put("old", [header(), usage(700, 7)], { createdAt: NOW - DAY });
	for (const id of first) await space.put(id, [header(), usage(300, 12)], { createdAt: NOW + 1000, padding: "x".repeat(9000) });
	const expected = await plain(space);
	// The first two Host reads do not notice that they are needless, and go on until the
	// readers have had all other logs. "old" is the last log and only the Host can read it.
	for (const id of first) await space.put(id, [header(), usage(300, 12)], { createdAt: NOW + 1000, padding: "x".repeat(9000), readerAfter: `host ${id}\n`, hostAfter: ids.map((other) => `reader ${other}\n`) });
	const host = await startHost(space, { limits: { logMs: 500 } });
	host.services.sessionPersistence.onRows = (rows) => rows.map((row) => row.header.id === "old" ? { ...row, formatStatus: "migration-required" } : row);
	assert.deepEqual(await host.local(), expected);
	await host.stop();
});

test("cancelling one calculation leaves the Host reads of another one alone", async (t) => {
	const space = await seeded(t);
	const expected = await plain(space);
	// All readers end at once, and the Host's reads wait for the word. The Session
	// that the first request also asks for is "old", which does not wait.
	for (const [index, id] of ALL.slice(0, 6).entries()) await space.put(id, [header(), usage(100 * (index + 1), 10 + index)], { reader: "exit", hostAfter: "go" });
	const host = await startHost(space);
	const controller = new AbortController(), before = started;
	const first = host.request(["session", "local"], { signal: controller.signal, sessionId: "old" });
	const until = async (done) => { while (!await done()) await new Promise((resolve) => setTimeout(resolve, 10)); };
	await until(() => started === before + 2);
	await allEnded();
	const second = host.local({ force: false });
	await until(() => started === before + 4);
	await allEnded();
	controller.abort();
	await first.catch(() => {});
	await fs.appendFile(path.join(space.base, "reads.txt"), "go\n");
	assert.deepEqual(await second, expected);
	await host.stop();
});

test("readers do not start on a log that the Host has read meanwhile", async (t) => {
	const space = await seeded(t);
	const expected = await plain(space);
	const last = { createdAt: NOW - 60 * DAY }, early = () => [header(NOW - 60 * DAY), usage(300, 12, NOW - 60 * DAY)];
	// Two readers hold "x" and "y". The third ends, so the Host joins and reads all the
	// others. Then the reader of "x" is free again, while "y" keeps the pass open.
	await space.put("x", early(), { ...last, padding: "x".repeat(9000), hostAfter: "go", readerAfter: ALL.map((id) => `host-closed ${id}\n`) });
	await space.put("y", early(), { ...last, padding: "x".repeat(8000), hostAfter: "go", readerAfter: "go" });
	await space.put("z", early(), { ...last, padding: "x".repeat(7000), reader: "exit", readerAfter: ["reader x\n", "reader y\n"] });
	const host = await startHost(space, { workers: 3, limits: { inFlight: 1 } });
	const pending = host.local();
	const marks = path.join(space.base, "reads.txt");
	while (!(await fs.readFile(marks, "utf8").catch(() => "")).includes("reader-closed x\n")) await new Promise((resolve) => setTimeout(resolve, 10));
	await new Promise((resolve) => setTimeout(resolve, 300)); // time for a needless read
	await fs.appendFile(marks, "go\n");
	assert.deepEqual(await pending, expected);
	assert.deepEqual((await space.reads()).reader, ["x", "y", "z"]);
	await host.stop();
});

test("once the Host reads too, readers go on from the other end and leave out what it took", async (t) => {
	const space = await seeded(t);
	const ids = ["s0", "s1", "s2", "s3", "s4", "s5", "s6", "s7"];
	for (const id of ALL) await space.put(id, [header(NOW - 30 * DAY), usage(300, 12, NOW - 30 * DAY)], { readerAfter: "go", padding: "x".repeat(9000) });
	for (const id of ids) await space.put(id, [header(), usage(300, 12)]);
	const host = await startHost(space, { workers: 0 });
	const { sessions, sessionData: data, sessionPersistence: persistence, pluginPackages: packages } = host.services;
	const reader = createParallelReader(2, captureLoadedCode(entry), { peakHours: [], currencies: [] }, undefined, { ...LIMITS, record: {}, inFlight: 1, passMs: 1 });
	reader.prepare(packages);
	const rows = (await persistence.list()).filter(({ header: { id } }) => ids.includes(id) || id === "a" || id === "b");
	// The order in which the Host hands logs out; readers finish them in any order.
	const order = [];
	onStart = (child) => setImmediate(() => {
		const { send } = child;
		child.send = (message, ...rest) => { if (message.id) order.push(message.id); return send.call(child, message, ...rest); };
	});
	t.after(() => { onStart = null; });
	const pass = await reader.begin({ sessions, data, persistence, packages }, rows, { date: "2026-12-03", timeZone: "Europe/Paris" });
	await pass.overdue;
	pass.take("s0");
	pass.take("s1");
	assert.deepEqual(await Promise.all(["s0", "s1"].map((id) => pass.read(id))), [null, null]);
	await fs.appendFile(path.join(space.base, "reads.txt"), "go\n");
	await Promise.all(ids.map((id) => pass.read(id)));
	assert.deepEqual(order.filter((id) => ids.includes(id)), rows.map(({ header: { id } }) => id).filter((id) => ids.slice(2).includes(id)).reverse());
	pass.end();
	await allEnded();
	await host.stop();
});

test("cancelling a request or stopping the plugin ends its readers", async (t) => {
	const space = await seeded(t);
	for (const id of ALL) await space.put(id, [header(), usage(300, 12)], { reader: "hang" });
	for (const how of ["cancel", "stop"]) {
		const host = await startHost(space);
		const controller = new AbortController();
		const pending = host.local({ signal: controller.signal });
		for (let wait = 0; (await fs.readFile(path.join(space.base, "reads.txt"), "utf8").catch(() => "")) === "" && wait < 500; wait += 1) await new Promise((resolve) => setTimeout(resolve, 10));
		assert.equal(processes.size, 2);
		if (how === "cancel") controller.abort(); else await host.stop();
		assert.equal((await pending).status, "unavailable");
		await allEnded();
		assert.deepEqual((await space.reads()).host, [], how);
		await host.stop();
	}
});

test("a failed calculation ends its readers", async (t) => {
	const space = await seeded(t);
	for (const id of ALL) await space.put(id, [header(), usage(300, 12)], { reader: "hang" });
	await space.put("c", [header(), usage(300, 12)], { corrupt: true, padding: "x".repeat(4096) });
	// The other logs of the first batch have to come from the Host, or the time limit
	// of the whole calculation would end the readers and not the corrupt log.
	const host = await startHost(space, { limits: { logMs: 200 } });
	const begun = performance.now();
	assert.equal((await host.local()).status, "unavailable");
	assert.ok(performance.now() - begun < 50_000, "ended by the corrupt log");
	await allEnded();
	await host.stop();
});

test("a stopped reader answers what is pending and starts nothing more", async (t) => {
	const space = await seeded(t);
	for (const id of ALL) await space.put(id, [header(), usage(300, 12)], { reader: "hang" });
	const host = await startHost(space, { workers: 0 });
	const { sessions, sessionData: data, sessionPersistence: persistence, pluginPackages: packages } = host.services;
	const captured = [];
	const reader = createParallelReader(2, captureLoadedCode(entry), { peakHours: [], currencies: [] }, undefined, { ...LIMITS, record: {}, stallMs: 1e6,
		async capture(packageDir) { captured.push(packageDir); return LIMITS.capture(); } });
	for (const missing of [undefined, {}, { resolution: { entries: [null] } }]) reader.prepare(missing);
	reader.prepare(packages);
	reader.prepare({ resolution: { entries: [{ name: NAMES.data, packageDir: "replaced later" }] } });
	assert.deepEqual(captured, [path.join(space.base, "node_modules", NAMES.data)], "only the first record counts");
	const begin = async () => reader.begin({ sessions, data, persistence, packages }, await persistence.list(), { date: "2026-12-03", timeZone: "Europe/Paris" });
	const pass = await begin();
	const pending = ALL.map((id) => pass.read(id));
	assert.equal(await begin(), null, "one pass at a time");
	assert.equal(pass.read("unknown"), null);
	reader.stop();
	assert.deepEqual(await Promise.all(pending), ALL.map(() => null));
	await allEnded();
	assert.equal(await begin(), null);
	await host.stop();
});

test("the old value of a log that changes or becomes live during the pass is not published", async (t) => {
	const space = await seeded(t);
	for (const id of ALL) await space.put(id, [header(), usage(300, 12)], { reader: "slow" });
	for (const change of [
		() => space.put("e", [header(), usage(999, 99)]),
		(host) => host.services.sessions.live.set("e", { header: { id: "e", createdAt: NOW, cwd: "project", isSeeded: false }, seq: 1 })
	]) {
		const host = await startHost(space);
		const pending = host.local();
		while (!processes.size) await new Promise((resolve) => setTimeout(resolve, 5));
		await change(host);
		const value = await pending;
		const { host: here, reader } = await space.reads();
		await host.stop();
		if (host.services.sessions.live.has("e")) {
			assert.equal(value.status, "unavailable", "this live Session cannot be read");
			continue;
		}
		assert.deepEqual(value, await plain(space));
		assert.equal(value.tokens.uncachedInput, 6 * 300 + 999);
		const again = [...here, ...reader].filter((id, index, all) => all.indexOf(id) !== index);
		assert.deepEqual(again.filter((id) => id !== "e"), [], "unchanged logs are not handed out again");
	}
});

test("a Tree read does not wait for the Local pass", async (t) => {
	const space = await seeded(t);
	for (const id of ALL) await space.put(id, [header(), usage(300, 12)], { reader: "hang" });
	const host = await startHost(space, { services: () => ({ subagents: { listDescendants: async () => [{ kind: "child", id: "b", mode: "one-shot" }] } }) });
	const controller = new AbortController();
	const local = host.local({ signal: controller.signal });
	while (!processes.size) await new Promise((resolve) => setTimeout(resolve, 5));
	const value = await host.request(["session", "tree"]);
	assert.equal(value.session.status, "ready");
	assert.equal(value.tree.status, "ready");
	assert.ok(processes.size > 0, "the Local pass is still running");
	controller.abort();
	await local;
	await host.stop();
});

test("the restart cache stores and reuses folds made by readers", async (t) => {
	const space = await seeded(t);
	const expected = await plain(space);
	const first = await startHost(space, { cache: true });
	assert.deepEqual(await first.local(), expected);
	await first.stop();
	assert.deepEqual(await space.reads(), { host: [], reader: ALL });
	const before = started;
	const second = await startHost(space, { cache: true });
	assert.deepEqual(await second.local(), expected);
	await second.stop();
	assert.deepEqual(await space.reads(), { host: [], reader: [] });
	assert.equal(started, before);
});

const OVERRIDE = { "deepseek-flash": Object.fromEntries(["cny", "usd"].map((currency) => [currency,
	Object.fromEntries(["peak", "valley"].map((band) => [band, { cacheHit: 100, cacheMiss: 1000, output: 2000 }]))])) };

test("readers use the configured prices of a built-in model", async (t) => {
	const space = await seeded(t);
	const listed = await plain(space);
	const expected = await plain(space, { overridePricing: OVERRIDE });
	assert.notDeepEqual(expected.today, listed.today);
	// Input 100 to 600 at 1000 and output 10 to 15 at 2000 per million.
	assert.ok(Math.abs(expected.today.CNY - (2100 * 1000 + 75 * 2000) / 1e6) < 1e-9, JSON.stringify(expected.today));
	const host = await startHost(space, { overridePricing: OVERRIDE, cache: true });
	assert.deepEqual(await host.local(), expected);
	assert.deepEqual(await space.reads(), { host: [], reader: ALL });
	const { session } = await host.request(["session"]);
	assert.ok(Math.abs(session.today.CNY - (100 * 1000 + 10 * 2000) / 1e6) < 1e-9, "the kept fold has the same prices");
	await host.stop();
	const restarted = await startHost(space, { overridePricing: OVERRIDE, cache: true, workers: 0 });
	assert.deepEqual(await restarted.local(), expected);
	assert.deepEqual(await space.reads(), { host: [], reader: [] }, "so has the restart cache");
	await restarted.stop();
});

test("readers do not count the inherited events of a fork", async (t) => {
	const space = await seeded(t);
	const events = [header(), usage(300, 12), usage(5000, 700, NOW, 2)];
	await space.put("c", events);
	const all = await plain(space);
	await space.put("c", events, { inherited: 2 });
	const expected = await plain(space);
	assert.notDeepEqual(expected.today, all.today);
	const host = await startHost(space);
	assert.deepEqual(await host.local(), expected);
	assert.deepEqual(await space.reads(), { host: [], reader: ALL });
	await host.stop();
});

test("a reader is believed only while all its files are the recorded ones", async (t) => {
	const space = await seeded(t);
	const directory = path.join(space.base, "node_modules", NAMES.data);
	await fs.writeFile(path.join(directory, "late.js"), "");
	const expected = await plain(space);
	const run = async (contains) => {
		const host = await startHost(space, { limits: { capture: async (packageDir) => {
			assert.equal(packageDir, directory);
			return { contains };
		} } });
		const value = await host.local();
		await host.stop();
		return { ...await space.reads(), value };
	};
	const reported = new Set();
	assert.deepEqual(await run((files) => { for (const file of files) reported.add(file); return true; }), { host: [], reader: ALL, value: expected });
	assert.deepEqual([...reported].sort(), Object.values(NAMES).map((name) => path.join(space.base, "node_modules", name, "index.js")).sort());
	assert.deepEqual(await run(() => false), { host: ALL, reader: [], value: expected });
	assert.deepEqual(await run(() => { throw new Error("gone"); }), { host: ALL, reader: [], value: expected });
	// Loaded only while one log is read.
	await space.put("c", [header(), usage(300, 12)], { reader: "late" });
	const late = await run((files) => !files.some((file) => file.endsWith("late.js")));
	assert.deepEqual(late.value, expected);
	assert.ok(late.host.includes("c"), "a file that was loaded later is checked too");
	await space.put("c", [header(), usage(300, 12)]);
	// The Host keeps running what it loaded; only this check prevents the total of the replaced file.
	await fs.writeFile(path.join(directory, "index.js"), SOURCES.data.replace("log.events.map", "log.events.slice(0, 1).map"));
	assert.deepEqual((await run(() => false)).value, expected);
	assert.notDeepEqual((await run(() => true)).value, expected);
});

test("a recorded archive is recognised by its identity and not only by its times", async (t) => {
	const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "dus-parallel-archive-")));
	t.after(() => fs.rm(base, { recursive: true, force: true }));
	const archive = path.join(base, "app.asar"), inside = path.join(archive, "node_modules", "package"), file = path.join(inside, "index.js");
	const old = new Date(NOW - DAY);
	const write = async (name, text) => { await fs.writeFile(name, text); await fs.utimes(name, old, old); };
	await write(archive, "one");
	const later = Date.now() + 1000;
	assert.equal(await captureArchive(path.join(base, "node_modules", "package"), later), false, "not in an archive");
	assert.equal(await captureArchive(inside, Date.now() - 60_000), null, "the change time is newer although the modification time is old");
	await fs.utimes(archive, new Date(later + DAY), new Date(later + DAY));
	assert.equal(await captureArchive(inside, later), null, "the modification time is newer");
	await fs.utimes(archive, old, old);
	const recorded = await captureArchive(inside, later);
	assert.equal(recorded.contains([file]), true);
	assert.equal(recorded.contains([]), true);
	assert.equal(recorded.contains([file, path.join(base, "index.js")]), false, "a file beside the archive");
	assert.equal(recorded.contains([path.join(base, "app.asar.other", "index.js")]), false);
	await fs.mkdir(path.join(base, "app.asar.unpacked", "node_modules", "package"), { recursive: true });
	assert.equal(recorded.contains([file]), true);
	await fs.writeFile(path.join(base, "app.asar.unpacked", "node_modules", "package", "index.js"), "");
	assert.equal(recorded.contains([file]), false, "this file is read from outside the archive");
	await fs.rm(path.join(base, "app.asar.unpacked"), { recursive: true });
	assert.equal(recorded.contains([file]), true);
	// Another file of the same size and modification time.
	await write(path.join(base, "other"), "two");
	await fs.rename(archive, path.join(base, "kept"));
	await fs.rename(path.join(base, "other"), archive);
	assert.equal(recorded.contains([]), false);
	await fs.rename(archive, path.join(base, "other"));
	await fs.rename(path.join(base, "kept"), archive);
	await fs.symlink(base, path.join(base, "link"), "junction");
	const linked = await captureArchive(path.join(base, "link", "app.asar", "node_modules", "package"), Infinity);
	assert.equal(linked.contains([file]), true, "a reader reports real paths");
	await fs.rm(archive);
	assert.throws(() => recorded.contains([]));
	await fs.mkdir(archive);
	assert.equal(await captureArchive(inside, Infinity), null, "a directory with that name");
});

test("a reader without enough memory ends alone", async (t) => {
	const space = await seeded(t);
	await space.put("c", [header(), usage(300, 12)], { reader: "memory" });
	const expected = await plain(space);
	const host = await startHost(space, { limits: { stallMs: 1e6, execArgv: ["--max-old-space-size=64"] } });
	const children = [];
	onStart = (child) => children.push(child);
	assert.deepEqual(await host.local(), expected);
	onStart = null;
	assert.equal(children.length, 2);
	for (const { spawnargs } of children) assert.ok(spawnargs.includes("--max-old-space-size=64"));
	assert.ok((await space.reads()).host.includes("c"));
	await host.stop();
});

test("one log that takes too long is given up although others are answered", async (t) => {
	const space = await seeded(t);
	await space.put("c", [header(), usage(300, 12)], { reader: "hang", padding: "x".repeat(4096) });
	for (let index = 0; index < 24; index += 1) await space.put(`s${index}`, [header(), usage(300, 12)], { reader: "slow" });
	const expected = await plain(space);
	// Three free places answer 24 logs in turn, each within the limit but all
	// of them together not. The reader of "c" ends before they are done.
	const host = await startHost(space, { limits: { stallMs: 600 } });
	assert.deepEqual(await host.local(), expected);
	const { host: byHost } = await space.reads();
	assert.ok(byHost.includes("c") && byHost.length > 4, byHost.join());
	await allEnded();
	await host.stop();
});

test("readers of a request cancelled while they start are ended", async (t) => {
	const space = await seeded(t);
	for (const id of ALL) await space.put(id, [header(), usage(300, 12)], { reader: "hang" });
	const host = await startHost(space, { limits: { stallMs: 1e6 } });
	const controller = new AbortController();
	const before = started;
	onStart = () => { onStart = null; controller.abort(); };
	assert.equal((await host.local({ signal: controller.signal })).status, "unavailable");
	assert.equal(started - before, 2);
	await allEnded();
	await host.stop();
});

test("readers use the configured peak hours and the requested time zone", async (t) => {
	const space = await seeded(t);
	await space.put("a", [header(NOW - DAY), usage(1e6, 0, Date.UTC(2026, 11, 3, 8))]); // 16:00 in Beijing, a peak hour
	await space.put("b", [header(NOW - DAY), usage(2e6, 0, Date.UTC(2026, 11, 2, 23, 30))]); // already the requested day in Paris only
	const expected = await plain(space);
	// Peak 2 and off-peak 1 per million, and "c" to "f" at off-peak prices.
	assert.ok(Math.abs(expected.today.CNY - (2 + 2 + (1800 + 54 * 4) / 1e6)) < 1e-9, JSON.stringify(expected.today));
	const host = await startHost(space);
	assert.deepEqual(await host.local(), expected);
	assert.deepEqual(await space.reads(), { host: [], reader: ALL });
	await host.stop();
});

test("a busy reader ends when its Host is gone", async (t) => {
	const space = await seeded(t);
	await space.put("c", [header(), usage(300, 12)], { reader: "busy" });
	const url = (key) => pathToFileURL(path.join(space.base, "node_modules", NAMES[key], "index.js")).href;
	const child = fork(fileURLToPath(new URL("../lib/session-worker.js", import.meta.url)), [], { execArgv: [], env: {}, serialization: "advanced" });
	t.after(() => child.kill("SIGKILL"));
	const ended = new Promise((resolve) => child.once("exit", (code, signal) => resolve({ code, signal })));
	child.on("message", ({ files, id, busy }) => {
		if (busy) child.disconnect();
		else if (files && id === undefined) child.send({ id: "c", path: space.file("c") });
	});
	child.send({ modules: { cordis: url("cordis"), store: url("store"), data: url("data"), persistence: url("persistence") }, root: space.root, compression: "zstd",
		projectedTypes: [], date: "2026-12-03", timeZone: "UTC", peakHours: [], currencies: [], overridePricing: {} });
	assert.deepEqual(await Promise.race([ended, new Promise((resolve) => setTimeout(resolve, 10_000, "still running").unref())]), { code: 0, signal: null });
});

test("readers use every other pricing setting too", async (t) => {
	const space = await seeded(t);
	for (const id of ["c", "d"]) {
		const own = usage(1e6, 1e6);
		own.data.message.source.model = "my-model";
		await space.put(id, [header(NOW, "my-model"), own]);
	}
	const flat = { cacheHit: 1, cacheMiss: 3, output: 5 };
	const custom = { "my-model": { cny: { peak: flat, valley: flat } } };
	for (const options of [{ usd: false, overridePricing: custom }, { overridePricing: custom }, { usd: false }]) {
		const expected = await plain(space, options);
		const priced = options.usd === false && !!options.overridePricing;
		assert.equal(expected.pricingKnown, priced);
		if (priced) assert.ok(expected.today.CNY > 16, JSON.stringify(expected.today));
		const host = await startHost(space, options);
		assert.deepEqual(await host.local(), expected);
		assert.deepEqual(await space.reads(), { host: [], reader: ALL });
		await host.stop();
	}
});

test("readers have no output of their own and the documented limits", async (t) => {
	const space = await seeded(t);
	const children = [];
	onStart = (child) => children.push(child);
	const host = await startHost(space);
	await host.local();
	onStart = null;
	assert.equal(children.length, 2);
	for (const child of children) assert.deepEqual([child.stdin, child.stdout, child.stderr], [null, null, null]);
	await host.stop();
	const source = await fs.readFile(new URL("../lib/parallel-read.js", import.meta.url), "utf8");
	assert.match(source, /stdio: \["ignore", "ignore", "ignore", "ipc"\]/);
	assert.match(source, /const LIMITS = \{ minBytes: 64 \* 1024 \* 1024, stallMs: 15_000, logMs: 2_000, passMs: 10_000, inFlight: 2,\s+execArgv: \["--max-semi-space-size=4", "--max-old-space-size=512"\] \};/);
});

test("a malformed message only costs the reader its work", async (t) => {
	const space = await seeded(t);
	const expected = await plain(space);
	for (const message of [null, 5, {}, { files: null }]) {
		const host = await startHost(space);
		onStart = (child) => { onStart = null; setImmediate(() => child.emit("message", message)); };
		assert.deepEqual(await host.local(), expected);
		await host.stop();
	}
	await space.reads();
});

test("the running DSH code is recorded once in a process", async (t) => {
	const space = await seeded(t);
	const expected = await plain(space);
	let captures = 0;
	const limits = { capture: async () => { const own = captures += 1; return { contains: () => own === 1 }; } };
	const run = async (record, workers, module) => {
		const host = await startHost(space, { record, workers, limits, module });
		assert.deepEqual(await host.local(), expected);
		await host.stop();
		return space.reads();
	};
	// The plugin is applied again: the first record still decides.
	const record = {};
	for (const workers of [2, 3]) assert.deepEqual(await run(record, workers), { host: [], reader: ALL });
	assert.deepEqual(await run(record, 0), { host: ALL, reader: [] });
	assert.deepEqual(await run(record, 2), { host: [], reader: ALL }, "switching readers off keeps the record");
	assert.equal(captures, 1);
	// Enabled only later: nothing shows which code the process started with.
	const late = {};
	assert.deepEqual(await run(late, 0), { host: ALL, reader: [] });
	assert.deepEqual(await run(late, 2), { host: ALL, reader: [] });
	assert.equal(captures, 1);
});

test("every copy of the module shares the record of its process", async (t) => {
	const space = await seeded(t);
	const expected = await plain(space);
	const shared = globalThis[Symbol.for("dsh-usage-scope.running-archive")];
	const before = shared.archive;
	t.after(() => { shared.archive = before; });
	const copy = await import("../lib/parallel-read.js?second-copy");
	assert.notEqual(copy.createParallelReader, createParallelReader);
	let captures = 0;
	const limits = { capture: async () => { const own = captures += 1; return { contains: () => own === 1 }; } };
	const run = async (workers, module) => {
		const host = await startHost(space, { record: undefined, workers, limits, module });
		assert.deepEqual(await host.local(), expected);
		await host.stop();
		return space.reads();
	};
	shared.archive = undefined;
	for (const module of [undefined, undefined, copy]) assert.deepEqual(await run(2, module), { host: [], reader: ALL });
	assert.equal(captures, 1, "a second application or copy takes no new record");
	shared.archive = undefined;
	assert.deepEqual(await run(0), { host: ALL, reader: [] });
	assert.deepEqual(await run(2, copy), { host: ALL, reader: [] }, "a second copy knows that nothing was recorded in time");
	assert.equal(captures, 1);
});
