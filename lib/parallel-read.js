/**
 * dsh-usage-scope — experimental parallel reads for an uncached Local Today.
 *
 * Disabled by default. DSH decodes and validates a stored log on the thread
 * that opens it, so a large corpus is limited by one core. With `readWorkers`
 * set, a large calculation starts that many reader processes, each running the
 * Host's own DSH packages read-only over the same root, and ends them with it.
 *
 * They are processes and not threads because V8 may abort the whole process
 * when one of its threads runs out of memory. One small stored log can need
 * more memory than any limit, and that must never end the Host.
 *
 * A reader never decides anything. The Host keeps the listing, checks each
 * header, and publishes only if a fresh listing after all reads still equals
 * the one before them. That is the same proof as for its own reads. DSH
 * revisions are never compared between processes.
 *
 * `read()` resolves to null for every log a reader cannot or may not answer
 * for, which means the ordinary DSH read on the Host.
 */
import { fork } from "node:child_process";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { supportsOptions } from "./local-cache.js";

const PACKAGES = {
	cordis: "@deepseek-ai/cordis",
	store: "@deepseek-ai/dsh-session-store",
	data: "@deepseek-ai/dsh-session-data-persisted",
	persistence: "@deepseek-ai/dsh-session-persistence-jsonl"
};
const HEADER_FIELDS = ["id", "createdAt", "cwd", "parentSession", "isSeeded"];
const WORKER = fileURLToPath(new URL("./session-worker.js", import.meta.url));
// Starting readers costs some tenths of a second. Below `minBytes` of stored
// logs that does not pay. A reader that needs more than `stallMs` to
// start or for one log is given up, which leaves the Host time for that log.
// Long before that, after `logMs` for one log or `passMs` for all, the Host stops
// waiting and reads unanswered logs too, so that it is never idle for long.
// Two logs per reader let one be read from disk while the other is decoded.
// The heap limits only keep memory low: a log that needs more ends its reader.
const LIMITS = { minBytes: 64 * 1024 * 1024, stallMs: 15_000, logMs: 2_000, passMs: 10_000, inFlight: 2,
	execArgv: ["--max-semi-space-size=4", "--max-old-space-size=512"] };
/** The most readers one Host ever runs, whatever is configured. */
export const MAX_READERS = 16;
// What one reader may need, and what always stays free for everything else.
const READER_BYTES = 512 * 1024 * 1024;
const RESERVED_BYTES = 1024 * 1024 * 1024;
const hostCapacity = () => ({ processors: os.availableParallelism(), free: os.freemem() });

/** How many of the configured readers this computer can carry now. One processor is left to the Host. */
export function readersFor(count, { processors, free }) {
	return Math.max(0, Math.min(count, MAX_READERS, processors - 1, Math.floor((free - RESERVED_BYTES) / READER_BYTES)));
}

/**
 * The one record of the DSH code that this process runs. DSH may apply the
 * plugin again, for example after a configuration change, or evaluate a second
 * copy of this module. Neither may take a later state of the file for the
 * running one.
 */
const PROCESS_RECORD = globalThis[Symbol.for("dsh-usage-scope.running-archive")] ??= { archive: undefined };

/**
 * Whether a live service runs exactly this class. A subclass or a replaced
 * method may refuse or change what the class in the package file returns.
 */
function isExactly(service, { prototype }) {
	if (!service || Object.getPrototypeOf(service) !== prototype) return false;
	for (let level = prototype; level && level !== Object.prototype; level = Object.getPrototypeOf(level)) {
		if (Object.getOwnPropertyNames(level).some((name) => name !== "constructor" && Object.hasOwn(service, name))) return false;
	}
	return true;
}

/**
 * Entry files of the packages that this Host runs. Another provider, a
 * DSH before the minimum version or a profile's own copy does not qualify.
 */
async function hostModules(services) {
	const entries = services.packages?.resolution?.entries;
	if (!Array.isArray(entries)) return null;
	const modules = {};
	for (const [key, name] of Object.entries(PACKAGES)) {
		const entry = entries.find((candidate) => candidate?.name === name);
		if (entry?.scope !== "installation" || typeof entry.packageDir !== "string") return null;
		// cordis has its own version numbers and comes with DSH.
		if (key !== "cordis" && !supportsOptions(entry.version)) return null;
		modules[key] = pathToFileURL(createRequire(path.join(entry.packageDir, "package.json")).resolve(name)).href;
	}
	const [{ SessionStore }, { PersistedSessionDataService }, { JsonlSessionPersistence }] =
		await Promise.all([modules.store, modules.data, modules.persistence].map((url) => import(url)));
	return isExactly(services.sessions, SessionStore) && isExactly(services.data, PersistedSessionDataService)
		&& isExactly(services.persistence, JsonlSessionPersistence) ? modules : null;
}

/**
 * Record the application archive that this Host runs DSH from. One file then
 * identifies the code of DSH and all its dependencies. Electron invents file
 * times inside an archive, so the archive is examined through its unmodified
 * file system module.
 *
 * Copying a file or renaming a directory can keep old file times. They alone
 * do not show that a file was replaced, so its identity is compared as well.
 * @returns false when DSH does not run from an archive, and null when the
 *   archive is not older than the Host process.
 */
export async function captureArchive(packageDir, startedAt = performance.timeOrigin) {
	const { default: fs } = await import(process.versions.electron ? "original-fs" : "node:fs");
	const [found] = /^.*?\.asar(?=[\\/])/i.exec(packageDir) ?? [];
	if (!found) return false;
	const archive = fs.realpathSync(found);
	const examine = () => fs.statSync(archive, { bigint: true });
	const revision = ({ dev, ino, size, mtimeNs, ctimeNs, birthtimeNs }) => [dev, ino, size, mtimeNs, ctimeNs, birthtimeNs].join(":");
	const first = examine();
	if (!first.isFile() || Number(first.mtimeMs) >= startedAt || Number(first.ctimeMs) >= startedAt) return null;
	return {
		/** Whether all these files come from the recorded archive itself. */
		contains: (files) => revision(examine()) === revision(first) && files.every((file) => file.startsWith(archive + path.sep)
			&& !fs.existsSync(`${archive}.unpacked${file.slice(archive.length)}`))
	};
}

/** `<root>/<project>/<session>/<log>` of one current-format JSONL log. */
function sourceOf(record) {
	const file = record?.location?.path;
	if (record?.formatStatus !== "current" || record.location.kind !== "jsonl" || typeof file !== "string"
		|| !path.isAbsolute(file) || !Number.isSafeInteger(record.sizeBytes)) return null;
	const compression = file.endsWith(".jsonl.zstd") ? "zstd" : file.endsWith(".jsonl") ? "none" : null;
	return compression && { id: record.header.id, path: file, header: record.header, bytes: record.sizeBytes, compression,
		root: path.dirname(path.dirname(path.dirname(file))) };
}

const sameHeader = (a, b) => HEADER_FIELDS.every((field) => a?.[field] === b[field])
	&& (a.delegationDepth ?? 0) === (b.delegationDepth ?? 0);

/**
 * @param count - number of reader processes. Below 2 this module is disabled:
 *   a single reader only moves the work and adds its own start.
 * @param loadedCode - the entry module's `captureLoadedCode` result. Readers
 *   load DUS files from disk, so those must still be the files the Host runs.
 * @param pricing - `currencies`, `peakHours` and the configured
 *   `overridePricing`. A merged price table cannot be sent to another process:
 *   its record of overridden models would be lost.
 * @param notify - receives a state, the number of started readers and how many of
 *   them have answered. The states are `used` once one has answered, or why none
 *   did: `restart`, `host`, `capacity` or `failed`. `idle` withdraws an
 *   earlier `host`.
 * @returns the reader, or null when disabled.
 */
export function createParallelReader(count, loadedCode, pricing, notify = () => {},
	{ capture = captureArchive, record = PROCESS_RECORD, capacity = hostCapacity, ...limits } = LIMITS) {
	const refuse = (reason) => { notify(reason); return null; };
	if (!Number.isSafeInteger(count) || count < 2 || !loadedCode) {
		// Nothing was recorded in time, so enabling readers takes a new process.
		if (record.archive === undefined) record.archive = null;
		return count >= 2 ? refuse("restart") : null;
	}
	const passes = new Set();
	let stopped = false;
	let unsupported = false;

	/**
	 * Start reading `records` ahead of the caller, largest first. The caller
	 * has to end the pass, also when it was cancelled meanwhile.
	 * @returns the pass, or null when the Host should read everything itself.
	 */
	const begin = async (services, records, day, signal) => {
		if (unsupported) notify("idle");
		unsupported = false;
		const sources = records.map(sourceOf).filter(Boolean);
		const { root, compression } = sources[0] ?? {};
		const queue = sources.filter((source) => source.root === root && source.compression === compression).sort((a, b) => b.bytes - a.bytes);
		if (queue.length < 2 || queue.reduce((sum, { bytes }) => sum + bytes, 0) < limits.minBytes) return null;
		const projections = services.sessions?.messageProjections;
		const modules = Array.isArray(projections) ? await hostModules(services).catch(() => null) : null;
		if (!modules) return refuse("host");
		const source = await record.archive;
		if (source === false) return refuse("host");
		if (!source || !await loadedCode.digest()) return refuse("restart");
		const readerCount = Math.min(readersFor(count, capacity()), queue.length);
		let started = 0;
		if (readerCount < 2) return refuse("capacity");
		// One pass at a time, so that `count` limits all readers of this Host.
		if (passes.size || stopped || signal?.aborted) return null;

		const order = new Map(sources.map(({ id }, index) => [id, index]));
		const jobs = new Map(queue.map((source) => {
			const job = { source };
			job.promise = new Promise((resolve) => { job.resolve = resolve; });
			return [source.id, job];
		}));
		// Kept after an answer arrives, because the caller may ask for it later.
		const answers = new Map([...jobs].map(([id, { promise }]) => [id, promise]));
		const readers = new Set();
		const helped = new Set();
		let timer;
		const settle = (id, value) => {
			const job = jobs.get(id);
			if (!job) return;
			jobs.delete(id);
			job.resolve(value);
			if (!jobs.size) end();
		};
		const end = () => {
			if (!passes.delete(end)) return;
			clearInterval(timer);
			for (const { child } of readers) child.kill("SIGKILL");
			readers.clear();
			for (const job of jobs.values()) job.resolve(null);
			jobs.clear();
			if (!helped.size && !stopped && !signal?.aborted) notify("failed", started);
		};
		passes.add(end);
		let joined;
		const overdue = new Promise((resolve) => { joined = resolve; });
		const join = () => {
			// The Host reads in listing order. Readers go on from the other end,
			// so that both do not meet at the same logs.
			queue.sort((a, b) => order.get(b.id) - order.get(a.id));
			joined();
		};
		const begun = performance.now();
		timer = setInterval(() => {
			const now = performance.now();
			if (now - begun > limits.passMs) join();
			for (const reader of [...readers]) {
				const longest = now - Math.min(...reader.since.values());
				if (longest > limits.logMs) join();
				if (longest > limits.stallMs) reader.lost();
			}
		}, Math.max(10, Math.min(limits.stallMs, limits.logMs, limits.passMs) / 4));
		timer.unref?.();

		const start = () => {
			// No environment, arguments or inherited flags. The variable makes
			// an Electron executable run as Node and means nothing to Node.
			const child = fork(WORKER, [], { execArgv: limits.execArgv, env: { ELECTRON_RUN_AS_NODE: "1" },
				stdio: ["ignore", "ignore", "ignore", "ipc"], serialization: "advanced", windowsHide: true });
			// A process that could not be created has no id; its error comes later.
			if (child.pid) started += 1;
			// Start time of each unfinished step: the startup, then each log.
			const since = new Map([[null, performance.now()]]);
			const feed = () => {
				while (queue.length && since.size < limits.inFlight) {
					const { id, path: file } = queue.shift();
					if (!jobs.has(id)) continue;
					since.set(id, performance.now());
					child.send({ id, path: file });
				}
			};
			const lost = () => {
				if (!readers.delete(reader)) return;
				child.kill("SIGKILL");
				join();
				for (const id of since.keys()) settle(id, null);
				if (!readers.size) end();
			};
			const reader = { child, since, lost };
			readers.add(reader);
			child.on("message", (message) => {
				if (!readers.has(reader)) return;
				try {
					const { id = null, files, result } = message;
					// These files were loaded before this check, so an unchanged
					// archive had the same content when they were loaded.
					if (!source.contains(files) || id === null && !loadedCode.unchanged()) return lost();
					since.delete(id);
					const header = jobs.get(id)?.source.header;
					const usage = header && result && sameHeader(result.header, header) ? result.usage : null;
					if (usage && !helped.has(reader)) {
						helped.add(reader);
						notify("used", started, helped.size);
					}
					if (header) settle(id, usage);
					feed();
				} catch { lost(); }
			});
			for (const event of ["error", "disconnect", "exit"]) child.on(event, lost);
			child.send({ modules, root, compression, projectedTypes: projections.map(({ type }) => type), ...day, ...pricing });
			child.unref();
			child.channel?.unref();
		};
		try { for (let index = 0; index < readerCount; index += 1) start(); }
		catch { end(); return null; }
		return {
			/** The fold of one log, or null when the Host has to read it. */
			read: (id) => answers.get(id) ?? null,
			/** Resolves when the Host should read unanswered logs itself instead of waiting. */
			overdue,
			/** The Host reads this log itself now. A reader that has not started it leaves it out. */
			take(id) {
				const index = queue.findIndex((source) => source.id === id);
				if (index < 0) return;
				queue.splice(index, 1);
				settle(id, null);
			},
			end
		};
	};

	return {
		/** Record the running DSH code. Call this as early as possible; only the first call in a process counts. */
		prepare(packages) {
			const entry = packages?.resolution?.entries?.find?.((candidate) => candidate?.name === PACKAGES.data);
			if (typeof entry?.packageDir === "string" && record.archive === undefined) record.archive = capture(entry.packageDir).catch(() => null);
		},
		begin,
		/** This Host lacks the services that a calculation with readers needs. */
		unsupported() {
			unsupported = true;
			notify("host");
		},
		stop() {
			stopped = true;
			for (const end of [...passes]) end();
		}
	};
}
