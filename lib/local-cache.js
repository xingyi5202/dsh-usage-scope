/**
 * dsh-usage-scope — experimental restart cache for Local Today.
 *
 * Disabled by default. When an operator names one Session root and one cache
 * directory, this module keeps a small derived daily summary for each stored
 * Session, addressed by the content of the log that DSH read to produce it.
 *
 * A DSH revision only identifies a log inside one persistence instance, so no
 * revision is ever compared across processes. In every process, the listing row
 * supplied by DSH must first prove which physical file it describes: its
 * revision has to equal the identity of the open file handle being hashed,
 * before and after the bytes are read. A provider whose revision is not that
 * file identity simply never qualifies. The digest of those bytes is then the
 * only link to a summary written by an earlier process.
 *
 * The bytes are hashed, never decoded. DSH still decides membership and
 * interprets every log that has no matching summary, and the caller still
 * checks all contributing revisions before it publishes. Every doubt or
 * failure here means "no summary", which is the ordinary DSH read.
 *
 * A row is saved only if its file still has the listed identity once the bytes
 * are hashed. DSH read the log between those two observations, so the row holds
 * by itself and does not depend on whether the whole Local total was published.
 */
import { createHash, randomBytes, webcrypto } from "node:crypto";
import { readdirSync, statSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SCHEMA = 1;
const LEAF_BYTES = 256 * 1024;
const LOOKUP_CONCURRENCY = 4;
// Saving runs after publication. Leave most of the I/O pool to foreground reads.
const SAVE_CONCURRENCY = 2;
const MAX_STORE_BYTES = 4 * 1024 * 1024;
const STALE_TEMP_MS = 10 * 60_000;
const HEX = /^[0-9a-f]{64}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const TOKEN_KEYS = ["uncachedInput", "cacheRead", "cacheWrite", "output", "reasoning"];
// Storage that does not answer must leave time for the ordinary DSH read.
const LIMITS = { openMs: 2_000, lookupMs: 15_000, sourceMs: 15_000, rows: 4096 };
const REQUIRED_PACKAGES = ["@deepseek-ai/dsh-session", "@deepseek-ai/dsh-session-data-persisted",
	"@deepseek-ai/dsh-session-persistence-jsonl"];

const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const samePath = (a, b) => process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
const contains = (root, target) => {
	const relative = path.relative(root, target);
	return relative === "" || (relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative));
};
const fileRevision = (stat) => [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
const FILE_REVISION = /^\d+(:\d+){4}$/;

/**
 * Run `work` with a signal, and stop waiting when the time is up or a parent
 * aborts. The result is then undefined. Time is counted in slices, so a busy
 * event loop uses up one slice and not the whole allowance.
 */
async function within(ms, parents, work) {
	const slices = 8;
	const controller = new AbortController();
	const abort = () => controller.abort();
	const ended = new Promise((resolve) => controller.signal.addEventListener("abort", () => resolve(), { once: true }));
	let left = slices, timer;
	const tick = () => {
		if (left-- > 0) timer = setTimeout(tick, ms / slices);
		else abort();
	};
	tick();
	for (const parent of parents) {
		if (parent.aborted) abort();
		else parent.addEventListener("abort", abort, { once: true });
	}
	try { return await Promise.race([work(controller.signal), ended]); }
	finally {
		clearTimeout(timer);
		for (const parent of parents) parent.removeEventListener("abort", abort);
	}
}

// Shared by every copy of this module in the process, because a module
// replacement can create a second one. Directory -> first identities seen.
const PROCESS_CODE = globalThis[Symbol.for("dsh-usage-scope.loaded-code")] ??= new Map();

/**
 * Identify the DUS code that is being evaluated. The entry module calls this
 * at its top level, so every module replacement that reaches it takes a new
 * identity; this module may itself outlive such a replacement.
 *
 * Another DUS module may stay loaded when this entry is replaced. So once any
 * file differs from the first capture in this process, the running mixture is
 * unknown and the cache stays off until the next start.
 *
 * The digest describes the files only if they are still the captured ones. The
 * loader reads them shortly before the first capture. To cover a replacement in
 * between, no file may have changed since the process started either. A Windows
 * file copy or rename keeps the change time, so that check cannot see every
 * replacement made in that moment.
 */
export function captureLoadedCode(moduleUrl, startedAt = performance.timeOrigin, processCode = PROCESS_CODE) {
	let files, directory;
	const identify = () => JSON.stringify(readdirSync(directory, { recursive: true }).filter((name) => name.endsWith(".js")).sort()
		.map((name) => [name, fileRevision(statSync(path.join(directory, name), { bigint: true }))]));
	try {
		directory = fileURLToPath(new URL(".", moduleUrl));
		files = readdirSync(directory, { recursive: true }).filter((name) => name.endsWith(".js")).sort()
			.map((name) => ({ name, file: path.join(directory, name), revision: fileRevision(statSync(path.join(directory, name), { bigint: true })) }));
		const identity = JSON.stringify(files.map(({ name, revision }) => [name, revision]));
		if (!processCode.has(directory)) processCode.set(directory, identity);
		else if (processCode.get(directory) !== identity) processCode.set(directory, null);
		if (processCode.get(directory) === null) return null;
	} catch {
		if (directory) processCode.set(directory, null);
		return null;
	}
	const read = async () => {
		const hash = createHash("sha256");
		for (const { name, file, revision } of files) {
			const handle = await fs.open(file, "r");
			try {
				const stat = await handle.stat({ bigint: true });
				if (fileRevision(stat) !== revision || Number(stat.ctimeNs) / 1e6 >= startedAt) return null;
				const bytes = await handle.readFile();
				if (fileRevision(await handle.stat({ bigint: true })) !== revision) return null;
				hash.update(`${name}\0${bytes.length}\0`).update(bytes);
			} finally { await handle.close(); }
		}
		return hash.digest("hex");
	};
	// Kept once known: it describes the running code, whatever is on disk later.
	let digest = null;
	return {
		digest: () => digest ??= read().catch(() => null),
		/** Whether the files on disk still are the captured ones. */
		unchanged() {
			try { return identify() === processCode.get(directory); } catch { return false; }
		}
	};
}

/** Whether a DSH package version is 0.3.0-rc.4 or later, the minimum for the experimental options. */
export function supportsOptions(version) {
	const [, major, minor, patch, prerelease] = /^(\d+)\.(\d+)\.(\d+)(?:-([^+]+))?(?:\+|$)/.exec(version) ?? [];
	if (major === undefined) return false;
	const difference = Number(major) || minor - 3 || Number(patch);
	return difference > 0 || difference === 0 && (prerelease === undefined || /^rc\.(\d+)$/.exec(prerelease)?.[1] >= 4);
}

/** Packages, projections and settings that can change a fold of the same bytes. */
async function contextDigest(services, pricing, loadedCode) {
	const entries = services.packages?.resolution?.entries;
	const projections = services.sessions?.messageProjections;
	if (!Array.isArray(entries) || !Array.isArray(projections)) return null;
	const packages = entries.map((entry) => [entry.name, entry.version ?? null, entry.scope]);
	if (!REQUIRED_PACKAGES.every((name) => packages.some(([candidate, version]) => candidate === name && supportsOptions(version)))) return null;
	const code = await loadedCode.digest();
	if (!code) return null;
	const { node, icu, tz } = process.versions;
	return sha256(JSON.stringify([SCHEMA, code, node, icu, tz, packages.map((entry) => JSON.stringify(entry)).sort(),
		projections.map((projection) => String(projection.type)).sort(), pricing],
	// JSON would write NaN and Infinity as null, and drop undefined.
	(_key, value) => typeof value === "number" && !Number.isFinite(value) || value === undefined ? `<${String(value)}>` : value));
}

/**
 * Digest one file while proving that it is the exact revision DSH listed.
 * Leaves are hashed on the crypto pool so that Session and Tree keep the event
 * loop. Returns null for anything other than that one stable regular file.
 */
async function digestSource(source, buffer, signal) {
	const real = await fs.realpath(source.path);
	if (!samePath(real, path.normalize(source.path)) || !contains(source.root, real)) return null;
	const handle = await fs.open(real, "r");
	try {
		const before = await handle.stat({ bigint: true });
		if (!before.isFile() || before.nlink !== 1n || fileRevision(before) !== source.revision) return null;
		const hash = createHash("sha256").update(`${LEAF_BYTES}:${before.size}:`);
		const size = Number(before.size);
		let position = 0;
		while (position < size) {
			// Fill each leaf completely: its extent must not depend on how the
			// platform splits reads.
			const length = Math.min(LEAF_BYTES, size - position);
			for (let filled = 0; filled < length;) {
				const { bytesRead } = await handle.read(buffer, filled, length - filled, position + filled);
				if (signal?.aborted || bytesRead === 0) return null;
				filled += bytesRead;
			}
			hash.update(new Uint8Array(await webcrypto.subtle.digest("SHA-256", buffer.subarray(0, length))));
			position += length;
		}
		if (signal?.aborted || fileRevision(await handle.stat({ bigint: true })) !== source.revision) return null;
		return hash.digest("hex");
	} finally {
		await handle.close();
	}
}

async function eachLimited(items, limit, work) {
	let next = 0;
	const outcomes = await Promise.allSettled(Array.from({ length: Math.min(limit, items.length) }, async () => {
		const buffer = Buffer.allocUnsafeSlow(LEAF_BYTES);
		while (next < items.length) await work(items[next++], buffer);
	}));
	const failed = outcomes.find((outcome) => outcome.status === "rejected");
	if (failed) throw failed.reason;
}

const finite = (value) => typeof value === "number" && Number.isFinite(value) && value >= 0;
const time = (value) => value === null || (typeof value === "number" && Number.isFinite(value));

/** The Local contribution only: no identifiers, model, provider, sample or lifetime total. */
function summaryOf(aggregate) {
	const { earliest, latest } = aggregate.continuation;
	const summary = [
		aggregate.today.CNY, aggregate.today.USD, ...TOKEN_KEYS.map((key) => aggregate.todayTokens[key]),
		aggregate.todayReasoningReported, aggregate.todayPricingKnown, aggregate.todayUsageKnown, aggregate.hasUsageToday,
		Number.isFinite(earliest) ? earliest : null, Number.isFinite(latest) ? latest : null
	];
	return validSummary(summary) ? summary : null;
}

function validSummary(value) {
	return Array.isArray(value) && value.length === 13
		&& finite(value[0]) && finite(value[1])
		&& value.slice(2, 7).every((tokens) => Number.isSafeInteger(tokens) && tokens >= 0)
		&& (value[7] === null || typeof value[7] === "boolean")
		&& value.slice(8, 11).every((flag) => typeof flag === "boolean")
		&& time(value[11]) && time(value[12]) && (value[11] === null) === (value[12] === null)
		&& (value[11] === null || value[11] <= value[12]);
}

function aggregateOf(value) {
	return {
		today: { CNY: value[0], USD: value[1] },
		todayTokens: Object.fromEntries(TOKEN_KEYS.map((key, index) => [key, value[index + 2]])),
		todayReasoningReported: value[7],
		todayPricingKnown: value[8],
		todayUsageKnown: value[9],
		hasUsageToday: value[10],
		continuation: { earliest: value[11] ?? Infinity, latest: value[12] ?? -Infinity }
	};
}

const validRow = (row) => Array.isArray(row) && row.length === 6 && HEX.test(row[0]) && HEX.test(row[1])
	&& Number.isSafeInteger(row[2]) && row[2] >= 0 && DAY.test(row[3])
	&& typeof row[4] === "string" && row[4].length > 0 && row[4].length <= 128 && validSummary(row[5]);

/**
 * @param config - `localCache` plugin settings.
 * @param pricing - the settings that affect a cost: currencies, peak hours and raw overrides.
 * @param outsideDay - DUS's rule for reusing a fold on a day that its log cannot touch.
 * @param loadedCode - the entry module's `captureLoadedCode` result.
 * @param notify - receives `on`, or what keeps the cache off or limits it:
 *   `restart`, `sourceRoot`, `cacheDir`, `overlap`, `profile`, `host`,
 *   `none` (no log can be cached), `slow` or `unsaved`.
 * @returns the cache, or null unless it is explicitly enabled with two absolute, existing directories.
 */
export function createLocalCache(config, pricing, outsideDay, loadedCode, notify = () => {}, limits = LIMITS) {
	if (config?.enabled !== true) return null;
	const off = (reason) => { notify(reason); return null; };
	if (!loadedCode) return off("restart");
	const { sourceRoot, cacheDir } = config;
	for (const [name, value] of Object.entries({ sourceRoot, cacheDir })) {
		if (typeof value !== "string" || !path.isAbsolute(value)) return off(name);
	}
	const stopped = new AbortController();
	// Rows are immutable apart from `proof`, the same-process revision whose
	// bytes were already matched to this row's digest.
	let state = null;
	// Revisions whose file could not be attested, so refreshes do not retry them.
	const refused = new Map();
	let queued = null;
	let saving = null;
	let stalled = null;
	// Cleared by the first lookup that runs out of time in this plugin instance.
	let lookups = true;
	const refuse = (source) => {
		if (refused.size >= limits.rows) refused.clear();
		refused.set(source.key, source.revision);
	};

	const usable = (row, date, timeZone, formatter) => {
		const value = aggregateOf(row.summary);
		return row.date === date && row.timeZone === timeZone ? value : outsideDay(value, date, formatter);
	};
	const proven = (row, source) => row.proof?.owner === source.owner && row.proof.revision === source.revision;

	const authorize = async () => {
		const resolved = async (name, value) => {
			const real = await fs.realpath(value).catch(() => null);
			if (real && samePath(real, path.resolve(value))) return real;
			return off(name);
		};
		const root = await resolved("sourceRoot", sourceRoot);
		// Never create it: a missing directory below a link could belong to DSH.
		const directory = root && await resolved("cacheDir", cacheDir);
		if (!directory) return null;
		if (contains(root, directory) || contains(directory, root)) return off("overlap");
		const name = `local-today-${sha256(process.platform === "win32" ? root.toLowerCase() : root).slice(0, 32)}`;
		return { root, directory, name, file: path.join(directory, name + ".json") };
	};

	const load = async (file, context) => {
		const rows = new Map();
		try {
			const handle = await fs.open(file, "r");
			let text;
			try {
				const stat = await handle.stat();
				if (!stat.isFile() || stat.size > MAX_STORE_BYTES) return rows;
				text = await handle.readFile("utf8");
			} finally { await handle.close(); }
			const split = text.indexOf("\n");
			const body = text.slice(split + 1);
			if (split !== 64 || sha256(body) !== text.slice(0, split)) return rows;
			const stored = JSON.parse(body);
			if (stored?.schema !== SCHEMA || stored.context !== context || !Array.isArray(stored.rows)
				|| stored.rows.length > limits.rows || !stored.rows.every(validRow)) return rows;
			for (const [key, digest, bytes, date, timeZone, summary] of stored.rows) {
				rows.set(key, { digest, bytes, date, timeZone, summary, proof: null });
			}
		} catch { rows.clear(); }
		return rows;
	};

	const write = async ({ directory, name, file }, context, rows) => {
		const body = JSON.stringify({ schema: SCHEMA, context, rows: [...rows].map(([key, row]) =>
			[key, row.digest, row.bytes, row.date, row.timeZone, row.summary]) });
		if (Buffer.byteLength(body) + 65 > MAX_STORE_BYTES) return false;
		for (const entry of await fs.readdir(directory)) {
			// A crash can only leave a private temporary file behind.
			if (!entry.startsWith(name + ".") || !entry.endsWith(".tmp")) continue;
			const leftover = path.join(directory, entry);
			const stat = await fs.stat(leftover).catch(() => null);
			if (stat && Date.now() - stat.mtimeMs > STALE_TEMP_MS) await fs.unlink(leftover).catch(() => {});
		}
		const temporary = path.join(directory, `${name}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`);
		try {
			const handle = await fs.open(temporary, "wx", 0o600);
			try {
				await handle.writeFile(`${sha256(body)}\n${body}`, "utf8");
				await handle.sync();
			} finally { await handle.close(); }
			// A stopped Host must not replace its successor's rows.
			if (stopped.signal.aborted) throw new Error("stopped");
			// Readers see one complete file or the previous one. Hosts sharing a
			// root may replace each other's rows: that costs a later miss only.
			await fs.rename(temporary, file);
			return true;
		} catch {
			await fs.unlink(temporary).catch(() => {});
			return false;
		}
	};

	const save = async () => {
		while (queued && !stopped.signal.aborted) {
			const job = queued;
			queued = null;
			if (state !== job.state) continue;
			const { rows } = state;
			const next = new Map();
			let changed = state.unsaved;
			for (const key of job.members) if (rows.has(key) && next.size < limits.rows) next.set(key, rows.get(key));
			if (next.size !== rows.size) changed = true;
			// A log that does not answer ends its worker, whose buffer may still be
			// in use. The other rows are saved; later calculations add the rest.
			await eachLimited([...job.items], SAVE_CONCURRENCY, async ([key, item], buffer) => {
				if (stopped.signal.aborted) return;
				const known = rows.get(key);
				// Rows above the limit cannot be kept, so do not hash their logs.
				if (!next.has(key) && next.size >= limits.rows) return;
				let digest = known && proven(known, item.source) ? known.digest : null;
				if (!digest) {
					try { digest = await within(limits.sourceMs, [stopped.signal], (signal) => digestSource(item.source, buffer, signal)); }
					catch { return; }
					if (stopped.signal.aborted) return;
					if (!digest) refuse(item.source);
					if (digest === undefined) throw new Error("source did not answer");
					if (!digest) return;
				}
				if (!next.has(key) && next.size >= limits.rows) return;
				const proof = { owner: item.source.owner, revision: item.source.revision };
				next.set(key, { digest, bytes: item.source.bytes, date: item.date, timeZone: item.timeZone, summary: item.summary, proof });
				changed = true;
			}).catch(() => {});
			if (stopped.signal.aborted || state !== job.state) continue;
			state.rows = next;
			if (changed) state.unsaved = !await write(state.location, state.context, next).catch(() => false);
			if (state?.unsaved) notify("unsaved");
		}
	};

	const startSaving = () => {
		saving ??= save().catch(() => {}).finally(() => {
			saving = null;
			// A calculation can commit between the last loop check and here.
			if (queued && !stopped.signal.aborted) startSaving();
		});
	};

	const open = async (services) => {
		try {
			const [location, context] = await Promise.all([authorize(), contextDigest(services, pricing, loadedCode)]);
			if (location && !context) off(await loadedCode.digest() ? "host" : "restart");
			if (!location || !context) return null;
			if (state?.context !== context || state.location.file !== location.file) {
				const rows = await load(location.file, context);
				if (stopped.signal.aborted) return null;
				if (state?.context !== context || state.location.file !== location.file) state = { context, location, rows, unsaved: false };
			}
			return pass(services, state);
		} catch { return null; }
	};

	/** Open the store for one Local calculation, or return null to use DSH alone. */
	const begin = async (services) => {
		if (typeof services.persistence?.identity !== "symbol") return off("host");
		if (stopped.signal.aborted || stalled) return null;
		const opening = open(services);
		const result = await within(limits.openMs, [stopped.signal], () => opening);
		if (result !== undefined) return result;
		notify("slow");
		// Until this attempt answers, later calculations do not wait for it again.
		stalled = opening.finally(() => { stalled = null; });
		return null;
	};

	const pass = (services, current) => {
		const owner = services.persistence.identity;
		const sources = new Map();
		const members = [];
		const items = new Map();
		let committed = false;
		const sourceOf = (id, record) => {
			if (record?.formatStatus !== "current" || record.location?.kind !== "jsonl" || typeof record.location.path !== "string"
				|| !path.isAbsolute(record.location.path) || typeof record.revision !== "string" || !Number.isSafeInteger(record.sizeBytes)) return null;
			const { root } = current.location;
			return { root, owner, path: record.location.path, revision: record.revision, bytes: record.sizeBytes,
				key: sha256(JSON.stringify([id, path.relative(root, record.location.path)])) };
		};
		return {
			/**
			 * Match the current listing against the store.
			 * @returns the Local contributions whose logs are byte-identical to a summarized log.
			 */
			async resolve(listing, date, timeZone, formatter, signal) {
				const found = new Map();
				const unproven = [];
				const logs = [...(listing.records?.values() ?? [])].map((record) => record?.location?.path).filter((file) => typeof file === "string");
				for (const [id, proof] of listing) {
					const source = proof?.kind === "stored" ? sourceOf(id, listing.records?.get(id)) : null;
					// A live Session leaves its last summary in place for the next restart.
					if (!source) {
						const stored = listing.records?.get(id);
						const kept = stored && sourceOf(id, stored);
						if (kept) members.push(kept.key);
						continue;
					}
					sources.set(id, source);
					members.push(source.key);
					const row = current.rows.get(source.key);
					if (!row) continue;
					const value = usable(row, date, timeZone, formatter);
					if (!value) continue;
					if (proven(row, source)) found.set(id, value);
					else if (lookups && row.bytes === source.bytes && refused.get(source.key) !== source.revision) unproven.push({ id, source, row, value });
				}
				if (logs.length && !logs.some((file) => contains(current.location.root, file))) off("profile");
				else if (![...sources.values()].some(({ key, revision }) => FILE_REVISION.test(revision) && refused.get(key) !== revision)) off("none");
				else notify(!lookups ? "slow" : current.unsaved ? "unsaved" : "on");
				if (!unproven.length) return found;
				const parents = signal ? [signal, stopped.signal] : [stopped.signal];
				const lookup = (ended) => eachLimited(unproven, LOOKUP_CONCURRENCY, async ({ id, source, row, value }, buffer) => {
					if (ended.aborted) return;
					let digest;
					try { digest = await digestSource(source, buffer, ended); }
					catch { return; }
					if (ended.aborted) return;
					if (!digest) { refuse(source); return; }
					if (digest === row.digest) {
						row.proof = { owner, revision: source.revision };
						found.set(id, value);
					} else if (current.rows.get(source.key) === row) current.rows.delete(source.key);
				}).then(() => true);
				// DSH reads whatever has not been matched in time. Later refreshes of
				// this instance then use its folds and the rows that saving has proved.
				if (!await within(limits.lookupMs, parents, lookup) && !parents.some((parent) => parent.aborted)) {
					lookups = false;
					notify("slow");
				}
				return found;
			},
			/**
			 * Remember a contribution that DSH just produced. The proof is the
			 * source that was actually read: a Session that became live after the
			 * listing must not lend its value to the stored log's digest.
			 */
			record(id, proof, aggregate, date, timeZone, formatter) {
				const source = sources.get(id);
				if (!source || proof?.kind !== "stored" || proof.owner !== source.owner || proof.version !== source.revision) return;
				if (refused.get(source.key) === source.revision) return;
				const row = current.rows.get(source.key);
				if (row && proven(row, source) && usable(row, date, timeZone, formatter)) return;
				const summary = summaryOf(aggregate);
				if (summary) items.set(source.key, { source, summary, date, timeZone });
			},
			/** Save recorded contributions in the background once the calculation has ended. */
			commit() {
				if (committed || stopped.signal.aborted || state !== current) return;
				committed = true;
				if (!items.size && !current.unsaved && members.length === current.rows.size
					&& members.every((key) => current.rows.has(key))) return;
				if (queued?.state === current) for (const [key, item] of queued.items) if (!items.has(key)) items.set(key, item);
				queued = { state: current, members, items };
				startSaving();
			}
		};
	};

	return {
		begin,
		/** This Host lacks the services that a calculation with the cache needs. */
		unsupported: () => { off("host"); },
		/** Resolves when no save is running. */
		idle: async () => { while (saving) await saving; },
		stop() {
			stopped.abort();
			queued = null;
			state = null;
		}
	};
}
