/**
 * dsh-usage-scope — node/host half.
 *
 * Registers one session projection served to the browser conversation dock:
 *
 *  `billingLedger` — a pure fold of a Session's own provider usage events
 *  (`assistant/message` and `assistant/attempt`, including embedded stream
 *  usage samples) into per-currency (CNY / USD) session **cumulative** cost
 *  and a Host-local **today** change signal. The client-time-zone daily amount
 *  is read from the session log RPC. Each sample is priced by its model id,
 *  the Beijing-time peak/valley band of its `SessionEvent.time`, official
 *  HIT / MISS / OUTPUT rates, and optional model-specific CACHE WRITE rates.
 *  Zero network; the fold replays history, so re-opening an old session
 *  yields the same totals the live session shows.
 *
 * The account-balance row is deliberately NOT computed here and NOT carried
 * by a session event: the session log refuses to load any event whose type it
 * does not know unless it is marked `ignorable`, and this host half has no way
 * to attach that marker (see the session.append envelope). Persisting a custom
 * `usage-scope/balance` event would permanently corrupt every session it was
 * appended to. The browser requests balance over authenticated RPC. The Host
 * resolves the effective model provider from DSH's Session Controller and
 * dispatches only to that provider's DSH-owned balance service; credentials
 * stay out of the browser and plugin-specific events stay out of the log.
 */
import z from "@deepseek-ai/schemastery";
import { z as zod } from "zod";
import { holidaySpansForClient } from "./billing-calendar/index.js";
import { captureLoadedCode, createLocalCache } from "./local-cache.js";
import { createParallelReader } from "./parallel-read.js";
import { localDayStart, mergePricing, priceHistory } from "./pricing.js";
import { aggregateSessionUsage, dateKeyFormatter, dateKeyFromFormatter, finiteCost, priceSample, zeroTokenTotals } from "./session-usage.js";
import { applyUsageEvent, cacheHitOf, emptyUsageState } from "./usage.js";

const BALANCE_CONFIG_SCHEMA = z.object({
	enabled: z.boolean().default(false),
	// Accepted only so older profile YAML continues to load; neither field is used.
	provider: z.string(),
	apiBase: z.string()
}).default({});
const OFFICIAL_BALANCE_URL = "https://api.deepseek.com/user/balance";
const OFFICIAL_MESSAGES_BASE_URL = "https://api.deepseek.com/anthropic";
const OFFICIAL_BASE_URL_ENV = "DEEPSEEK_BASE_URL";
// The pinned adapter uses its loader entry ID as settingsNs, or its package name when no ID exists.
const OFFICIAL_SETTINGS_NAMESPACES = new Set(["llm-deepseek", "llm-deepseek-api-key"]);
const OFFICIAL_BALANCE_TIMEOUT_MS = 20_000;
const OFFICIAL_BALANCE_MAX_RESPONSE_BYTES = 64 * 1024;
const SESSION_SELECTION_TIMEOUT_MS = 10_000;
const ACCOUNT_BALANCE_TIMEOUT_MS = 125_000;
// DSH deepseekAccount currently bounds getBalance() to at most 120 seconds.
// Allow two 10-second selection reads, the account-service maximum plus
// headroom, and response serialization.
const BALANCE_OPERATION_TIMEOUT_MS = 160_000;
// Settle usage reads before the client's 60-second RPC deadline.
const USAGE_OPERATION_TIMEOUT_MS = 55_000;
// Pauses before reading again after a source changed during a usage request.
const USAGE_RETRY_DELAYS_MS = [100, 400, 1_200];

/** Cordis plugin name. */
export const name = "usage-scope";

const Config = z.object({
	// Master cost switch; disabled by default so the billing row stays hidden without configuration.
	enableCost: z.boolean().default(false),
	// Currency switches; both are disabled by default.
	cnyEnabled: z.boolean().default(false),
	usdEnabled: z.boolean().default(false),
	// Beijing-time (UTC+8) peak hours, 0-23; other hours are off-peak. An empty list means all day off-peak.
	// Example: 09:00-12:00 and 14:00-18:00 => [9,10,11,14,15,16,17]. Independent of Host time zone and DST.
	peakHours: z.array(z.natural().max(23)).default([9, 10, 11, 14, 15, 16, 17]),
	// Peak/off-peak price overrides; defaults come from lib/pricing.js. Shape: model -> currency -> band -> cacheHit/cacheMiss/output with optional cacheWrite.
	overridePricing: z.dict(z.any()).default({}),
	// When enabled, the Host follows the current Session's effective DSH model
	// provider. API keys remain in DSH credentials.
	balance: BALANCE_CONFIG_SCHEMA.default({ enabled: false }),
	// Experimental and off by default. Reuses Local Today summaries after a Host
	// restart for the one Session root named here. Both paths must be absolute
	// and must exist.
	localCache: z.object({
		enabled: z.boolean().default(false),
		sourceRoot: z.string(),
		cacheDir: z.string()
	}).default({ enabled: false }),
	// Experimental and off by default. Number of processes that read stored Session
	// logs for a large first Local Today calculation. 1 means the Host alone; 2 to 16
	// start that many extra processes, or fewer if the computer cannot carry them.
	readWorkers: z.natural().max(16).default(1)
});

// Taken while this module is evaluated; see captureLoadedCode.
const LOADED_CODE = captureLoadedCode(import.meta.url);

const ZERO_LEDGER = (inheritedEventCount = 0) => ({
	usage: emptyUsageState(inheritedEventCount),
	cumulative: { CNY: 0, USD: 0 },
	today: { CNY: 0, USD: 0 },
	todayStamp: null,
	unpricedSampleCount: 0,
	pricingKnown: true
});

const TOKEN_BUCKETS_SCHEMA = zod.object({
	uncachedInput: zod.number().int().nonnegative(),
	cacheRead: zod.number().int().nonnegative(),
	cacheWrite: zod.number().int().nonnegative(),
	output: zod.number().int().nonnegative()
}).strict();

const TOKEN_TOTALS_SCHEMA = TOKEN_BUCKETS_SCHEMA.extend({
	reasoning: zod.number().int().nonnegative()
}).strict();

const USAGE_SAMPLE_SCHEMA = zod.object({
	turn: zod.number().int(),
	step: zod.number().int(),
	buckets: TOKEN_BUCKETS_SCHEMA,
	reasoning: zod.number().int().nonnegative(),
	reasoningReported: zod.boolean().default(false),
	model: zod.string().nullable(),
	provider: zod.string().nullable(),
	time: zod.number(),
	complete: zod.boolean(),
	source: zod.enum(["message", "stream"])
}).strict();

const USAGE_STATE_SCHEMA = zod.object({
	inheritedEventCount: zod.number().int().nonnegative(),
	tokens: TOKEN_TOTALS_SCHEMA,
	reasoningReported: zod.boolean().nullable().default(null),
	incompleteSampleCount: zod.number().int().nonnegative(),
	unreportedReasoningSampleCount: zod.number().int().nonnegative(),
	usageFatal: zod.boolean(),
	currentModel: zod.string().nullable(),
	currentProvider: zod.string().nullable(),
	last: USAGE_SAMPLE_SCHEMA.nullable(),
	usageKnown: zod.boolean()
}).strict();

// Internal projection state shape carried by `init`/`apply`. Distinct from the
// client view (`BILLING_LEDGER_SCHEMA`): the state also holds provider token
// buckets, replacement context, `todayStamp`, and inherited-event boundary.
const BILLING_LEDGER_STATE_SCHEMA = zod.object({
	usage: USAGE_STATE_SCHEMA,
	cumulative: zod.object({ CNY: zod.number().nonnegative(), USD: zod.number().nonnegative() }).strict(),
	today: zod.object({ CNY: zod.number().nonnegative(), USD: zod.number().nonnegative() }).strict(),
	todayStamp: zod.number().nullable(),
	unpricedSampleCount: zod.number().int().nonnegative(),
	pricingKnown: zod.boolean()
}).strict();

// Client view shape. The supported DSH v0.2.0-rc.2 projection contract exposes
// the client-visible part under `wire.viewSchema`; older versions are not a
// compatibility target.
// Without a `wire` the projection is not client-visible and its row
// never renders in the conversation dock.
const BILLING_LEDGER_SCHEMA = zod.object({
	enabled: zod.boolean(),
	balanceEnabled: zod.boolean(),
	currencies: zod.array(zod.enum(["CNY", "USD"])),
	peakHours: zod.array(zod.number().int().min(0).max(23)),
	publicHolidaySpans: zod.array(zod.object({
		startDate: zod.string(),
		endDate: zod.string(),
		name: zod.string(),
		nameEn: zod.string()
	}).strict()),
	cumulative: zod.object({ CNY: zod.number().nonnegative(), USD: zod.number().nonnegative() }).strict(),
	today: zod.object({ CNY: zod.number().nonnegative(), USD: zod.number().nonnegative() }).strict(),
	pricingKnown: zod.boolean(),
	usageKnown: zod.boolean(),
	reasoningReported: zod.boolean().nullable()
}).strict();

/** Projection registry is required; Connection (for the balance RPC) is gated
 *  separately via an inner `ctx.inject` so the ledger still works in profiles
 *  that only mount projections. Credentials and account services stay optional. */
export const inject = ["sessionProjections"];

/** Add one sample to both the lifetime ledger and the current Host-local day. */
function addSampleCost(state, sample, peakHours, currencies, table) {
	const day = localDayStart(sample.time);
	const todayStamp = state.todayStamp === day ? state.todayStamp : day;
	const today = state.todayStamp === day ? { ...state.today } : { CNY: 0, USD: 0 };
	const delta = priceSample(sample, peakHours, currencies, table);
	const priced = finiteCost(delta, currencies);
	if (!priced) {
		return { ...state, today, todayStamp, unpricedSampleCount: state.unpricedSampleCount + 1 };
	}
	const cumulative = { ...state.cumulative };
	for (const currency of currencies) {
		const amount = delta[currency] ?? 0;
		cumulative[currency] += amount;
		today[currency] += amount;
	}
	return {
		...state,
		cumulative,
		today,
		todayStamp
	};
}

/** Remove one replaced sample from both the lifetime ledger and, when it was
 *  counted there, the current Host-local day. */
function removeSampleCost(state, sample, peakHours, currencies, table) {
	const delta = priceSample(sample, peakHours, currencies, table);
	if (!finiteCost(delta, currencies)) return { ...state, unpricedSampleCount: state.unpricedSampleCount - 1 };
	const cumulative = { ...state.cumulative };
	const today = { ...state.today };
	const removeToday = state.todayStamp === localDayStart(sample.time);
	for (const currency of currencies) {
		const amount = delta[currency] ?? 0;
		cumulative[currency] = Math.max(0, cumulative[currency] - amount);
		if (removeToday) today[currency] = Math.max(0, today[currency] - amount);
	}
	return { ...state, cumulative, today };
}

/** Resolve an IANA time zone supplied by the browser, or the Host zone for older clients. */
function resolveTimeZone(value) {
	let candidate = value;
	if (candidate === undefined || candidate === null) {
		try {
			candidate = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
		} catch {
			candidate = "UTC";
		}
	}
	if (typeof candidate !== "string" || candidate.length === 0 || candidate.length > 128) return null;
	try {
		return new Intl.DateTimeFormat("en-US", { timeZone: candidate }).resolvedOptions().timeZone ?? null;
	} catch {
		return null;
	}
}

function normalizeUsageScopeSelection(value) {
	if (value === void 0) return void 0;
	if (!Array.isArray(value) || value.length === 0) return null;
	const allowed = new Set(["session", "tree", "local"]);
	const selected = [];
	for (const scope of value) {
		if (typeof scope !== "string" || !allowed.has(scope)) return null;
		if (!selected.includes(scope)) selected.push(scope);
	}
	return selected;
}

// An unchanged log whose entire relevant time range misses this day has
// exactly zero day usage. Reuse its lifetime fold across midnight/zone changes.
function usageOutsideDay(value, date, formatter) {
	const state = value?.continuation;
	if (!state) return null;
	// Local dates can move backwards at an offset transition. Use a
	// conservative UTC envelope covering all IANA offsets instead of comparing
	// just the formatted endpoints of the log.
	const start = Date.parse(date + "T00:00:00Z");
	const day = 86_400_000;
	if (!Number.isFinite(start) || (state.latest >= start - day && state.earliest < start + 2 * day)) return null;
	return { ...value, today: { CNY: 0, USD: 0 }, todayTokens: zeroTokenTotals(),
		todayCacheHit: null, todayReasoningReported: null, todayPricingKnown: true,
		todayUsageKnown: true, hasUsageToday: false, continuation: { ...state,
			todayUsageKnown: true, todayIncompleteSampleCount: 0, todayUnknownSampleCount: 0,
			todayReasoningSamples: 0, todayReasoningUnreported: 0, todayFatal: false } };
}

/** Bound consumer waits even when the underlying read does not support cancellation. */
async function awaitUsageRead(read, signal, releaseLateValue) {
	if (signal?.aborted) throw new Error("Usage read cancelled");
	const pending = Promise.resolve().then(() => {
		if (signal?.aborted) throw new Error("Usage read cancelled");
		return read();
	});
	const result = await raceWithAbortAndTimeout(pending, signal, 0);
	if (result.status === "fulfilled" && !signal?.aborted) return result.value;
	// An observation can arrive after this caller has stopped waiting. Its lease
	// still belongs to this read, including when a provider ignores its signal.
	if (releaseLateValue) pending.then(releaseLateValue, () => {}).catch(() => {});
	throw new Error("Usage read unavailable");
}

/**
 * One log from a reader process or from this Host, whichever has it first. The
 * Host reads it once the reader gave it up, or once the pass is overdue.
 */
async function firstUsageRead(ahead, overdue, readHere, signal) {
	const own = new AbortController();
	const stop = () => own.abort();
	signal?.addEventListener("abort", stop, { once: true });
	let here;
	const read = () => here ??= readHere(own.signal);
	try {
		return await awaitUsageRead(() => Promise.race([
			// First, so that an answer which is already there prevents a read.
			ahead.then((value) => {
				if (!value) return read();
				own.abort();
				return value;
			}),
			overdue.then(read)
		]), signal);
	} finally {
		signal?.removeEventListener("abort", stop);
		own.abort();
	}
}

function releaseObservation(lease) {
	const dispose = lease?.[Symbol.dispose];
	if (typeof dispose === "function") dispose.call(lease);
}

/** The caller owns the observation until release; borrowed events must not escape it. */
async function readUsageSnapshot(sessionQuery, sessionId, signal) {
	if (typeof sessionQuery?.observeSession !== "function") {
		const snapshot = await awaitUsageRead(() => sessionQuery.readSession(sessionId), signal);
		if (!validSessionSnapshot(snapshot, sessionId)) throw new TypeError("Invalid session query snapshot");
		return { snapshot, release: null };
	}
	// Fall back only when the public observation API is absent, never after an
	// observation failure. rc.5 supplies an immutable cut and a caller-owned lease.
	const lease = await awaitUsageRead(
		() => sessionQuery.observeSession(sessionId, { projectionMode: "none", signal }), signal, releaseObservation
	);
	let released = false;
	const release = () => {
		if (released) return;
		released = true;
		releaseObservation(lease);
	};
	try {
		const snapshot = { session: lease.header, inheritedEventCount: lease.inheritedEventCount, events: lease.events };
		if (signal?.aborted || !validSessionSnapshot(snapshot, sessionId)) throw new TypeError("Invalid session observation");
		return { snapshot, release, source: lease.source, cursor: lease.cursor, revision: lease.revision };
	} catch (error) {
		release();
		throw error;
	}
}

async function readSessionUsage(sessionQuery, sessionId, date, formatter, peakHours, currencies, table, signal) {
	const read = await readUsageSnapshot(sessionQuery, sessionId, signal);
	try {
		if (signal?.aborted) throw new Error("Usage read cancelled");
		return aggregateSessionUsage(read.snapshot, date, formatter, peakHours, currencies, table);
	} finally {
		read.release?.();
	}
}

// DSH revisions identify a stored log only within one persistence instance.
// Live Sessions instead have an append-only sequence on the same object.
// Keep only detached fold state and weakly assigned identities in this cache.
function createUsageReader() {
	const identities = new WeakMap();
	let nextIdentity = 0;
	const entries = new Map();
	const flights = new Map();
	const trees = new Map();
	const listings = new Map();
	// Keep validated opens and reads together across scopes. The independent
	// Session lane cannot be held behind a Local or Tree scan.
	const activeReads = new Set();
	const abandonedReads = new Set();
	const storedQueue = [];
	let urgentStarts = 0;
	const pumpStoredReads = () => {
		// A cancelled backend may ignore its signal. Quarantine at most two
		// such reads, allowing healthy work to proceed without unbounded I/O.
		for (const token of activeReads) {
			if (token.signal?.aborted && abandonedReads.size < 2) {
				activeReads.delete(token);
				abandonedReads.add(token);
			}
		}
		const sharedCount = () => [...activeReads].filter((r) => !r.dedicated).length;
		const start = (index, dedicated) => {
			const [waiter] = storedQueue.splice(index, 1);
			const token = { signal: waiter.signal, dedicated };
			activeReads.add(token);
			waiter.start(token);
		};
		while (sharedCount() < 2 && storedQueue.length) {
			const local = storedQueue.findIndex((w) => w.priority === "local");
			const session = storedQueue.findIndex((w) => w.priority === "session");
			const tree = storedQueue.findIndex((w) => w.priority === "tree");
			const index = local >= 0 && urgentStarts >= 3 ? local : session >= 0 ? session : tree >= 0 ? tree : local;
			if (index < 0) break;
			urgentStarts = index === local ? 0 : urgentStarts + 1;
			start(index, false);
		}
		if (sharedCount() >= 2 && ![...activeReads].some((r) => r.dedicated)) {
			const session = storedQueue.findIndex((w) => w.priority === "session");
			if (session >= 0) start(session, true);
		}
		// If the bounded quarantine is full, an uncooperative cancelled
		// backend must not leave new callers waiting for work that was abandoned.
		const stuck = [...activeReads].filter((r) => r.signal?.aborted);
		if (abandonedReads.size >= 2 && stuck.length) {
			for (let i = storedQueue.length - 1; i >= 0; i--) {
				const waiter = storedQueue[i];
				if (waiter.priority === "session" && ![...activeReads].some((r) => r.dedicated)) continue;
				storedQueue.splice(i, 1);
				waiter.fail();
			}
		}
	};
	// `signal` ends work that nobody wants any more, so a read that goes on after
	// it counts as stuck. `needed` may end earlier, for this read alone. It gives
	// up the waiting place, but a read that has started keeps its slot until it
	// ends or `signal` does.
	const withStoredRead = async (signal, priority, read, needed = signal) => {
		if (signal?.aborted || needed?.aborted) throw new Error("Usage read cancelled");
		const token = await new Promise((resolve, reject) => {
			if (storedQueue.length >= (priority === "local" ? 192 : 256)) {
				reject(new Error("Usage read queue unavailable"));
				return;
			}
			const waiter = { priority, signal, start: null };
			const cancel = () => {
				const index = storedQueue.indexOf(waiter);
				if (index >= 0) storedQueue.splice(index, 1);
				reject(new Error("Usage read cancelled"));
			};
			waiter.start = (token) => {
				needed?.removeEventListener("abort", cancel);
				resolve(token);
			};
			waiter.fail = () => {
				needed?.removeEventListener("abort", cancel);
				reject(new Error("Usage read queue unavailable"));
			};
			storedQueue.push(waiter);
			needed?.addEventListener("abort", cancel, { once: true });
			pumpStoredReads();
		});
		const cancelActive = () => pumpStoredReads();
		signal?.addEventListener("abort", cancelActive, { once: true });
		try {
			if (signal?.aborted || needed?.aborted) { pumpStoredReads(); throw new Error("Usage read cancelled"); }
			return await read();
		} finally {
			signal?.removeEventListener("abort", cancelActive);
			activeReads.delete(token);
			abandonedReads.delete(token);
			pumpStoredReads();
		}
	};
	const identity = (object) => {
		if (!object || (typeof object !== "object" && typeof object !== "function")) return null;
		if (!identities.has(object)) identities.set(object, ++nextIdentity);
		return identities.get(object);
	};
	const same = (a, b) => !!a && !!b && a.kind === b.kind && a.owner === b.owner && a.version === b.version;
	// Every contribution names the source it came from. Two different sources
	// for one Session in the same result can never validate.
	const contribute = (cuts, id, proof) => {
		if (cuts.proofs.has(id) && !same(cuts.proofs.get(id), proof)) {
			// Two reads of this request saw different sources.
			cuts.proofs.set(id, null);
			cuts.moved = true;
		}
		else if (!cuts.proofs.has(id)) cuts.proofs.set(id, proof);
	};
	const remember = (map, key, value, limit) => {
		map.delete(key);
		map.set(key, value);
		if (map.size > limit) map.delete(map.keys().next().value);
	};
	// Each caller owns its cancellation. Shared work is stopped only after its
	// last waiter leaves; a late result cannot overwrite a newer flight.
	const join = async (map, key, proof, signal, compute) => {
		if (signal?.aborted) throw new Error("Usage read cancelled");
		let flight = map.get(key);
		if (!flight || !same(flight.proof, proof)) {
			flight = { proof, controller: new AbortController(), waiters: 0 };
			const current = flight;
			flight.promise = Promise.resolve().then(() => compute(current.controller.signal, () => map.get(key) === current))
				.finally(() => { if (map.get(key) === current) map.delete(key); });
			map.set(key, flight);
		}
		flight.waiters++;
		try {
			const result = await raceWithAbortAndTimeout(flight.promise, signal, 0);
			if (result.status !== "fulfilled" || signal?.aborted) throw new Error("Usage read unavailable");
			return result.value;
		} finally {
			if (--flight.waiters === 0) {
				if (map.get(key) === flight) map.delete(key);
				flight.controller.abort();
			}
		}
	};
	const liveProof = (live) => {
		const owner = identity(live);
		return owner && Number.isSafeInteger(live.seq) && live.seq >= 0
			? { kind: "live", owner, version: live.seq } : null;
	};
	const storedProof = (persistence, revision) => typeof persistence?.identity === "symbol" && typeof revision === "string"
		? { kind: "stored", owner: persistence.identity, version: revision } : null;
	/** Whether a source that could not be read is no longer the one the read began with. */
	const moved = async ({ sessions, persistence }, id, before, proof, signal) => {
		const live = sessions.get?.(id);
		if (live || before) return live !== before || !same(proof, liveProof(live));
		if (typeof persistence?.stat !== "function") return false;
		try {
			const stat = await awaitUsageRead(() => persistence.stat(id, { signal }), signal);
			return !!sessions.get?.(id) || !same(proof, storedProof(persistence, stat?.revision));
		} catch { return false; }
	};
	const read = async (services, id, date, formatter, peakHours, currencies, table, signal, listed, header, cuts, needCatalog = false) => {
		const { query, sessions, persistence } = services;
		if (!sessions || typeof query?.observeSession !== "function") {
			return readSessionUsage(query, id, date, formatter, peakHours, currencies, table, signal);
		}
		let live = sessions.get?.(id);
		let proof = live ? liveProof(live) : listed?.kind === "stored" ? listed : null;
		const key = JSON.stringify([identity(query), identity(services.data), identity(sessions), id]);
		const entry = entries.get(key);
		const context = JSON.stringify([date, formatter.resolvedOptions().timeZone]);
		const old = entry?.context === context ? entry : entry && {
			...entry, value: usageOutsideDay(entry.value, date, formatter)
		};
		if (!proof && !live && typeof persistence?.stat === "function") {
			const stat = await awaitUsageRead(() => persistence.stat(id, { signal }), signal);
			live = sessions.get?.(id);
			proof = live ? liveProof(live) : storedProof(persistence, stat?.revision);
			header = stat?.header;
		}
		if (!proof) {
			if (cuts && (listed || live || (typeof persistence?.identity === "symbol" && typeof persistence?.stat === "function"))) {
				cuts.proofs.set(id, null);
			}
			return readSessionUsage(query, id, date, formatter, peakHours, currencies, table, signal);
		}
		// A listing can predate a queued read. Retain the proof actually used,
		// including on a cache hit, so the caller can check it after all waits.
		const record = (value) => {
			if (cuts) contribute(cuts, id, proof);
			return value;
		};
		const pending = cuts?.pending?.get(key) ?? cuts?.earlier?.get(key);
		if (!needCatalog && pending && same(pending.proof, proof)) {
			(cuts.pending ??= new Map()).set(key, pending);
			return record(pending.value);
		}
		if (old?.value && same(old.proof, proof) && !needCatalog) {
			if (entry.context !== context) remember(entries, key, { ...old, context }, 2048);
			return record(old.value);
		}
		const priority = cuts?.priority === "session" ? "session" : cuts?.priority === "tree" ? "tree" : "local";
		// A Session or Tree read never waits for a parallel Local pass.
		const ahead = proof.kind === "stored" && same(listed, proof) && !needCatalog ? cuts?.parallel?.read(id) : null;
		const flightClass = priority === "session" ? "session" : ahead ? "parallel" : "shared";
		// A full projection result belongs to the registration observation
		// captured by this traversal. Do not let another request join its flight.
		// A read beside the readers ends with its own calculation, so another
		// calculation must not depend on it either.
		const cutIdentity = needCatalog || ahead ? identity(cuts) : null;
		const reading = join(flights, JSON.stringify([key, context, needCatalog, flightClass, cutIdentity]), proof, signal, async (operationSignal, current) => {
			let value;
			let observed = proof;
			// A live object's log only appends. Read the new range on that exact
			// object, retaining the normalized replacement and pricing context.
			if (proof.kind === "live" && old?.value && old.proof.kind === "live" && old.proof.owner === proof.owner
				&& old.proof.version < proof.version && typeof live?.readEvents === "function") {
				const events = await awaitUsageRead(() => live.readEvents(old.proof.version, proof.version), operationSignal);
				if (sessions.get?.(id) !== live) throw new Error("Usage source changed");
				if (!Array.isArray(events) || events.length !== proof.version - old.proof.version
					|| events.some((event, index) => event?.seq !== old.proof.version + index)) throw new Error("Invalid live usage range");
				value = aggregateSessionUsage({ events, inheritedEventCount: live.inheritedEventCount }, date,
					formatter, peakHours, currencies, table, old.value);
			} else if (proof.kind === "stored" && header && typeof services.data?.open === "function"
				&& typeof persistence?.stat === "function") {
				// SessionQuery.observeSession repeats a per-id stat before opening.
				// The corpus listing already supplied this revision. The public
				// read-only data service validates and repairs the log on open.
				// `readSignal` also ends a read that a reader's answer made
				// needless. Such a read counts as stuck only if it outlives the
				// whole calculation.
				const readHere = (readSignal) => awaitUsageRead(() => withStoredRead(ahead ? cuts.reading.signal : operationSignal, priority, async () => {
					if (ahead) cuts.parallel.take(id);
					const data = await services.data.open(id, { mode: "read", signal: readSignal });
					try {
						if (sessions.get?.(id)) throw new Error("Usage source changed");
						if (["id", "createdAt", "cwd", "parentSession", "isSeeded"].some((field) => data.header?.[field] !== header[field])
							|| (data.header?.delegationDepth ?? 0) !== (header.delegationDepth ?? 0)) throw new Error("Conflicting session headers");
						const events = await data.readEvents();
						const usage = aggregateSessionUsage({ events, inheritedEventCount: data.inheritedEventCount }, date,
							formatter, peakHours, currencies, table);
						if (needCatalog) {
							// DSH's cold fallback observes all projections. Preserve
							// its failure behavior on this same validated data cut.
							try {
								const snapshot = services.projections?.getProjections?.(data);
								const rows = snapshot?.values?.subagentCatalog;
								usage.catalog = snapshot && !Object.hasOwn(snapshot, "error") && Array.isArray(rows)
									? rows.map(({ id, mode }) => ({ id, mode })) : null;
							} catch { usage.catalog = null; }
						}
						return usage;
					} finally { await data.close?.(); }
				}, readSignal), operationSignal);
				value = ahead ? await firstUsageRead(ahead, cuts.parallel.overdue, readHere, operationSignal) : await readHere(operationSignal);
				if (ahead && sessions.get?.(id)) throw new Error("Usage source changed");
				// A listed source is checked against the fresh common listing
				// after all contributing reads. Unlisted reads still require
				// their own post-open revision check.
				if (!cuts || !same(listed, proof)) {
					const stat = await awaitUsageRead(() => persistence.stat(id, { signal: operationSignal }), operationSignal);
					if (sessions.get?.(id) || !same(proof, storedProof(persistence, stat?.revision))) {
						throw new Error("Usage source changed");
					}
				}
				observed = proof;
			} else {
				const read = await readUsageSnapshot(query, id, operationSignal);
				try {
					value = aggregateSessionUsage(read.snapshot, date, formatter, peakHours, currencies, table);
					observed = read.source === "prepared" ? storedProof(persistence, read.revision)
						: read.source === "live" && sessions.get?.(id) === live && Number.isSafeInteger(read.cursor)
							? { ...proof, version: read.cursor + 1 } : null;
				} finally { read.release?.(); }
			}
			if (operationSignal.aborted) throw new Error("Usage read cancelled");
			if (proof.kind === "live" && (sessions.get?.(id) !== live || live.seq !== proof.version)) {
				throw new Error("Usage source changed");
			}
			if (!same(proof, observed)) throw new Error("Usage observation does not match source");
			if (current() && same(proof, observed) && !needCatalog && !(cuts && same(listed, proof) && proof.kind === "stored")) {
				remember(entries, key, { proof, value, context }, 2048);
			}
			return value;
		});
		let result;
		try { result = await reading; }
		catch (error) {
			if (cuts && !signal?.aborted) {
				if (await moved(services, id, live, proof, signal)) cuts.moved = true;
				else cuts.unreadable = true;
			}
			throw error;
		}
		if (cuts && proof.kind === "stored" && same(listed, proof)) {
			const { catalog: _catalog, ...usage } = result;
			(cuts.pending ??= new Map()).set(key, { proof, value: usage, context });
		}
		return record(result);
	};
	const listing = async (services, signal, fresh = false) => {
		const { query, sessions, persistence } = services;
		if (!sessions || !persistence || typeof persistence.list !== "function"
			|| typeof sessions.list !== "function" || typeof persistence.identity !== "symbol") return null;
		// Match SessionQuery's complete live-preferred corpus and header
		// compatibility checks, retaining the revision from the same listing.
		const proof = { kind: "listing", owner: persistence.identity, version: identity(query) };
		const collect = async (operationSignal) => {
			const stored = await awaitUsageRead(() => persistence.list({ signal: operationSignal }), operationSignal);
			if (!Array.isArray(stored)) throw new Error("Invalid session listing");
			const result = new Map();
			const headers = new Map();
			const records = new Map();
			for (const record of stored) {
				const id = record?.header?.id;
				if (typeof id !== "string" || !id || result.has(id)) throw new Error("Invalid session listing");
				headers.set(id, record.header);
				records.set(id, record);
				result.set(id, storedProof(persistence, record.revision));
			}
			const liveSessions = sessions.list();
			if (!Array.isArray(liveSessions)) throw new Error("Invalid live session listing");
			for (const live of liveSessions) {
				const header = live?.header;
				const id = header?.id;
				if (typeof id !== "string" || !id) throw new Error("Invalid live session");
				const storedHeader = headers.get(id);
				if (storedHeader && ["id", "createdAt", "cwd", "parentSession", "isSeeded"].some((key) => header[key] !== storedHeader[key])) {
					throw new Error("Conflicting session headers");
				}
				if (storedHeader && (header.delegationDepth ?? 0) !== (storedHeader.delegationDepth ?? 0)) throw new Error("Conflicting session headers");
				result.set(id, liveProof(live));
				headers.set(id, header);
			}
			// SessionQuery orders newest first. Keep its summation order as well.
			const ordered = new Map([...result].sort(([a], [b]) =>
				headers.get(b).createdAt - headers.get(a).createdAt || a.localeCompare(b)));
			ordered.headers = headers;
			ordered.records = records;
			return ordered;
		};
		// Validation must not join a listing started before the contributing reads.
		return fresh ? collect(signal) : join(listings, persistence.identity, proof, signal, collect);
	};
	// Read the projection and its proof together. A second projection read
	// could observe a different checkpoint or registration table.
	const catalogObservation = (services, id, listed) => {
		const { sessions, persistence, projections } = services;
		try {
			const keys = projections?.summaryKeys?.();
			const live = sessions?.get?.(id);
			if (live) {
				const snapshot = projections.getProjections(live, ["subagentCatalog"]);
				const rows = snapshot?.values?.subagentCatalog;
				if (!snapshot || Object.hasOwn(snapshot, "error") || snapshot.meta?.subagentCatalog?.seq !== live.seq - 1
					|| !Array.isArray(rows)) return null;
				const pairs = rows.map(({ id, mode }) => [id, mode]);
				return { proof: { kind: "catalog", owner: identity(live),
					version: JSON.stringify([identity(keys), pairs]) }, rows: pairs.map(([id, mode]) => ({ id, mode })) };
			}
			if (!keys?.has("subagentCatalog") || typeof projections?.getProjectionsFromCache !== "function") return null;
			const stored = listed?.get(id);
			const header = listed?.headers?.get(id);
			if (!stored || stored.kind !== "stored" || !header) return null;
			// A persisted checkpoint can change independently of the log.
			const cached = projections.getProjectionsFromCache(header, ["subagentCatalog"]);
			const rows = cached && !Object.hasOwn(cached, "error") ? cached.values?.subagentCatalog : undefined;
			const pairs = Array.isArray(rows) ? rows.map(({ id, mode }) => [id, mode]) : null;
			return { proof: { kind: "stored-catalog", owner: persistence.identity,
				version: JSON.stringify([stored.version, identity(keys), pairs]) },
				rows: pairs?.map(([id, mode]) => ({ id, mode })) ?? null };
		} catch { return null; }
	};
	const catalogProof = (services, id, _signal, listed) => catalogObservation(services, id, listed)?.proof ?? null;
	const descendants = async (services, root, signal, cuts) => {
		const { subagents } = services;
		if (typeof subagents?.listDescendants !== "function") return { rows: null, listed: null };
		const saved = trees.get(root);
		const owner = identity(subagents);
		let before = null;
		try { before = await listing(services, signal); } catch { if (signal?.aborted) throw new Error("Usage read cancelled"); }
		if (saved?.owner === owner && saved.query === identity(services.query)
			&& saved.persistence === services.persistence?.identity && saved.projections === identity(services.projections)) {
			const checks = await Promise.all(saved.sources.map(async ([id, proof]) => same(await catalogProof(services, id, signal, before), proof)));
			if (signal?.aborted) throw new Error("Usage read cancelled");
			if (checks.every(Boolean)) return { rows: saved.rows, listed: before, sources: saved.sources };
		}
		// In DSH 0.3.0-rc.4 and 0.3.0-rc.5 the catalog is the same parent-owned projection used by
		// listDescendants. Use its public read faces on the validated cuts
		// already needed for billing. Fall back to DSH for any uncertain case.
		const { projections, query, sessions, data } = services;
		if (before && cuts && typeof query?.readTitleSnapshots === "function"
			&& typeof data?.open === "function" && typeof projections?.getProjections === "function"
			&& typeof projections?.getProjectionsFromCache === "function"
			&& projections.summaryKeys?.().has("subagentCatalog")) {
			try {
				const sources = [];
				const rows = [];
				const visited = new Set([root]);
				const catalog = async (id) => {
					const observation = catalogObservation(services, id, before);
					if (!observation) throw new Error("Catalog unavailable");
					sources.push([id, observation.proof]);
					const live = sessions.get?.(id);
					let entries = observation.rows;
					// DSH falls back from an absent or failed cached projection
					// to an all-projection observation, which can itself fail.
					if (!Array.isArray(entries) && !live) {
						const usage = await read(services, id, ...cuts.args, signal, before.get(id), before.headers.get(id), cuts, true);
						entries = usage.catalog;
					}
					if (!Array.isArray(entries)) throw new Error("Catalog unavailable");
					return entries;
				};
				const stack = (await catalog(root)).map((entry) => ({ entry, parentId: root, depth: 1 })).reverse();
				while (stack.length) {
					if (signal?.aborted) throw new Error("Usage read cancelled");
					const { entry, parentId, depth } = stack.pop();
					if (typeof entry?.id !== "string" || !entry.id) throw new Error("Invalid catalog");
					if (visited.has(entry.id)) continue;
					visited.add(entry.id);
					if (entry.mode !== "one-shot" && entry.mode !== "continuable") throw new Error("Unsupported catalog");
					const children = await catalog(entry.id);
					rows.push({ kind: "child", id: entry.id, mode: entry.mode, parentId, depth });
					for (const child of [...children].reverse()) stack.push({ entry: child, parentId: entry.id, depth: depth + 1 });
				}
				// Publish only after the common source and catalog checks.
				if (cuts) cuts.pendingTree = { root, owner, query: identity(query),
					persistence: services.persistence?.identity, projections: identity(projections),
					sources, rows: rows.map(({ kind, id, mode }) => ({ kind, id, mode })) };
				return { rows, listed: before, sources };
			} catch { if (signal?.aborted) throw new Error("Usage read cancelled"); }
		}
		// Listing is only an optional cache admission aid. An unrelated corpus
		// failure must not prevent the authoritative Tree-only traversal.
		const initial = before && new Map(await Promise.all([...before.keys()].map(async (id) =>
			[id, await catalogProof(services, id, signal, before)])));
		const rows = await awaitUsageRead(() => subagents.listDescendants(root, signal), signal);
		if (before && Array.isArray(rows) && rows.every((row) => row?.kind === "child"
			&& (row.mode === "one-shot" || row.mode === "continuable"))) {
			const ids = [root, ...rows.map((row) => row.id)];
			// Take a second listing after discovery to detect additions, deletion,
			// replacement or checkpoint changes while DSH was traversing.
			let afterList = null;
			try { afterList = await listing(services, signal); } catch { if (signal?.aborted) throw new Error("Usage read cancelled"); }
			const after = await Promise.all(ids.map((id) => catalogProof(services, id, signal, afterList)));
			if (initial && after.every((proof, index) => same(initial.get(ids[index]), proof))) {
				// Copy the fields used by the caller; never retain service-owned rows.
				const sources = ids.map((id, index) => [id, after[index]]);
				remember(trees, root, { owner, query: identity(services.query),
					persistence: services.persistence?.identity, projections: identity(services.projections),
					sources,
					rows: rows.map(({ kind, id, mode }) => ({ kind, id, mode })) }, 64);
				return { rows, listed: before, sources };
			}
		}
		return { rows, listed: before };
	};
	const changed = (cuts) => { cuts.moved = true; return false; };
	const validate = async (services, cuts, signal) => {
		try { return await check(services, cuts, signal); }
		// Each restart-cache row is proved against its own file, so contributions
		// already read survive a rejected, cancelled or timed-out total.
		finally { cuts?.localPass?.commit(); }
	};
	const check = async (services, cuts, signal) => {
		if (signal?.aborted) return false;
		if (!cuts || (!cuts.proofs.size && !cuts.localIds && !cuts.catalog && !cuts.discovery)) return true;
		try {
			let latest = null;
			let checkDiscovery = !!cuts.discovery && !cuts.catalog;
			if (cuts.catalog) {
				try { latest = await listing(services, signal, true); }
				catch { if (signal?.aborted) return false; }
				if (!latest) checkDiscovery = true;
			}
			// Fallback discovery can await arbitrary DSH work. Finish it before
			// taking the source proofs used to authorize the result.
			if (checkDiscovery) {
				const rows = await awaitUsageRead(() => services.subagents.listDescendants(cuts.discovery.root, signal), signal);
				if (discoverySignature(rows) !== cuts.discovery.rows) return changed(cuts);
				// A failed optional listing is never reused as a final snapshot.
				latest = null;
			}
			const proofs = [...cuts.proofs];
			const storedCount = proofs.filter(([, proof]) => proof?.kind === "stored").length;
			// Independently timed stats cannot establish a common stored cut.
			// Require one fresh authoritative listing for a multi-stored result.
			if ((cuts.localIds || storedCount > 1) && !latest) latest = await listing(services, signal, true);
			if (storedCount > 1 && !latest) return false;
			if (cuts.localIds && !latest) return false;
			if (cuts.localIds && (latest.size !== cuts.localIds.length
				|| cuts.localIds.some((id) => !latest.has(id)))) return changed(cuts);
			const currentProof = async (id) => {
				if (latest) return latest.get(id);
				const live = services.sessions?.get?.(id);
				if (live) return liveProof(live);
				if (typeof services.persistence?.stat !== "function") return null;
				const stat = await awaitUsageRead(() => services.persistence.stat(id, { signal }), signal);
				return services.sessions?.get?.(id) ? null : storedProof(services.persistence, stat?.revision);
			};
			// Without a listing only a single stored proof may use stat. Live
			// ownership and sequence are checked synchronously again at the end.
			for (let offset = 0; offset < proofs.length; offset += 32) {
				const checks = await Promise.all(proofs.slice(offset, offset + 32).map(async ([id, proof]) =>
					same(proof, await currentProof(id))));
				// A source that never had a proof did not change; reading it again cannot help.
				if (!checks.every(Boolean)) return proofs.every(([, proof]) => proof) && changed(cuts);
			}
			if (cuts.catalog && !checkDiscovery) {
				if (latest) {
					const checks = await Promise.all(cuts.catalog.map(async ([id, proof]) =>
						same(proof, await catalogProof(services, id, signal, latest))));
					if (!checks.every(Boolean)) return changed(cuts);
				} else if (!cuts.discovery) return false;
			}
			// A live source can advance or attach while another stored source is
			// being checked. Check ownership and sequence together after all awaits.
			for (const [id, proof] of proofs) {
				const live = services.sessions?.get?.(id);
				if (live ? !same(proof, liveProof(live)) : proof?.kind === "live") return changed(cuts);
			}
			if (signal?.aborted) return false;
			// Publish only folds admitted by this completed validation.
			for (const [key, entry] of cuts.pending ?? []) remember(entries, key, entry, 2048);
			if (cuts.pendingTree) {
				const { root, ...tree } = cuts.pendingTree;
				remember(trees, root, tree, 64);
			}
			return true;
		} catch { return false; }
	};
	/** Whether `read` would answer from memory, or from an earlier attempt, for this listed source. */
	const holds = (services, id, listed, date, formatter, cuts) => {
		const key = JSON.stringify([identity(services.query), identity(services.data), identity(services.sessions), id]);
		if (same(cuts?.earlier?.get(key)?.proof, listed)) return true;
		const entry = entries.get(key);
		return !!entry && same(entry.proof, listed)
			&& (entry.context === JSON.stringify([date, formatter.resolvedOptions().timeZone]) || !!usageOutsideDay(entry.value, date, formatter));
	};
	/**
	 * DSH can open, extend or replace a source between its read and the final
	 * check, for example when a window restores its Session after a restart.
	 * Such a result is never published. Read again instead of leaving the
	 * caller without a value until its next refresh. Logs that did not change
	 * keep the folds of the earlier attempt, bound to the same proof.
	 */
	const settle = async (services, options, signal, unavailable, compute, complete) => {
		let earlier;
		// A combined request may have checked one scope while another moved.
		let checked = unavailable;
		for (const delay of [...USAGE_RETRY_DELAYS_MS, null]) {
			const cuts = { ...options, proofs: new Map(), earlier };
			const result = await compute(cuts);
			const valid = await validate(services, cuts, signal);
			if (valid && complete(result)) return result;
			if (valid) checked = result;
			// Local needs every log. Reading again cannot help it while an
			// unchanged one is unreadable. Other scopes can still succeed.
			if (!cuts.moved || (cuts.everyLog && cuts.unreadable) || delay === null || signal?.aborted) return signal?.aborted ? unavailable : checked;
			earlier = new Map([...(earlier ?? []), ...(cuts.pending ?? [])]);
			await raceWithAbortAndTimeout(new Promise(() => {}), signal, delay);
		}
	};
	return { read, holds, listing, descendants, settle, contribute, clear() {
		entries.clear();
		trees.clear();
		for (const map of [flights, listings]) {
			for (const flight of map.values()) flight.controller.abort();
			map.clear();
		}
	} };
}

/** One recent cache entry, with bounded, independently owned flights per key. */
function createUsageCache() {
	let cache = null;
	const flights = new Map();
	const invalidate = (matches = () => true) => {
		if (cache && matches(cache.key)) cache = null;
		for (const [key, flight] of flights) {
			if (!matches(key)) continue;
			flights.delete(key);
			flight.controller.abort();
		}
	};
	return {
		invalidate,
		async read(key, force, signal, compute, unavailable, revalidate = false) {
			if (signal?.aborted) return unavailable;
			if (force) invalidate((candidate) => candidate === key);
			if (!revalidate && cache?.key === key && Date.now() - cache.at < 60_000) return cache.value;
			let flight = flights.get(key);
			if (!flight) {
				const controller = new AbortController();
				flight = { controller, waiters: 0, settled: false, promise: null };
				flights.set(key, flight);
				const pending = Promise.resolve().then(() => {
					if (controller.signal.aborted) return unavailable;
					return compute(controller.signal);
				});
				flight.promise = raceWithAbortAndTimeout(
					pending, controller.signal, USAGE_OPERATION_TIMEOUT_MS, undefined, () => controller.abort()
				).then((result) => {
					if (result.status !== "fulfilled" || controller.signal.aborted || flights.get(key) !== flight) return unavailable;
					cache = { key, value: result.value, at: Date.now() };
					return result.value;
				}).finally(() => {
					flight.settled = true;
					if (flights.get(key) === flight) flights.delete(key);
				});
			}
			flight.waiters += 1;
			try {
				const result = await raceWithAbortAndTimeout(flight.promise, signal, 0);
				return result.status === "fulfilled" && !signal?.aborted ? result.value : unavailable;
			} finally {
				flight.waiters -= 1;
				if (flight.waiters === 0 && !flight.settled) {
					if (flights.get(key) === flight) flights.delete(key);
					flight.controller.abort();
				}
			}
		}
	};
}

/**
 * Sum costs from the requested client-local calendar day across DSH's live and
 * persisted session corpus. Keep per-session totals on the Host so the active
 * Session's daily cost can use the same client time zone without exposing
 * other sessions' individual totals. SessionQuery supplies replay-validated
 * observations (or detached logs on older APIs); only child-owned events are billed so fork-inherited prefixes
 * are not counted twice. The shared usage fold accounts normal messages,
 * attempts, stream samples, same-step replacement, and retry boundaries.
 * API-key and account-login requests use the same provider-neutral shape. Raw
 * events remain on the Host.
 */
async function aggregateSessionDailyCost(sessionQuery, date, timeZone, peakHours, currencies, table, aggregateCache = null, signal, reader, services, cuts) {
	const unavailable = {
		status: "unavailable",
		date,
		timeZone,
		sessionCount: 0,
		totals: { CNY: 0, USD: 0 },
		tokens: zeroTokenTotals(),
		reasoningReported: null,
		cacheHit: null,
		pricingKnown: false,
		usageKnown: false,
		sessionTotalsById: new Map()
	};
	if (typeof sessionQuery?.listSessions !== "function"
		|| (typeof sessionQuery?.observeSession !== "function" && typeof sessionQuery?.readSession !== "function")) {
		return unavailable;
	}
	try {
		const formatter = dateKeyFormatter(timeZone);
		const listing = reader ? await reader.listing(services, signal) : null;
		const records = listing ? null : await awaitUsageRead(() => sessionQuery.listSessions(signal), signal);
		if (!listing && !Array.isArray(records)) return unavailable;
		const sessionIds = listing ? [...listing.keys()] : records.map((record) => {
			const sessionId = record?.header?.id;
			if (typeof sessionId !== "string" || sessionId.length === 0) throw new TypeError("Invalid session query record");
			return sessionId;
		});
		if (listing && cuts) cuts.localIds = sessionIds;
		// The optional restart cache answers only for logs whose current bytes
		// it has matched. Everything else takes the ordinary read below.
		const pass = listing && cuts?.localCache
			? await awaitUsageRead(() => cuts.localCache.begin(services), signal) : null;
		const summaries = pass
			? await awaitUsageRead(() => pass.resolve(listing, date, timeZone, formatter, signal), signal) : null;
		if (pass) cuts.localPass = pass;
		if (!listing) {
			cuts?.localCache?.unsupported();
			cuts?.parallelReader?.unsupported();
		}
		// Hand the logs that still need DSH to the optional reader processes.
		if (listing && cuts?.parallelReader) {
			const needed = sessionIds.filter((id) => listing.get(id)?.kind === "stored" && !summaries?.has(id)
				&& !aggregateCache?.has(id) && !reader.holds(services, id, listing.get(id), date, formatter, cuts));
			cuts.parallel = await awaitUsageRead(() => cuts.parallelReader.begin(services, needed.map((id) => listing.records.get(id)),
				{ date, timeZone }, signal), signal, (late) => late?.end());
			// Ends with this calculation, however it ends.
			if (cuts.parallel) cuts.reading = new AbortController();
		}
		const totals = { CNY: 0, USD: 0 };
		const tokens = zeroTokenTotals();
		const sessionTotalsById = new Map();
		let reasoningReported = null;
		let pricingKnown = true;
		let usageKnown = true;
		let sessionCount = 0;
		const readConcurrency = 4;
		const readOne = async (sessionId) => {
			if (signal?.aborted) throw new Error("Usage read cancelled");
			// Only a combined request supplies these already-folded values. No
			// borrowed events or observation leases enter a cross-request cache.
			const cached = aggregateCache?.get(sessionId);
			if (cached !== void 0) return { aggregate: cached, release: null };
			const summary = summaries?.get(sessionId);
			if (summary && !services.sessions.get?.(sessionId)) {
				reader.contribute(cuts, sessionId, listing.get(sessionId));
				return { aggregate: summary, release: null };
			}
			if (reader) return { aggregate: await reader.read(services, sessionId, date, formatter, peakHours, currencies, table, signal,
				listing?.get(sessionId), listing?.headers?.get(sessionId), cuts) };
			return readUsageSnapshot(sessionQuery, sessionId, signal);
		};
		for (let offset = 0; offset < sessionIds.length; offset += readConcurrency) {
			if (signal?.aborted) throw new Error("Usage read cancelled");
			const batchIds = sessionIds.slice(offset, offset + readConcurrency);
			const readResults = await Promise.allSettled(batchIds.map((sessionId) => readOne(sessionId)));
			try {
				const failedRead = readResults.find((result) => result.status === "rejected");
				if (failedRead) throw failedRead.reason;
				for (let index = 0; index < readResults.length; index += 1) {
					const sessionId = batchIds[index];
					const read = readResults[index].value;
					const aggregate = read.aggregate ?? aggregateSessionUsage(read.snapshot, date, formatter, peakHours, currencies, table);
					if (pass && !summaries.has(sessionId)) pass.record(sessionId, cuts.proofs.get(sessionId), aggregate, date, timeZone, formatter);
					const sessionPricingKnown = aggregate.todayPricingKnown;
					const sessionUsageKnown = aggregate.todayUsageKnown;
					for (const currency of currencies) totals[currency] += aggregate.today[currency];
					for (const key of ["uncachedInput", "cacheRead", "cacheWrite", "output", "reasoning"]) {
						tokens[key] += aggregate.todayTokens[key];
					}
					if (aggregate.hasUsageToday) {
						reasoningReported = reasoningReported === null
							? aggregate.todayReasoningReported
							: reasoningReported && aggregate.todayReasoningReported === true;
					}
					sessionTotalsById.set(sessionId, {
						status: sessionPricingKnown && sessionUsageKnown ? "ready" : "unknown",
						totals: aggregate.today,
						tokens: aggregate.todayTokens,
						reasoningReported: aggregate.todayReasoningReported
					});
					if (!sessionPricingKnown) pricingKnown = false;
					if (!sessionUsageKnown) usageKnown = false;
					if (aggregate.hasUsageToday) sessionCount += 1;
				}
			} finally {
				// The batch owns every acquired lease, including entries not yet
				// visited when validation or aggregation exits early.
				let releaseFailed = false;
				for (const result of readResults) {
					if (result.status !== "fulfilled") continue;
					try { result.value.release?.(); } catch { releaseFailed = true; }
				}
				if (releaseFailed) throw new Error("Usage observation release failed");
			}
		}
		if (currencies.some((currency) => !Number.isFinite(totals[currency]) || totals[currency] < 0)) pricingKnown = false;
		return {
			status: pricingKnown && usageKnown ? "ready" : "unknown",
			date,
			timeZone,
			totals,
			tokens,
			reasoningReported,
			cacheHit: cacheHitOf(tokens),
			pricingKnown,
			usageKnown,
			sessionCount,
			sessionTotalsById
		};
	} catch {
		// A partial scan must never be presented as a complete all-session total.
		return unavailable;
	} finally {
		cuts?.parallel?.end();
		cuts?.reading?.abort();
	}
}

/** Return only the requested current Session's daily total from a Host-side aggregate. */
function sessionDailyResponseForClient(result, sessionId) {
	const {
		sessionTotalsById,
		tokens: _tokens,
		cacheHit: _cacheHit,
		pricingKnown: _pricingKnown,
		usageKnown: _usageKnown,
		...publicResult
	} = result;
	const sessionTotal = typeof sessionId === "string" && sessionId.length > 0
		? sessionTotalsById?.get(sessionId)
		: null;
	return {
		...publicResult,
		currentSession: sessionTotal
			? { status: sessionTotal.status, totals: { ...sessionTotal.totals } }
			: { status: "unavailable", totals: null }
	};
}

function unavailableSessionScope() {
	return {
		cumulative: null,
		today: null,
		tokens: null,
		reasoningReported: null,
		cacheHit: null,
		pricingKnown: false,
		usageKnown: false,
		status: "unavailable"
	};
}

function newTreeDiagnostics() {
	return {
		external: false,
		unsupported: false,
		corrupt: false,
		unreadable: false,
		duplicate: false,
		malformed: false,
		membershipUnavailable: false
	};
}

function unavailableTreeScope(diagnostics = newTreeDiagnostics()) {
	return {
		cumulative: null,
		today: null,
		coordinatorDirect: null,
		subagentsAggregate: null,
		tokens: null,
		reasoningReported: null,
		cacheHit: null,
		pricingKnown: false,
		usageKnown: false,
		observedPricingKnown: false,
		observedUsageKnown: false,
		complete: false,
		hasDescendants: null,
		status: "unavailable",
		diagnostics
	};
}

function addMoney(target, source) {
	target.CNY += source.CNY;
	target.USD += source.USD;
}

function addTokenTotals(target, source) {
	for (const key of ["uncachedInput", "cacheRead", "cacheWrite", "output", "reasoning"]) target[key] += source[key];
}

function sessionScope(usage) {
	return {
		cumulative: { ...usage.cumulative },
		today: { ...usage.today },
		tokens: { ...usage.tokens },
		reasoningReported: usage.reasoningReported,
		cacheHit: usage.cacheHit,
		pricingKnown: usage.pricingKnown,
		usageKnown: usage.usageKnown,
		status: usage.usageKnown && usage.pricingKnown ? "ready" : "unknown"
	};
}

function localScope(result) {
	return {
		today: { ...result.totals },
		tokens: { ...result.tokens },
		reasoningReported: result.reasoningReported,
		cacheHit: result.cacheHit,
		sessionCount: result.sessionCount,
		pricingKnown: result.pricingKnown,
		usageKnown: result.usageKnown,
		status: result.status
	};
}

function unavailableUsageScopes(date, timeZone, scopes = ["session", "tree", "local"]) {
	const result = {
		date,
		timeZone,
		session: unavailableSessionScope(),
		tree: unavailableTreeScope(),
		local: {
			today: { CNY: 0, USD: 0 },
			tokens: zeroTokenTotals(),
			reasoningReported: null,
			cacheHit: null,
			sessionCount: 0,
			pricingKnown: false,
			usageKnown: false,
			status: "unavailable"
		},
		generatedAt: Date.now()
	};
	for (const scope of ["session", "tree", "local"]) if (!scopes.includes(scope)) result[scope] = null;
	return result;
}

function validSessionSnapshot(snapshot, sessionId) {
	return Array.isArray(snapshot?.events)
		&& Number.isSafeInteger(snapshot.inheritedEventCount)
		&& snapshot.inheritedEventCount >= 0
		&& snapshot.session?.id === sessionId;
}

// Only these public discovery fields affect the Tree result.
function discoverySignature(rows) {
	return Array.isArray(rows) ? JSON.stringify(rows.map((row) => [row?.kind, row?.id, row?.mode, row?.reason])) : null;
}

/**
 * Read-model aggregation for the current Session, its authoritative
 * `listDescendants()` tree, and the independent Local Today scope.
 *
 * Membership is never inferred from headers, names, paths, creation time, or
 * local-day membership. A missing membership service/result is "unavailable",
 * not a fabricated root-only tree.
 */
async function aggregateUsageScopes({ sessionQuery, subagents, rootSessionId, date, timeZone, peakHours, currencies, table, signal, reader, services, cuts, scopes = ["session", "tree", "local"] }) {
	const formatter = dateKeyFormatter(timeZone);
	if (cuts) {
		cuts.args = [date, formatter, peakHours, currencies, table];
		cuts.priority = scopes.includes("tree") ? "tree" : scopes.includes("local") ? "local" : "session";
	}
	const includeSession = scopes.includes("session");
	const includeTree = scopes.includes("tree");
	const includeLocal = scopes.includes("local");
	// Request-local fold reuse preserves legacy combined/daily semantics without
	// retaining any observation-backed snapshots after their owners release them.
	const aggregateCache = includeLocal ? new Map() : null;
	const loadLocal = async () => includeLocal
		? localScope(await aggregateSessionDailyCost(sessionQuery, date, timeZone, peakHours, currencies, table, aggregateCache, signal, reader, services, cuts))
		: null;
	if (!includeSession && !includeTree) {
		const local = await loadLocal();
		return { date, timeZone, session: null, tree: null, local, generatedAt: Date.now() };
	}
	let rootUsage = null;
	try {
		rootUsage = reader ? await reader.read(services, rootSessionId, date, formatter, peakHours, currencies, table, signal, undefined, undefined, cuts)
			: await readSessionUsage(sessionQuery, rootSessionId, date, formatter, peakHours, currencies, table, signal);
		aggregateCache?.set(rootSessionId, rootUsage);
	} catch {
		// Root unreadable: the requested root-dependent scopes are unavailable.
	}
	const session = includeSession ? (rootUsage === null ? unavailableSessionScope() : sessionScope(rootUsage)) : null;
	// Session-only reads stop here: no membership service, child reads or Tree
	// flight is involved in computing or publishing this response.
	if (!includeTree) {
		const local = await loadLocal();
		return { date, timeZone, session, tree: null, local, generatedAt: Date.now() };
	}
	let tree = unavailableTreeScope();
	if (rootUsage === null) {
		const diagnostics = newTreeDiagnostics();
		diagnostics.unreadable = true;
		tree = unavailableTreeScope(diagnostics);
		const local = await loadLocal();
		return { date, timeZone, session, tree, local, generatedAt: Date.now() };
	}

	if (typeof subagents?.listDescendants !== "function") {
		const diagnostics = newTreeDiagnostics();
		diagnostics.membershipUnavailable = true;
		const local = await loadLocal();
		return {
			date,
			timeZone,
			session,
			tree: unavailableTreeScope(diagnostics),
			local,
			generatedAt: Date.now()
		};
	}

	let descendants;
	let treeListing;
	try {
		if (reader) {
			const result = await reader.descendants(services, rootSessionId, signal, cuts);
			descendants = result.rows;
			treeListing = result.listed;
			if (cuts && result.sources) cuts.catalog = result.sources;
			if (cuts && services.sessions && Array.isArray(descendants)) cuts.discovery = { root: rootSessionId, rows: discoverySignature(descendants) };
		} else descendants = await awaitUsageRead(() => subagents.listDescendants(rootSessionId, signal), signal);
	} catch {
		descendants = null;
	}
	if (!Array.isArray(descendants)) {
		const diagnostics = newTreeDiagnostics();
		diagnostics.membershipUnavailable = true;
		const local = await loadLocal();
		return {
			date,
			timeZone,
			session,
			tree: unavailableTreeScope(diagnostics),
			local,
			generatedAt: Date.now()
		};
	}

	const diagnostics = newTreeDiagnostics();
	let complete = true;
	const seen = new Set([rootSessionId]);
	const childAggregates = [];
	const childIds = [];
	const hasDescendants = descendants.length === 0
		? false
		: descendants.some((row) => row?.kind === "child")
			? true
			: null;

	for (const row of descendants) {
		if (row === null || typeof row !== "object" || Array.isArray(row)) {
			diagnostics.malformed = true;
			complete = false;
			continue;
		}
		if (row.kind === "diagnostic") {
			if (row.reason === "corrupt") diagnostics.corrupt = true;
			else if (row.reason === "unsupported") diagnostics.unsupported = true;
			else if (row.reason === "unavailable") diagnostics.unreadable = true;
			else diagnostics.malformed = true;
			complete = false;
			continue;
		}
		if (row.kind !== "child") {
			diagnostics.malformed = true;
			complete = false;
			continue;
		}
		const childId = row.id;
		if (typeof childId !== "string" || childId.length === 0) {
			diagnostics.malformed = true;
			complete = false;
			continue;
		}
		if (seen.has(childId)) {
			diagnostics.duplicate = true;
			complete = false;
			continue;
		}
		seen.add(childId);
		if (row.mode === "external") {
			diagnostics.external = true;
			complete = false;
			continue;
		}
		if (row.mode === "unknown") {
			diagnostics.unsupported = true;
			complete = false;
			continue;
		}
		if (row.mode !== "one-shot" && row.mode !== "continuable") {
			diagnostics.malformed = true;
			complete = false;
			continue;
		}
		childIds.push(childId);
	}
	// Discovery remains authoritative. Bound independent child reads and fold
	// each lease before taking another, preserving catalog order in the sum.
	const children = new Array(childIds.length);
	let nextChild = 0;
	const readChild = async () => {
		for (;;) {
			const index = nextChild++;
			if (index >= childIds.length) return;
			const id = childIds[index];
			try {
				const usage = reader ? await reader.read(services, id, date, formatter, peakHours, currencies, table, signal,
					treeListing?.get(id), treeListing?.headers?.get(id), cuts)
					: await readSessionUsage(sessionQuery, id, date, formatter, peakHours, currencies, table, signal);
				aggregateCache?.set(id, usage);
				children[index] = usage;
			} catch {
				if (signal?.aborted) throw new Error("Usage read cancelled");
				diagnostics.unreadable = true;
				complete = false;
			}
		}
	};
	await Promise.all(Array.from({ length: Math.min(4, childIds.length) }, readChild));
	for (const child of children) if (child) childAggregates.push(child);

	const subagentsAggregate = {
		cumulative: { CNY: 0, USD: 0 },
		today: { CNY: 0, USD: 0 },
		tokens: zeroTokenTotals(),
		reasoningReported: null,
		todayReasoningReported: null
	};
	let subagentsPricingKnown = true;
	let subagentsUsageKnown = true;
	for (const child of childAggregates) {
		addMoney(subagentsAggregate.cumulative, child.cumulative);
		addMoney(subagentsAggregate.today, child.today);
		addTokenTotals(subagentsAggregate.tokens, child.tokens);
		if (child.hasUsage) {
			subagentsAggregate.reasoningReported = subagentsAggregate.reasoningReported === null
				? child.reasoningReported
				: subagentsAggregate.reasoningReported && child.reasoningReported === true;
		}
		if (child.hasUsageToday) {
			subagentsAggregate.todayReasoningReported = subagentsAggregate.todayReasoningReported === null
				? child.todayReasoningReported
				: subagentsAggregate.todayReasoningReported && child.todayReasoningReported === true;
		}
		subagentsPricingKnown = subagentsPricingKnown && child.pricingKnown;
		subagentsUsageKnown = subagentsUsageKnown && child.usageKnown;
	}
	// Observed descendant validity excludes both the coordinator and missing
	// membership. Completeness remains a separate warning, never a price for
	// an unpriced contribution that was actually read.
	Object.assign(subagentsAggregate, {
		pricingKnown: subagentsPricingKnown,
		usageKnown: subagentsUsageKnown,
		status: hasDescendants === null || !subagentsPricingKnown || !subagentsUsageKnown ? "unknown" : !complete ? "partial" : "ready"
	});

	const coordinatorDirect = {
		cumulative: { ...rootUsage.cumulative },
		today: { ...rootUsage.today },
		tokens: { ...rootUsage.tokens },
		reasoningReported: rootUsage.reasoningReported,
		todayReasoningReported: rootUsage.todayReasoningReported
	};
	const cumulative = { ...coordinatorDirect.cumulative };
	addMoney(cumulative, subagentsAggregate.cumulative);
	const today = { ...coordinatorDirect.today };
	addMoney(today, subagentsAggregate.today);
	const tokens = { ...coordinatorDirect.tokens };
	addTokenTotals(tokens, subagentsAggregate.tokens);
	const reasoningReported = rootUsage.hasUsage && subagentsAggregate.reasoningReported !== null
		? rootUsage.reasoningReported === true && subagentsAggregate.reasoningReported === true
		: rootUsage.hasUsage ? rootUsage.reasoningReported : subagentsAggregate.reasoningReported;
	const todayReasoningReported = rootUsage.hasUsageToday && subagentsAggregate.todayReasoningReported !== null
		? rootUsage.todayReasoningReported === true && subagentsAggregate.todayReasoningReported === true
		: rootUsage.hasUsageToday ? rootUsage.todayReasoningReported : subagentsAggregate.todayReasoningReported;
	const pricingKnown = complete && rootUsage.pricingKnown && subagentsPricingKnown;
	const usageKnown = complete && rootUsage.usageKnown && subagentsUsageKnown;

	tree = {
		cumulative,
		today,
		coordinatorDirect,
		subagentsAggregate,
		tokens,
		reasoningReported,
		todayReasoningReported,
		cacheHit: cacheHitOf(tokens),
		pricingKnown,
		usageKnown,
		observedPricingKnown: rootUsage.pricingKnown && subagentsPricingKnown,
		observedUsageKnown: rootUsage.usageKnown && subagentsUsageKnown,
		complete,
		hasDescendants,
		status: !complete ? "partial" : (!pricingKnown || !usageKnown ? "unknown" : "ready"),
		diagnostics
	};
	const local = await loadLocal();
	return { date, timeZone, session, tree, local, generatedAt: Date.now() };
}

/**
 * Node/host plugin apply (async). Registers the `billingLedger` projection
 * and waits for the projection registration to be ready before publishing the
 * dependent RPC endpoints. Registration remains owned by this plugin's Cordis
 * fiber; the await only observes readiness and does not add a second
 * registration or a manual unload disposal.
 *
 * The ledger is a pure fold of the Session's own provider usage samples — the
 * only session-affecting work this half does. The balance endpoint uses the
 * authenticated shared `/api` route and the key resolved by DSH's credentials
 * service. The account balance is deliberately NOT written to the session log
 * (a custom event type would corrupt every session it landed in) and its key
 * never leaves the host (the browser asks via RPC, never holds the key).
 * The cordis framework passes the schema-resolved plugin config as the second
 * argument.
 */
async function apply(ctx, config) {
	const cfg = config ?? ctx?.config ?? {};
	const currencies = [];
	if (cfg.cnyEnabled) currencies.push("CNY");
	if (cfg.usdEnabled) currencies.push("USD");
	// If both currency switches are off the cost row is suppressed entirely;
	// still keep a usable default set so the projection schema stays valid.
	const activeCurrencies = currencies.length ? currencies : ["CNY", "USD"];
	const peakHours = Array.isArray(cfg.peakHours) ? cfg.peakHours : [];
	const table = mergePricing(cfg.overridePricing);
	const costEnabled = Boolean(cfg.enableCost) && currencies.length > 0;
	const balanceEnabled = cfg.balance?.enabled === true;
	let llmTopologyGeneration = 0;
	let settingsDocumentGeneration = 0;
	let officialCredentialGeneration = 0;
	let balanceIdentityGeneration = 0;
	let officialRouteChangeTracking = false;
	let sessionSelectionChangeTracking = false;
	let sessionLifecycleChangeTracking = false;
	const sessionSelectionOperations = new Map();
	let abortOfficialBalanceFlights = () => {};
	const getBalanceGenerations = () => ({
		llm: llmTopologyGeneration,
		settings: settingsDocumentGeneration,
		credential: officialCredentialGeneration,
		balance: balanceIdentityGeneration
	});
	const bumpBalanceIdentity = () => {
		balanceIdentityGeneration += 1;
		abortOfficialBalanceFlights();
	};
	const invalidateSessionSelection = (sessionId) => {
		if (typeof sessionId !== "string") return;
		const operation = sessionSelectionOperations.get(sessionId);
		if (operation) operation.generation += 1;
	};
	const acquireSessionSelectionLease = (sessionId) => {
		let operation = sessionSelectionOperations.get(sessionId);
		if (!operation) {
			operation = { generation: 0, active: 0 };
			sessionSelectionOperations.set(sessionId, operation);
		}
		operation.active += 1;
		const generation = operation.generation;
		let released = false;
		let invalidated = false;
		return {
			generation,
			isCurrent() {
				return !invalidated && sessionSelectionOperations.get(sessionId) === operation && operation.generation === generation;
			},
			invalidate() {
				invalidated = true;
			},
			release() {
				if (released) return;
				released = true;
				operation.active = Math.max(0, operation.active - 1);
				if (operation.active === 0 && sessionSelectionOperations.get(sessionId) === operation) {
					sessionSelectionOperations.delete(sessionId);
				}
			}
		};
	};
	if (balanceEnabled) {
		try {
			if (typeof ctx?.effect === "function" && typeof ctx?.sessionProjections?.onChanged === "function") {
				ctx.effect(() => ctx.sessionProjections.onChanged((session, key) => {
					if (key === "modelSelection") invalidateSessionSelection(session?.id);
				}), "usage-scope: Session model-selection changes");
				sessionSelectionChangeTracking = true;
			}
		} catch {
			// Balance fails closed when the pinned Session selection change feed is unavailable.
		}
		try {
			if (typeof ctx?.on === "function") {
				ctx.on("session/disposed", (session) => invalidateSessionSelection(session?.id));
				ctx.on("session/created", (session) => invalidateSessionSelection(session?.id));
				sessionLifecycleChangeTracking = true;
			}
		} catch {
			// Balance fails closed when Session lifecycle notifications are unavailable.
		}
		try {
			if (typeof ctx?.on === "function") {
				ctx.on("llm/adapters-updated", () => {
					llmTopologyGeneration += 1;
					bumpBalanceIdentity();
				});
				ctx.on("settings/document-updated", () => {
					settingsDocumentGeneration += 1;
					bumpBalanceIdentity();
				});
				ctx.on("credentials/reference-updated", () => {
					// The notification is the invalidation boundary. Do not make its
					// delivery depend on a fresh settings read: that read can fail
					// transiently while an obsolete credential resolution is pending.
					officialCredentialGeneration += 1;
					bumpBalanceIdentity();
				});
				officialRouteChangeTracking = true;
			}
		} catch {
			// Official API-key balance fails closed without every required Host update notification.
		}
	}

	const billingLedger = {
		key: "billingLedger",
		stateSchema: BILLING_LEDGER_STATE_SCHEMA,
		init: (_header, inheritedEventCount) => ZERO_LEDGER(inheritedEventCount),
		apply: (state, event) => {
			const transition = applyUsageEvent(state.usage, event);
			if (transition.state === state.usage
				&& transition.added === void 0
				&& transition.removed === void 0
				&& transition.malformed !== true) return state;

			let next = { ...state, usage: transition.state };
			// A replacement removes the earlier sample before adding the later
			// one. The usage fold has already checked the turn/step slot and the
			// inherited-event boundary.
			if (transition.removed !== void 0) {
				next = removeSampleCost(next, transition.removed, peakHours, activeCurrencies, table);
			}
			if (transition.added !== void 0) {
				next = addSampleCost(next, transition.added, peakHours, activeCurrencies, table);
			}
			const pricingKnown = next.usage.usageKnown && next.unpricedSampleCount === 0;
			return next.pricingKnown === pricingKnown ? next : { ...next, pricingKnown };
		},
		// rc2+ projection contract: the client-visible part lives under `wire` and
		// is validated by `wire.viewSchema`. Without `wire` the projection is not
		// served to `useProjection()`.
		wire: {
			viewSchema: BILLING_LEDGER_SCHEMA,
			view: (state) => ({
				enabled: costEnabled,
				balanceEnabled,
				currencies: activeCurrencies,
				peakHours: [...peakHours],
				publicHolidaySpans: holidaySpansForClient(),
				cumulative: { ...state.cumulative },
				today: { ...state.today },
				pricingKnown: state.pricingKnown,
				usageKnown: state.usage.usageKnown,
				reasoningReported: state.usage.reasoningReported
			})
		},
		// Refold persisted events to rebuild reversible retained-sample metadata.
		stateVersion: 10
	};
	// DSH 0.2.2 returns an awaitable ProjectionHandle; DSH 0.2.1 returns the
	// synchronous effect disposer. Awaiting both shapes only observes readiness.
	// The registration itself remains an effect owned by this plugin's fiber.
	await ctx.sessionProjections.register(billingLedger);

	// Balance endpoint uses Connection's exact `/api` Fetch route registry.
	// Dedicated `rpc.handle()` routes resolve `webServer` from the Connection
	// service context; in composed profiles it is provided by a sibling and the
	// route can fail to register. The shared `/api` route already applies DSH's
	// Host/Origin checks and browser authentication. The DeepSeek key stays
	// host-side (resolved through DSH credentials, never configured here). No
	// Session event is ever written.
	if (true) {
		const sessionDailyCache = createUsageCache();
		const usageReader = createUsageReader();
		// Each exact selection owns its bounded result cache and flights. In
		// particular, Session and Tree never wait on or publish each other's work.
		// Legacy combined callers retain their single-cut, request-local fold reuse.
		const usageScopeCaches = new Map([
			"session", "tree", "local", "session,tree", "session,local", "tree,local", "session,tree,local"
		].map((selection) => [selection, createUsageCache()]));
		const invalidateUsageScopeCaches = (scopes, rootKey, localKey) => {
			for (const [selection, cache] of usageScopeCaches) {
				const parts = selection.split(",");
				if (scopes.includes("local") && parts.includes("local")) {
					cache.invalidate((key) => key === localKey || key.endsWith(`\u0000${localKey}`));
				} else if (scopes.some((scope) => scope !== "local" && parts.includes(scope))) {
					cache.invalidate((key) => key === rootKey);
				}
			}
		};
		ctx.inject(["connection"], (connectionCtx) => {
			const connection = connectionCtx.connection;
			if (typeof connection?.fetch?.register !== "function") return;
			// The Host runner wraps each ctx.get() in a new guard. Capture each
			// service once per injected lifetime and discard derived state when
			// that lifetime ends, including on replacement.
			const usageServices = Object.create(null);
			const serviceNames = { query: "sessionQuery", sessions: "sessions", persistence: "sessionPersistence",
				projections: "sessionProjections", data: "sessionData", subagents: "subagents",
				...(cfg.localCache?.enabled === true || cfg.readWorkers > 1 ? { packages: "pluginPackages" } : {}) };
			// Whether the configured experimental options are in effect, for the detail popup.
			const acceleration = {
				...(cfg.localCache?.enabled === true ? { restartCache: "idle" } : {}),
				...(cfg.readWorkers > 1 ? { parallelReads: "idle", configured: cfg.readWorkers, effective: 0, actual: 0 } : {})
			};
			const parallelReader = createParallelReader(cfg.readWorkers, LOADED_CODE,
				{ currencies: activeCurrencies, peakHours, overridePricing: cfg.overridePricing ?? {} },
				(state, effective = 0, actual = 0) => Object.assign(acceleration, { parallelReads: state, effective, actual }));
			if (parallelReader) connectionCtx.effect(() => () => parallelReader.stop(), "usage-scope: stop parallel reads");
			if (typeof connectionCtx.inject === "function") {
				for (const [key, name] of Object.entries(serviceNames)) {
					connectionCtx.inject([name], (serviceCtx) => {
						const service = serviceCtx.get(name);
						usageServices[key] = service;
						if (key === "packages") parallelReader?.prepare(service);
						serviceCtx.effect(() => () => {
							if (usageServices[key] !== service) return;
							delete usageServices[key];
							usageReader.clear();
							for (const cache of [sessionDailyCache, ...usageScopeCaches.values()]) cache.invalidate();
						});
					});
				}
			}
			connectionCtx.effect(() => () => {
				usageReader.clear();
				for (const cache of [sessionDailyCache, ...usageScopeCaches.values()]) cache.invalidate();
			}, "usage-scope: cancel usage requests");
			const localCache = createLocalCache(cfg.localCache,
				{ currencies: activeCurrencies, peakHours, overridePricing: cfg.overridePricing ?? {} }, usageOutsideDay, LOADED_CODE,
				(state) => { acceleration.restartCache = state; });
			if (localCache) connectionCtx.effect(() => () => localCache.stop(), "usage-scope: stop the Local Today cache");
			const providerBalanceFlights = new Map();
			abortOfficialBalanceFlights = (sessionId) => {
				for (const flight of providerBalanceFlights.values()) {
					if (flight.provider !== "deepseek-official") continue;
					if (sessionId !== undefined && flight.sessionId !== sessionId) continue;
					flight.controller.abort();
				}
			};
			connectionCtx.effect(() => () => abortOfficialBalanceFlights(), "usage-scope: cancel balance requests");
			const getProviderBalance = async (provider, request, signal, officialRoute, sessionId, isSelectionCurrent, revalidateSelection) => {
				const flightKey = provider === "deepseek-official"
					? JSON.stringify([provider, sessionId, officialRoute?.fingerprint ?? "unverified"])
					: provider;
				let flight = providerBalanceFlights.get(flightKey);
				if (flight?.controller.signal.aborted && provider === "deepseek-official") {
					providerBalanceFlights.delete(flightKey);
					flight = null;
				}
				if (!flight) {
					const controller = new AbortController();
					flight = { controller, waiters: 0, settled: false, promise: null, provider, sessionId, authorizers: new Set() };
					const providerSignal = provider === "deepseek-official" ? controller.signal : undefined;
					flight.promise = Promise.resolve()
						.then(() => getSelectedProviderBalance(
							connectionCtx,
							ctx,
							provider,
							request,
							providerSignal,
							officialRoute,
							getBalanceGenerations,
							officialRouteChangeTracking,
							() => [...flight.authorizers].some((authorize) => authorize()),
							revalidateSelection
						))
						.catch(() => ({ balances: { CNY: null, USD: null }, error: "balance-unavailable" }))
						.finally(() => {
							flight.settled = true;
							if (providerBalanceFlights.get(flightKey) === flight) providerBalanceFlights.delete(flightKey);
						});
					providerBalanceFlights.set(flightKey, flight);
				}
				const authorize = () => isSelectionCurrent();
				flight.authorizers.add(authorize);
				flight.waiters += 1;
				let outcome;
				try {
					outcome = await raceWithAbortAndTimeout(flight.promise, signal, BALANCE_OPERATION_TIMEOUT_MS);
				} finally {
					flight.authorizers.delete(authorize);
					flight.waiters = Math.max(0, flight.waiters - 1);
					if (flight.waiters === 0 && !flight.settled && provider === "deepseek-official") {
						flight.controller.abort();
					}
				}
				if (outcome.status === "aborted") return { balances: { CNY: null, USD: null }, error: "request-cancelled" };
				if (outcome.status === "timeout") return { balances: { CNY: null, USD: null }, error: "balance-timeout" };
				if (outcome.status !== "fulfilled") return { balances: { CNY: null, USD: null }, error: "balance-unavailable" };
				return outcome.value;
			};
			const getBalanceResult = async (signal, request, payload) => {
				if (!balanceEnabled) {
					return { ok: true, value: { enabled: false, provider: null, balances: { CNY: null, USD: null }, error: null } };
				}
				let lease = null;
				let selected = null;
				let officialRoute = null;
				let responseLeaseHandedOff = false;
				const operation = (async () => {
					const sessionId = payload?.sessionId;
					if (typeof sessionId !== "string" || !sessionSelectionChangeTracking || !sessionLifecycleChangeTracking) {
						return balanceFailure("session-change-monitor-unavailable");
					}
					lease = acquireSessionSelectionLease(sessionId);
					selected = await resolveEffectiveBalanceProvider(connectionCtx, sessionId, signal, lease, getBalanceGenerations);
					if (!selected.provider) return balanceFailure(selected.error);
					const isSelectionCurrent = () => lease.isCurrent()
						&& (selected.source !== "default" || selected.defaultGeneration === settingsDocumentGeneration);
					const revalidateSelection = async () => {
						if (!isSelectionCurrent()) return false;
						const current = await resolveEffectiveBalanceProvider(connectionCtx, sessionId, signal, lease, getBalanceGenerations);
						return isSelectionCurrent() && sameEffectiveBalanceSelection(selected, current);
					};
					if (!isSelectionCurrent()) return balanceFailure("selection-changed", null);
					if (selected.provider === "deepseek-official") {
						const resolvedRoute = resolveOfficialBalanceRoute(ctx, getBalanceGenerations, officialRouteChangeTracking);
						if (!resolvedRoute.route) return balanceFailure(resolvedRoute.error, selected.provider);
						officialRoute = resolvedRoute.route;
					}
					const result = await getProviderBalance(
						selected.provider,
						request,
						signal,
						officialRoute,
						sessionId,
						isSelectionCurrent,
						revalidateSelection
					);
					if (result.error === "request-cancelled") return balanceFailure(result.error, selected.provider);
					if (!isSelectionCurrent()) return balanceFailure("selection-changed", null);
					const stillSelected = await revalidateSelection();
					if (!stillSelected) return balanceFailure("selection-changed", null);
					if (result.error) warnBalanceFailure(result.error);
					return {
						ok: true,
						value: {
							enabled: true,
							provider: selected.provider,
							balances: result.balances,
							error: result.error,
							...(officialRoute ? { balanceGeneration: officialRoute.balanceGeneration } : {})
						}
					};
				})();
				const outcome = await raceWithAbortAndTimeout(operation, signal, BALANCE_OPERATION_TIMEOUT_MS);
				try {
					if (outcome.status !== "fulfilled") {
						lease?.invalidate();
						if (outcome.status === "aborted") return balanceFailure("request-cancelled");
						if (outcome.status === "timeout") return balanceFailure("balance-timeout");
						return balanceFailure("balance-unavailable");
					}
					responseLeaseHandedOff = true;
					return {
						finalize() {
							if (outcome.value?.value?.error) return outcome.value;
							if (signal?.aborted) return balanceFailure("request-cancelled", selected?.provider ?? null);
							if (lease && !lease.isCurrent()) return balanceFailure("selection-changed", null);
							if (selected?.source === "default" && selected.defaultGeneration !== settingsDocumentGeneration) {
								return balanceFailure("selection-changed", null);
							}
							if (officialRoute) {
								const currentRoute = resolveOfficialBalanceRoute(ctx, getBalanceGenerations, officialRouteChangeTracking);
								if (!currentRoute.route || currentRoute.route.fingerprint !== officialRoute.fingerprint) {
									return balanceFailure(currentRoute.error ?? "official-route-changed", selected?.provider ?? null);
								}
							}
							return outcome.value;
						},
						release() {
							lease?.release();
						}
					};
				} finally {
					if (!responseLeaseHandedOff) lease?.release();
				}
			};
			const balanceFailure = (error, provider = null) => {
				if (error !== "request-cancelled") warnBalanceFailure(error);
				return { ok: true, value: { enabled: true, provider, balances: { CNY: null, USD: null }, error } };
			};
			const warnBalanceFailure = (error) => {
				try {
					if (typeof ctx.logger === "function") ctx.logger("usage-scope").warn(`balance query failed: ${error}`);
				} catch {
					// Logging must not turn an unavailable balance into a Host failure.
				}
			};
			const getSessionDailyCost = async (force = false, requestedTimeZone, requestedSessionId, signal) => {
				const timeZone = resolveTimeZone(requestedTimeZone);
				if (!timeZone) return sessionDailyResponseForClient({ status: "unavailable", date: null, timeZone: null, sessionCount: 0 }, requestedSessionId);
				const formatter = dateKeyFormatter(timeZone);
				const date = dateKeyFromFormatter(Date.now(), formatter);
				if (!date) return sessionDailyResponseForClient({ status: "unavailable", date: null, timeZone, sessionCount: 0 }, requestedSessionId);
				const unavailable = { status: "unavailable", date, timeZone, sessionCount: 0 };
				if (!costEnabled || signal?.aborted) return sessionDailyResponseForClient(unavailable, requestedSessionId);
				const cacheKey = `${timeZone}\u0000${date}`;
				if (force) invalidateUsageScopeCaches(["local"], null, cacheKey);
				let sessionQuery;
				try {
					sessionQuery = typeof connectionCtx.get === "function"
						? connectionCtx.get("sessionQuery")
						: connectionCtx.sessionQuery;
				} catch {
					sessionQuery = null;
				}
			const result = await sessionDailyCache.read(cacheKey, force, signal,
					async (operationSignal) => {
						const services = getUsageServices(sessionQuery);
						return usageReader.settle(services, { priority: "local", everyLog: true, localCache, parallelReader }, operationSignal, unavailable,
							(cuts) => aggregateSessionDailyCost(sessionQuery, date, timeZone, peakHours, activeCurrencies, table,
								null, operationSignal, usageReader, services, cuts),
							(result) => result.status !== "unavailable");
					},
					unavailable, typeof sessionQuery?.observeSession === "function" && !!getUsageServices(sessionQuery).sessions);
				return sessionDailyResponseForClient(result, requestedSessionId);
			};
			const getUsageScopesScoped = async (force, requestedTimeZone, requestedSessionId, scopes, signal) => {
				const timeZone = resolveTimeZone(requestedTimeZone);
				if (!timeZone) return unavailableUsageScopes(null, null, scopes);
				const formatter = dateKeyFormatter(timeZone);
				const date = dateKeyFromFormatter(Date.now(), formatter);
				if (!date) return unavailableUsageScopes(null, timeZone, scopes);
				if (!costEnabled) return unavailableUsageScopes(date, timeZone, scopes);
				if (typeof requestedSessionId !== "string"
					|| requestedSessionId.trim().length === 0
					|| requestedSessionId.length > 256) {
					return unavailableUsageScopes(date, timeZone, scopes);
				}
				const includeRoot = scopes.includes("session") || scopes.includes("tree");
				const localKey = `${timeZone}\u0000${date}`;
				const rootKey = `${requestedSessionId}\u0000${localKey}`;
				const cacheKey = includeRoot ? rootKey : localKey;
				const selection = ["session", "tree", "local"].filter((scope) => scopes.includes(scope)).join(",");
				const cache = usageScopeCaches.get(selection);
				const unavailable = unavailableUsageScopes(date, timeZone, scopes);
				if (signal?.aborted) return unavailable;
				if (force) {
					// Invalidate overlapping legacy combinations, not another
					// independent scope's cache or flight. Local is shared by roots.
					sessionDailyCache.invalidate((key) => key === localKey);
					invalidateUsageScopeCaches(scopes, rootKey, localKey);
				}
				let sessionQuery = null;
				let subagents = null;
				try {
					sessionQuery = typeof connectionCtx.get === "function"
						? connectionCtx.get("sessionQuery")
						: connectionCtx.sessionQuery;
				} catch {
					sessionQuery = null;
				}
				if (scopes.includes("tree")) {
					try {
						subagents = typeof connectionCtx.get === "function"
							? connectionCtx.get("subagents")
							: connectionCtx.subagents;
					} catch {
						subagents = null;
					}
				}
				return cache.read(cacheKey, force, signal, async (operationSignal) => {
					const services = getUsageServices(sessionQuery, subagents);
					return usageReader.settle(services, { everyLog: !includeRoot, localCache, parallelReader }, operationSignal, unavailable, (cuts) => aggregateUsageScopes({
					sessionQuery,
					subagents,
					reader: usageReader,
					services,
					cuts,
					rootSessionId: requestedSessionId,
					date,
					timeZone,
					peakHours,
					currencies: activeCurrencies,
					table,
					signal: operationSignal,
					scopes
					}), (result) => scopes.every((scope) => result[scope]?.status !== "unavailable"));
				}, unavailable, typeof sessionQuery?.observeSession === "function" && !!getUsageServices(sessionQuery).sessions);
			};
			const getUsageServices = (query, subagents) => {
				if (typeof connectionCtx.inject === "function") {
					return { ...usageServices, query: usageServices.query ?? query,
						subagents: usageServices.subagents ?? subagents };
				}
				const get = (name) => {
					try { return typeof connectionCtx.get === "function" ? connectionCtx.get(name) : connectionCtx[name]; }
					catch { return null; }
				};
				return { query, subagents, sessions: get("sessions"), persistence: get("sessionPersistence"),
					projections: get("sessionProjections"), data: get("sessionData"), ...(localCache || parallelReader ? { packages: get("pluginPackages") } : {}) };
			};
			const getUsageScopes = (force = false, requestedTimeZone, requestedSessionId, signal) =>
				getUsageScopesScoped(force, requestedTimeZone, requestedSessionId, ["session", "tree", "local"], signal);
			connectionCtx.effect(() => connection.fetch.register({
				path: "/api/usage-scope/getBalance",
				methods: ["POST"],
				requestBody: "buffered",
				fetch: async (request) => {
					let message;
					try {
						message = await request.json();
					} catch {
						return new Response("body is not JSON", { status: 400 });
					}
					if (message?.type !== "client-request" || typeof message.rpcId !== "string" || message.method !== "usage-scope/getBalance") {
						return new Response("invalid balance RPC request", { status: 400 });
					}
					let balanceOutcome;
					try {
						balanceOutcome = await getBalanceResult(request.signal, request, message.payload);
						const result = typeof balanceOutcome?.finalize === "function"
							? balanceOutcome.finalize()
							: balanceOutcome;
						return Response.json({
							type: "server-response",
							rpcId: message.rpcId,
							result
						});
					} finally {
						balanceOutcome?.release?.();
					}
				}
			}), "usage-scope: balance endpoint");
			connectionCtx.effect(() => connection.fetch.register({
				path: "/api/usage-scope/getSessionDailyCost",
				methods: ["POST"],
				requestBody: "buffered",
				fetch: async (request) => {
					let message;
					try {
						message = await request.json();
					} catch {
						return new Response("body is not JSON", { status: 400 });
					}
					if (message?.type !== "client-request" || typeof message.rpcId !== "string" || message.method !== "usage-scope/getSessionDailyCost") {
						return new Response("invalid session daily cost RPC request", { status: 400 });
					}
					return Response.json({
						type: "server-response",
						rpcId: message.rpcId,
						result: { ok: true, value: await getSessionDailyCost(
							message.payload?.force === true,
							message.payload?.timeZone,
							message.payload?.sessionId,
							request.signal
						) }
					});
				}
			}), "usage-scope: session daily cost endpoint");
			connectionCtx.effect(() => connection.fetch.register({
				path: "/api/usage-scope/getUsageScopes",
				methods: ["POST"],
				requestBody: "buffered",
				fetch: async (request) => {
					let message;
					try {
						message = await request.json();
					} catch {
						return new Response("body is not JSON", { status: 400 });
					}
					if (message?.type !== "client-request" || typeof message.rpcId !== "string" || message.method !== "usage-scope/getUsageScopes") {
						return new Response("invalid usage scopes RPC request", { status: 400 });
					}
					const requestedScopes = normalizeUsageScopeSelection(message.payload?.scopes);
					if (requestedScopes === null) return new Response("invalid usage scopes RPC request", { status: 400 });
					const value = requestedScopes === void 0
						? await getUsageScopes(
							message.payload?.force === true,
							message.payload?.timeZone,
							message.payload?.sessionId,
							request.signal
						)
						: await getUsageScopesScoped(
							message.payload?.force === true,
							message.payload?.timeZone,
							message.payload?.sessionId,
							requestedScopes,
							request.signal
						);
					// Not part of the cached value: the state can change without a new total.
					const shown = value.local && Object.keys(acceleration).length
						? { ...value, local: { ...value.local, acceleration } } : value;
					return Response.json({
						type: "server-response",
						rpcId: message.rpcId,
						result: { ok: true, value: shown }
					});
				}
			}), "usage-scope: usage scopes endpoint");
			// Prices and public announcement data only; the client asks when
			// the price history view is opened.
			connectionCtx.effect(() => connection.fetch.register({
				path: "/api/usage-scope/getPriceHistory",
				methods: ["POST"],
				requestBody: "buffered",
				fetch: async (request) => {
					let message;
					try {
						message = await request.json();
					} catch {
						return new Response("body is not JSON", { status: 400 });
					}
					if (message?.type !== "client-request" || typeof message.rpcId !== "string" || message.method !== "usage-scope/getPriceHistory") {
						return new Response("invalid price history RPC request", { status: 400 });
					}
					return Response.json({
						type: "server-response",
						rpcId: message.rpcId,
						result: { ok: true, value: priceHistory(table, activeCurrencies) }
					});
				}
			}), "usage-scope: price history endpoint");
		});
	}
}

function isProjectionRecord(value) {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isValidSessionProjectionCursor(value) {
	return Number.isSafeInteger(value) && value >= -1 && !Object.is(value, -0);
}

/**
 * Resolve the DeepSeek API key through DSH's credentials capability. The
 * service owns its storage and environment precedence; this plugin does not
 * read DSH credential files or process environment directly. Returns only a
 * Host-local key or a sanitized failure code; callers never switch providers.
 */
/** Resolve the Host-authoritative model provider without activating an Agent. */
async function resolveEffectiveBalanceProvider(connectionCtx, sessionId, signal, lease, getGenerations) {
	if (typeof sessionId !== "string" || sessionId.trim().length === 0 || sessionId.length > 256) {
		return { provider: null, error: "session-id-invalid" };
	}
	if (!lease?.isCurrent?.()) return { provider: null, error: "selection-changed" };
	if (signal?.aborted) return { provider: null, error: "request-cancelled" };
	const controller = getConnectionService(connectionCtx, "sessionController");
	if (typeof controller?.projections !== "function") {
		return { provider: null, error: "session-authority-unavailable" };
	}
	const projectionOutcome = await raceWithAbortAndTimeout(
		Promise.resolve().then(() => controller.projections({ sessionId }, signal)),
		signal,
		SESSION_SELECTION_TIMEOUT_MS
	);
	if (projectionOutcome.status === "aborted") return { provider: null, error: "request-cancelled" };
	if (projectionOutcome.status === "timeout") return { provider: null, error: "session-selection-timeout" };
	if (projectionOutcome.status !== "fulfilled") {
		return { provider: null, error: "session-unavailable" };
	}
	const projection = projectionOutcome.value;
	if (projection === null) return { provider: null, error: "session-unavailable" };
	if (!isProjectionRecord(projection)) return { provider: null, error: "session-projection-invalid" };
	if (Object.hasOwn(projection, "kind")) {
		if (projection.kind === "migration-required") {
			return { provider: null, error: "session-projection-migration-required" };
		}
		if (projection.kind !== "sequenced") return { provider: null, error: "session-projection-invalid" };
	}
	if (!Object.hasOwn(projection, "asOfSeq")
		|| !isValidSessionProjectionCursor(projection.asOfSeq)
		|| !Object.hasOwn(projection, "values")
		|| !isProjectionRecord(projection.values)) {
		return { provider: null, error: "session-projection-invalid" };
	}
	if (!lease.isCurrent()) return { provider: null, error: "selection-changed" };

	const selectionState = projection.values.modelSelection;
	if (!selectionState || typeof selectionState !== "object"
		|| !Object.hasOwn(selectionState, "next") || !Object.hasOwn(selectionState, "lastUsed")) {
		return { provider: null, error: "model-selection-unavailable" };
	}
	let selection = selectionState.next ?? selectionState.lastUsed;
	let source = "session";
	let defaultGeneration = null;
	if (selection === null || selection === undefined) {
		const beforeDefaultRead = getGenerations().settings;
		const defaultModel = getConnectionService(connectionCtx, "agentDefaultModel");
		if (typeof defaultModel?.currentSelection !== "function") {
			return { provider: null, error: "default-model-unavailable" };
		}
		try {
			selection = defaultModel.currentSelection();
		} catch {
			return { provider: null, error: "default-model-unavailable" };
		}
		if (!lease.isCurrent() || beforeDefaultRead !== getGenerations().settings) {
			return { provider: null, error: "selection-changed" };
		}
		source = "default";
		defaultGeneration = beforeDefaultRead;
	}
	if (!lease.isCurrent()) return { provider: null, error: "selection-changed" };
	if (!selection || typeof selection !== "object"
		|| typeof selection.provider !== "string" || selection.provider.trim().length === 0
		|| typeof selection.model !== "string" || selection.model.trim().length === 0) {
		return { provider: null, error: "model-selection-invalid" };
	}
	if (selection.provider !== "deepseek-account" && selection.provider !== "deepseek-official") {
		return { provider: null, error: "unsupported-provider" };
	}
	return {
		provider: selection.provider,
		selection: {
			provider: selection.provider,
			model: selection.model,
			reasoningEffort: typeof selection.reasoningEffort === "string" ? selection.reasoningEffort : null
		},
		source,
		defaultGeneration,
		selectionRevision: projection.asOfSeq,
		selectionGeneration: lease.generation,
		error: null
	};
}

function sameEffectiveBalanceSelection(left, right) {
	return Boolean(left?.provider && right?.provider
		&& left.provider === right.provider
		&& left.source === right.source
		&& left.selection?.provider === right.selection?.provider
		&& left.selection?.model === right.selection?.model
		&& left.selection?.reasoningEffort === right.selection?.reasoningEffort
		&& left.selectionGeneration === right.selectionGeneration
		&& left.defaultGeneration === right.defaultGeneration);
}

/** Resolve the official adapter configuration from DSH's Host-owned APIs. */
function resolveOfficialBalanceRoute(hostCtx, getGenerations, canTrackChanges) {
	if (!canTrackChanges) return { route: null, error: "official-route-monitor-unavailable" };
	const before = getGenerations();
	const llm = getConnectionService(hostCtx, "llm");
	const settings = getConnectionService(hostCtx, "settings");
	if (typeof llm?.listProviders !== "function"
		|| typeof llm?.listConfigurableProviders !== "function"
		|| typeof settings?.describe !== "function") {
		return { route: null, error: "official-route-configuration-unavailable" };
	}

	let providers;
	let configurableProviders;
	let descriptors;
	try {
		providers = llm.listProviders();
		configurableProviders = llm.listConfigurableProviders();
		descriptors = settings.describe({ redactSecrets: true });
	} catch {
		return { route: null, error: "official-route-configuration-unavailable" };
	}
	const after = getGenerations();
	if (before.llm !== after.llm || before.settings !== after.settings
		|| before.credential !== after.credential || before.balance !== after.balance) {
		return { route: null, error: "official-route-changed" };
	}
	if (!Array.isArray(providers) || !Array.isArray(configurableProviders) || !Array.isArray(descriptors)) {
		return { route: null, error: "official-route-configuration-unavailable" };
	}

	const activeRoutes = providers.filter((provider) => provider?.id === "deepseek-official");
	const configuredRoutes = configurableProviders.filter((provider) => provider?.provider === "deepseek-official");
	if (activeRoutes.length !== 1 || configuredRoutes.length !== 1
		|| !(["DeepSeek", "DeepSeek API"].includes(activeRoutes[0]?.name)
			&& activeRoutes[0].name === configuredRoutes[0]?.displayName)
		|| !Array.isArray(configuredRoutes[0]?.settingsPath)
		|| configuredRoutes[0].settingsPath.length !== 0
		|| !OFFICIAL_SETTINGS_NAMESPACES.has(configuredRoutes[0]?.settingsNs)) {
		return { route: null, error: "official-provider-unavailable" };
	}

	const settingsNamespace = configuredRoutes[0].settingsNs;
	const matchingDescriptors = descriptors.filter((descriptor) => descriptor?.ns === settingsNamespace);
	if (matchingDescriptors.length !== 1) return { route: null, error: "official-config-unavailable" };
	const descriptor = matchingDescriptors[0];
	if (descriptor.applies !== "live" || !Number.isSafeInteger(descriptor.revision) || descriptor.revision < 0
		|| !descriptor.value || typeof descriptor.value !== "object" || Array.isArray(descriptor.value)) {
		return { route: null, error: "official-config-unavailable" };
	}

	const config = descriptor.value;
	const credentialRef = config.apiKeyEnv ?? "DEEPSEEK_API_KEY";
	if (typeof credentialRef !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(credentialRef)) {
		return { route: null, error: "official-credential-reference-invalid" };
	}

	let effectiveBaseURL;
	if (config.baseURL !== undefined && config.baseURL !== null) {
		if (typeof config.baseURL !== "string") return { route: null, error: "official-config-unavailable" };
		effectiveBaseURL = config.baseURL;
	} else {
		const environment = getConnectionService(hostCtx, "launchEnvironment");
		if (typeof environment?.get !== "function") {
			return { route: null, error: "official-environment-unavailable" };
		}
		try {
			const entry = environment.get(OFFICIAL_BASE_URL_ENV);
			if (entry !== undefined && typeof entry?.value !== "string") {
				return { route: null, error: "official-environment-unavailable" };
			}
			effectiveBaseURL = entry?.value ?? OFFICIAL_MESSAGES_BASE_URL;
		} catch {
			return { route: null, error: "official-environment-unavailable" };
		}
	}
	let canonicalBaseURL;
	try {
		canonicalBaseURL = new URL(effectiveBaseURL).href;
		if (canonicalBaseURL !== OFFICIAL_MESSAGES_BASE_URL) {
			return { route: null, error: "official-endpoint-unverified" };
		}
	} catch {
		return { route: null, error: "official-endpoint-unverified" };
	}

	const fingerprint = JSON.stringify([
		activeRoutes[0].id,
		activeRoutes[0].name,
		configuredRoutes[0].provider,
		configuredRoutes[0].displayName,
		settingsNamespace,
		configuredRoutes[0].settingsPath,
		descriptor.revision,
		canonicalBaseURL,
		credentialRef,
		after.llm,
		after.settings,
		after.credential,
		after.balance
	]);
	return {
		route: Object.freeze({
			credentialRef,
			fingerprint,
			settingsNamespace,
			revision: descriptor.revision,
			balanceGeneration: after.balance,
			credentialGeneration: after.credential
		}),
		error: null
	};
}

function officialBalanceRouteIsCurrent(hostCtx, routeSnapshot, getGenerations, canTrackChanges) {
	if (!routeSnapshot) return false;
	const current = resolveOfficialBalanceRoute(hostCtx, getGenerations, canTrackChanges);
	return current.route !== null && current.route.fingerprint === routeSnapshot.fingerprint;
}

/** Dispatch to exactly the selected DSH-owned balance service. */
async function getSelectedProviderBalance(connectionCtx, hostCtx, provider, request, signal, officialRoute, getGenerations, canTrackChanges, isAuthorized, revalidateSelection) {
	if (provider === "deepseek-account") {
		const account = getConnectionService(connectionCtx, "deepseekAccount");
		if (!account) return { balances: { CNY: null, USD: null }, error: "account-provider-unavailable" };
		let getBalance;
		try {
			getBalance = account.getBalance;
		} catch {
			return { balances: { CNY: null, USD: null }, error: "account-provider-unavailable" };
		}
		if (typeof getBalance !== "function") {
			return { balances: { CNY: null, USD: null }, error: "account-provider-unavailable" };
		}
		if (!isAuthorized()) return { balances: { CNY: null, USD: null }, error: "selection-changed" };
		let pendingBalance;
		try {
			// Keep this authorization check adjacent to the DSH service dispatch.
			pendingBalance = getBalance.call(account, accountClientMetadata(request));
		} catch {
			return { balances: { CNY: null, USD: null }, error: "account-balance-failed" };
		}
		const balance = await raceWithAbortAndTimeout(
			Promise.resolve(pendingBalance),
			signal,
			ACCOUNT_BALANCE_TIMEOUT_MS
		);
		if (balance.status === "aborted") return { balances: { CNY: null, USD: null }, error: "request-cancelled" };
		if (balance.status === "timeout") return { balances: { CNY: null, USD: null }, error: "account-balance-timeout" };
		if (balance.status !== "fulfilled") return { balances: { CNY: null, USD: null }, error: "account-balance-failed" };
		return accountBalanceToBalances(balance.value);
	}

	if (provider === "deepseek-official") {
		if (!isAuthorized()) return { balances: { CNY: null, USD: null }, error: "selection-changed" };
		if (!officialBalanceRouteIsCurrent(hostCtx, officialRoute, getGenerations, canTrackChanges)) {
			return { balances: { CNY: null, USD: null }, error: "official-route-changed" };
		}
		const credentials = getConnectionService(connectionCtx, "credentials");
		if (!isAuthorized()) return { balances: { CNY: null, USD: null }, error: "selection-changed" };
		if (!officialBalanceRouteIsCurrent(hostCtx, officialRoute, getGenerations, canTrackChanges)) {
			return { balances: { CNY: null, USD: null }, error: "official-route-changed" };
		}
		const resolved = await resolveBalanceKey(credentials, officialRoute.credentialRef, signal, () => {
			if (!isAuthorized()) return "selection-changed";
			return officialBalanceRouteIsCurrent(hostCtx, officialRoute, getGenerations, canTrackChanges)
				? true
				: "official-route-changed";
		});
		if (!resolved.apiKey) return { balances: { CNY: null, USD: null }, error: resolved.error };
		if (!await revalidateSelection()) {
			return { balances: { CNY: null, USD: null }, error: "selection-changed" };
		}
		if (!isAuthorized()) return { balances: { CNY: null, USD: null }, error: "selection-changed" };
		if (!officialBalanceRouteIsCurrent(hostCtx, officialRoute, getGenerations, canTrackChanges)) {
			return { balances: { CNY: null, USD: null }, error: "official-route-changed" };
		}
		return fetchBalance(resolved.apiKey, signal, () => {
			if (!officialBalanceRouteIsCurrent(hostCtx, officialRoute, getGenerations, canTrackChanges)) {
				return "official-route-changed";
			}
			return isAuthorized() ? true : "selection-changed";
		});
	}
	return { balances: { CNY: null, USD: null }, error: "unsupported-provider" };
}

/** Resolve one Promise with an abort and wall-clock bound, consuming late failures. */
function raceWithAbortAndTimeout(value, signal, timeoutMs, onAbort, onTimeout) {
	return new Promise((resolve) => {
		let settled = false;
		let timer = null;
		const finish = (status, result) => {
			if (settled) return;
			settled = true;
			if (timer !== null) clearTimeout(timer);
			signal?.removeEventListener?.("abort", abort);
			resolve(result === undefined ? { status } : { status, value: result });
		};
		const abort = () => {
			try { onAbort?.(); } catch { /* Cancellation remains best effort. */ }
			finish("aborted");
		};
		if (signal?.aborted) {
			abort();
			return;
		}
		signal?.addEventListener?.("abort", abort, { once: true });
		if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
			timer = setTimeout(() => {
				try { onTimeout?.(); } catch { /* The timeout result is still enforced. */ }
				finish("timeout");
			}, timeoutMs);
		}
		Promise.resolve(value).then(
			(result) => finish("fulfilled", result),
			() => finish("rejected")
		);
	});
}

async function resolveBalanceKey(credentials, credentialRef, signal, verifyBeforeResolve) {
	let resolve;
	try {
		resolve = credentials?.resolve;
	} catch {
		return { apiKey: "", error: "credentials-unavailable" };
	}
	if (typeof resolve !== "function") return { apiKey: "", error: "credentials-unavailable" };
	if (signal?.aborted) return { apiKey: "", error: "request-cancelled" };
	if (typeof verifyBeforeResolve === "function") {
		const verification = verifyBeforeResolve();
		if (verification !== true) {
			return { apiKey: "", error: typeof verification === "string" ? verification : "official-route-changed" };
		}
	}
	let pending;
	try {
		pending = resolve.call(credentials, credentialRef);
	} catch {
		return { apiKey: "", error: "credentials-unavailable" };
	}
	const outcome = await raceWithAbortAndTimeout(
		Promise.resolve(pending),
		signal,
		SESSION_SELECTION_TIMEOUT_MS
	);
	if (outcome.status === "aborted") return { apiKey: "", error: "request-cancelled" };
	if (outcome.status === "timeout") return { apiKey: "", error: "credentials-timeout" };
	if (outcome.status !== "fulfilled") return { apiKey: "", error: "credentials-unavailable" };
	const apiKey = typeof outcome.value?.value === "string" && outcome.value.value.trim().length > 0
		? outcome.value.value
		: "";
	return apiKey ? { apiKey, error: null } : { apiKey: "", error: "missing-api-key" };
}

/** Read only the selected DSH service; lookup failures stay local to the query. */
function getConnectionService(connectionCtx, name) {
	try {
		return typeof connectionCtx?.get === "function" ? connectionCtx.get(name) : null;
	} catch {
		return null;
	}
}

export { apply, Config };
// Cordis loads a package's host plugin via its default export; expose it as
// an OBJECT (name/inject/apply/Config) so the loader preserves the `inject`
// metadata — a bare function default would drop `inject`, and cordis rejects
// `ctx.sessionProjections` access with "cannot get property without inject".
const plugin = { name, inject, Config, apply };
export default plugin;

/**
 * Call the official DeepSeek `/user/balance` endpoint and pick the total
 * available (`total_balance`) per currency. Never throws: on any failure it resolves
 * `{ balances: {CNY:null,USD:null}, error }`. Runs HOST-side (the browser asks
 * via the authenticated `/api` route and never holds the API key). Requests
 * can reach only the fixed official URL and redirects are rejected.
 */
async function fetchBalance(apiKey, signal, verifyRoute) {
	const empty = { balances: { CNY: null, USD: null }, error: null };
	if (!apiKey) return { ...empty, error: "missing-api-key" };
	const controller = new AbortController();
	const work = Promise.resolve().then(async () => {
		const routeCheck = typeof verifyRoute === "function" ? verifyRoute() : false;
		if (routeCheck !== true) {
			return { ...empty, error: typeof routeCheck === "string" ? routeCheck : "official-route-changed" };
		}
		const res = await fetch(OFFICIAL_BALANCE_URL, {
			headers: { Authorization: `Bearer ${apiKey}` },
			signal: controller.signal,
			redirect: "error"
		});
		if (!res.ok) return { ...empty, error: `http-${res.status}` };
		const parsed = await readBoundedBalanceJson(res, controller.signal);
		if (parsed.error) return { ...empty, error: parsed.error };
		const json = parsed.value;
		if (!json || typeof json !== "object" || Array.isArray(json) || !Array.isArray(json.balance_infos)) {
			return { ...empty, error: "invalid-response" };
		}
		const infos = json.balance_infos;
		const balances = { CNY: null, USD: null };
		for (const info of infos) {
			const cur = String(info?.currency ?? "").toUpperCase();
			if (cur === "CNY" || cur === "USD") balances[cur] = nonneg(info?.total_balance);
		}
		return { balances, error: null };
	});
	const outcome = await raceWithAbortAndTimeout(
		work,
		signal,
		OFFICIAL_BALANCE_TIMEOUT_MS,
		() => controller.abort(),
		() => controller.abort()
	);
	if (outcome.status === "aborted") return { ...empty, error: "request-cancelled" };
	if (outcome.status === "timeout") return { ...empty, error: "official-balance-timeout" };
	if (outcome.status !== "fulfilled") return { ...empty, error: "fetch-failed" };
	return outcome.value;
}

/** Read actual response bytes incrementally and stop as soon as the cap is crossed. */
async function readBoundedBalanceJson(response, signal) {
	const empty = { value: null, error: "invalid-response" };
	let reader;
	try {
		reader = response?.body?.getReader?.();
	} catch {
		return empty;
	}
	if (!reader || typeof reader.read !== "function") return empty;
	let byteLength = 0;
	const chunks = [];
	const cancel = () => {
		try { void Promise.resolve(reader.cancel()).catch(() => {}); } catch { /* Cancellation is best effort. */ }
	};
	try {
		signal?.addEventListener?.("abort", cancel, { once: true });
		if (signal?.aborted) cancel();
		for (;;) {
			const part = await reader.read();
			if (part?.done) break;
			const chunk = part?.value;
			if (!ArrayBuffer.isView(chunk) || chunk.BYTES_PER_ELEMENT !== 1
				|| !Number.isSafeInteger(chunk.byteLength) || chunk.byteLength < 0) {
				cancel();
				return empty;
			}
			if (chunk.byteLength > OFFICIAL_BALANCE_MAX_RESPONSE_BYTES - byteLength) {
				cancel();
				return { value: null, error: "response-too-large" };
			}
			byteLength += chunk.byteLength;
			chunks.push(chunk);
		}
		const bytes = new Uint8Array(byteLength);
		let offset = 0;
		for (const chunk of chunks) {
			bytes.set(chunk, offset);
			offset += chunk.byteLength;
		}
		const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
		return { value: JSON.parse(text), error: null };
	} catch {
		return empty;
	} finally {
		signal?.removeEventListener?.("abort", cancel);
		try { reader.releaseLock?.(); } catch { /* The read outcome is already decided. */ }
	}
}

/** Sum DSH's separate recharge and bonus wallet arrays per currency. */
function accountBalanceToBalances(outcome) {
	const balances = { CNY: null, USD: null };
	if (outcome?.status !== "ready" || !Array.isArray(outcome.value) || !Array.isArray(outcome.bonusWallets)) {
		return { balances, error: outcome === null ? "no-account-session" : "account-balance-unavailable" };
	}
	const totals = { CNY: 0, USD: 0 };
	const found = { CNY: false, USD: false };
	const invalid = { CNY: false, USD: false };
	for (const wallet of [...outcome.value, ...outcome.bonusWallets]) {
		const currency = String(wallet?.currency ?? "").toUpperCase();
		if (currency !== "CNY" && currency !== "USD") continue;
		found[currency] = true;
		const amount = nonneg(wallet?.balance);
		if (amount === null) invalid[currency] = true;
		else totals[currency] += amount;
	}
	for (const currency of ["CNY", "USD"]) {
		if (found[currency] && !invalid[currency]) balances[currency] = totals[currency];
	}
	return { balances, error: null };
}

/** AccountClientMetadata contains no secrets; DSH owns account tokens and auth headers. */
function accountClientMetadata(request) {
	let version = "unknown";
	let locale = request?.headers?.get("accept-language") ?? "";
	try {
		version = process.env.DSH_CLIENT_VERSION || version;
		if (!locale) locale = process.env.LANG || "en-US";
	} catch {
		// Keep safe defaults in restricted Host runtimes.
	}
	return {
		version,
		locale: String(locale).split(",", 1)[0].trim() || "en-US",
		timezoneOffsetSeconds: -new Date().getTimezoneOffset() * 60
	};
}

/** Coerce a balance value to a non-negative number. The API returns numeric
 *  strings (e.g. "33.20"); accept both numbers and numeric strings, else null. */
function nonneg(value) {
	let n;
	if (typeof value === "number") {
		n = value;
	} else if (typeof value === "string" && value.trim() !== "") {
		const numeric = value.trim();
		if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(numeric)) return null;
		n = Number(numeric);
	} else {
		return null;
	}
	return Number.isFinite(n) && n >= 0 ? n : null;
}
