import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import { holidaySpansForClient } from "../lib/billing-calendar/index.js";
import { captureLoadedCode, createLocalCache } from "../lib/local-cache.js";
import { createParallelReader } from "../lib/parallel-read.js";
import { bandForTime, costOf, localDayStart, mergePricing, priceHistory } from "../lib/pricing.js";
import * as sessionUsage from "../lib/session-usage.js";
import { applyUsageEvent, cacheHitOf, emptyUsageState } from "../lib/usage.js";

const source = await readFile(new URL("../lib/index.js", import.meta.url), "utf8");
const DOCUMENTED_PEAK_HOURS = Object.freeze([9, 10, 11, 14, 15, 16, 17]);

function makeSchemaStub() {
	return {
		default: makeSchemaStub,
		extend: makeSchemaStub,
		max: makeSchemaStub,
		min: makeSchemaStub,
		natural: makeSchemaStub,
		nonnegative: makeSchemaStub,
		int: makeSchemaStub,
		nullable: makeSchemaStub,
		required: makeSchemaStub,
		strict: makeSchemaStub
	};
}

function loadHostApplyFromSource(overrides = {}) {
	const z = Object.fromEntries(["object", "boolean", "array", "natural", "dict", "any", "string", "union", "const"].map((key) => [key, makeSchemaStub]));
	const zod = Object.fromEntries(["object", "number", "boolean", "array", "enum", "string"].map((key) => [key, makeSchemaStub]));
	const executableSource = source
		.replace(/^import .*;\r?\n/gm, "")
		.replace("export { apply, Config };", "")
		.replace("export default plugin;", "")
		.replace(/^export /gm, "")
		.replace("import.meta.url", JSON.stringify(new URL("../lib/index.js", import.meta.url).href))
		+ "\nglobalThis.__applyHostForTest = apply;";
	const context = {
		z,
		zod,
		...sessionUsage,
		createParallelReader,
		localDayStart,
		mergePricing,
		priceHistory,
		captureLoadedCode,
		createLocalCache,
		holidaySpansForClient,
		applyUsageEvent,
		cacheHitOf,
		emptyUsageState,
		Response,
		AbortController,
		TextDecoder,
		URL,
		setTimeout,
		clearTimeout,
		process: { env: {} },
		fetch: (...args) => globalThis.fetch(...args),
		...overrides
	};
	vm.runInNewContext(executableSource, context, { filename: "lib/index.js" });
	return context.__applyHostForTest;
}

async function makeBalanceRoute(options = {}) {
	const { credentials, logs = [], serviceLookups = [] } = options;
	const listeners = new Map();
	const projectionListeners = new Set();
	const disposers = [];
	let projectionReads = 0;
	const modelSelection = options.modelSelection ?? { next: null, lastUsed: null };
	const projectionContract = options.projectionContract ?? "v0.2.0-rc.2";
	const sessionController = options.sessionController === null ? null : {
		async projections({ sessionId }, signal) {
			projectionReads += 1;
			options.onProjectionRead?.(sessionId, projectionReads, signal);
			if (options.projectionError) throw new Error("private projection detail");
			if (options.sessionExists === false) return null;
			if (Object.hasOwn(options, "projectionResponse")) {
				return typeof options.projectionResponse === "function"
					? options.projectionResponse(projectionReads, sessionId)
					: options.projectionResponse;
			}
			const values = Object.hasOwn(options, "projectionValues")
				? typeof options.projectionValues === "function"
					? options.projectionValues(projectionReads, sessionId)
					: options.projectionValues
				: { modelSelection: typeof modelSelection === "function" ? modelSelection(projectionReads, sessionId) : modelSelection };
			const baseline = {
				asOfSeq: typeof options.asOfSeq === "function" ? options.asOfSeq(projectionReads, sessionId) : options.asOfSeq ?? projectionReads,
				values
			};
			if (projectionContract === "v0.2.0-rc.2") return baseline;
			if (projectionContract === "v0.2.1-rc.1") return { kind: "sequenced", ...baseline };
			throw new Error(`Unknown test projection contract: ${projectionContract}`);
		}
	};
	const defaultModel = {
		currentSelection() {
			options.defaultReads?.();
			return typeof options.defaultSelection === "function"
				? options.defaultSelection()
				: options.defaultSelection ?? { provider: options.defaultProvider ?? "deepseek-official", model: "test-model" };
		}
	};
	const account = options.account === null ? null : { ...(options.account ?? {}) };
	const routes = [];
	const connection = {
		fetch: {
			register(options) {
			routes.push(options);
				return () => {};
			}
		}
	};
	const connectionCtx = {
		connection,
		get(name) {
			serviceLookups.push(name);
			options.onConnectionServiceGet?.(name);
			if (name === "sessionController") return sessionController;
			if (name === "agentDefaultModel") return defaultModel;
			if (name === "credentials") return credentials;
			return name === "deepseekAccount" ? account : undefined;
		},
		effect(effect) {
			effect();
		}
	};
	const officialNamespace = options.settingsNamespace ?? "llm-deepseek-api-key";
	const llm = options.llm === null ? null : {
		listProviders() {
			const providers = typeof options.providers === "function" ? options.providers() : options.providers;
			return providers ?? [{ id: "deepseek-official", name: "DeepSeek" }];
		},
		listConfigurableProviders() {
			const providers = typeof options.configurableProviders === "function"
				? options.configurableProviders()
				: options.configurableProviders;
			return providers ?? [{
				provider: "deepseek-official",
				displayName: "DeepSeek",
				settingsNs: officialNamespace,
				settingsPath: []
			}];
		}
	};
	const settings = options.settings === null ? null : {
		describe(describeOptions) {
			options.onSettingsDescribe?.(describeOptions);
			if (options.settingsError) throw new Error("private settings detail");
			if (options.settingsDescriptors !== undefined) {
				return typeof options.settingsDescriptors === "function"
					? options.settingsDescriptors()
					: options.settingsDescriptors;
			}
			const value = typeof options.officialConfig === "function"
				? options.officialConfig()
				: options.officialConfig ?? { apiKeyEnv: "DEEPSEEK_API_KEY" };
			const revision = typeof options.settingsRevision === "function"
				? options.settingsRevision()
				: options.settingsRevision ?? 0;
			return [{
				ns: officialNamespace,
				applies: options.settingsApplies ?? "live",
				revision,
				value
			}];
		}
	};
	const launchEnvironment = options.launchEnvironment === null
		? null
		: options.launchEnvironment ?? { get() { return undefined; } };
	const ctx = {
		sessionProjections: {
			register() {},
			onChanged(listener) { projectionListeners.add(listener); return () => projectionListeners.delete(listener); }
		},
		get(name) {
			if (name === "llm") return llm;
			if (name === "settings") return settings;
			if (name === "launchEnvironment") return launchEnvironment;
			return undefined;
		},
		on(name, listener) {
			const entries = listeners.get(name) ?? new Set();
			entries.add(listener);
			listeners.set(name, entries);
			const dispose = () => entries.delete(listener);
			disposers.push(dispose);
			return dispose;
		},
		effect(effect) {
			const dispose = effect();
			if (typeof dispose === "function") disposers.push(dispose);
			return dispose;
		},
		inject(dependencies, callback) {
			assert.deepEqual(Array.from(dependencies), ["connection"]);
			callback(connectionCtx);
		},
		logger() {
			return { warn: (message) => logs.push(String(message)) };
		}
	};
	const balance = { enabled: options.enabled !== false };
	await applyHost(ctx, {
		cnyEnabled: true,
		usdEnabled: true,
		balance
	});
	const route = routes.find((candidate) => candidate.path === "/api/usage-scope/getBalance");
	assert.ok(route, "Host registers the shared /api balance route");
	assert.equal(route.path, "/api/usage-scope/getBalance");
	assert.deepEqual(Array.from(route.methods), ["POST"]);
	assert.equal(route.requestBody, "buffered");
	route.hostControl = {
		emit(name, ...args) {
			for (const listener of listeners.get(name) ?? []) listener(...args);
		},
		emitProjection(sessionId, key = "modelSelection", value = null, seq = projectionReads) {
			for (const listener of projectionListeners) listener({ id: sessionId }, key, value, seq);
		},
		listenerCounts() {
			return {
				projections: projectionListeners.size,
				host: [...listeners.values()].reduce((count, entries) => count + entries.size, 0)
			};
		},
		dispose() {
			for (const dispose of disposers.splice(0).reverse()) dispose();
		}
	};
	return route;
}

async function makeSessionDailyRoute(sessionQuery) {
	const routes = [];
	const connection = {
		fetch: {
			register(options) {
				routes.push(options);
				return () => {};
			}
		}
	};
	const connectionCtx = {
		connection,
		get(name) {
			return name === "sessionQuery" ? sessionQuery : undefined;
		},
		effect(effect) {
			effect();
		}
	};
	const ctx = {
		sessionProjections: { register() {} },
		inject(_dependencies, callback) {
			callback(connectionCtx);
		}
	};
	await applyHost(ctx, {
		enableCost: true,
		cnyEnabled: true,
		usdEnabled: true,
		peakHours: DOCUMENTED_PEAK_HOURS,
		balance: { enabled: false }
	});
	const route = routes.find((candidate) => candidate.path === "/api/usage-scope/getSessionDailyCost");
	assert.ok(route, "Host registers the authenticated session daily-cost route");
	return route;
}

async function makeUsageScopesRoute(sessionQuery, subagents) {
	const routes = [];
	const connection = {
		fetch: {
			register(options) {
				routes.push(options);
				return () => {};
			}
		}
	};
	const connectionCtx = {
		connection,
		get(name) {
			if (name === "sessionQuery") return sessionQuery;
			if (name === "subagents") return subagents;
			return undefined;
		},
		effect(effect) {
			effect();
		}
	};
	const ctx = {
		sessionProjections: { register() {} },
		inject(_dependencies, callback) {
			callback(connectionCtx);
		}
	};
	await applyHost(ctx, {
		enableCost: true,
		cnyEnabled: true,
		usdEnabled: true,
		peakHours: DOCUMENTED_PEAK_HOURS,
		balance: { enabled: false }
	});
	const route = routes.find((candidate) => candidate.path === "/api/usage-scope/getUsageScopes");
	assert.ok(route, "Host registers the authenticated usage scopes route");
	return route;
}

function makeRpcRequest(route, body, endpoint = "getBalance", signal) {
	const requestBody = typeof body === "string" ? body : JSON.stringify(body);
	return route.fetch(new Request(`http://dsh.test/api/usage-scope/${endpoint}`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: requestBody,
		signal
	}));
}

function deferred() {
	let resolve;
	let reject;
	const promise = new Promise((accept, fail) => { resolve = accept; reject = fail; });
	return { promise, resolve, reject };
}

const VALID_BALANCE_RPC = {
	type: "client-request",
	rpcId: "rpc-balance-1",
	method: "usage-scope/getBalance",
	payload: { sessionId: "session-balance-test" }
};

let applyHost;
let hostConfig;
let hasRealWireSchema = false;
try {
	const hostModule = await import("../lib/index.js");
	applyHost = hostModule.apply;
	hostConfig = hostModule.Config;
	hasRealWireSchema = true;
} catch (error) {
	const missingDeclaredRuntime = error?.code === "ERR_MODULE_NOT_FOUND"
		&& (String(error.message).includes("@deepseek-ai/schemastery") || String(error.message).includes("zod"));
	if (!missingDeclaredRuntime) throw error;
	// Execute the unchanged production module body with only its unavailable
	// schema constructors stubbed; pricing, calendar, and usage functions stay real.
	applyHost = loadHostApplyFromSource();
}

test("projection exposes period configuration and invalidates old cached prices", () => {
	assert.match(source, /peakHours: \[\.\.\.peakHours\]/);
	assert.match(source, /publicHolidaySpans: holidaySpansForClient\(\)/);
	assert.match(source, /publicHolidaySpans: zod\.array/);
	assert.match(source, /stateVersion: 10/);
	assert.match(source, /const transition = applyUsageEvent\(state\.usage, event\);/);
});

test("the declared runtime dependencies activate real wire-schema validation", { skip: !hasRealWireSchema }, () => {
	assert.equal(hasRealWireSchema, true);
});

test("Host projection folds historical holiday usage at valley and wires labeled spans", async () => {
	const projections = [];
	const ctx = {
		sessionProjections: { register: (projection) => projections.push(projection) },
		// Skip the unrelated optional balance-service registration in this fake Host.
		inject: () => {}
	};
	await applyHost(ctx, {
		enableCost: true,
		cnyEnabled: true,
		usdEnabled: false,
		peakHours: [9, 10, 11, 14, 15, 16, 17]
	});
	assert.equal(projections.length, 1);
	const projection = projections[0];
	assert.equal(projection.key, "billingLedger");

	const eventTime = Date.UTC(2026, 8, 25, 1, 0, 0); // 09:00 Beijing on a Friday holiday.
	const usage = { inputTokens: 1_000_000, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 };
	const event = {
		type: "assistant/message",
		time: eventTime,
		data: { usage, message: { source: { model: "deepseek-flash" } } }
	};
	const realNow = Date.now;
	try {
		// If classification used the clock, this would be an ordinary Monday peak hour.
		Date.now = () => Date.UTC(2026, 8, 28, 1, 0, 0);
		const state = projection.apply(projection.init(), event);
		const valleyCost = costOf({ uncachedInputTokens: 1_000_000 }, "deepseek-flash", "valley", ["CNY"], undefined, eventTime);
		const peakCost = costOf({ uncachedInputTokens: 1_000_000 }, "deepseek-flash", "peak", ["CNY"], undefined, eventTime);
		assert.equal(state.cumulative.CNY, valleyCost.CNY);
		assert.notEqual(state.cumulative.CNY, peakCost.CNY);
		assert.equal(state.today.CNY, valleyCost.CNY);

		const view = projection.wire.view(state);
		assert.deepEqual(view.publicHolidaySpans, holidaySpansForClient());
		assert.ok(view.publicHolidaySpans.some((span) => span.startDate === "2026-09-25" && span.endDate === "2026-09-27"));
		assert.ok(view.publicHolidaySpans.every((span) => Object.keys(span).sort().join(",") === "endDate,name,nameEn,startDate"));
		if (hasRealWireSchema) assert.deepEqual(projection.wire.viewSchema.parse(view), view);
	} finally {
		Date.now = realNow;
	}
});

test("Host replay prices a 2027 weekday holiday at valley and publishes its localized span", async () => {
	const projection = await makeBillingProjection({ peakHours: [...DOCUMENTED_PEAK_HOURS] });
	const eventTime = Date.parse("2027-06-09T09:00:00+08:00");
	const event = {
		type: "assistant/message",
		seq: 0,
		time: eventTime,
		data: {
			turn: 1,
			step: 1,
			usage: { inputTokens: 1_000_000, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 },
			message: { source: { kind: "model", provider: "deepseek-official", model: "deepseek-flash" } }
		}
	};
	const rebuilt = projection.apply(projection.init(undefined, 0), event);
	assert.equal(projection.stateVersion, 10);
	assert.equal(rebuilt.cumulative.CNY, 1);
	assert.equal(rebuilt.today.CNY, 1);
	assert.notEqual(rebuilt.cumulative.CNY, costOf({ uncachedInputTokens: 1_000_000 }, "deepseek-flash", "peak", ["CNY"], undefined, eventTime).CNY);
	const view = projection.wire.view(rebuilt);
	assert.deepEqual(view.publicHolidaySpans.find((span) => span.startDate === "2027-06-09"), {
		startDate: "2027-06-09", endDate: "2027-06-09", name: "端午节", nameEn: "Dragon Boat Festival"
	});
	if (hasRealWireSchema) assert.deepEqual(projection.wire.viewSchema.parse(view), view);
});

function makeLifecycleContext(register, onDependent = () => {}) {
	return {
		sessionProjections: { register },
		inject(dependencies, callback) {
			assert.deepEqual(Array.from(dependencies), ["connection"]);
			onDependent();
			callback({
				connection: { fetch: { register: () => () => {} } },
				get() { return undefined; },
				effect(effect) { effect(); }
			});
		}
	};
}

async function makeBillingProjection(overrides = {}) {
	let projection;
	const ctx = {
		sessionProjections: {
			register(definition) {
				projection = definition;
				return () => {};
			}
		},
		inject() {}
	};
	await applyHost(ctx, {
		enableCost: true,
		cnyEnabled: true,
		usdEnabled: false,
		balance: { enabled: false },
		...overrides
	});
	assert.ok(projection, "Host registers the billing projection");
	return projection;
}

function hostStreamUsage(usage) {
	return [{ type: "chunk", time: 0, chunk: { type: "usage", usage } }];
}

function treeSnapshot(id, inheritedEventCount, events, extra = {}) {
	return { session: { id, ...extra }, inheritedEventCount, events };
}

function treeRequestHeader(seq, time, model = "deepseek-flash", provider = "deepseek-official") {
	return {
		type: "request/header",
		seq,
		time,
		data: { header: { config: { provider, model } }, reason: "initial" }
	};
}

function treeMessage(seq, time, usage, model = "deepseek-flash", turn = 1, step = 1) {
	return {
		type: "assistant/message",
		seq,
		time,
		data: {
			turn,
			step,
			usage,
			message: { source: { kind: "model", provider: "deepseek-official", model } },
			stream: []
		}
	};
}

function treeAttempt(seq, time, usage, turn = 1, step = 1) {
	return {
		type: "assistant/attempt",
		seq,
		time,
		data: { turn, step, stream: hostStreamUsage(usage) }
	};
}

function treeRetryStarted(seq, time, turn = 1, step = 1) {
	return { type: "llm/retry-started", seq, time, data: { turn, step, retry: 1, retryId: "retry-1" } };
}

function makeTreeSessionQuery(snapshots) {
	const byId = new Map(snapshots.map((snapshot) => [snapshot.session.id, snapshot]));
	return {
		async listSessions() {
			return snapshots.map((snapshot) => ({ header: { id: snapshot.session.id } }));
		},
		async readSession(id) {
			const snapshot = byId.get(id);
			if (snapshot === undefined) throw new Error(`unreadable test Session ${id}`);
			return snapshot;
		}
	};
}

function makeTreeSubagents(rowsOrError) {
	return {
		async listDescendants() {
			if (rowsOrError instanceof Error) throw rowsOrError;
			return rowsOrError;
		}
	};
}

async function readUsageScopes(route, sessionId, timeZone = "Europe/Paris") {
	const response = await makeRpcRequest(route, {
		type: "client-request",
		rpcId: `rpc-usage-scopes-${sessionId}`,
		method: "usage-scope/getUsageScopes",
		payload: { force: true, timeZone, sessionId }
	}, "getUsageScopes");
	return (await response.json()).result.value;
}

async function readUsageScopesScoped(route, sessionId, scopes, force = true, timeZone = "Europe/Paris") {
	const response = await makeRpcRequest(route, {
		type: "client-request",
		rpcId: `rpc-usage-scopes-scoped-${sessionId}`,
		method: "usage-scope/getUsageScopes",
		payload: { force, timeZone, sessionId, scopes }
	}, "getUsageScopes");
	return { status: response.status, value: response.status === 200 ? (await response.json()).result.value : null };
}

function treeCost(usage, eventTime, model = "deepseek-flash") {
	return costOf({
		uncachedInputTokens: usage.inputTokens ?? 0,
		cacheReadTokens: usage.cacheReadTokens ?? 0,
		cacheWriteTokens: usage.cacheWriteTokens ?? 0,
		outputTokens: usage.outputTokens ?? 0
	}, model, bandForTime(eventTime, [9, 10, 11, 14, 15, 16, 17]), ["CNY", "USD"], undefined, eventTime);
}

test("billingLedger counts own attempt/retry usage and excludes inherited history", async () => {
	const projection = await makeBillingProjection();
	const eventTime = Date.UTC(2026, 8, 25, 1, 0, 0); // Holiday valley.
	const inheritedUsage = { inputTokens: 9_000_000, outputTokens: 9_000 };
	const ownFirstUsage = { inputTokens: 100, outputTokens: 10 };
	const ownReplacedUsage = { inputTokens: 250, outputTokens: 25 };
	const events = [
		{
			type: "assistant/message",
			seq: 0,
			time: eventTime,
			data: { turn: 9, step: 1, usage: inheritedUsage, message: { source: { model: "deepseek-flash" } } }
		},
		{
			type: "assistant/message",
			seq: 1,
			time: eventTime,
			data: { turn: 9, step: 2, usage: inheritedUsage, message: { source: { model: "deepseek-flash" } } }
		},
		{
			type: "request/header",
			seq: 2,
			time: eventTime,
			data: { header: { config: { provider: "deepseek-official", model: "deepseek-flash" } }, reason: "resume" }
		},
		{
			type: "assistant/attempt",
			seq: 3,
			time: eventTime,
			data: { turn: 1, step: 1, stream: hostStreamUsage(ownFirstUsage) }
		},
		{
			type: "llm/retry-started",
			seq: 4,
			time: eventTime,
			data: { turn: 1, step: 1, retry: 1, retryId: "retry-1" }
		},
		{
			type: "assistant/attempt",
			seq: 5,
			time: eventTime,
			data: { turn: 1, step: 1, stream: hostStreamUsage({ inputTokens: 200, outputTokens: 20 }) }
		},
		{
			type: "assistant/message",
			seq: 6,
			time: eventTime,
			data: {
				turn: 1,
				step: 1,
				usage: ownReplacedUsage,
				message: { source: { kind: "model", provider: "deepseek-official", model: "deepseek-flash" } },
				stream: []
			}
		}
	];
	let state = projection.init(undefined, 2);
	for (const event of events) state = projection.apply(state, event);
	assert.deepEqual(state.usage.tokens, {
		uncachedInput: 350,
		cacheRead: 0,
		cacheWrite: 0,
		output: 35,
		reasoning: 0
	});
	const firstCost = costOf({ uncachedInputTokens: 100, outputTokens: 10 }, "deepseek-flash", bandForTime(eventTime, [9, 10, 11, 14, 15, 16, 17]), ["CNY"], undefined, eventTime);
	const replacedCost = costOf({ uncachedInputTokens: 250, outputTokens: 25 }, "deepseek-flash", bandForTime(eventTime, [9, 10, 11, 14, 15, 16, 17]), ["CNY"], undefined, eventTime);
	assert.equal(state.cumulative.CNY, firstCost.CNY + replacedCost.CNY);
	assert.equal(state.today.CNY, firstCost.CNY + replacedCost.CNY);
	assert.equal(state.pricingKnown, true);
	assert.equal(state.usage.usageKnown, true);
	assert.equal(projection.stateVersion, 10);
	if (hasRealWireSchema) assert.deepEqual(projection.stateSchema.parse(state), state);
});

test("the state-version bump refolds the unchanged 0.9.0 Session before continuation", async () => {
	const fixture = JSON.parse(await readFile(new URL("./fixtures/session-0.9.0-projection.json", import.meta.url), "utf8"));
	const previousTimeZone = process.env.TZ;
	process.env.TZ = fixture.session.timeZone;
	try {
		const projection = await makeBillingProjection({
			usdEnabled: true,
			peakHours: [9, 10, 11, 14, 15, 16, 17]
		});
		const saved = fixture.session.savedProjection;
		assert.equal(fixture.sourceRelease, "0.9.0");
		assert.equal(fixture.session.timeZone, "Europe/Paris");
		assert.equal(saved.key, projection.key);
		assert.equal(saved.key, "billingLedger");
		assert.equal(saved.stateVersion, 8);
		assert.equal(projection.stateVersion, 10);
		assert.notEqual(saved.stateVersion, projection.stateVersion);

		let rebuilt = projection.init(undefined, fixture.session.inheritedEventCount);
		for (const event of fixture.session.events) rebuilt = projection.apply(rebuilt, event);
		// The historical fixture remains the original v8 snapshot. The refold
		// adds internal counters while preserving every field it already stored.
		const { unpricedSampleCount, ...legacyState } = JSON.parse(JSON.stringify(rebuilt));
		const { incompleteSampleCount, unreportedReasoningSampleCount, usageFatal, ...legacyUsage } = legacyState.usage;
		assert.deepEqual({ ...legacyState, usage: legacyUsage }, saved.state);
		assert.equal(unpricedSampleCount, 0);
		assert.equal(incompleteSampleCount, 0);
		assert.equal(unreportedReasoningSampleCount, 1, "the historical sample omitted reasoningTokens");
		assert.equal(usageFatal, false);
		if (hasRealWireSchema) assert.deepEqual(projection.stateSchema.parse(rebuilt), rebuilt);

		const continued = projection.apply(rebuilt, fixture.session.nextEvent);
		assert.equal(continued.usage.tokens.uncachedInput, saved.state.usage.tokens.uncachedInput + 400);
		assert.equal(continued.usage.tokens.cacheRead, saved.state.usage.tokens.cacheRead + 100);
		assert.equal(continued.usage.tokens.output, saved.state.usage.tokens.output + 25);
		assert.ok(continued.cumulative.CNY > saved.state.cumulative.CNY);
		assert.equal(projection.wire.view(continued).enabled, true);
	} finally {
		if (previousTimeZone === undefined) delete process.env.TZ;
		else process.env.TZ = previousTimeZone;
	}
});

test("billingLedger keeps attempt usage but reports unknown cost without a model", async () => {
	const projection = await makeBillingProjection();
	const eventTime = Date.now();
	const state = projection.apply(projection.init(), {
		type: "assistant/attempt",
		seq: 0,
		time: eventTime,
		data: { turn: 1, step: 1, stream: hostStreamUsage({ inputTokens: 100, outputTokens: 10 }) }
	});
	assert.deepEqual(state.usage.tokens, {
		uncachedInput: 100,
		cacheRead: 0,
		cacheWrite: 0,
		output: 10,
		reasoning: 0
	});
	assert.equal(state.cumulative.CNY, 0);
	assert.equal(state.pricingKnown, false);
	assert.equal(state.usage.usageKnown, true);
});

test("Local Today uses own attempt/retry usage and excludes inherited history", async () => {
	const sessionId = "session-local-today-fork";
	const eventTime = Date.now();
	const inheritedUsage = { inputTokens: 9_000_000, outputTokens: 9_000 };
	const ownFirstUsage = { inputTokens: 100, outputTokens: 10 };
	const ownReplacedUsage = { inputTokens: 250, outputTokens: 25 };
	const sessionQuery = {
		async listSessions() {
			return [{ header: { id: sessionId, createdAt: 0 } }];
		},
		async readSession(id) {
			assert.equal(id, sessionId);
			return {
				session: { id },
				inheritedEventCount: 2,
				events: [
					{ type: "assistant/message", seq: 0, time: eventTime, data: { turn: 9, step: 1, usage: inheritedUsage, message: { source: { model: "deepseek-flash" } } } },
					{ type: "assistant/message", seq: 1, time: eventTime, data: { turn: 9, step: 2, usage: inheritedUsage, message: { source: { model: "deepseek-flash" } } } },
					{ type: "request/header", seq: 2, time: eventTime, data: { header: { config: { provider: "deepseek-official", model: "deepseek-flash" } }, reason: "resume" } },
					{ type: "assistant/attempt", seq: 3, time: eventTime, data: { turn: 1, step: 1, stream: hostStreamUsage(ownFirstUsage) } },
					{ type: "llm/retry-started", seq: 4, time: eventTime, data: { turn: 1, step: 1, retry: 1, retryId: "retry-1" } },
					{ type: "assistant/attempt", seq: 5, time: eventTime, data: { turn: 1, step: 1, stream: hostStreamUsage({ inputTokens: 200, outputTokens: 20 }) } },
					{ type: "assistant/message", seq: 6, time: eventTime, data: { turn: 1, step: 1, usage: ownReplacedUsage, message: { source: { kind: "model", provider: "deepseek-official", model: "deepseek-flash" } }, stream: [] } }
				]
			};
		}
	};
	const route = await makeSessionDailyRoute(sessionQuery);
	const response = await makeRpcRequest(route, {
		type: "client-request",
		rpcId: "rpc-local-today-fork",
		method: "usage-scope/getSessionDailyCost",
		payload: { force: true, timeZone: "Europe/Paris", sessionId }
	}, "getSessionDailyCost");
	const body = await response.json();
	const firstCost = costOf({ uncachedInputTokens: 100, outputTokens: 10 }, "deepseek-flash", bandForTime(eventTime, [9, 10, 11, 14, 15, 16, 17]), ["CNY", "USD"], undefined, eventTime);
	const replacedCost = costOf({ uncachedInputTokens: 250, outputTokens: 25 }, "deepseek-flash", bandForTime(eventTime, [9, 10, 11, 14, 15, 16, 17]), ["CNY", "USD"], undefined, eventTime);
	assert.equal(body.result.value.status, "ready");
	assert.equal(body.result.value.sessionCount, 1);
	assert.equal(body.result.value.currentSession.status, "ready");
	assert.equal(body.result.value.currentSession.totals.CNY, firstCost.CNY + replacedCost.CNY);
	assert.equal(body.result.value.currentSession.totals.USD, firstCost.USD + replacedCost.USD);
	assert.equal(Object.hasOwn(body.result.value, "tokens"), false);
	assert.equal(Object.hasOwn(body.result.value, "cacheHit"), false);
	assert.equal(Object.hasOwn(body.result.value.currentSession, "tokens"), false);
});

test("Local Today counts an attempt-only Session created before the local date", async () => {
	const sessionId = "session-local-today-attempt-only";
	const eventTime = Date.now();
	const sessionQuery = {
		async listSessions() {
			return [{ header: { id: sessionId, createdAt: 0 } }];
		},
		async readSession(id) {
			return {
				session: { id },
				inheritedEventCount: 0,
				events: [
					{ type: "request/header", seq: 0, time: eventTime, data: { header: { config: { provider: "deepseek-official", model: "deepseek-flash" } }, reason: "initial" } },
					{ type: "assistant/attempt", seq: 1, time: eventTime, data: { turn: 1, step: 1, stream: hostStreamUsage({ inputTokens: 100, outputTokens: 10 }) } }
				]
			};
		}
	};
	const route = await makeSessionDailyRoute(sessionQuery);
	const response = await makeRpcRequest(route, {
		type: "client-request",
		rpcId: "rpc-local-today-attempt",
		method: "usage-scope/getSessionDailyCost",
		payload: { force: true, timeZone: "Europe/Paris", sessionId }
	}, "getSessionDailyCost");
	const body = await response.json();
	assert.equal(body.result.value.status, "ready");
	assert.equal(body.result.value.sessionCount, 1);
	assert.equal(body.result.value.currentSession.status, "ready");
	assert.ok(body.result.value.currentSession.totals.CNY > 0);
});

test("Local Today keeps usage but reports unknown cost when the attempt model is unavailable", async () => {
	const sessionId = "session-local-today-unknown-model";
	const eventTime = Date.now();
	const sessionQuery = {
		async listSessions() {
			return [{ header: { id: sessionId, createdAt: 0 } }];
		},
		async readSession(id) {
			return {
				session: { id },
				inheritedEventCount: 0,
				events: [
					{ type: "assistant/attempt", seq: 0, time: eventTime, data: { turn: 1, step: 1, stream: hostStreamUsage({ inputTokens: 100, outputTokens: 10 }) } }
				]
			};
		}
	};
	const route = await makeSessionDailyRoute(sessionQuery);
	const response = await makeRpcRequest(route, {
		type: "client-request",
		rpcId: "rpc-local-today-unknown-model",
		method: "usage-scope/getSessionDailyCost",
		payload: { force: true, timeZone: "Europe/Paris", sessionId }
	}, "getSessionDailyCost");
	const body = await response.json();
	assert.equal(body.result.value.status, "unknown");
	assert.equal(body.result.value.sessionCount, 1);
	assert.equal(body.result.value.currentSession.status, "unknown");
	assert.deepEqual(body.result.value.currentSession.totals, { CNY: 0, USD: 0 });
});

test("Local Today reports unknown accounting for malformed usage", async () => {
	const sessionId = "session-local-today-malformed";
	const eventTime = Date.now();
	const sessionQuery = {
		async listSessions() {
			return [{ header: { id: sessionId, createdAt: 0 } }];
		},
		async readSession(id) {
			return {
				session: { id },
				inheritedEventCount: 0,
				events: [
					{
						type: "assistant/message",
						seq: 0,
						time: eventTime,
						data: {
							turn: 1,
							step: 1,
							usage: { inputTokens: -1, outputTokens: 10 },
							message: { source: { kind: "model", provider: "deepseek-official", model: "deepseek-flash" } },
							stream: []
						}
					}
				]
			};
		}
	};
	const route = await makeSessionDailyRoute(sessionQuery);
	const response = await makeRpcRequest(route, {
		type: "client-request",
		rpcId: "rpc-local-today-malformed",
		method: "usage-scope/getSessionDailyCost",
		payload: { force: true, timeZone: "Europe/Paris", sessionId }
	}, "getSessionDailyCost");
	const body = await response.json();
	assert.equal(body.result.value.status, "unknown");
	assert.equal(body.result.value.sessionCount, 1);
	assert.equal(body.result.value.currentSession.status, "unknown");
	assert.deepEqual(body.result.value.currentSession.totals, { CNY: 0, USD: 0 });
});

test("Local Today ignores historical unknown pricing that contributes nothing today", async () => {
	const sessionId = "session-local-today-historical-unknown";
	const eventTime = Date.now();
	const previousDay = eventTime - 36 * 60 * 60 * 1000;
	const sessionQuery = {
		async listSessions() {
			return [{ header: { id: sessionId, createdAt: 0 } }];
		},
		async readSession(id) {
			return {
				session: { id },
				inheritedEventCount: 0,
				events: [
					treeMessage(0, previousDay, { inputTokens: 100, outputTokens: 10 }, "unpriced-test-model"),
					treeMessage(1, eventTime, { inputTokens: 100, outputTokens: 10 })
				]
			};
		}
	};
	const route = await makeSessionDailyRoute(sessionQuery);
	const response = await makeRpcRequest(route, {
		type: "client-request",
		rpcId: "rpc-local-today-historical-unknown",
		method: "usage-scope/getSessionDailyCost",
		payload: { force: true, timeZone: "Europe/Paris", sessionId }
	}, "getSessionDailyCost");
	const body = await response.json();
	assert.equal(body.result.value.status, "ready");
	assert.equal(body.result.value.currentSession.status, "ready");
	assert.ok(body.result.value.currentSession.totals.CNY > 0);
});

test("Local Today ignores an unknown Session with no usage today", async () => {
	const todayId = "session-local-today-known";
	const historyId = "session-local-today-history-only";
	const eventTime = Date.now();
	const previousDay = eventTime - 36 * 60 * 60 * 1000;
	const query = {
		async listSessions() {
			return [{ header: { id: todayId, createdAt: 0 } }, { header: { id: historyId, createdAt: 0 } }];
		},
		async readSession(id) {
			if (id === todayId) {
				return {
					session: { id },
					inheritedEventCount: 0,
					events: [treeMessage(0, eventTime, { inputTokens: 100, outputTokens: 10 })]
				};
			}
			return {
				session: { id },
				inheritedEventCount: 0,
				events: [treeMessage(0, previousDay, { inputTokens: 100, outputTokens: 10 }, "unpriced-test-model")]
			};
		}
	};
	const route = await makeSessionDailyRoute(query);
	const response = await makeRpcRequest(route, {
		type: "client-request",
		rpcId: "rpc-local-today-unrelated-unknown",
		method: "usage-scope/getSessionDailyCost",
		payload: { force: true, timeZone: "Europe/Paris", sessionId: todayId }
	}, "getSessionDailyCost");
	const body = await response.json();
	assert.equal(body.result.value.status, "ready");
	assert.equal(body.result.value.currentSession.status, "ready");
	assert.equal(body.result.value.sessionCount, 1);
});

test("Local Today resolves a complete replacement from an unpriced attempt to a priced message", async () => {
	const sessionId = "session-local-today-replacement";
	const eventTime = Date.now();
	const sessionQuery = {
		async listSessions() {
			return [{ header: { id: sessionId, createdAt: 0 } }];
		},
		async readSession(id) {
			return {
				session: { id },
				inheritedEventCount: 0,
				events: [
					treeAttempt(0, eventTime, { inputTokens: 100, outputTokens: 10 }),
					treeMessage(1, eventTime, { inputTokens: 100, outputTokens: 10 })
				]
			};
		}
	};
	const route = await makeSessionDailyRoute(sessionQuery);
	const response = await makeRpcRequest(route, {
		type: "client-request",
		rpcId: "rpc-local-today-replacement",
		method: "usage-scope/getSessionDailyCost",
		payload: { force: true, timeZone: "Europe/Paris", sessionId }
	}, "getSessionDailyCost");
	const body = await response.json();
	assert.equal(body.result.value.status, "ready");
	assert.equal(body.result.value.currentSession.status, "ready");
	assert.ok(body.result.value.currentSession.totals.CNY > 0);
});

for (const [label, attributable, earlierUsage, finalUsage] of [
	["price attribution", false, { inputTokens: 100, outputTokens: 10, reasoningTokens: 0 }, { inputTokens: 100, outputTokens: 10, reasoningTokens: 0 }],
	["usage completeness", true, { inputTokens: 100, outputTokens: 10, reasoningTokens: 0, totalTokens: 1 }, { inputTokens: 100, outputTokens: 10, reasoningTokens: 0, totalTokens: 110 }],
	["reasoning presence", true, { inputTokens: 100, outputTokens: 10 }, { inputTokens: 100, outputTokens: 10, reasoningTokens: 0 }],
	["all three flags", false, { inputTokens: 100, outputTokens: 10, totalTokens: 1 }, { inputTokens: 200, outputTokens: 20, reasoningTokens: 5, totalTokens: 220 }]
]) {
	test(`F5 Host and persisted projection recover ${label} after authoritative replacement`, async () => {
		const eventTime = Date.now();
		const events = attributable ? [treeRequestHeader(0, eventTime)] : [];
		events.push(treeAttempt(1, eventTime, earlierUsage));
		const replacement = treeMessage(2, eventTime, finalUsage);
		const projection = await makeBillingProjection({ usdEnabled: true, peakHours: DOCUMENTED_PEAK_HOURS });
		let before = projection.init();
		for (const event of events) before = projection.apply(before, event);
		const restored = JSON.parse(JSON.stringify(before));
		const state = projection.apply(restored, replacement);
		const expectedCost = treeCost(finalUsage, eventTime);
		assert.equal(state.pricingKnown, true);
		assert.equal(state.usage.usageKnown, true);
		assert.equal(state.usage.reasoningReported, true);
		assert.equal(state.cumulative.CNY, expectedCost.CNY);
		assert.equal(state.cumulative.USD, expectedCost.USD);
		assert.equal(state.usage.tokens.uncachedInput, finalUsage.inputTokens);
		assert.equal(state.usage.tokens.output, finalUsage.outputTokens);
		assert.equal(state.usage.tokens.reasoning, finalUsage.reasoningTokens);
		const view = projection.wire.view(state);
		assert.equal(view.usageKnown, true);
		assert.equal(view.reasoningReported, true);
		assert.equal(Object.hasOwn(view, "unpricedSampleCount"), false, "internal contribution counters stay off the wire");
		if (hasRealWireSchema) {
			assert.deepEqual(projection.stateSchema.parse(state), state);
			assert.deepEqual(projection.wire.viewSchema.parse(view), view);
		}
		let replayed = projection.init();
		for (const event of [...events, replacement]) replayed = projection.apply(replayed, event);
		assert.deepEqual(JSON.parse(JSON.stringify(state)), JSON.parse(JSON.stringify(replayed)));
		assert.equal(projection.stateVersion, 10, "v9 snapshots must refold their retained contributions");

		const snapshot = treeSnapshot(`f5-recovery-${label}`, 0, [...events, replacement]);
		const route = await makeUsageScopesRoute(makeTreeSessionQuery([snapshot]), makeTreeSubagents([]));
		const value = await readUsageScopes(route, snapshot.session.id);
		for (const scope of [value.session, value.tree, value.local]) {
			assert.equal(scope.status, "ready");
			assert.equal(scope.pricingKnown, true);
			assert.equal(scope.usageKnown, true);
			assert.equal(scope.reasoningReported, true);
		}
		assert.equal(value.session.cumulative.CNY, expectedCost.CNY);
		assert.equal(value.tree.cumulative.CNY, expectedCost.CNY);
		assert.equal(value.local.today.CNY, expectedCost.CNY);
		assert.deepEqual(value.session.tokens, state.usage.tokens);
	});
}

test("F5 known-to-unknown price and usage replacements remain unknown until their slot is corrected", async () => {
	const eventTime = Date.now();
	const knownUsage = { inputTokens: 100, outputTokens: 10, reasoningTokens: 0, totalTokens: 110 };
	const events = [treeMessage(0, eventTime, knownUsage)];
	const projection = await makeBillingProjection({ peakHours: DOCUMENTED_PEAK_HOURS });
	let state = projection.apply(projection.init(), events[0]);
	const unknown = treeMessage(1, eventTime, { inputTokens: 100, outputTokens: 10, totalTokens: 1 }, "unpriced-test-model");
	for (const [event, expected] of [[unknown, false], [treeMessage(2, eventTime, knownUsage), true]]) {
		events.push(event);
		state = projection.apply(state, event);
		assert.equal(state.pricingKnown, expected);
		assert.equal(state.usage.usageKnown, expected);
		assert.equal(state.usage.reasoningReported, expected);
		const snapshot = treeSnapshot("f5-known-unknown-known", 0, [...events]);
		const route = await makeUsageScopesRoute(makeTreeSessionQuery([snapshot]), makeTreeSubagents([]));
		const value = await readUsageScopes(route, snapshot.session.id);
		for (const scope of [value.session, value.tree, value.local]) {
			assert.equal(scope.pricingKnown, expected);
			assert.equal(scope.usageKnown, expected);
			assert.equal(scope.reasoningReported, expected);
		}
	}
	assert.equal(state.cumulative.CNY, treeCost(knownUsage, eventTime).CNY);
});

for (const boundary of ["older step", "retry"]) {
	test(`F5 Host and projection preserve unknown metadata and additive cost for a retained ${boundary}`, async () => {
		const eventTime = Date.now();
		const nextStep = boundary === "older step" ? 2 : 1;
		const events = [treeAttempt(0, eventTime, { inputTokens: 100, outputTokens: 10, totalTokens: 1 })];
		if (boundary === "retry") events.push(treeRetryStarted(1, eventTime));
		events.push(treeAttempt(2, eventTime, { inputTokens: 200, outputTokens: 20, totalTokens: 1 }, 1, nextStep));
		const finalUsage = { inputTokens: 300, outputTokens: 30, reasoningTokens: 5 };
		events.push(treeMessage(3, eventTime, finalUsage, "deepseek-flash", 1, nextStep));
		const projection = await makeBillingProjection({ peakHours: DOCUMENTED_PEAK_HOURS });
		let state = projection.init();
		for (const event of events) state = projection.apply(state, event);
		assert.equal(state.usage.tokens.uncachedInput, 400);
		assert.equal(state.usage.tokens.output, 40);
		assert.equal(state.pricingKnown, false);
		assert.equal(state.usage.usageKnown, false);
		assert.equal(state.usage.reasoningReported, false);
		assert.equal(state.cumulative.CNY, treeCost(finalUsage, eventTime).CNY, "the priced retained contribution remains in the known subtotal");
		const snapshot = treeSnapshot(`f5-retained-${boundary}`, 0, events);
		const route = await makeUsageScopesRoute(makeTreeSessionQuery([snapshot]), makeTreeSubagents([]));
		const value = await readUsageScopes(route, snapshot.session.id);
		for (const scope of [value.session, value.tree, value.local]) {
			assert.equal(scope.pricingKnown, false);
			assert.equal(scope.usageKnown, false);
			assert.equal(scope.reasoningReported, false);
		}
		assert.equal(value.session.cumulative.CNY, state.cumulative.CNY);
		assert.deepEqual(value.session.tokens, state.usage.tokens);
	});
}

test("F5 fork recovery excludes inherited malformed and incomplete contributions from Tree and Local Today", async () => {
	const eventTime = Date.now();
	const root = treeSnapshot("f5-fork-root", 0, []);
	const finalUsage = { inputTokens: 200, outputTokens: 20, reasoningTokens: 5 };
	const child = treeSnapshot("f5-fork-child", 2, [
		treeMessage(0, eventTime, { inputTokens: -1, outputTokens: 0 }),
		treeAttempt(1, eventTime, { inputTokens: 9_000, outputTokens: 900, totalTokens: 1 }),
		treeAttempt(2, eventTime, { inputTokens: 100, outputTokens: 10, totalTokens: 1 }),
		treeMessage(3, eventTime, finalUsage)
	]);
	const route = await makeUsageScopesRoute(makeTreeSessionQuery([root, child]), makeTreeSubagents([
		{ kind: "child", id: child.session.id, parentId: root.session.id, depth: 1, mode: "one-shot", activity: "inactive", hasChildren: false }
	]));
	const value = await readUsageScopes(route, root.session.id);
	for (const scope of [value.tree, value.local]) {
		assert.equal(scope.status, "ready");
		assert.equal(scope.pricingKnown, true);
		assert.equal(scope.usageKnown, true);
		assert.equal(scope.reasoningReported, true);
	}
	assert.equal(value.tree.tokens.uncachedInput, 200);
	assert.equal(value.tree.subagentsAggregate.cumulative.CNY, treeCost(finalUsage, eventTime).CNY);
	assert.equal(value.local.today.CNY, treeCost(finalUsage, eventTime).CNY);
});

test("F5 zero-token reasoning-only replacement changes the wire validity signal without changing money", async () => {
	const eventTime = Date.now();
	const projection = await makeBillingProjection();
	let before = projection.apply(projection.init(), treeRequestHeader(0, eventTime));
	before = projection.apply(before, treeAttempt(1, eventTime, { inputTokens: 0, outputTokens: 0 }));
	const after = projection.apply(JSON.parse(JSON.stringify(before)), treeMessage(2, eventTime, { inputTokens: 0, outputTokens: 0, reasoningTokens: 0 }));
	const beforeView = projection.wire.view(before);
	const afterView = projection.wire.view(after);
	assert.equal(beforeView.pricingKnown, true);
	assert.equal(afterView.pricingKnown, true);
	assert.equal(beforeView.usageKnown, true);
	assert.equal(afterView.usageKnown, true);
	assert.equal(beforeView.reasoningReported, false);
	assert.equal(afterView.reasoningReported, true);
	assert.deepEqual(afterView.cumulative, beforeView.cumulative);
	assert.deepEqual(after.usage.tokens, before.usage.tokens);
	if (hasRealWireSchema) assert.deepEqual(projection.wire.viewSchema.parse(afterView), afterView);
});

test("F5 a retained older-day unknown does not prevent Local Today replacement recovery", async () => {
	const eventTime = Date.now();
	const finalUsage = { inputTokens: 200, outputTokens: 20, reasoningTokens: 0 };
	const snapshot = treeSnapshot("f5-older-day-unknown", 0, [
		treeAttempt(0, eventTime - 36 * 60 * 60 * 1000, { inputTokens: 100, outputTokens: 10, totalTokens: 1 }),
		treeRequestHeader(1, eventTime),
		treeAttempt(2, eventTime, { ...finalUsage, totalTokens: 1 }, 1, 2),
		treeMessage(3, eventTime, finalUsage, "deepseek-flash", 1, 2)
	]);
	const route = await makeUsageScopesRoute(makeTreeSessionQuery([snapshot]), makeTreeSubagents([]));
	const value = await readUsageScopes(route, snapshot.session.id);
	assert.equal(value.session.pricingKnown, false);
	assert.equal(value.session.usageKnown, false);
	assert.equal(value.session.reasoningReported, false);
	assert.equal(value.local.status, "ready");
	assert.equal(value.local.pricingKnown, true);
	assert.equal(value.local.usageKnown, true);
	assert.equal(value.local.reasoningReported, true);
	assert.equal(value.local.today.CNY, treeCost(finalUsage, eventTime).CNY);
});

test("an inherited unknown prefix does not contaminate Local Today", async () => {
	const sessionId = "session-local-today-inherited-unknown";
	const eventTime = Date.now();
	const sessionQuery = {
		async listSessions() {
			return [{ header: { id: sessionId, createdAt: 0 } }];
		},
		async readSession(id) {
			return {
				session: { id },
				inheritedEventCount: 1,
				events: [
					treeMessage(0, eventTime - 36 * 60 * 60 * 1000, { inputTokens: 100, outputTokens: 10 }, "unpriced-test-model"),
					treeMessage(1, eventTime, { inputTokens: 100, outputTokens: 10 })
				]
			};
		}
	};
	const route = await makeSessionDailyRoute(sessionQuery);
	const response = await makeRpcRequest(route, {
		type: "client-request",
		rpcId: "rpc-local-today-inherited-unknown",
		method: "usage-scope/getSessionDailyCost",
		payload: { force: true, timeZone: "Europe/Paris", sessionId }
	}, "getSessionDailyCost");
	const body = await response.json();
	assert.equal(body.result.value.status, "ready");
	assert.equal(body.result.value.currentSession.status, "ready");
	assert.ok(body.result.value.currentSession.totals.CNY > 0);
});

test("Local Today does not count inherited-only fork history as observed usage", async () => {	const sessionId = "session-local-today-inherited-only";
	const eventTime = Date.now();
	const sessionQuery = {
		async listSessions() {
			return [{ header: { id: sessionId, createdAt: 0 } }];
		},
		async readSession(id) {
			return {
				session: { id },
				inheritedEventCount: 2,
				events: [
					{ type: "assistant/message", seq: 0, time: eventTime, data: { turn: 9, step: 1, usage: { inputTokens: 9_000_000, outputTokens: 9_000 }, message: { source: { model: "deepseek-flash" } } } },
					{ type: "assistant/message", seq: 1, time: eventTime, data: { turn: 9, step: 2, usage: { inputTokens: 9_000_000, outputTokens: 9_000 }, message: { source: { model: "deepseek-flash" } } } }
				]
			};
		}
	};
	const route = await makeSessionDailyRoute(sessionQuery);
	const response = await makeRpcRequest(route, {
		type: "client-request",
		rpcId: "rpc-local-today-inherited-only",
		method: "usage-scope/getSessionDailyCost",
		payload: { force: true, timeZone: "Europe/Paris", sessionId }
	}, "getSessionDailyCost");
	const body = await response.json();
	assert.equal(body.result.value.status, "ready");
	assert.equal(body.result.value.sessionCount, 0);
	assert.deepEqual(body.result.value.totals, { CNY: 0, USD: 0 });
});


test("usage scopes keeps Tree Today and Local Today independent", async () => {
	const eventTime = Date.now();
	const root = treeSnapshot("root-independent", 0, [treeMessage(0, eventTime, { inputTokens: 100, outputTokens: 10 })]);
	const outside = treeSnapshot("outside-tree", 0, [treeMessage(0, eventTime, { inputTokens: 200, outputTokens: 20 })]);
	const query = makeTreeSessionQuery([root, outside]);
	const route = await makeUsageScopesRoute(query, makeTreeSubagents([]));
	const value = await readUsageScopes(route, "root-independent");
	const rootCost = treeCost({ inputTokens: 100, outputTokens: 10 }, eventTime);
	const outsideCost = treeCost({ inputTokens: 200, outputTokens: 20 }, eventTime);
	assert.equal(value.tree.today.CNY, rootCost.CNY);
	assert.equal(value.local.today.CNY, rootCost.CNY + outsideCost.CNY);
	assert.equal(value.local.sessionCount, 2);
});

test("usage scopes keeps Local Today ready when another Session has only historical unknown pricing", async () => {
	const eventTime = Date.now();
	const previousDay = eventTime - 36 * 60 * 60 * 1000;
	const root = treeSnapshot("root-local-history-known", 0, [
		treeMessage(0, eventTime, { inputTokens: 100, outputTokens: 10 })
	]);
	const historyOnly = treeSnapshot("outside-local-history-unknown", 0, [
		treeMessage(0, previousDay, { inputTokens: 100, outputTokens: 10 }, "unpriced-test-model")
	]);
	const query = makeTreeSessionQuery([root, historyOnly]);
	const route = await makeUsageScopesRoute(query, makeTreeSubagents([]));
	const value = await readUsageScopes(route, "root-local-history-known");
	assert.equal(value.local.status, "ready");
	assert.equal(value.local.pricingKnown, true);
	assert.equal(value.local.sessionCount, 1);
	assert.ok(value.local.today.CNY > 0);
});

test("usage scopes reuses root and child snapshots for Local Today instead of reading them twice", async () => {
	const eventTime = Date.now();
	const root = treeSnapshot("root-reuse", 0, [treeMessage(0, eventTime, { inputTokens: 100, outputTokens: 10 })]);
	const child = treeSnapshot("child-reuse", 0, [treeMessage(0, eventTime, { inputTokens: 200, outputTokens: 20 })]);
	const outside = treeSnapshot("outside-reuse", 0, [treeMessage(0, eventTime, { inputTokens: 300, outputTokens: 30 })]);
	const query = makeTreeSessionQuery([root, child, outside]);
	const reads = new Map();
	const originalRead = query.readSession.bind(query);
	query.readSession = async (id) => {
		reads.set(id, (reads.get(id) ?? 0) + 1);
		return originalRead(id);
	};
	const route = await makeUsageScopesRoute(query, makeTreeSubagents([
		{ kind: "child", id: child.session.id, parentId: root.session.id, depth: 1, mode: "one-shot", activity: "inactive", hasChildren: false }
	]));
	const value = await readUsageScopes(route, root.session.id);
	assert.equal(value.local.sessionCount, 3);
	assert.equal(reads.get(root.session.id), 1);
	assert.equal(reads.get(child.session.id), 1);
	assert.equal(reads.get(outside.session.id), 1);
});

test("usage scopes cache hit returns the prior result without rereading Sessions", async () => {
	const eventTime = Date.now();
	const root = treeSnapshot("root-cache-hit", 0, [treeMessage(0, eventTime, { inputTokens: 100, outputTokens: 10 })]);
	const query = makeTreeSessionQuery([root]);
	let reads = 0;
	const originalRead = query.readSession.bind(query);
	query.readSession = async (id) => {
		reads += 1;
		return originalRead(id);
	};
	const route = await makeUsageScopesRoute(query, makeTreeSubagents([]));
	const body = {
		type: "client-request",
		rpcId: "rpc-usage-cache-hit",
		method: "usage-scope/getUsageScopes",
		payload: { force: false, timeZone: "Europe/Paris", sessionId: root.session.id }
	};
	const first = await (await makeRpcRequest(route, body, "getUsageScopes")).json();
	const readsAfterFirst = reads;
	const second = await (await makeRpcRequest(route, body, "getUsageScopes")).json();
	assert.equal(second.result.value.local.today.CNY, first.result.value.local.today.CNY);
	assert.equal(reads, readsAfterFirst);
});

test("usage scopes fast selection does not run the Local Today corpus scan", async () => {
	const eventTime = Date.now();
	const root = treeSnapshot("root-fast-only", 0, [treeMessage(0, eventTime, { inputTokens: 100, outputTokens: 10 })]);
	const query = makeTreeSessionQuery([root]);
	query.listSessions = async () => { throw new Error("Local Today must not be invoked"); };
	const route = await makeUsageScopesRoute(query, makeTreeSubagents([]));
	const result = await readUsageScopesScoped(route, root.session.id, ["session", "tree"]);
	assert.equal(result.status, 200);
	assert.equal(result.value.local, null);
	assert.equal(result.value.session.status, "ready");
	assert.equal(result.value.tree.status, "ready");
	assert.equal(result.value.tree.hasDescendants, false);
});

test("usage scopes local selection does not run Tree membership", async () => {
	const eventTime = Date.now();
	const root = treeSnapshot("root-local-only", 0, [treeMessage(0, eventTime, { inputTokens: 100, outputTokens: 10 })]);
	const query = makeTreeSessionQuery([root]);
	const route = await makeUsageScopesRoute(query, {
		async listDescendants() { throw new Error("Tree membership must not be invoked"); }
	});
	const result = await readUsageScopesScoped(route, root.session.id, ["local"]);
	assert.equal(result.status, 200);
	assert.equal(result.value.session, null);
	assert.equal(result.value.tree, null);
	assert.equal(result.value.local.status, "ready");
	assert.ok(result.value.local.today.CNY > 0);
});

test("usage scopes Local Today cache survives a different root Session", async () => {
	const eventTime = Date.now();
	const first = treeSnapshot("root-cache-local-a", 0, [treeMessage(0, eventTime, { inputTokens: 100, outputTokens: 10 })]);
	const second = treeSnapshot("root-cache-local-b", 0, [treeMessage(0, eventTime, { inputTokens: 200, outputTokens: 20 })]);
	const query = makeTreeSessionQuery([first, second]);
	let lists = 0;
	const originalList = query.listSessions.bind(query);
	query.listSessions = async () => { lists += 1; return originalList(); };
	const route = await makeUsageScopesRoute(query, makeTreeSubagents([]));
	const firstValue = await readUsageScopesScoped(route, first.session.id, ["local"], false);
	const listsAfterFirst = lists;
	const secondValue = await readUsageScopesScoped(route, second.session.id, ["local"], false);
	assert.equal(firstValue.status, 200);
	assert.equal(secondValue.status, 200);
	assert.equal(lists, listsAfterFirst);
	assert.equal(secondValue.value.local.today.CNY, firstValue.value.local.today.CNY);
});

test("usage scopes omitted selection preserves the full legacy response", async () => {
	const eventTime = Date.now();
	const root = treeSnapshot("root-legacy-full", 0, [treeMessage(0, eventTime, { inputTokens: 100, outputTokens: 10 })]);
	const route = await makeUsageScopesRoute(makeTreeSessionQuery([root]), makeTreeSubagents([]));
	const value = await readUsageScopes(route, root.session.id);
	assert.equal(value.session.status, "ready");
	assert.equal(value.tree.status, "ready");
	assert.equal(value.local.status, "ready");
	assert.equal(value.tree.hasDescendants, false);
});

test("usage scopes rejects an empty or unknown scope selection", async () => {
	const eventTime = Date.now();
	const root = treeSnapshot("root-invalid-scopes", 0, [treeMessage(0, eventTime, { inputTokens: 100, outputTokens: 10 })]);
	const route = await makeUsageScopesRoute(makeTreeSessionQuery([root]), makeTreeSubagents([]));
	const empty = await readUsageScopesScoped(route, root.session.id, []);
	const unknown = await readUsageScopesScoped(route, root.session.id, ["session", "bogus"]);
	assert.equal(empty.status, 400);
	assert.equal(unknown.status, 400);
});

test("usage scopes exposes authoritative hasDescendants empty/true/unavailable", async () => {
	const eventTime = Date.now();
	const root = treeSnapshot("root-has-descendants", 0, [treeMessage(0, eventTime, { inputTokens: 100, outputTokens: 10 })]);
	const child = treeSnapshot("child-has-descendants", 0, [treeMessage(0, eventTime, { inputTokens: 200, outputTokens: 20 })]);
	const emptyRoute = await makeUsageScopesRoute(makeTreeSessionQuery([root]), makeTreeSubagents([]));
	const empty = await readUsageScopes(emptyRoute, root.session.id);
	assert.equal(empty.tree.hasDescendants, false);

	const childRoute = await makeUsageScopesRoute(makeTreeSessionQuery([root, child]), makeTreeSubagents([
		{ kind: "child", id: child.session.id, parentId: root.session.id, depth: 1, mode: "one-shot", activity: "inactive", hasChildren: false }
	]));
	const withChild = await readUsageScopes(childRoute, root.session.id);
	assert.equal(withChild.tree.hasDescendants, true);

	const externalRoute = await makeUsageScopesRoute(makeTreeSessionQuery([root, child]), makeTreeSubagents([
		{ kind: "child", id: child.session.id, parentId: root.session.id, depth: 1, mode: "external", activity: "inactive", hasChildren: false }
	]));
	const external = await readUsageScopes(externalRoute, root.session.id);
	assert.equal(external.tree.hasDescendants, true);

	const unavailableRoute = await makeUsageScopesRoute(makeTreeSessionQuery([root]), makeTreeSubagents(new Error("unavailable")));
	const unavailable = await readUsageScopes(unavailableRoute, root.session.id);
	assert.equal(unavailable.tree.hasDescendants, null);
});

test("usage scopes carries reasoning presence without changing token totals", async () => {
	const eventTime = Date.now();
	const explicitZero = treeSnapshot("root-reasoning-zero", 0, [
		treeMessage(0, eventTime, { inputTokens: 100, outputTokens: 10, reasoningTokens: 0 })
	]);
	const zeroRoute = await makeUsageScopesRoute(makeTreeSessionQuery([explicitZero]), makeTreeSubagents([]));
	const zero = await readUsageScopes(zeroRoute, explicitZero.session.id);
	assert.equal(zero.session.reasoningReported, true);
	assert.equal(zero.tree.reasoningReported, true);
	assert.equal(zero.local.reasoningReported, true);
	assert.equal(zero.session.tokens.reasoning, 0);

	const absent = treeSnapshot("root-reasoning-absent", 0, [
		treeMessage(0, eventTime, { inputTokens: 100, outputTokens: 10 })
	]);
	const absentRoute = await makeUsageScopesRoute(makeTreeSessionQuery([absent]), makeTreeSubagents([]));
	const missing = await readUsageScopes(absentRoute, absent.session.id);
	assert.equal(missing.session.reasoningReported, false);
	assert.equal(missing.local.reasoningReported, false);

	const nonZero = treeSnapshot("root-reasoning-nonzero", 0, [
		treeMessage(0, eventTime, { inputTokens: 100, outputTokens: 10, reasoningTokens: 4 })
	]);
	const nonZeroRoute = await makeUsageScopesRoute(makeTreeSessionQuery([nonZero]), makeTreeSubagents([]));
	const value = await readUsageScopes(nonZeroRoute, nonZero.session.id);
	assert.equal(value.session.reasoningReported, true);
	assert.equal(value.session.tokens.reasoning, 4);
	assert.equal(
		value.session.cumulative.CNY,
		treeCost({ inputTokens: 100, outputTokens: 10 }, eventTime).CNY
	);
});

test("Local Today uses observeSession without per-session listing preflights", async () => {
	const eventTime = Date.now();
	const root = treeSnapshot("root-observe", 0, [treeMessage(0, eventTime, { inputTokens: 100, outputTokens: 10 })]);
	const outside = treeSnapshot("outside-observe", 0, [treeMessage(0, eventTime, { inputTokens: 200, outputTokens: 20 })]);
	const seeded = treeSnapshot("seeded-observe", 1, [
		treeMessage(0, eventTime, { inputTokens: 9_000, outputTokens: 900 }, "unpriced-test-model"),
		treeMessage(1, eventTime, { inputTokens: 300, outputTokens: 30 })
	]);
	const snapshots = [root, outside, seeded];
	const query = makeTreeSessionQuery(snapshots);
	let listCalls = 0;
	let observeCalls = 0;
	let readCalls = 0;
	let disposeCalls = 0;
	query.listSessions = async () => {
		listCalls += 1;
		return snapshots.map((snapshot) => ({ header: { id: snapshot.session.id } }));
	};
	query.readSession = async (id) => {
		readCalls += 1;
		return snapshots.find((snapshot) => snapshot.session.id === id);
	};
	query.observeSession = async (id) => {
		observeCalls += 1;
		const snapshot = snapshots.find((item) => item.session.id === id);
		return {
			header: snapshot.session,
			inheritedEventCount: snapshot.inheritedEventCount,
			events: snapshot.events,
			[Symbol.dispose]: () => { disposeCalls += 1; }
		};
	};
	const route = await makeUsageScopesRoute(query, makeTreeSubagents([]));
	const local = (await readUsageScopesScoped(route, root.session.id, ["local"])).value.local;
	const authoritativeRoute = await makeUsageScopesRoute(makeTreeSessionQuery(snapshots), makeTreeSubagents([]));
	const authoritative = (await readUsageScopesScoped(authoritativeRoute, root.session.id, ["local"])).value.local;
	assert.equal(local.sessionCount, authoritative.sessionCount);
	assert.equal(local.today.CNY, authoritative.today.CNY);
	assert.equal(local.today.USD, authoritative.today.USD);
	assert.equal(local.tokens.reasoning, authoritative.tokens.reasoning);
	assert.equal(local.pricingKnown, authoritative.pricingKnown);
	assert.equal(listCalls, 1);
	assert.equal(observeCalls, 3);
	assert.equal(readCalls, 0);
	assert.equal(disposeCalls, 3);
});

test("usage scopes treats a proven empty tree as ready and root-only", async () => {
	const eventTime = Date.now();
	const usage = { inputTokens: 100, outputTokens: 10 };
	const root = treeSnapshot("root-empty", 0, [
		treeRequestHeader(0, eventTime),
		treeMessage(1, eventTime, usage)
	]);
	const query = makeTreeSessionQuery([root]);
	const route = await makeUsageScopesRoute(query, makeTreeSubagents([]));
	const value = await readUsageScopes(route, "root-empty");
	const expected = treeCost(usage, eventTime);
	assert.equal(value.tree.status, "ready");
	assert.equal(value.tree.complete, true);
	assert.equal(value.tree.usageKnown, true);
	assert.equal(value.tree.pricingKnown, true);
	assert.deepEqual(value.tree.subagentsAggregate.cumulative, { CNY: 0, USD: 0 });
	assert.deepEqual(value.tree.subagentsAggregate.today, { CNY: 0, USD: 0 });
	assert.equal(value.tree.cumulative.CNY, expected.CNY);
	assert.equal(value.tree.today.CNY, expected.CNY);
	assert.equal(value.tree.coordinatorDirect.cumulative.CNY, expected.CNY);
	assert.equal(value.tree.tokens.uncachedInput, 100);
	assert.equal(value.session.status, "ready");
	assert.ok(Number.isSafeInteger(value.generatedAt));
});

test("usage scopes sums one direct child exactly once", async () => {
	const eventTime = Date.now();
	const rootUsage = { inputTokens: 100, outputTokens: 10 };
	const childUsage = { inputTokens: 200, outputTokens: 20 };
	const root = treeSnapshot("root-direct", 0, [treeMessage(0, eventTime, rootUsage)]);
	const child = treeSnapshot("child-direct", 0, [treeMessage(0, eventTime, childUsage)]);
	const query = makeTreeSessionQuery([root, child]);
	const subagents = makeTreeSubagents([
		{ kind: "child", id: "child-direct", parentId: "root-direct", depth: 1, mode: "one-shot", activity: "inactive", hasChildren: false }
	]);
	const route = await makeUsageScopesRoute(query, subagents);
	const value = await readUsageScopes(route, "root-direct");
	const rootCost = treeCost(rootUsage, eventTime);
	const childCost = treeCost(childUsage, eventTime);
	assert.equal(value.tree.status, "ready");
	assert.equal(value.tree.cumulative.CNY, rootCost.CNY + childCost.CNY);
	assert.equal(value.tree.today.CNY, rootCost.CNY + childCost.CNY);
	assert.equal(value.tree.coordinatorDirect.cumulative.CNY, rootCost.CNY);
	assert.equal(value.tree.subagentsAggregate.cumulative.CNY, childCost.CNY);
	assert.equal(value.tree.tokens.uncachedInput, 300);
	assert.equal(value.tree.tokens.uncachedInput, value.tree.coordinatorDirect.tokens.uncachedInput + value.tree.subagentsAggregate.tokens.uncachedInput);
});

test("usage scopes includes nested descendants without double counting", async () => {
	const eventTime = Date.now();
	const root = treeSnapshot("root-nested", 0, [treeMessage(0, eventTime, { inputTokens: 100, outputTokens: 10 })]);
	const childA = treeSnapshot("child-a", 0, [treeMessage(0, eventTime, { inputTokens: 200, outputTokens: 20 })]);
	const childB = treeSnapshot("child-b", 0, [treeMessage(0, eventTime, { inputTokens: 300, outputTokens: 30 })]);
	const query = makeTreeSessionQuery([root, childA, childB]);
	const subagents = makeTreeSubagents([
		{ kind: "child", id: "child-a", parentId: "root-nested", depth: 1, mode: "continuable", activity: "inactive", hasChildren: true },
		{ kind: "child", id: "child-b", parentId: "child-a", depth: 2, mode: "one-shot", activity: "inactive", hasChildren: false }
	]);
	const route = await makeUsageScopesRoute(query, subagents);
	const value = await readUsageScopes(route, "root-nested");
	const rootCost = treeCost({ inputTokens: 100, outputTokens: 10 }, eventTime);
	const aCost = treeCost({ inputTokens: 200, outputTokens: 20 }, eventTime);
	const bCost = treeCost({ inputTokens: 300, outputTokens: 30 }, eventTime);
	assert.equal(value.tree.status, "ready");
	assert.equal(value.tree.cumulative.CNY, rootCost.CNY + aCost.CNY + bCost.CNY);
	assert.equal(value.tree.subagentsAggregate.cumulative.CNY, aCost.CNY + bCost.CNY);
	assert.equal(value.tree.tokens.uncachedInput, 600);
	assert.equal(value.tree.tokens.uncachedInput, value.tree.coordinatorDirect.tokens.uncachedInput + value.tree.subagentsAggregate.tokens.uncachedInput);
	assert.equal(value.tree.cumulative.CNY, value.tree.coordinatorDirect.cumulative.CNY + value.tree.subagentsAggregate.cumulative.CNY);
	assert.equal(value.tree.today.CNY, value.tree.coordinatorDirect.today.CNY + value.tree.subagentsAggregate.today.CNY);
});

test("usage scopes excludes a fork-seeded descendant's inherited prefix", async () => {
	const eventTime = Date.now();
	const root = treeSnapshot("root-fork", 0, [treeMessage(0, eventTime, { inputTokens: 100, outputTokens: 10 })]);
	const inherited = { inputTokens: 9_000_000, outputTokens: 9_000 };
	const child = treeSnapshot("child-fork", 2, [
		treeMessage(0, eventTime, inherited, "deepseek-flash", 9, 1),
		treeMessage(1, eventTime, inherited, "deepseek-flash", 9, 2),
		treeMessage(2, eventTime, { inputTokens: 200, outputTokens: 20 })
	]);
	const query = makeTreeSessionQuery([root, child]);
	const route = await makeUsageScopesRoute(query, makeTreeSubagents([
		{ kind: "child", id: "child-fork", parentId: "root-fork", depth: 1, mode: "one-shot", activity: "inactive", hasChildren: false }
	]));
	const value = await readUsageScopes(route, "root-fork");
	const rootCost = treeCost({ inputTokens: 100, outputTokens: 10 }, eventTime);
	const childCost = treeCost({ inputTokens: 200, outputTokens: 20 }, eventTime);
	assert.equal(value.tree.cumulative.CNY, rootCost.CNY + childCost.CNY);
	assert.equal(value.tree.today.CNY, rootCost.CNY + childCost.CNY);
	assert.equal(value.tree.tokens.uncachedInput, 300);
});

test("usage scopes preserves attempt/retry semantics for a descendant", async () => {
	const eventTime = Date.now();
	const root = treeSnapshot("root-retry", 0, []);
	const child = treeSnapshot("child-retry", 0, [
		treeRequestHeader(0, eventTime),
		treeAttempt(1, eventTime, { inputTokens: 100, outputTokens: 10 }),
		treeRetryStarted(2, eventTime),
		treeAttempt(3, eventTime, { inputTokens: 200, outputTokens: 20 }),
		treeMessage(4, eventTime, { inputTokens: 250, outputTokens: 25 })
	]);
	const query = makeTreeSessionQuery([root, child]);
	const route = await makeUsageScopesRoute(query, makeTreeSubagents([
		{ kind: "child", id: "child-retry", parentId: "root-retry", depth: 1, mode: "one-shot", activity: "inactive", hasChildren: false }
	]));
	const value = await readUsageScopes(route, "root-retry");
	const first = treeCost({ inputTokens: 100, outputTokens: 10 }, eventTime);
	const final = treeCost({ inputTokens: 250, outputTokens: 25 }, eventTime);
	assert.equal(value.tree.status, "ready");
	assert.equal(value.tree.subagentsAggregate.cumulative.CNY, first.CNY + final.CNY);
	assert.equal(value.tree.subagentsAggregate.tokens.uncachedInput, 350);
});

test("usage scopes reads a cold historical child from durable Session data", async () => {
	const eventTime = Date.now();
	const root = treeSnapshot("root-cold", 0, []);
	const child = treeSnapshot("child-cold", 0, [treeMessage(0, eventTime, { inputTokens: 400, outputTokens: 40 })]);
	const query = makeTreeSessionQuery([root, child]);
	const route = await makeUsageScopesRoute(query, makeTreeSubagents([
		{ kind: "child", id: "child-cold", parentId: "root-cold", depth: 1, mode: "one-shot", activity: "inactive", hasChildren: false }
	]));
	const value = await readUsageScopes(route, "root-cold");
	assert.equal(value.tree.status, "ready");
	assert.equal(value.tree.subagentsAggregate.tokens.uncachedInput, 400);
});

test("usage scopes marks external and unreadable descendants partial without fabricating usage", async () => {
	const eventTime = Date.now();
	const root = treeSnapshot("root-partial", 0, [treeMessage(0, eventTime, { inputTokens: 100, outputTokens: 10 })]);
	const query = makeTreeSessionQuery([root]);
	const route = await makeUsageScopesRoute(query, makeTreeSubagents([
		{ kind: "child", id: "external-child", parentId: "root-partial", depth: 1, mode: "external", activity: "inactive", hasChildren: false },
		{ kind: "child", id: "missing-child", parentId: "root-partial", depth: 1, mode: "one-shot", activity: "inactive", hasChildren: false }
	]));
	const value = await readUsageScopes(route, "root-partial");
	const rootCost = treeCost({ inputTokens: 100, outputTokens: 10 }, eventTime);
	assert.equal(value.tree.status, "partial");
	assert.equal(value.tree.complete, false);
	assert.equal(value.tree.diagnostics.external, true);
	assert.equal(value.tree.diagnostics.unreadable, true);
	assert.equal(value.tree.cumulative.CNY, rootCost.CNY);
	assert.deepEqual(value.tree.subagentsAggregate.cumulative, { CNY: 0, USD: 0 });
});

test("usage scopes keeps partial membership separate from observed unknown pricing", async () => {
	const eventTime = Date.now();
	const root = treeSnapshot("root-precedence", 0, [treeMessage(0, eventTime, { inputTokens: 100, outputTokens: 10 })]);
	const unknownChild = treeSnapshot("child-precedence", 0, [treeMessage(0, eventTime, { inputTokens: 500, outputTokens: 50 }, "unpriced-test-model")]);
	const query = makeTreeSessionQuery([root, unknownChild]);
	const route = await makeUsageScopesRoute(query, makeTreeSubagents([
		{ kind: "child", id: "child-precedence", parentId: "root-precedence", depth: 1, mode: "one-shot", activity: "inactive", hasChildren: false },
		{ kind: "child", id: "external-precedence", parentId: "root-precedence", depth: 1, mode: "external", activity: "inactive", hasChildren: false }
	]));
	const value = await readUsageScopes(route, "root-precedence");
	assert.equal(value.tree.status, "partial");
	assert.equal(value.tree.complete, false);
	assert.equal(value.tree.pricingKnown, false);
	assert.equal(value.tree.subagentsAggregate.tokens.uncachedInput, 500);
});

test("usage scopes preserves corrupt diagnostics and never reports ready", async () => {	const eventTime = Date.now();
	const root = treeSnapshot("root-corrupt", 0, [treeMessage(0, eventTime, { inputTokens: 100, outputTokens: 10 })]);
	const query = makeTreeSessionQuery([root]);
	const route = await makeUsageScopesRoute(query, makeTreeSubagents([
		{ kind: "diagnostic", id: "corrupt-child", parentId: "root-corrupt", depth: 1, reason: "corrupt" },
		{ kind: "diagnostic", id: "unsupported-child", parentId: "root-corrupt", depth: 1, reason: "unsupported" }
	]));
	const value = await readUsageScopes(route, "root-corrupt");
	assert.equal(value.tree.status, "partial");
	assert.equal(value.tree.complete, false);
	assert.equal(value.tree.diagnostics.corrupt, true);
	assert.equal(value.tree.diagnostics.unsupported, true);
	assert.equal(value.tree.cumulative.CNY, treeCost({ inputTokens: 100, outputTokens: 10 }, eventTime).CNY);
});

test("usage scopes reports unavailable when authoritative membership is unavailable", async () => {
	const eventTime = Date.now();
	const root = treeSnapshot("root-membership", 0, [treeMessage(0, eventTime, { inputTokens: 100, outputTokens: 10 })]);
	const query = makeTreeSessionQuery([root]);
	const route = await makeUsageScopesRoute(query, makeTreeSubagents(new Error("subagent listing unavailable")));
	const value = await readUsageScopes(route, "root-membership");
	assert.equal(value.tree.status, "unavailable");
	assert.equal(value.tree.complete, false);
	assert.equal(value.tree.cumulative, null);
	assert.equal(value.tree.diagnostics.membershipUnavailable, true);
	assert.equal(value.session.status, "ready");
});

test("usage scopes keeps unknown-priced descendant tokens but cannot become ready", async () => {
	const eventTime = Date.now();
	const root = treeSnapshot("root-unknown-price", 0, [treeMessage(0, eventTime, { inputTokens: 100, outputTokens: 10 })]);
	const child = treeSnapshot("child-unknown-price", 0, [treeMessage(0, eventTime, { inputTokens: 500, outputTokens: 50 }, "unpriced-test-model")]);
	const query = makeTreeSessionQuery([root, child]);
	const route = await makeUsageScopesRoute(query, makeTreeSubagents([
		{ kind: "child", id: "child-unknown-price", parentId: "root-unknown-price", depth: 1, mode: "one-shot", activity: "inactive", hasChildren: false }
	]));
	const value = await readUsageScopes(route, "root-unknown-price");
	assert.equal(value.tree.status, "unknown");
	assert.equal(value.tree.complete, true);
	assert.equal(value.tree.pricingKnown, false);
	assert.equal(value.tree.subagentsAggregate.tokens.uncachedInput, 500);
	assert.deepEqual(value.tree.subagentsAggregate.cumulative, { CNY: 0, USD: 0 });
});

test("usage scopes keeps malformed descendant usage unknown", async () => {
	const eventTime = Date.now();
	const root = treeSnapshot("root-malformed", 0, [treeMessage(0, eventTime, { inputTokens: 100, outputTokens: 10 })]);
	const child = treeSnapshot("child-malformed", 0, [treeMessage(0, eventTime, { inputTokens: -1, outputTokens: 10 })]);
	const query = makeTreeSessionQuery([root, child]);
	const route = await makeUsageScopesRoute(query, makeTreeSubagents([
		{ kind: "child", id: "child-malformed", parentId: "root-malformed", depth: 1, mode: "one-shot", activity: "inactive", hasChildren: false }
	]));
	const value = await readUsageScopes(route, "root-malformed");
	assert.equal(value.tree.status, "unknown");
	assert.equal(value.tree.usageKnown, false);
	assert.equal(value.tree.pricingKnown, false);
	assert.equal(value.tree.subagentsAggregate.tokens.uncachedInput, 0);
});

test("usage scopes treats the requested Session as the explicit tree root, even if it is a subagent", async () => {
	const eventTime = Date.now();
	const parent = treeSnapshot("historical-parent", 0, [treeMessage(0, eventTime, { inputTokens: 9_000_000, outputTokens: 9_000 })]);
	const root = treeSnapshot("current-subagent-root", 0, [treeMessage(0, eventTime, { inputTokens: 100, outputTokens: 10 })], { parentSession: "historical-parent", origin: "subagent", delegationDepth: 1 });
	const child = treeSnapshot("grandchild", 0, [treeMessage(0, eventTime, { inputTokens: 200, outputTokens: 20 })]);
	const query = makeTreeSessionQuery([parent, root, child]);
	const route = await makeUsageScopesRoute(query, makeTreeSubagents([
		{ kind: "child", id: "grandchild", parentId: "current-subagent-root", depth: 1, mode: "one-shot", activity: "inactive", hasChildren: false }
	]));
	const value = await readUsageScopes(route, "current-subagent-root");
	const rootCost = treeCost({ inputTokens: 100, outputTokens: 10 }, eventTime);
	const childCost = treeCost({ inputTokens: 200, outputTokens: 20 }, eventTime);
	assert.equal(value.tree.cumulative.CNY, rootCost.CNY + childCost.CNY);
	assert.equal(value.tree.coordinatorDirect.cumulative.CNY, rootCost.CNY);
});

test("usage scopes protects against duplicate descendant rows", async () => {
	const eventTime = Date.now();
	const root = treeSnapshot("root-duplicate", 0, [treeMessage(0, eventTime, { inputTokens: 100, outputTokens: 10 })]);
	const child = treeSnapshot("child-duplicate", 0, [treeMessage(0, eventTime, { inputTokens: 200, outputTokens: 20 })]);
	const query = makeTreeSessionQuery([root, child]);
	const duplicateRow = { kind: "child", id: "child-duplicate", parentId: "root-duplicate", depth: 1, mode: "one-shot", activity: "inactive", hasChildren: false };
	const route = await makeUsageScopesRoute(query, makeTreeSubagents([duplicateRow, duplicateRow]));
	const value = await readUsageScopes(route, "root-duplicate");
	const childCost = treeCost({ inputTokens: 200, outputTokens: 20 }, eventTime);
	assert.equal(value.tree.status, "partial");
	assert.equal(value.tree.diagnostics.duplicate, true);
	assert.equal(value.tree.subagentsAggregate.cumulative.CNY, childCost.CNY);
});

test("usage scopes Tree Today uses own event dates, not Session creation dates", async () => {
	const now = Date.now();
	const yesterday = now - 24 * 60 * 60 * 1000;
	const root = treeSnapshot("root-dates", 0, [treeMessage(0, now, { inputTokens: 100, outputTokens: 10 })], { createdAt: 0 });
	const oldChild = treeSnapshot("child-old-date", 0, [treeMessage(0, now, { inputTokens: 200, outputTokens: 20 })], { createdAt: 0 });
	const newChild = treeSnapshot("child-new-date", 1, [
		treeMessage(0, yesterday, { inputTokens: 9_000, outputTokens: 900 }, "deepseek-flash", 8, 1),
		treeMessage(1, now, { inputTokens: 300, outputTokens: 30 })
	], { createdAt: now });
	const yesterdayChild = treeSnapshot("child-yesterday", 0, [treeMessage(0, yesterday, { inputTokens: 400, outputTokens: 40 })], { createdAt: yesterday });
	const query = makeTreeSessionQuery([root, oldChild, newChild, yesterdayChild]);
	const rows = [
		{ kind: "child", id: "child-old-date", parentId: "root-dates", depth: 1, mode: "one-shot", activity: "inactive", hasChildren: false },
		{ kind: "child", id: "child-new-date", parentId: "root-dates", depth: 1, mode: "one-shot", activity: "inactive", hasChildren: false },
		{ kind: "child", id: "child-yesterday", parentId: "root-dates", depth: 1, mode: "one-shot", activity: "inactive", hasChildren: false }
	];
	const route = await makeUsageScopesRoute(query, makeTreeSubagents(rows));
	const value = await readUsageScopes(route, "root-dates");
	const todayRoot = treeCost({ inputTokens: 100, outputTokens: 10 }, now);
	const todayOld = treeCost({ inputTokens: 200, outputTokens: 20 }, now);
	const todayNew = treeCost({ inputTokens: 300, outputTokens: 30 }, now);
	const yesterdayCost = treeCost({ inputTokens: 400, outputTokens: 40 }, yesterday);
	assert.equal(value.tree.today.CNY, todayRoot.CNY + todayOld.CNY + todayNew.CNY);
	assert.ok(Math.abs(value.tree.cumulative.CNY - (todayRoot.CNY + todayOld.CNY + todayNew.CNY + yesterdayCost.CNY)) < 1e-12);
});

test("usage scopes response contains only aggregate accounting, not raw child data", async () => {
	const eventTime = Date.now();
	const root = treeSnapshot("root-privacy", 0, [treeMessage(0, eventTime, { inputTokens: 100, outputTokens: 10 })]);
	const child = treeSnapshot("child-privacy", 0, [treeMessage(0, eventTime, { inputTokens: 200, outputTokens: 20 })]);
	const query = makeTreeSessionQuery([root, child]);
	const route = await makeUsageScopesRoute(query, makeTreeSubagents([
		{ kind: "child", id: "child-privacy", parentId: "root-privacy", depth: 1, mode: "one-shot", activity: "inactive", hasChildren: false, label: "private label" }
	]));
	const value = await readUsageScopes(route, "root-privacy");
	const serialized = JSON.stringify(value);
	assert.doesNotMatch(serialized, /root-privacy|child-privacy|private label/);
	assert.doesNotMatch(serialized, /"(events|logs|children|catalog|members|label)"/);
});

test("Host apply awaits Session Projection registration", () => {
	assert.match(source, /async function apply\(ctx, config\)/);
	assert.match(source, /await ctx\.sessionProjections\.register\(billingLedger\)/);
});

test("Host apply accepts a synchronous projection disposer and publishes dependent behavior after registration", async () => {
	let sequence = 0;
	let registrationOrder = -1;
	let dependentOrder = -1;
	const ctx = makeLifecycleContext(() => {
		registrationOrder = sequence++;
		return () => {};
	}, () => {
		dependentOrder = sequence++;
	});
	await applyHost(ctx, {
		enableCost: true,
		cnyEnabled: true,
		usdEnabled: false,
		balance: { enabled: false }
	});
	assert.equal(registrationOrder, 0);
	assert.equal(dependentOrder, 1);
});

test("Host apply waits for an awaitable projection handle and does not publish dependent behavior early", async () => {
	let registered = 0;
	let dependent = 0;
	let applied = false;
	let release;
	const gate = new Promise((resolve) => { release = resolve; });
	const handle = {
		stateOf() { throw new Error("Phase 1 must not call ProjectionHandle.stateOf()"); },
		readerFor() { throw new Error("Phase 1 must not call ProjectionHandle.readerFor()"); },
		dispose() { throw new Error("Phase 1 must not call ProjectionHandle.dispose()"); }
	};
	const ctx = makeLifecycleContext(() => {
		registered += 1;
		// Mirror DSH 0.2.2: a callable disposer that is also awaitable and
		// resolves to the ProjectionHandle.
		return Object.assign(() => {}, {
			then(resolve, reject) {
				gate.then(() => resolve(handle), reject);
			}
		});
	}, () => {
		dependent += 1;
	});
	const applying = applyHost(ctx, {
		enableCost: true,
		cnyEnabled: true,
		usdEnabled: false,
		balance: { enabled: false }
	}).then(() => { applied = true; });
	await Promise.resolve();
	assert.equal(registered, 1);
	assert.equal(dependent, 0);
	assert.equal(applied, false);
	release();
	await applying;
	assert.equal(dependent, 1);
	assert.equal(applied, true);
});

test("Host apply propagates projection registration rejection and does not publish dependent behavior", async () => {
	let dependent = 0;
	const ctx = makeLifecycleContext(
		() => Promise.reject(new Error("projection registration failed")),
		() => { dependent += 1; }
	);
	await assert.rejects(
		applyHost(ctx, {
			enableCost: true,
			cnyEnabled: true,
			usdEnabled: false,
			balance: { enabled: false }
		}),
		/projection registration failed/
	);
	assert.equal(dependent, 0);
});

test("official Beijing peak hours are the default", () => {
	assert.match(source, /default\(\[9, 10, 11, 14, 15, 16, 17\]\)/);
});

test("balance remains outside the Session event log", () => {
	assert.doesNotMatch(source, /session\.append\(/);
	assert.doesNotMatch(source, /usage-scope\/balance["'`],/);
});

test("balance change listeners are disposed with the owning plugin context", async () => {
	const route = await makeBalanceRoute();
	assert.equal(route.hostControl.listenerCounts().projections, 1);
	assert.ok(route.hostControl.listenerCounts().host >= 5);
	route.hostControl.dispose();
	assert.deepEqual(route.hostControl.listenerCounts(), { projections: 0, host: 0 });
});

test("balance config needs no provider and ignores obsolete provider and apiBase values", { skip: !hasRealWireSchema }, () => {
	assert.match(source, /provider: z\.string\(\)/);
	assert.match(source, /apiBase: z\.string\(\)/);
	assert.doesNotMatch(source, /balanceCfg\.provider|balanceCfg\.apiBase/);
	assert.deepEqual(hostConfig({ balance: { enabled: false } }).balance, { enabled: false });
	assert.deepEqual(hostConfig({ balance: { enabled: true } }).balance, { enabled: true });
	const oldConfig = hostConfig({ balance: { enabled: true, provider: "deepseek-account", apiBase: "https://attacker.invalid" } });
	assert.equal(oldConfig.balance.enabled, true);
	assert.doesNotMatch(source, /fetch\(.*apiBase/s);
});

test("default official provider resolves the API key and uses the fixed Host destination", async () => {
	const fakeCredential = "test-only-balance-key-7fb2";
	const upstreamOnlyValue = "test-provider-private-value-51a9";
	const logs = [];
	const serviceLookups = [];
	const credentialCalls = [];
	let accountCalls = 0;
	let authorization;
	const destinations = [];
	const originalFetch = globalThis.fetch;
	const route = await makeBalanceRoute({
		defaultProvider: "deepseek-official",
		credentials: {
			async resolve(name) {
				credentialCalls.push(name);
				return { value: fakeCredential, source: "test" };
			}
		},
		account: { async getBalance() { accountCalls += 1; return { status: "ready", value: [], bonusWallets: [] }; } },
		serviceLookups,
		logs
	});
	try {
		globalThis.fetch = async (url, init) => {
			destinations.push(String(url));
			assert.equal(String(url), "https://api.deepseek.com/user/balance");
			assert.equal(init.redirect, "error");
			authorization = init.headers.Authorization;
			return new Response(JSON.stringify({
				balance_infos: [
					{ currency: "CNY", total_balance: "20.00", granted_balance: "7.66", topped_up_balance: "12.34", private: upstreamOnlyValue },
					{ currency: "USD", total_balance: 58.00, granted_balance: 1.22, topped_up_balance: 56.78 }
				],
				access_token: upstreamOnlyValue
			}), { headers: { "content-type": "application/json" } });
		};
		const response = await makeRpcRequest(route, {
			...VALID_BALANCE_RPC,
			payload: { ...VALID_BALANCE_RPC.payload, provider: "deepseek-account" },
			apiBase: "https://attacker.invalid:9443/collect",
			endpoint: "http://attacker.invalid/collect"
		});
		const body = await response.json();
		assert.equal(response.status, 200);
		assert.deepEqual(serviceLookups, ["sessionController", "agentDefaultModel", "credentials", "sessionController", "agentDefaultModel", "sessionController", "agentDefaultModel"]);
		assert.deepEqual(credentialCalls, ["DEEPSEEK_API_KEY"]);
		assert.equal(accountCalls, 0);
		assert.deepEqual(destinations, ["https://api.deepseek.com/user/balance"]);
		assert.equal(authorization, `Bearer ${fakeCredential}`);
		assert.deepEqual(body, {
			type: "server-response",
			rpcId: "rpc-balance-1",
			result: {
				ok: true,
				value: { enabled: true, provider: "deepseek-official", balanceGeneration: 0, balances: { CNY: 20, USD: 58 }, error: null }
			}
		});
		assert.deepEqual(logs, []);
		assert.doesNotMatch(JSON.stringify(body), /test-only-balance-key|test-provider-private-value|access_token|source/);
	} finally {
		globalThis.fetch = originalFetch;
	}
});

test("official balance binds a custom credential reference to the canonical configured route", async () => {
	const fakeCredential = "test-custom-ref-key";
	const credentialCalls = [];
	let settingsWasRedacted = false;
	const originalFetch = globalThis.fetch;
	const route = await makeBalanceRoute({
		officialConfig: { baseURL: "https://api.deepseek.com/anthropic", apiKeyEnv: "TEAM_DEEPSEEK_KEY" },
		launchEnvironment: { get() { throw new Error("explicit baseURL must take precedence"); } },
		onSettingsDescribe(options) { settingsWasRedacted = options?.redactSecrets === true; },
		credentials: { async resolve(ref) { credentialCalls.push(ref); return { value: fakeCredential }; } }
	});
	try {
		globalThis.fetch = async (url, init) => {
			assert.equal(String(url), "https://api.deepseek.com/user/balance");
			assert.equal(init.redirect, "error");
			assert.equal(init.headers.Authorization, `Bearer ${fakeCredential}`);
			return new Response(JSON.stringify({ balance_infos: [{ currency: "CNY", total_balance: 5 }] }));
		};
		const response = await makeRpcRequest(route, VALID_BALANCE_RPC);
		const body = await response.json();
		assert.equal(body.result.value.balances.CNY, 5);
		assert.deepEqual(credentialCalls, ["TEAM_DEEPSEEK_KEY"]);
		assert.equal(settingsWasRedacted, true);
		assert.doesNotMatch(JSON.stringify(body), /test-custom-ref-key|TEAM_DEEPSEEK_KEY/);
	} finally {
		globalThis.fetch = originalFetch;
	}
});

test("canonical DEEPSEEK_BASE_URL override is accepted and its exact credential reference is used", async () => {
	const credentialCalls = [];
	const originalFetch = globalThis.fetch;
	const route = await makeBalanceRoute({
		officialConfig: { apiKeyEnv: "CUSTOM_OFFICIAL_KEY" },
		launchEnvironment: { get(name) {
			assert.equal(name, "DEEPSEEK_BASE_URL");
			return { value: "https://api.deepseek.com/anthropic" };
		} },
		credentials: { async resolve(ref) { credentialCalls.push(ref); return { value: "fake-env-route-key" }; } }
	});
	try {
		globalThis.fetch = async () => new Response(JSON.stringify({ balance_infos: [] }));
		const response = await makeRpcRequest(route, VALID_BALANCE_RPC);
		assert.equal((await response.json()).result.value.provider, "deepseek-official");
		assert.deepEqual(credentialCalls, ["CUSTOM_OFFICIAL_KEY"]);
	} finally {
		globalThis.fetch = originalFetch;
	}
});

test("a proxy configuration fails closed and can recover after returning to the canonical official route", async () => {
	let config = { baseURL: "https://proxy.invalid/anthropic", apiKeyEnv: "OFFICIAL_ROUTE_KEY" };
	let revision = 0;
	let credentialCalls = 0;
	let apiCalls = 0;
	const route = await makeBalanceRoute({
		officialConfig: () => config,
		settingsRevision: () => revision,
		credentials: { async resolve(ref) { credentialCalls += 1; assert.equal(ref, "OFFICIAL_ROUTE_KEY"); return { value: "official-route-key" }; } }
	});
	const originalFetch = globalThis.fetch;
	try {
		globalThis.fetch = async (url, init) => {
			apiCalls += 1;
			assert.equal(String(url), "https://api.deepseek.com/user/balance");
			assert.equal(init.redirect, "error");
			return new Response(JSON.stringify({ balance_infos: [] }));
		};
		const rejected = (await (await makeRpcRequest(route, VALID_BALANCE_RPC)).json()).result.value;
		assert.equal(rejected.error, "official-endpoint-unverified");
		assert.equal(credentialCalls, 0);
		assert.equal(apiCalls, 0);
		config = { baseURL: "https://api.deepseek.com/anthropic", apiKeyEnv: "OFFICIAL_ROUTE_KEY" };
		revision += 1;
		route.hostControl.emit("settings/document-updated", "llm-deepseek-api-key", revision);
		const recovered = (await (await makeRpcRequest(route, VALID_BALANCE_RPC)).json()).result.value;
		assert.equal(recovered.error, null);
		assert.equal(credentialCalls, 1);
		assert.equal(apiCalls, 1);
		assert.equal(recovered.balanceGeneration, 1);
	} finally {
		globalThis.fetch = originalFetch;
	}
});

test("custom, HTTP, lookalike, and non-canonical routes fail before credential resolution or network", async () => {
	const rejectedEndpoints = [
		"https://gateway.example/anthropic",
		"http://api.deepseek.com/anthropic",
		"https://api.deepseek.com.attacker.invalid/anthropic",
		"https://api.deepseek.com:8443/anthropic",
		"https://api.deepseek.com/anthropic/v1"
	];
	const originalFetch = globalThis.fetch;
	try {
		for (const baseURL of rejectedEndpoints) {
			let credentialCalls = 0;
			let apiCalls = 0;
			const route = await makeBalanceRoute({
				officialConfig: { baseURL, apiKeyEnv: "DEEPSEEK_API_KEY" },
				credentials: { async resolve() { credentialCalls += 1; return { value: "must-not-resolve" }; } }
			});
			globalThis.fetch = async () => { apiCalls += 1; throw new Error("must not fetch an unverified route"); };
			const response = await makeRpcRequest(route, VALID_BALANCE_RPC);
			const body = await response.json();
			assert.equal(body.result.value.error, "official-endpoint-unverified", baseURL);
			assert.equal(credentialCalls, 0, baseURL);
			assert.equal(apiCalls, 0, baseURL);
			assert.doesNotMatch(JSON.stringify(body), /gateway\.example|attacker\.invalid|must-not-resolve/);
		}
	} finally {
		globalThis.fetch = originalFetch;
	}
});

test("an environment proxy and a proxy credential named DEEPSEEK_API_KEY fail closed", async () => {
	let credentialCalls = 0;
	let apiCalls = 0;
	const route = await makeBalanceRoute({
		officialConfig: { apiKeyEnv: "DEEPSEEK_API_KEY" },
		launchEnvironment: { get() { return { value: "https://proxy.invalid/anthropic" }; } },
		credentials: { async resolve() { credentialCalls += 1; return { value: "proxy-key" }; } }
	});
	const originalFetch = globalThis.fetch;
	try {
		globalThis.fetch = async () => { apiCalls += 1; throw new Error("must not contact a proxy"); };
		const response = await makeRpcRequest(route, VALID_BALANCE_RPC);
		const body = await response.json();
		assert.equal(body.result.value.error, "official-endpoint-unverified");
		assert.equal(credentialCalls, 0);
		assert.equal(apiCalls, 0);
		assert.doesNotMatch(JSON.stringify(body), /proxy-key|proxy\.invalid/);
	} finally {
		globalThis.fetch = originalFetch;
	}
});

test("explicit canonical baseURL takes precedence over an environment proxy", async () => {
	let environmentReads = 0;
	let credentialCalls = 0;
	const originalFetch = globalThis.fetch;
	const route = await makeBalanceRoute({
		officialConfig: { baseURL: "https://api.deepseek.com/anthropic", apiKeyEnv: "EXPLICIT_ROUTE_KEY" },
		launchEnvironment: { get() { environmentReads += 1; return { value: "https://proxy.invalid/anthropic" }; } },
		credentials: { async resolve(ref) { credentialCalls += 1; assert.equal(ref, "EXPLICIT_ROUTE_KEY"); return { value: "test-key" }; } }
	});
	try {
		globalThis.fetch = async () => new Response(JSON.stringify({ balance_infos: [] }));
		const response = await makeRpcRequest(route, VALID_BALANCE_RPC);
		assert.equal((await response.json()).result.value.provider, "deepseek-official");
		assert.equal(environmentReads, 0);
		assert.equal(credentialCalls, 1);
	} finally {
		globalThis.fetch = originalFetch;
	}
});

test("missing or unreadable official configuration fails before credentials and Fetch", async () => {
	for (const options of [
		{ settings: null, error: "official-route-configuration-unavailable" },
		{ settingsError: true, error: "official-route-configuration-unavailable" },
		{ settingsDescriptors: [], error: "official-config-unavailable" },
		{ settingsApplies: "pending", error: "official-config-unavailable" },
		{ launchEnvironment: null, error: "official-environment-unavailable" }
	]) {
		let credentialCalls = 0;
		let apiCalls = 0;
		const route = await makeBalanceRoute({
			...options,
			credentials: { async resolve() { credentialCalls += 1; return { value: "must-not-resolve" }; } }
		});
		const originalFetch = globalThis.fetch;
		try {
			globalThis.fetch = async () => { apiCalls += 1; throw new Error("must not fetch without config"); };
			const response = await makeRpcRequest(route, VALID_BALANCE_RPC);
			assert.equal((await response.json()).result.value.error, options.error);
			assert.equal(credentialCalls, 0);
			assert.equal(apiCalls, 0);
		} finally {
			globalThis.fetch = originalFetch;
		}
	}
});

test("official balance accepts coherent DSH labels and rejects mismatched declarations before resolving credentials", async () => {
	const active = (name) => ({ id: "deepseek-official", name });
	const configured = (displayName) => ({ provider: "deepseek-official", displayName, settingsNs: "llm-deepseek-api-key", settingsPath: [] });
	const cases = [
		["DeepSeek", "DeepSeek", true], ["DeepSeek API", "DeepSeek API", true],
		["DeepSeek", "DeepSeek API", false], ["DeepSeek API", "DeepSeek", false],
		["Other", "Other", false], [undefined, "DeepSeek API", false], ["DeepSeek API", undefined, false]
	];
	const originalFetch = globalThis.fetch;
	try {
		for (const [name, displayName, accepted] of cases) {
			let credentialCalls = 0;
			let apiCalls = 0;
			const route = await makeBalanceRoute({
				providers: [active(name)], configurableProviders: [configured(displayName)],
				credentials: { async resolve(ref) { credentialCalls++; assert.equal(ref, "DEEPSEEK_API_KEY"); return { value: "test-only-key" }; } }
			});
			globalThis.fetch = async (url) => {
				apiCalls++;
				assert.equal(String(url), "https://api.deepseek.com/user/balance");
				return new Response(JSON.stringify({ balance_infos: [] }));
			};
			const value = (await (await makeRpcRequest(route, VALID_BALANCE_RPC)).json()).result.value;
			if (accepted) assert.equal(value.provider, "deepseek-official");
			else assert.equal(value.error, "official-provider-unavailable");
			assert.equal(credentialCalls, accepted ? 1 : 0);
			assert.equal(apiCalls, accepted ? 1 : 0);
		}
		for (const options of [
			{ providers: [active("DeepSeek API"), active("DeepSeek API")] },
			{ configurableProviders: [configured("DeepSeek API"), configured("DeepSeek API")] },
			{ configurableProviders: [{ ...configured("DeepSeek API"), settingsPath: ["nested"] }], providers: [active("DeepSeek API")] }
		]) {
			let calls = 0;
			const route = await makeBalanceRoute({ ...options, credentials: { async resolve() { calls++; } } });
			const value = (await (await makeRpcRequest(route, VALID_BALANCE_RPC)).json()).result.value;
			assert.equal(value.error, "official-provider-unavailable");
			assert.equal(calls, 0);
		}
	} finally {
		globalThis.fetch = originalFetch;
	}
});

test("account balance remains independent of the official API-key declaration", async () => {
	let accountCalls = 0;
	let credentialCalls = 0;
	const route = await makeBalanceRoute({
		modelSelection: { next: { provider: "deepseek-account", model: "account-model" }, lastUsed: null },
		providers: [{ id: "deepseek-official", name: "DeepSeek API" }],
		configurableProviders: [{ provider: "deepseek-official", displayName: "DeepSeek API", settingsNs: "llm-deepseek-api-key", settingsPath: [] }],
		credentials: { async resolve() { credentialCalls++; throw new Error("unexpected API-key lookup"); } },
		account: { async getBalance(client) {
			accountCalls++;
			assert.equal(typeof client.version, "string");
			assert.equal(typeof client.locale, "string");
			assert.ok(Number.isFinite(client.timezoneOffsetSeconds));
			return { status: "ready", value: [], bonusWallets: [] };
		} }
	});
	const value = (await (await makeRpcRequest(route, VALID_BALANCE_RPC)).json()).result.value;
	assert.equal(value.provider, "deepseek-account");
	assert.equal(value.error, null);
	assert.equal(accountCalls, 1);
	assert.equal(credentialCalls, 0);
});

test("only the active official provider declaration and a valid credential reference are accepted", async () => {
	for (const options of [
		{ providers: [], error: "official-provider-unavailable" },
		{ configurableProviders: [], error: "official-provider-unavailable" },
		{ settingsNamespace: "third-party-provider", error: "official-provider-unavailable" },
		{ officialConfig: { baseURL: "https://api.deepseek.com/anthropic", apiKeyEnv: "not/a/reference" }, error: "official-credential-reference-invalid" }
	]) {
		let credentialCalls = 0;
		let apiCalls = 0;
		const route = await makeBalanceRoute({
			...options,
			credentials: { async resolve() { credentialCalls += 1; return { value: "must-not-resolve" }; } }
		});
		const originalFetch = globalThis.fetch;
		try {
			globalThis.fetch = async () => { apiCalls += 1; throw new Error("must not fetch without a verified route"); };
			const response = await makeRpcRequest(route, VALID_BALANCE_RPC);
			assert.equal((await response.json()).result.value.error, options.error);
			assert.equal(credentialCalls, 0);
			assert.equal(apiCalls, 0);
		} finally {
			globalThis.fetch = originalFetch;
		}
	}
});

test("third-party provider routes never inspect DeepSeek credentials or call balance endpoints", async () => {
	let credentialCalls = 0;
	let accountCalls = 0;
	let apiCalls = 0;
	const route = await makeBalanceRoute({
		modelSelection: { next: { provider: "openai", model: "third-party-model" }, lastUsed: null },
		credentials: { async resolve() { credentialCalls += 1; return { value: "must-not-resolve" }; } },
		account: { async getBalance() { accountCalls += 1; return { status: "ready", value: [], bonusWallets: [] }; } }
	});
	const originalFetch = globalThis.fetch;
	try {
		globalThis.fetch = async () => { apiCalls += 1; throw new Error("must not fetch for third-party providers"); };
		const response = await makeRpcRequest(route, VALID_BALANCE_RPC);
		assert.equal((await response.json()).result.value.error, "unsupported-provider");
		assert.deepEqual({ credentialCalls, accountCalls, apiCalls }, { credentialCalls: 0, accountCalls: 0, apiCalls: 0 });
	} finally {
		globalThis.fetch = originalFetch;
	}
});

test("a changed adapter credential reference during credential resolution prevents dispatch", async () => {
	let currentConfig = { baseURL: "https://api.deepseek.com/anthropic", apiKeyEnv: "FIRST_ROUTE_KEY" };
	let revision = 0;
	let releaseCredential;
	let credentialStarted;
	const credentialStartedPromise = new Promise((resolve) => { credentialStarted = resolve; });
	let credentialCalls = 0;
	let apiCalls = 0;
	const route = await makeBalanceRoute({
		officialConfig: () => currentConfig,
		settingsRevision: () => revision,
		credentials: { async resolve(ref) {
			credentialCalls += 1;
			assert.equal(ref, "FIRST_ROUTE_KEY");
			credentialStarted();
			return await new Promise((resolve) => { releaseCredential = () => resolve({ value: "late-first-key" }); });
		} }
	});
	const originalFetch = globalThis.fetch;
	try {
		globalThis.fetch = async () => { apiCalls += 1; throw new Error("changed route must not dispatch"); };
		const pending = makeRpcRequest(route, VALID_BALANCE_RPC);
		await credentialStartedPromise;
		currentConfig = { baseURL: "https://api.deepseek.com/anthropic", apiKeyEnv: "SECOND_ROUTE_KEY" };
		revision += 1;
		route.hostControl.emit("settings/document-updated", "llm-deepseek-api-key", revision);
		releaseCredential();
		const body = await (await pending).json();
		assert.equal(body.result.value.error, "request-cancelled");
		assert.deepEqual(body.result.value.balances, { CNY: null, USD: null });
		assert.equal(credentialCalls, 1);
		assert.equal(apiCalls, 0);
		assert.doesNotMatch(JSON.stringify(body), /late-first-key|FIRST_ROUTE_KEY|SECOND_ROUTE_KEY/);
	} finally {
		globalThis.fetch = originalFetch;
	}
});

test("a route change queued after credential resolution is caught at the final pre-dispatch check", async () => {
	const canonical = "https://api.deepseek.com/anthropic";
	let currentConfig = { baseURL: canonical, apiKeyEnv: "RACE_ROUTE_KEY" };
	let revision = 0;
	let settingsReads = 0;
	let apiCalls = 0;
	let routeChanged = false;
	const route = await makeBalanceRoute({
		officialConfig: () => currentConfig,
		settingsRevision: () => revision,
		onSettingsDescribe() {
			settingsReads += 1;
			if (settingsReads === 4) {
				queueMicrotask(() => {
					currentConfig = { baseURL: "https://proxy.invalid/anthropic", apiKeyEnv: "RACE_ROUTE_KEY" };
					revision += 1;
					routeChanged = true;
					route.hostControl.emit("settings/document-updated", "llm-deepseek-api-key", revision);
				});
			}
		},
		credentials: { async resolve(ref) {
			assert.equal(ref, "RACE_ROUTE_KEY");
			return { value: "route-race-key" };
		} }
	});
	const originalFetch = globalThis.fetch;
	try {
		globalThis.fetch = async (url, init) => {
			apiCalls += 1;
			assert.equal(currentConfig.baseURL, canonical, "configuration is still canonical at dispatch");
			assert.equal(String(url), "https://api.deepseek.com/user/balance");
			assert.equal(init.redirect, "error");
			return new Response(JSON.stringify({ balance_infos: [{ currency: "CNY", total_balance: 99 }] }));
		};
		const response = await makeRpcRequest(route, VALID_BALANCE_RPC);
		const body = await response.json();
		assert.equal(routeChanged, true);
		assert.equal(apiCalls, 0);
		assert.equal(body.result.value.error, "request-cancelled");
		assert.deepEqual(body.result.value.balances, { CNY: null, USD: null });
		assert.doesNotMatch(JSON.stringify(body), /route-race-key|proxy\.invalid/);
	} finally {
		globalThis.fetch = originalFetch;
	}
});

test("a late balance response is discarded after adapter endpoint configuration changes", async () => {
	let currentConfig = { baseURL: "https://api.deepseek.com/anthropic", apiKeyEnv: "FIRST_ROUTE_KEY" };
	let revision = 0;
	let releaseFetch;
	let fetchStarted;
	const fetchStartedPromise = new Promise((resolve) => { fetchStarted = resolve; });
	const route = await makeBalanceRoute({
		officialConfig: () => currentConfig,
		settingsRevision: () => revision,
		credentials: { async resolve() { return { value: "late-response-key" }; } }
	});
	const originalFetch = globalThis.fetch;
	try {
		globalThis.fetch = async () => {
			fetchStarted();
			return await new Promise((resolve) => { releaseFetch = () => resolve(new Response(JSON.stringify({
				balance_infos: [{ currency: "CNY", total_balance: 99 }]
			}))); });
		};
		const pending = makeRpcRequest(route, VALID_BALANCE_RPC);
		await fetchStartedPromise;
		currentConfig = { baseURL: "https://gateway.example/anthropic", apiKeyEnv: "FIRST_ROUTE_KEY" };
		revision += 1;
		route.hostControl.emit("settings/document-updated", "llm-deepseek-api-key", revision);
		releaseFetch();
		const body = await (await pending).json();
		assert.equal(body.result.value.error, "request-cancelled");
		assert.deepEqual(body.result.value.balances, { CNY: null, USD: null });
		assert.doesNotMatch(JSON.stringify(body), /late-response-key|gateway\.example/);
	} finally {
		globalThis.fetch = originalFetch;
	}
});

test("Session provider changes while credentials resolve stop dispatch without provider fallback", async () => {
	for (const nextSelection of [
		{ next: { provider: "deepseek-account", model: "account-model" }, lastUsed: null },
		{ next: { provider: "unsupported-provider", model: "unsupported-model" }, lastUsed: null }
	]) {
		let selection = { next: { provider: "deepseek-official", model: "official-model" }, lastUsed: null };
		const credentialStarted = deferred();
		const credential = deferred();
		let credentialCalls = 0;
		let accountCalls = 0;
		let apiCalls = 0;
		const sessionId = VALID_BALANCE_RPC.payload.sessionId;
		const route = await makeBalanceRoute({
			modelSelection: () => selection,
			credentials: { async resolve() { credentialCalls += 1; credentialStarted.resolve(); return credential.promise; } },
			account: { async getBalance() { accountCalls += 1; return { status: "ready", value: [], bonusWallets: [] }; } }
		});
		const originalFetch = globalThis.fetch;
		try {
			globalThis.fetch = async () => { apiCalls += 1; throw new Error("invalidated selection must not fetch"); };
			const pending = makeRpcRequest(route, VALID_BALANCE_RPC);
			await credentialStarted.promise;
			selection = nextSelection;
			route.hostControl.emitProjection(sessionId);
			credential.resolve({ value: "late-session-key" });
			const value = (await (await pending).json()).result.value;
			assert.equal(value.error, "selection-changed");
			assert.deepEqual(value.balances, { CNY: null, USD: null });
			assert.equal(credentialCalls, 1);
			assert.equal(accountCalls, 0);
			assert.equal(apiCalls, 0);
		} finally {
			globalThis.fetch = originalFetch;
		}
	}
});

test("Session invalidated while acquiring the credential service never calls credentials.resolve", async () => {
	let selection = { next: { provider: "deepseek-official", model: "official-model" }, lastUsed: null };
	let credentialCalls = 0;
	let apiCalls = 0;
	let accountCalls = 0;
	let route;
	const sessionId = VALID_BALANCE_RPC.payload.sessionId;
	route = await makeBalanceRoute({
		modelSelection: () => selection,
		onConnectionServiceGet(name) {
			if (name !== "credentials") return;
			selection = { next: { provider: "deepseek-account", model: "account-model" }, lastUsed: null };
			route.hostControl.emitProjection(sessionId);
		},
		credentials: { async resolve() { credentialCalls += 1; return { value: "must-not-resolve" }; } },
		account: { async getBalance() { accountCalls += 1; return { status: "ready", value: [], bonusWallets: [] }; } }
	});
	const originalFetch = globalThis.fetch;
	try {
		globalThis.fetch = async () => { apiCalls += 1; throw new Error("invalidated Session must not dispatch"); };
		const value = (await (await makeRpcRequest(route, VALID_BALANCE_RPC)).json()).result.value;
		assert.equal(value.error, "selection-changed");
		assert.equal(credentialCalls, 0);
		assert.equal(apiCalls, 0);
		assert.equal(accountCalls, 0, "an invalidated official operation never falls through to the newly selected account provider");
	} finally {
		globalThis.fetch = originalFetch;
	}
});

test("official to account to official during credential resolution invalidates the original generation", async () => {
	let selection = { next: { provider: "deepseek-official", model: "official-model" }, lastUsed: null };
	const credentialStarted = deferred();
	const credential = deferred();
	let apiCalls = 0;
	let accountCalls = 0;
	const sessionId = VALID_BALANCE_RPC.payload.sessionId;
	const route = await makeBalanceRoute({
		modelSelection: () => selection,
		credentials: { async resolve() { credentialStarted.resolve(); return credential.promise; } },
		account: { async getBalance() { accountCalls += 1; return { status: "ready", value: [], bonusWallets: [] }; } }
	});
	const originalFetch = globalThis.fetch;
	try {
		globalThis.fetch = async () => { apiCalls += 1; throw new Error("ABA selection must not fetch"); };
		const pending = makeRpcRequest(route, VALID_BALANCE_RPC);
		await credentialStarted.promise;
		selection = { next: { provider: "deepseek-account", model: "account-model" }, lastUsed: null };
		route.hostControl.emitProjection(sessionId);
		selection = { next: { provider: "deepseek-official", model: "official-model" }, lastUsed: null };
		route.hostControl.emitProjection(sessionId);
		credential.resolve({ value: "late-aba-key" });
		const value = (await (await pending).json()).result.value;
		assert.equal(value.error, "selection-changed");
		assert.deepEqual(value.balances, { CNY: null, USD: null });
		assert.equal(apiCalls, 0);
		assert.equal(accountCalls, 0);
	} finally {
		globalThis.fetch = originalFetch;
	}
});

test("Session disappearance while credentials resolve prevents official dispatch", async () => {
	const credentialStarted = deferred();
	const credential = deferred();
	let apiCalls = 0;
	let accountCalls = 0;
	const sessionId = VALID_BALANCE_RPC.payload.sessionId;
	const route = await makeBalanceRoute({
		modelSelection: { next: { provider: "deepseek-official", model: "official-model" }, lastUsed: null },
		credentials: { async resolve() { credentialStarted.resolve(); return credential.promise; } },
		account: { async getBalance() { accountCalls += 1; return { status: "ready", value: [], bonusWallets: [] }; } }
	});
	const originalFetch = globalThis.fetch;
	try {
		globalThis.fetch = async () => { apiCalls += 1; throw new Error("disposed Session must not fetch"); };
		const pending = makeRpcRequest(route, VALID_BALANCE_RPC);
		await credentialStarted.promise;
		route.hostControl.emit("session/disposed", { id: sessionId });
		credential.resolve({ value: "late-disposed-key" });
		const value = (await (await pending).json()).result.value;
		assert.equal(value.error, "selection-changed");
		assert.equal(apiCalls, 0);
		assert.equal(accountCalls, 0);
	} finally {
		globalThis.fetch = originalFetch;
	}
});

test("Session provider change at the final synchronous route check prevents Fetch", async () => {
	let selection = { next: { provider: "deepseek-official", model: "official-model" }, lastUsed: null };
	let credentialResolved = false;
	let selectionChanged = false;
	let settingsReads = 0;
	let apiCalls = 0;
	let accountCalls = 0;
	const sessionId = VALID_BALANCE_RPC.payload.sessionId;
	const route = await makeBalanceRoute({
		modelSelection: () => selection,
		onSettingsDescribe() {
			settingsReads += 1;
			if (credentialResolved && !selectionChanged && settingsReads === 5) {
				selectionChanged = true;
				selection = { next: { provider: "deepseek-account", model: "account-model" }, lastUsed: null };
				route.hostControl.emitProjection(sessionId);
			}
		},
		credentials: { async resolve() { credentialResolved = true; return { value: "final-check-key" }; } },
		account: { async getBalance() { accountCalls += 1; return { status: "ready", value: [], bonusWallets: [] }; } }
	});
	const originalFetch = globalThis.fetch;
	try {
		globalThis.fetch = async () => { apiCalls += 1; throw new Error("final Session check must precede fetch"); };
		const value = (await (await makeRpcRequest(route, VALID_BALANCE_RPC)).json()).result.value;
		assert.equal(selectionChanged, true);
		assert.equal(value.error, "selection-changed");
		assert.equal(apiCalls, 0);
		assert.equal(accountCalls, 0);
	} finally {
		globalThis.fetch = originalFetch;
	}
});

test("late successful Fetch after official-account-official invalidation is discarded", async () => {
	let selection = { next: { provider: "deepseek-official", model: "official-model" }, lastUsed: null };
	const fetchStarted = deferred();
	const fetchResponse = deferred();
	let apiCalls = 0;
	let accountCalls = 0;
	const sessionId = VALID_BALANCE_RPC.payload.sessionId;
	const route = await makeBalanceRoute({
		modelSelection: () => selection,
		credentials: { async resolve() { return { value: "late-session-response-key" }; } },
		account: { async getBalance() { accountCalls += 1; return { status: "ready", value: [], bonusWallets: [] }; } }
	});
	const originalFetch = globalThis.fetch;
	try {
		globalThis.fetch = async () => { apiCalls += 1; fetchStarted.resolve(); return fetchResponse.promise; };
		const pending = makeRpcRequest(route, VALID_BALANCE_RPC);
		await fetchStarted.promise;
		selection = { next: { provider: "deepseek-account", model: "account-model" }, lastUsed: null };
		route.hostControl.emitProjection(sessionId);
		selection = { next: { provider: "deepseek-official", model: "official-model" }, lastUsed: null };
		route.hostControl.emitProjection(sessionId);
		fetchResponse.resolve(new Response(JSON.stringify({ balance_infos: [{ currency: "CNY", total_balance: 88 }] })));
		const value = (await (await pending).json()).result.value;
		assert.equal(value.error, "selection-changed");
		assert.deepEqual(value.balances, { CNY: null, USD: null });
		assert.equal(apiCalls, 1);
		assert.equal(accountCalls, 0);
		assert.doesNotMatch(JSON.stringify(value), /late-session-response-key/);
	} finally {
		globalThis.fetch = originalFetch;
	}
});

test("credential rotation observed before resolution uses the current Host generation", async () => {
	let credentialCalls = 0;
	const route = await makeBalanceRoute({
		modelSelection: { next: { provider: "deepseek-official", model: "official-model" }, lastUsed: null },
		credentials: { async resolve(ref) { credentialCalls += 1; assert.equal(ref, "DEEPSEEK_API_KEY"); return { value: "rotated-before-resolution-key" }; } }
	});
	route.hostControl.emit("credentials/reference-updated", "DEEPSEEK_API_KEY");
	const originalFetch = globalThis.fetch;
	try {
		globalThis.fetch = async (_url, init) => {
			assert.equal(init.headers.Authorization, "Bearer rotated-before-resolution-key");
			return new Response(JSON.stringify({ balance_infos: [] }));
		};
		const value = (await (await makeRpcRequest(route, VALID_BALANCE_RPC)).json()).result.value;
		assert.equal(value.error, null);
		assert.equal(value.balanceGeneration, 1);
		assert.equal(credentialCalls, 1);
		assert.doesNotMatch(JSON.stringify(value), /rotated-before-resolution-key|DEEPSEEK_API_KEY/);
	} finally {
		globalThis.fetch = originalFetch;
	}
});

test("credential rotation during credential resolution suppresses the pending dispatch", async () => {
	const credentialStarted = deferred();
	const credential = deferred();
	let apiCalls = 0;
	let accountCalls = 0;
	const route = await makeBalanceRoute({
		modelSelection: { next: { provider: "deepseek-official", model: "official-model" }, lastUsed: null },
		credentials: { async resolve() { credentialStarted.resolve(); return credential.promise; } },
		account: { async getBalance() { accountCalls += 1; return { status: "ready", value: [], bonusWallets: [] }; } }
	});
	const originalFetch = globalThis.fetch;
	try {
		globalThis.fetch = async () => { apiCalls += 1; throw new Error("rotated pending credential must not dispatch"); };
		const pending = makeRpcRequest(route, VALID_BALANCE_RPC);
		await credentialStarted.promise;
		route.hostControl.emit("credentials/reference-updated", "DEEPSEEK_API_KEY");
		credential.resolve({ value: "stale-credential-value" });
		const value = (await (await pending).json()).result.value;
		assert.equal(value.error, "request-cancelled");
		assert.deepEqual(value.balances, { CNY: null, USD: null });
		assert.equal(apiCalls, 0);
		assert.equal(accountCalls, 0);
		assert.doesNotMatch(JSON.stringify(value), /stale-credential-value|DEEPSEEK_API_KEY/);
	} finally {
		globalThis.fetch = originalFetch;
	}
});

test("credential invalidation does not depend on a route read during a transient failure window", async () => {
	const credentialStarted = deferred();
	const credential = deferred();
	let updateInspectionFailure = false;
	let settingsReadsDuringFailure = 0;
	let apiCalls = 0;
	let accountCalls = 0;
	const logs = [];
	const route = await makeBalanceRoute({
		modelSelection: { next: { provider: "deepseek-official", model: "official-model" }, lastUsed: null },
		onSettingsDescribe() {
			if (updateInspectionFailure) {
				settingsReadsDuringFailure += 1;
				throw new Error("private transient settings detail");
			}
		},
		credentials: { async resolve() { credentialStarted.resolve(); return credential.promise; } },
		account: { async getBalance() { accountCalls += 1; return { status: "ready", value: [], bonusWallets: [] }; } },
		logs
	});
	const originalFetch = globalThis.fetch;
	try {
		globalThis.fetch = async () => { apiCalls += 1; throw new Error("obsolete key must not dispatch"); };
		const pending = makeRpcRequest(route, VALID_BALANCE_RPC);
		await credentialStarted.promise;
		updateInspectionFailure = true;
		route.hostControl.emit("credentials/reference-updated", "DEEPSEEK_API_KEY");
		updateInspectionFailure = false; // The old resolution finishes after settings become readable again.
		credential.resolve({ value: "stale-after-route-read-failure" });
		const value = (await (await pending).json()).result.value;
		assert.equal(settingsReadsDuringFailure, 0, "credential invalidation itself does not inspect settings");
		assert.equal(apiCalls, 0);
		assert.equal(accountCalls, 0);
		assert.deepEqual(value.balances, { CNY: null, USD: null });
		assert.doesNotMatch(JSON.stringify({ value, logs }), /stale-after-route-read-failure|DEEPSEEK_API_KEY|private transient settings detail/);
	} finally {
		globalThis.fetch = originalFetch;
	}
});

test("credential update during credentials service acquisition invalidates before resolve", async () => {
	let route;
	let updateSent = false;
	let credentialCalls = 0;
	let apiCalls = 0;
	let accountCalls = 0;
	route = await makeBalanceRoute({
		modelSelection: { next: { provider: "deepseek-official", model: "official-model" }, lastUsed: null },
		onConnectionServiceGet(name) {
			if (name === "credentials" && !updateSent) {
				updateSent = true;
				route.hostControl.emit("credentials/reference-updated", "DEEPSEEK_API_KEY");
			}
		},
		credentials: { async resolve() { credentialCalls += 1; return { value: "must-not-resolve-after-service-update" }; } },
		account: { async getBalance() { accountCalls += 1; return { status: "ready", value: [], bonusWallets: [] }; } }
	});
	const originalFetch = globalThis.fetch;
	try {
		globalThis.fetch = async () => { apiCalls += 1; throw new Error("invalidated route must not dispatch"); };
		const value = (await (await makeRpcRequest(route, VALID_BALANCE_RPC)).json()).result.value;
		assert.equal(updateSent, true);
		assert.equal(credentialCalls, 0);
		assert.equal(apiCalls, 0);
		assert.equal(accountCalls, 0);
		assert.deepEqual(value.balances, { CNY: null, USD: null });
		assert.doesNotMatch(JSON.stringify(value), /must-not-resolve-after-service-update|DEEPSEEK_API_KEY/);
	} finally {
		globalThis.fetch = originalFetch;
	}
});

test("unrelated credential updates cannot leak into or fall back from the selected official route", async () => {
	const credentialStarted = deferred();
	const credential = deferred();
	let credentialCalls = 0;
	let apiCalls = 0;
	let accountCalls = 0;
	const reference = "UNRELATED_PRIVATE_REFERENCE";
	const logs = [];
	const route = await makeBalanceRoute({
		modelSelection: { next: { provider: "deepseek-official", model: "official-model" }, lastUsed: null },
		credentials: { async resolve() { credentialCalls += 1; credentialStarted.resolve(); return credential.promise; } },
		account: { async getBalance() { accountCalls += 1; return { status: "ready", value: [], bonusWallets: [] }; } },
		logs
	});
	const originalFetch = globalThis.fetch;
	try {
		globalThis.fetch = async () => { apiCalls += 1; throw new Error("unrelated update must not dispatch"); };
		const pending = makeRpcRequest(route, VALID_BALANCE_RPC);
		await credentialStarted.promise;
		route.hostControl.emit("credentials/reference-updated", reference);
		credential.resolve({ value: "must-not-be-dispatched" });
		const value = (await (await pending).json()).result.value;
		assert.equal(credentialCalls, 1, "the update does not resolve its supplied reference");
		assert.equal(apiCalls, 0);
		assert.equal(accountCalls, 0, "an unrelated update does not select the account provider");
		assert.deepEqual(value.balances, { CNY: null, USD: null });
		assert.doesNotMatch(JSON.stringify({ value, logs }), /UNRELATED_PRIVATE_REFERENCE|must-not-be-dispatched/);
	} finally {
		globalThis.fetch = originalFetch;
	}
});

test("credential rotation immediately before Fetch fails the final generation check", async () => {
	let credentialResolved = false;
	let rotationSent = false;
	let settingsReads = 0;
	let apiCalls = 0;
	const route = await makeBalanceRoute({
		modelSelection: { next: { provider: "deepseek-official", model: "official-model" }, lastUsed: null },
		onSettingsDescribe() {
			settingsReads += 1;
			if (credentialResolved && !rotationSent && settingsReads === 5) {
				rotationSent = true;
				route.hostControl.emit("credentials/reference-updated", "DEEPSEEK_API_KEY");
			}
		},
		credentials: { async resolve() { credentialResolved = true; return { value: "pre-dispatch-stale-key" }; } }
	});
	const originalFetch = globalThis.fetch;
	try {
		globalThis.fetch = async () => { apiCalls += 1; throw new Error("rotated reference must not dispatch"); };
		const value = (await (await makeRpcRequest(route, VALID_BALANCE_RPC)).json()).result.value;
		assert.equal(rotationSent, true);
		assert.equal(value.error, "official-route-changed");
		assert.equal(apiCalls, 0);
		assert.doesNotMatch(JSON.stringify(value), /pre-dispatch-stale-key|DEEPSEEK_API_KEY/);
	} finally {
		globalThis.fetch = originalFetch;
	}
});

test("credential rotation after dispatch rejects the late successful balance", async () => {
	const fetchStarted = deferred();
	const fetchResponse = deferred();
	let apiCalls = 0;
	const route = await makeBalanceRoute({
		modelSelection: { next: { provider: "deepseek-official", model: "official-model" }, lastUsed: null },
		credentials: { async resolve() { return { value: "already-dispatched-key" }; } }
	});
	const originalFetch = globalThis.fetch;
	try {
		globalThis.fetch = async () => { apiCalls += 1; fetchStarted.resolve(); return fetchResponse.promise; };
		const pending = makeRpcRequest(route, VALID_BALANCE_RPC);
		await fetchStarted.promise;
		route.hostControl.emit("credentials/reference-updated", "DEEPSEEK_API_KEY");
		fetchResponse.resolve(new Response(JSON.stringify({ balance_infos: [{ currency: "CNY", total_balance: 44 }] })));
		const value = (await (await pending).json()).result.value;
		assert.equal(apiCalls, 1, "the credential event cannot retract a request already handed to Fetch");
		assert.equal(value.error, "request-cancelled");
		assert.deepEqual(value.balances, { CNY: null, USD: null });
		assert.doesNotMatch(JSON.stringify(value), /already-dispatched-key|DEEPSEEK_API_KEY/);
	} finally {
		globalThis.fetch = originalFetch;
	}
});

test("official balance accepts exactly the byte cap and rejects larger actual bodies", async () => {
	const prefix = JSON.stringify({ balance_infos: [] });
	const exactBody = prefix + " ".repeat(64 * 1024 - Buffer.byteLength(prefix));
	assert.equal(Buffer.byteLength(exactBody), 64 * 1024);
	const oversizedBytes = new TextEncoder().encode(exactBody + " ");
	const originalFetch = globalThis.fetch;
	try {
		const acceptedRoute = await makeBalanceRoute({
			modelSelection: { next: { provider: "deepseek-official", model: "official-model" }, lastUsed: null },
			credentials: { async resolve() { return { value: "size-cap-key" }; } }
		});
		globalThis.fetch = async () => new Response(exactBody, { headers: { "content-type": "application/json" } });
		const accepted = (await (await makeRpcRequest(acceptedRoute, VALID_BALANCE_RPC)).json()).result.value;
		assert.equal(accepted.error, null);
		assert.deepEqual(accepted.balances, { CNY: null, USD: null });

		const rejectedRoute = await makeBalanceRoute({
			modelSelection: { next: { provider: "deepseek-official", model: "official-model" }, lastUsed: null },
			credentials: { async resolve() { return { value: "size-cap-key" }; } }
		});
		globalThis.fetch = async () => new Response(new ReadableStream({
			start(controller) {
				controller.enqueue(oversizedBytes.subarray(0, 32 * 1024));
				controller.enqueue(oversizedBytes.subarray(32 * 1024));
				controller.close();
			}
		}), { headers: { "content-type": "application/json" } });
		const rejected = (await (await makeRpcRequest(rejectedRoute, VALID_BALANCE_RPC)).json()).result.value;
		assert.equal(rejected.error, "response-too-large");
		assert.deepEqual(rejected.balances, { CNY: null, USD: null });
	} finally {
		globalThis.fetch = originalFetch;
	}
});

test("official balance rejects malformed JSON and cancels a stalled body read", async () => {
	const originalFetch = globalThis.fetch;
	try {
		const malformedRoute = await makeBalanceRoute({
			modelSelection: { next: { provider: "deepseek-official", model: "official-model" }, lastUsed: null },
			credentials: { async resolve() { return { value: "malformed-response-key" }; } }
		});
		globalThis.fetch = async () => new Response("{", { headers: { "content-type": "application/json" } });
		const malformed = (await (await makeRpcRequest(malformedRoute, VALID_BALANCE_RPC)).json()).result.value;
		assert.equal(malformed.error, "invalid-response");
		assert.deepEqual(malformed.balances, { CNY: null, USD: null });

		const controller = new AbortController();
		const fetchStarted = deferred();
		let bodyCancelled = false;
		const cancelledRoute = await makeBalanceRoute({
			modelSelection: { next: { provider: "deepseek-official", model: "official-model" }, lastUsed: null },
			credentials: { async resolve() { return { value: "cancelled-body-key" }; } }
		});
		globalThis.fetch = async () => {
			fetchStarted.resolve();
			return {
				ok: true,
				status: 200,
				body: {
					getReader() {
						return {
							read() { return new Promise(() => {}); },
							cancel() { bodyCancelled = true; return Promise.resolve(); },
							releaseLock() {}
						};
					}
				}
			};
		};
		const pending = makeRpcRequest(cancelledRoute, VALID_BALANCE_RPC, "getBalance", controller.signal);
		await fetchStarted.promise;
		controller.abort();
		const cancelled = (await (await pending).json()).result.value;
		assert.equal(cancelled.error, "request-cancelled");
		assert.equal(bodyCancelled, true);
		assert.deepEqual(cancelled.balances, { CNY: null, USD: null });
	} finally {
		globalThis.fetch = originalFetch;
	}
});

test("selected account provider uses only DSH account balance even when API credentials are present", async () => {
	const fakeCredential = "test-account-provider-must-not-read-key";
	const logs = [];
	const serviceLookups = [];
	let credentialCalls = 0;
	let accountCalls = 0;
	let apiCalls = 0;
	const originalFetch = globalThis.fetch;
	const route = await makeBalanceRoute({
		modelSelection: { next: { provider: "deepseek-account", model: "account-model" }, lastUsed: { provider: "deepseek-official", model: "old-model" } },
		credentials: { async resolve() { credentialCalls += 1; return { value: fakeCredential }; } },
		account: {
			async getBalance(metadata) {
				accountCalls += 1;
				assert.deepEqual(Object.keys(metadata).sort(), ["locale", "timezoneOffsetSeconds", "version"]);
				return {
					status: "ready",
					value: [{ currency: "CNY", balance: "8.50", token: "provider-private" }],
					bonusWallets: [
						{ currency: "CNY", balance: "1.25" },
						{ currency: "USD", balance: "0.40" }
					]
				};
			}
		},
		serviceLookups,
		logs
	});
	try {
		globalThis.fetch = async () => { apiCalls += 1; throw new Error("unexpected network request"); };
		const response = await makeRpcRequest(route, VALID_BALANCE_RPC);
		const body = await response.json();
		assert.equal(response.status, 200);
		assert.deepEqual(serviceLookups, ["sessionController", "deepseekAccount", "sessionController"]);
		assert.equal(credentialCalls, 0);
		assert.equal(accountCalls, 1);
		assert.equal(apiCalls, 0);
		assert.deepEqual(body.result.value, {
			enabled: true,
			provider: "deepseek-account",
			balances: { CNY: 9.75, USD: 0.4 },
			error: null
		});
		assert.doesNotMatch(JSON.stringify(body), /test-account-provider-must-not-read-key|provider-private|token/);
		assert.ok(logs.every((message) => !message.includes(fakeCredential)));
	} finally {
		globalThis.fetch = originalFetch;
	}
});

test("selected official provider with unavailable credentials fails without account fallback", async () => {
	const credentialDetail = "private credential resolver detail";
	const logs = [];
	const serviceLookups = [];
	let accountCalls = 0;
	let apiCalls = 0;
	const originalFetch = globalThis.fetch;
	const route = await makeBalanceRoute({
		modelSelection: { next: { provider: "deepseek-official", model: "official-model" }, lastUsed: null },
		credentials: { async resolve() { throw new Error(credentialDetail); } },
		account: { async getBalance() { accountCalls += 1; return { status: "ready", value: [], bonusWallets: [] }; } },
		serviceLookups,
		logs
	});
	try {
		globalThis.fetch = async () => { apiCalls += 1; throw new Error("must not fetch without credentials"); };
		const response = await makeRpcRequest(route, VALID_BALANCE_RPC);
		const body = await response.json();
		assert.deepEqual(body.result.value, {
			enabled: true,
			provider: "deepseek-official",
			balanceGeneration: 0,
			balances: { CNY: null, USD: null },
			error: "credentials-unavailable"
		});
		assert.deepEqual(serviceLookups, ["sessionController", "credentials", "sessionController"]);
		assert.equal(accountCalls, 0);
		assert.equal(apiCalls, 0);
		assert.doesNotMatch(JSON.stringify(body), /private credential resolver detail/);
		assert.ok(logs.every((message) => !message.includes(credentialDetail)));

		const missingKeyRoute = await makeBalanceRoute({
			modelSelection: { next: null, lastUsed: { provider: "deepseek-official", model: "official-model" } },
			credentials: { async resolve() { return { value: "" }; } },
			account: { async getBalance() { accountCalls += 1; return { status: "ready", value: [], bonusWallets: [] }; } }
		});
		const missingKeyResponse = await makeRpcRequest(missingKeyRoute, VALID_BALANCE_RPC);
		const missingKeyBody = await missingKeyResponse.json();
		assert.equal(missingKeyBody.result.value.error, "missing-api-key");
		assert.equal(accountCalls, 0);
		assert.equal(apiCalls, 0);
	} finally {
		globalThis.fetch = originalFetch;
	}
});

test("selected account provider fails if its balance capability is unavailable", async () => {
	const serviceLookups = [];
	let credentialCalls = 0;
	const route = await makeBalanceRoute({
		modelSelection: { next: { provider: "deepseek-account", model: "account-model" }, lastUsed: null },
		credentials: { async resolve() { credentialCalls += 1; return { value: "unused" }; } },
		serviceLookups
	});
	const response = await makeRpcRequest(route, VALID_BALANCE_RPC);
	const body = await response.json();
	assert.equal(body.result.value.error, "account-provider-unavailable");
	assert.deepEqual(serviceLookups, ["sessionController", "deepseekAccount", "sessionController"]);
	assert.equal(credentialCalls, 0);
});

test("selected account provider reports account authentication failures without checking API credentials", async () => {
	const serviceLookups = [];
	let credentialCalls = 0;
	const route = await makeBalanceRoute({
		modelSelection: { next: { provider: "deepseek-account", model: "account-model" }, lastUsed: null },
		credentials: { async resolve() { credentialCalls += 1; return { value: "must-not-fallback" }; } },
		account: { async getBalance() { return { status: "unauthenticated", detail: "private auth response" }; } },
		serviceLookups
	});
	const response = await makeRpcRequest(route, VALID_BALANCE_RPC);
	const body = await response.json();
	assert.equal(body.result.value.error, "account-balance-unavailable");
	assert.deepEqual(serviceLookups, ["sessionController", "deepseekAccount", "sessionController"]);
	assert.equal(credentialCalls, 0);
	assert.doesNotMatch(JSON.stringify(body), /private auth response/);
});

test("pending Session selection takes precedence over last-used and ignores both credential availability and payload provider", async () => {
	const calls = { account: 0, credentials: 0 };
	const route = await makeBalanceRoute({
		projectionContract: "v0.2.1-rc.1",
		modelSelection: { next: { provider: "deepseek-account", model: "pending-model" }, lastUsed: { provider: "deepseek-official", model: "used-model" } },
		credentials: { async resolve() { calls.credentials += 1; return { value: "available-key" }; } },
		account: { async getBalance() { calls.account += 1; return { status: "ready", value: [{ currency: "CNY", balance: 9 }], bonusWallets: [] }; } }
	});
	const response = await makeRpcRequest(route, {
		...VALID_BALANCE_RPC,
		payload: { ...VALID_BALANCE_RPC.payload, provider: "deepseek-official" }
	});
	const body = await response.json();
	assert.equal(body.result.value.provider, "deepseek-account");
	assert.deepEqual(calls, { account: 1, credentials: 0 });
});

test("last-used Session provider is used when no selection is pending", async () => {
	let credentialCalls = 0;
	let accountCalls = 0;
	const route = await makeBalanceRoute({
		projectionContract: "v0.2.0-rc.2",
		modelSelection: { next: null, lastUsed: { provider: "deepseek-official", model: "last-model" } },
		credentials: { async resolve() { credentialCalls += 1; return { value: "test-key" }; } },
		account: { async getBalance() { accountCalls += 1; return { status: "ready", value: [], bonusWallets: [] }; } }
	});
	const originalFetch = globalThis.fetch;
	try {
		globalThis.fetch = async () => new Response(JSON.stringify({ balance_infos: [] }));
		const response = await makeRpcRequest(route, VALID_BALANCE_RPC);
		assert.equal((await response.json()).result.value.provider, "deepseek-official");
		assert.equal(credentialCalls, 1);
		assert.equal(accountCalls, 0);
	} finally {
		globalThis.fetch = originalFetch;
	}
});

test("different Sessions with different providers each use their own authoritative projection", async () => {
	const calls = { account: 0, credentials: 0 };
	const accountId = "account-session";
	const officialId = "official-session";
	const route = await makeBalanceRoute({
		modelSelection: (_read, sessionId) => sessionId === accountId
			? { next: { provider: "deepseek-account", model: "account-model" }, lastUsed: null }
			: { next: { provider: "deepseek-official", model: "official-model" }, lastUsed: null },
		account: { async getBalance() { calls.account += 1; return { status: "ready", value: [], bonusWallets: [] }; } },
		credentials: { async resolve() { calls.credentials += 1; return { value: "test-key" }; } }
	});
	const originalFetch = globalThis.fetch;
	try {
		globalThis.fetch = async () => new Response(JSON.stringify({ balance_infos: [] }));
		const accountResponse = await makeRpcRequest(route, { ...VALID_BALANCE_RPC, payload: { sessionId: accountId } });
		const officialResponse = await makeRpcRequest(route, { ...VALID_BALANCE_RPC, payload: { sessionId: officialId } });
		assert.equal((await accountResponse.json()).result.value.provider, "deepseek-account");
		assert.equal((await officialResponse.json()).result.value.provider, "deepseek-official");
		assert.deepEqual(calls, { account: 1, credentials: 1 });
	} finally {
		globalThis.fetch = originalFetch;
	}
});

test("concurrent Session components share one provider-wide balance request", async () => {
	let accountCalls = 0;
	let resolveAccount;
	const route = await makeBalanceRoute({
		modelSelection: { next: { provider: "deepseek-account", model: "account-model" }, lastUsed: null },
		account: { async getBalance() {
			accountCalls += 1;
			return await new Promise((resolve) => { resolveAccount = () => resolve({ status: "ready", value: [{ currency: "CNY", balance: 2 }], bonusWallets: [] }); });
		} }
	});
	const first = makeRpcRequest(route, { ...VALID_BALANCE_RPC, rpcId: "rpc-balance-a", payload: { sessionId: "session-a" } });
	const second = makeRpcRequest(route, { ...VALID_BALANCE_RPC, rpcId: "rpc-balance-b", payload: { sessionId: "session-b" } });
	while (!resolveAccount) await new Promise((resolve) => setImmediate(resolve));
	assert.equal(accountCalls, 1);
	resolveAccount();
	const [firstBody, secondBody] = await Promise.all([first.then((response) => response.json()), second.then((response) => response.json())]);
	assert.equal(firstBody.result.value.provider, "deepseek-account");
	assert.equal(secondBody.result.value.provider, "deepseek-account");
	assert.deepEqual(firstBody.result.value.balances, { CNY: 2, USD: null });
	assert.deepEqual(secondBody.result.value.balances, { CNY: 2, USD: null });
});

test("new Session follows the current global default, including default changes between reads", async () => {
	let currentDefault = { provider: "deepseek-account", model: "account-model" };
	let accountCalls = 0;
	let credentialCalls = 0;
	const route = await makeBalanceRoute({
		projectionContract: "v0.2.1-rc.1",
		asOfSeq: -1,
		defaultSelection: () => currentDefault,
		account: { async getBalance() { accountCalls += 1; return { status: "ready", value: [], bonusWallets: [] }; } },
		credentials: { async resolve() { credentialCalls += 1; return { value: "test-key" }; } }
	});
	const originalFetch = globalThis.fetch;
	try {
		globalThis.fetch = async () => new Response(JSON.stringify({ balance_infos: [] }));
		const accountResponse = await makeRpcRequest(route, VALID_BALANCE_RPC);
		assert.equal((await accountResponse.json()).result.value.provider, "deepseek-account");
		currentDefault = { provider: "deepseek-official", model: "official-model" };
		const officialResponse = await makeRpcRequest(route, {
			...VALID_BALANCE_RPC,
			payload: { ...VALID_BALANCE_RPC.payload, sessionId: "new-session-after-default-change" }
		});
		assert.equal((await officialResponse.json()).result.value.provider, "deepseek-official");
		assert.equal(accountCalls, 1);
		assert.equal(credentialCalls, 1);
	} finally {
		globalThis.fetch = originalFetch;
	}
});

test("a default-model change during credential resolution prevents dispatch for a new Session", async () => {
	const credentialStarted = deferred();
	const credential = deferred();
	let currentDefault = { provider: "deepseek-official", model: "official-model" };
	let apiCalls = 0;
	let accountCalls = 0;
	const route = await makeBalanceRoute({
		defaultSelection: () => currentDefault,
		credentials: { async resolve() { credentialStarted.resolve(); return credential.promise; } },
		account: { async getBalance() { accountCalls += 1; return { status: "ready", value: [], bonusWallets: [] }; } }
	});
	const originalFetch = globalThis.fetch;
	try {
		globalThis.fetch = async () => { apiCalls += 1; throw new Error("stale default selection must not dispatch"); };
		const pending = makeRpcRequest(route, {
			...VALID_BALANCE_RPC,
			payload: { ...VALID_BALANCE_RPC.payload, sessionId: "new-session-default-race" }
		});
		await credentialStarted.promise;
		currentDefault = { provider: "deepseek-account", model: "account-model" };
		route.hostControl.emit("settings/document-updated", "agent-default-model", 1);
		credential.resolve({ value: "stale-default-key" });
		const value = (await (await pending).json()).result.value;
		assert.equal(value.error, "request-cancelled");
		assert.deepEqual(value.balances, { CNY: null, USD: null });
		assert.equal(apiCalls, 0);
		assert.equal(accountCalls, 0, "default changes invalidate the original operation instead of switching providers mid-call");
		assert.doesNotMatch(JSON.stringify(value), /stale-default-key/);
	} finally {
		globalThis.fetch = originalFetch;
	}
});

test("selected account uses only getBalance and fails closed when no account session exists", async () => {
	let credentialCalls = 0;
	let balanceCalls = 0;
	let stateCalls = 0;
	const route = await makeBalanceRoute({
		modelSelection: { next: { provider: "deepseek-account", model: "account-model" }, lastUsed: null },
		credentials: { async resolve() { credentialCalls += 1; return { value: "unused-key" }; } },
		account: {
			async getState() { stateCalls += 1; throw new Error("account provider must call only getBalance"); },
			async getBalance() { balanceCalls += 1; return null; }
		}
	});
	const response = await makeRpcRequest(route, VALID_BALANCE_RPC);
	const body = await response.json();
	assert.equal(body.result.value.error, "no-account-session");
	assert.equal(credentialCalls, 0);
	assert.equal(balanceCalls, 1);
	assert.equal(stateCalls, 0);
});

test("selected official provider fails closed when its key is missing even if account login exists", async () => {
	let balanceCalls = 0;
	const route = await makeBalanceRoute({
		modelSelection: { next: { provider: "deepseek-official", model: "official-model" }, lastUsed: null },
		credentials: { async resolve() { return undefined; } },
		account: { async getBalance() { balanceCalls += 1; return { status: "ready", value: [], bonusWallets: [] }; } }
	});
	const response = await makeRpcRequest(route, VALID_BALANCE_RPC);
	assert.equal((await response.json()).result.value.error, "missing-api-key");
	assert.equal(balanceCalls, 0);
});

test("unsupported, malformed, and unresolved Session selections fail closed without provider access", async () => {
	for (const options of [
		{ modelSelection: { next: { provider: "other-provider", model: "model" }, lastUsed: null }, error: "unsupported-provider" },
		{ modelSelection: { next: { provider: "deepseek-account", model: "" }, lastUsed: null }, error: "model-selection-invalid" },
		{ modelSelection: { next: null, lastUsed: null }, sessionExists: false, error: "session-unavailable" },
		{ modelSelection: { next: null, lastUsed: null }, sessionController: null, error: "session-authority-unavailable" },
		{ modelSelection: { next: null, lastUsed: null }, defaultSelection: () => ({ provider: "deepseek-account" }), error: "model-selection-invalid" }
	]) {
		let credentialCalls = 0;
		let accountCalls = 0;
		const route = await makeBalanceRoute({
			...options,
			credentials: { async resolve() { credentialCalls += 1; return { value: "unused" }; } },
			account: { async getBalance() { accountCalls += 1; return { status: "ready", value: [], bonusWallets: [] }; } }
		});
		const response = await makeRpcRequest(route, VALID_BALANCE_RPC);
		const body = await response.json();
		assert.equal(body.result.value.error, options.error);
		assert.equal(credentialCalls, 0);
		assert.equal(accountCalls, 0);
	}
});

test("migration-required Session projection hints never influence provider resolution or expose cached selection details", async () => {
	const originalFetch = globalThis.fetch;
	const cachedModelSecret = "cached-private-model-7a91";
	try {
		let fetchCalls = 0;
		globalThis.fetch = async () => {
			fetchCalls += 1;
			throw new Error("migration-required projections must not dispatch a balance request");
		};
		for (const scenario of [
			{
				name: "cached official selection",
				values: { modelSelection: { next: { provider: "deepseek-official", model: cachedModelSecret }, lastUsed: null } }
			},
			{
				name: "cached account selection",
				values: { modelSelection: { next: { provider: "deepseek-account", model: cachedModelSecret }, lastUsed: null } }
			},
			{ name: "no cached selection", values: {} }
		]) {
			const calls = { defaults: 0, credentials: 0, account: 0 };
			const logs = [];
			const serviceLookups = [];
			const route = await makeBalanceRoute({
				projectionResponse: { kind: "migration-required", values: scenario.values },
				defaultReads() { calls.defaults += 1; },
				credentials: { async resolve() { calls.credentials += 1; return { value: "must-not-resolve" }; } },
				account: { async getBalance() { calls.account += 1; return { status: "ready", value: [], bonusWallets: [] }; } },
				logs,
				serviceLookups
			});
			const body = await (await makeRpcRequest(route, VALID_BALANCE_RPC)).json();
			const value = body.result.value;
			assert.equal(value.error, "session-projection-migration-required", scenario.name);
			assert.equal(value.provider, null, scenario.name);
			assert.deepEqual(calls, { defaults: 0, credentials: 0, account: 0 }, scenario.name);
			assert.equal(fetchCalls, 0, scenario.name);
			assert.deepEqual(serviceLookups, ["sessionController"], scenario.name);
			assert.deepEqual(logs, ["balance query failed: session-projection-migration-required"], scenario.name);
			assert.doesNotMatch(JSON.stringify(body), /cached-private-model-7a91|must-not-resolve/);
			assert.doesNotMatch(logs.join("\n"), /cached-private-model-7a91|must-not-resolve/);
		}
	} finally {
		globalThis.fetch = originalFetch;
	}
});

test("unknown and malformed Session projection baselines fail closed before provider access", async () => {
	const validValues = { modelSelection: { next: { provider: "deepseek-official", model: "must-not-use" }, lastUsed: null } };
	const cases = [
		{ name: "unknown discriminant", response: { kind: "future", asOfSeq: 1, values: validValues } },
		{ name: "missing legacy watermark", response: { values: validValues } },
		{ name: "missing sequenced watermark", response: { kind: "sequenced", values: validValues } },
		{ name: "negative watermark", response: { kind: "sequenced", asOfSeq: -2, values: validValues } },
		{ name: "negative zero watermark", response: { asOfSeq: -0, values: validValues } },
		{ name: "fractional watermark", response: { kind: "sequenced", asOfSeq: 1.5, values: validValues } },
		{ name: "unsafe watermark", response: { asOfSeq: Number.MAX_SAFE_INTEGER + 1, values: validValues } },
		{ name: "primitive response container", response: "cached projection" },
		{ name: "array response container", response: [] },
		{ name: "missing values container", response: { kind: "sequenced", asOfSeq: 1 } },
		{ name: "null values container", response: { kind: "sequenced", asOfSeq: 1, values: null } },
		{ name: "array values container", response: { asOfSeq: 1, values: [] } }
	];
	const originalFetch = globalThis.fetch;
	try {
		let fetchCalls = 0;
		globalThis.fetch = async () => { fetchCalls += 1; throw new Error("invalid projections must not dispatch a balance request"); };
		for (const scenario of cases) {
			const calls = { defaults: 0, credentials: 0, account: 0 };
			const route = await makeBalanceRoute({
				projectionResponse: scenario.response,
				defaultReads() { calls.defaults += 1; },
				credentials: { async resolve() { calls.credentials += 1; return { value: "must-not-resolve" }; } },
				account: { async getBalance() { calls.account += 1; return { status: "ready", value: [], bonusWallets: [] }; } }
			});
			const body = await (await makeRpcRequest(route, VALID_BALANCE_RPC)).json();
			assert.equal(body.result.value.error, "session-projection-invalid", scenario.name);
			assert.equal(body.result.value.provider, null, scenario.name);
			assert.deepEqual(calls, { defaults: 0, credentials: 0, account: 0 }, scenario.name);
			assert.equal(fetchCalls, 0, scenario.name);
		}
	} finally {
		globalThis.fetch = originalFetch;
	}
});

test("a provider switch during the balance call rejects the late old-provider result", async () => {
	let reads = 0;
	let accountCalls = 0;
	let credentialCalls = 0;
	let releaseAccount;
	const route = await makeBalanceRoute({
		modelSelection: (count) => count === 1
			? { next: { provider: "deepseek-account", model: "account-model" }, lastUsed: null }
			: { next: { provider: "deepseek-official", model: "official-model" }, lastUsed: null },
		onProjectionRead() { reads += 1; },
		account: {
			async getBalance() {
				accountCalls += 1;
				return await new Promise((resolve) => { releaseAccount = () => resolve({ status: "ready", value: [{ currency: "CNY", balance: 99 }], bonusWallets: [] }); });
			}
		},
		credentials: { async resolve() { credentialCalls += 1; return { value: "unused" }; } }
	});
	const pending = makeRpcRequest(route, VALID_BALANCE_RPC);
	while (!releaseAccount) await new Promise((resolve) => setImmediate(resolve));
	releaseAccount();
	const body = await (await pending).json();
	assert.equal(body.result.value.error, "selection-changed");
	assert.deepEqual(body.result.value.balances, { CNY: null, USD: null });
	assert.equal(accountCalls, 1);
	assert.equal(credentialCalls, 0);
	assert.equal(reads, 2);
});

test("disabled balance view exposes only a boolean and the endpoint never reaches providers", async () => {
	let route;
	const projections = [];
	const ctx = {
		sessionProjections: { register: (projection) => projections.push(projection) },
		inject(_dependencies, callback) {
			callback({ connection: { fetch: { register: (value) => { if (value.path.endsWith("/getBalance")) route = value; return () => {}; } } }, get() { throw new Error("no provider lookup allowed"); }, effect(effect) { effect(); } });
		}
	};
	await applyHost(ctx, { enableCost: true, cnyEnabled: true, balance: { enabled: false } });
	const view = projections[0].wire.view(projections[0].init());
	assert.equal(view.balanceEnabled, false);
	assert.equal(projections[0].stateVersion, 10);
	const response = await makeRpcRequest(route, VALID_BALANCE_RPC);
	assert.equal((await response.json()).result.value.enabled, false);
});

test("account-selected failures never resolve credentials and official-selected failures never call account", async () => {
	const accountRoute = await makeBalanceRoute({
		modelSelection: { next: { provider: "deepseek-account", model: "account-model" }, lastUsed: null },
		account: { async getBalance() { throw new Error("account balance failed"); } },
		credentials: { async resolve() { throw new Error("must not resolve while account mode is selected"); } }
	});
	const accountResponse = await makeRpcRequest(accountRoute, VALID_BALANCE_RPC);
	assert.equal((await accountResponse.json()).result.value.error, "account-balance-failed");

	let accountCalls = 0;
	const officialRoute = await makeBalanceRoute({
		modelSelection: { next: { provider: "deepseek-official", model: "official-model" }, lastUsed: null },
		account: { async getBalance() { accountCalls += 1; return { status: "ready", value: [], bonusWallets: [] }; } },
		credentials: { async resolve() { return undefined; } }
	});
	const officialResponse = await makeRpcRequest(officialRoute, VALID_BALANCE_RPC);
	assert.equal((await officialResponse.json()).result.value.error, "missing-api-key");
	assert.equal(accountCalls, 0);
});

test("official Fetch has a bounded deadline even when a mocked fetch ignores AbortSignal", async () => {
	const originalFetch = globalThis.fetch;
	const originalSetTimeout = globalThis.setTimeout;
	let fetchSignal;
	const route = await makeBalanceRoute({
		modelSelection: { next: { provider: "deepseek-official", model: "official-model" }, lastUsed: null },
		credentials: { async resolve() { return { value: "fake-timeout-key" }; } }
	});
	try {
		globalThis.setTimeout = (callback, delay, ...args) => originalSetTimeout(callback, delay === 20_000 ? 0 : delay, ...args);
		globalThis.fetch = async (_url, init) => {
			fetchSignal = init.signal;
			return await new Promise(() => {});
		};
		const response = await makeRpcRequest(route, VALID_BALANCE_RPC);
		const body = await response.json();
		assert.equal(body.result.value.error, "official-balance-timeout");
		assert.equal(fetchSignal.aborted, true);
		assert.deepEqual(body.result.value.balances, { CNY: null, USD: null });
	} finally {
		globalThis.fetch = originalFetch;
		globalThis.setTimeout = originalSetTimeout;
	}
});

test("account timeout stays within the pinned service maximum and never falls back", async () => {
	const originalSetTimeout = globalThis.setTimeout;
	let credentialCalls = 0;
	let accountCalls = 0;
	const route = await makeBalanceRoute({
		modelSelection: { next: { provider: "deepseek-account", model: "account-model" }, lastUsed: null },
		account: { async getBalance() { accountCalls += 1; return await new Promise(() => {}); } },
		credentials: { async resolve() { credentialCalls += 1; return { value: "unused" }; } }
	});
	try {
		globalThis.setTimeout = (callback, delay, ...args) => originalSetTimeout(callback, delay === 125_000 ? 0 : delay, ...args);
		const response = await makeRpcRequest(route, VALID_BALANCE_RPC);
		const body = await response.json();
		assert.equal(body.result.value.error, "account-balance-timeout");
		assert.equal(accountCalls, 1);
		assert.equal(credentialCalls, 0);
	} finally {
		globalThis.setTimeout = originalSetTimeout;
	}
});

test("session daily RPC reads its timezone and session ID from the Connection payload", async () => {
	const sessionId = "session-daily-payload-test";
	const eventTime = Date.now();
	let listed = 0;
	const sessionQuery = {
		async listSessions() {
			listed += 1;
			return [{ header: { id: sessionId } }];
		},
		async readSession(id) {
			assert.equal(id, sessionId);
			return {
				session: { id },
				inheritedEventCount: 0,
				events: [{
					seq: 0,
					type: "assistant/message",
					time: eventTime,
					data: {
						usage: { inputTokens: 1_000_000, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 },
						message: { source: { model: "deepseek-flash" } }
					}
				}]
			};
		}
	};
	const route = await makeSessionDailyRoute(sessionQuery);
	const response = await makeRpcRequest(route, {
		type: "client-request",
		rpcId: "rpc-session-daily-1",
		method: "usage-scope/getSessionDailyCost",
		payload: { force: true, timeZone: "Europe/Paris", sessionId }
	}, "getSessionDailyCost");
	const body = await response.json();
	assert.equal(body.result.value.timeZone, "Europe/Paris");
	assert.equal(body.result.value.status, "ready");
	assert.equal(body.result.value.sessionCount, 1);
	assert.equal(body.result.value.currentSession.status, "ready");
	assert.ok(body.result.value.currentSession.totals.CNY > 0);
	assert.deepEqual(body.result.value.currentSession.totals, body.result.value.totals);
	assert.equal(listed, 1);
});

test("malformed balance RPC envelopes keep the existing 400 responses", async () => {
	let credentialCalls = 0;
	const route = await makeBalanceRoute({ credentials: { resolve: async () => { credentialCalls += 1; return undefined; } } });
	const malformed = await makeRpcRequest(route, "{not-json");
	assert.equal(malformed.status, 400);
	assert.equal(await malformed.text(), "body is not JSON");
	const invalid = await makeRpcRequest(route, { ...VALID_BALANCE_RPC, type: "client-event" });
	assert.equal(invalid.status, 400);
	assert.equal(await invalid.text(), "invalid balance RPC request");
	assert.equal(credentialCalls, 0);
});

test("official balance redirect is rejected before any unexpected destination is contacted", async () => {
	const fakeCredential = "redirect-test-api-key";
	const redirectTarget = "https://attacker.invalid/collect";
	const destinations = [];
	const route = await makeBalanceRoute({
		credentials: { async resolve() { return { value: fakeCredential }; } }
	});
	const originalFetch = globalThis.fetch;
	try {
		globalThis.fetch = async (url, init) => {
			destinations.push(String(url));
			assert.equal(String(url), "https://api.deepseek.com/user/balance");
			assert.equal(init.redirect, "error");
			assert.equal(init.headers.Authorization, `Bearer ${fakeCredential}`);
			// Model Fetch's redirect:error behavior; the redirect target is never requested.
			const redirectResponse = new Response(null, { status: 302, headers: { location: redirectTarget } });
			if (init.redirect === "error" && redirectResponse.status >= 300 && redirectResponse.status < 400) {
				throw new TypeError(`redirect rejected for ${redirectResponse.headers.get("location")}`);
			}
			throw new Error("redirect was not rejected");
		};
		const response = await makeRpcRequest(route, VALID_BALANCE_RPC);
		const body = await response.json();
		assert.equal(body.result.value.error, "fetch-failed");
		assert.deepEqual(destinations, ["https://api.deepseek.com/user/balance"]);
		assert.doesNotMatch(JSON.stringify(body), /redirect-test-api-key|attacker\.invalid/);
	} finally {
		globalThis.fetch = originalFetch;
	}
});

test("balance provider failures return stable sanitized codes without provider details", async () => {
	const fakeCredential = "test-only-balance-key-failure";
	const providerDetail = "test provider internal detail";
	const originalFetch = globalThis.fetch;
	const logs = [];
	const route = await makeBalanceRoute({
		credentials: { resolve: async () => ({ value: fakeCredential }) },
		account: { async getBalance() { throw new Error("must not fall back after HTTP error"); } },
		logs
	});
	try {
		globalThis.fetch = async (_url, init) => {
			assert.equal(init.redirect, "error");
			return new Response(providerDetail, { status: 503 });
		};
		const httpResponse = await makeRpcRequest(route, VALID_BALANCE_RPC);
		const httpBody = await httpResponse.json();
		assert.equal(httpBody.result.value.error, "http-503");
		assert.deepEqual(httpBody.result.value.balances, { CNY: null, USD: null });
		assert.doesNotMatch(JSON.stringify(httpBody), /test-only-balance-key|test provider internal detail/);

		globalThis.fetch = async (_url, init) => {
			assert.equal(init.redirect, "error");
			return new Response("unauthorized private detail", { status: 401 });
		};
		const unauthorizedResponse = await makeRpcRequest(route, VALID_BALANCE_RPC);
		const unauthorizedBody = await unauthorizedResponse.json();
		assert.equal(unauthorizedBody.result.value.error, "http-401");
		assert.doesNotMatch(JSON.stringify(unauthorizedBody), /test-only-balance-key|unauthorized private detail/);

		globalThis.fetch = async (_url, init) => {
			assert.equal(init.redirect, "error");
			throw new Error(providerDetail);
		};
		const networkResponse = await makeRpcRequest(route, VALID_BALANCE_RPC);
		const networkBody = await networkResponse.json();
		assert.equal(networkBody.result.value.error, "fetch-failed");
		assert.doesNotMatch(JSON.stringify(networkBody), /test-only-balance-key|test provider internal detail/);
		assert.ok(logs.every((message) => !message.includes(fakeCredential) && !message.includes(providerDetail)));
	} finally {
		globalThis.fetch = originalFetch;
	}
});

test("account-provider failures expose only the existing sanitized error code", async () => {
	const providerSecret = "test-provider-private-auth-detail";
	const logs = [];
	let credentialCalls = 0;
	const route = await makeBalanceRoute({
		modelSelection: { next: { provider: "deepseek-account", model: "account-model" }, lastUsed: null },
		credentials: { async resolve() { credentialCalls += 1; return { value: "must-not-fallback" }; } },
		account: {
			async getBalance() {
				const error = new Error(providerSecret);
				error.name = providerSecret;
				throw error;
			}
		},
		logs
	});
	const response = await makeRpcRequest(route, VALID_BALANCE_RPC);
	const body = await response.json();
	assert.deepEqual(body.result.value, {
		enabled: true,
		provider: "deepseek-account",
		balances: { CNY: null, USD: null },
		error: "account-balance-failed"
	});
	assert.equal(credentialCalls, 0);
	assert.doesNotMatch(JSON.stringify(body), /test-provider-private-auth-detail/);
	assert.ok(logs.every((message) => !message.includes(providerSecret)));
});

test("invalid balance values are rejected without changing valid currency values", async () => {
	const originalFetch = globalThis.fetch;
	const route = await makeBalanceRoute({ credentials: { resolve: async () => ({ value: "test-only-key" }) } });
	try {
		globalThis.fetch = async () => new Response(JSON.stringify({
			balance_infos: [
				{ currency: "CNY", total_balance: "33.20abc" },
				{ currency: "USD", total_balance: "-5" }
			]
		}), { headers: { "content-type": "application/json" } });
		const response = await makeRpcRequest(route, VALID_BALANCE_RPC);
		const body = await response.json();
		assert.deepEqual(body.result.value.balances, { CNY: null, USD: null });
		assert.equal(body.result.value.error, null);

		globalThis.fetch = async () => new Response(JSON.stringify({
			balance_infos: [{ currency: "USD", total_balance: "0x10" }]
		}), { headers: { "content-type": "application/json" } });
		const hexResponse = await makeRpcRequest(route, VALID_BALANCE_RPC);
		const hexBody = await hexResponse.json();
		assert.deepEqual(hexBody.result.value.balances, { CNY: null, USD: null });
	} finally {
		globalThis.fetch = originalFetch;
	}
});

test("F2/F3 descendant validity excludes the root and remains independent of partial membership", async (t) => {
	const eventTime = Date.now();
	const states = ["priced", "unpriced", "malformed"];
	const usageFor = (state) => ({ inputTokens: state === "malformed" ? -1 : 1_000_000, outputTokens: 100_000 });
	const snapshotFor = (id, state) => treeSnapshot(id, 0, [treeMessage(0, eventTime, usageFor(state), state === "unpriced" ? "unpriced-test-model" : "deepseek-flash")]);
	for (const rootState of states) {
		for (const childState of states) {
			for (const complete of [true, false]) {
				await t.test(`${rootState} root / ${childState} child / ${complete ? "complete" : "partial"}`, async () => {
					const root = snapshotFor("root-f23", rootState);
					const child = snapshotFor("child-f23", childState);
					const rows = [{ kind: "child", id: "child-f23", parentId: "root-f23", depth: 1, mode: "one-shot", activity: "inactive", hasChildren: false }];
					if (!complete) rows.push({ kind: "child", id: "external-f23", parentId: "root-f23", depth: 1, mode: "external", activity: "inactive", hasChildren: false });
					const route = await makeUsageScopesRoute(makeTreeSessionQuery([root, child]), makeTreeSubagents(rows));
					const { tree, session } = await readUsageScopes(route, "root-f23");
					const childPricingKnown = childState === "priced";
					const childUsageKnown = childState !== "malformed";
					assert.equal(tree.complete, complete);
					assert.equal(tree.hasDescendants, true);
					assert.equal(tree.subagentsAggregate.pricingKnown, childPricingKnown);
					assert.equal(tree.subagentsAggregate.usageKnown, childUsageKnown);
					assert.equal(tree.subagentsAggregate.status, childState !== "priced" ? "unknown" : complete ? "ready" : "partial");
					assert.equal(tree.observedPricingKnown, rootState === "priced" && childPricingKnown);
					assert.equal(tree.observedUsageKnown, rootState !== "malformed" && childUsageKnown);
					assert.equal(tree.pricingKnown, complete && tree.observedPricingKnown);
					assert.equal(tree.usageKnown, complete && tree.observedUsageKnown);
					assert.equal(tree.status, !complete ? "partial" : tree.observedPricingKnown && tree.observedUsageKnown ? "ready" : "unknown");
					const childMoney = childPricingKnown ? treeCost(usageFor(childState), eventTime) : { CNY: 0, USD: 0 };
					for (const currency of ["CNY", "USD"]) {
						assert.equal(tree.subagentsAggregate.cumulative[currency], childMoney[currency]);
						assert.equal(tree.subagentsAggregate.today[currency], childMoney[currency]);
						assert.equal(tree.cumulative[currency], session.cumulative[currency] + childMoney[currency]);
					}
				});
			}
		}
	}
});

test("F2/F3 empty membership remains distinct from unknown membership with an unpriced root", async () => {
	const root = treeSnapshot("root-f23-empty", 0, [treeMessage(0, Date.now(), { inputTokens: 100 }, "unpriced-test-model")]);
	for (const rows of [[], [{ kind: "diagnostic", id: "unknown-child", parentId: root.session.id, depth: 1, reason: "corrupt" }]]) {
		const route = await makeUsageScopesRoute(makeTreeSessionQuery([root]), makeTreeSubagents(rows));
		const { tree } = await readUsageScopes(route, root.session.id);
		assert.equal(tree.hasDescendants, rows.length === 0 ? false : null);
		assert.equal(tree.complete, rows.length === 0);
		assert.equal(tree.subagentsAggregate.status, rows.length === 0 ? "ready" : "unknown");
		assert.equal(tree.subagentsAggregate.pricingKnown, true);
		assert.equal(tree.subagentsAggregate.usageKnown, true);
		assert.equal(tree.observedPricingKnown, false);
	}
});

test("F2/F3 a known child subtotal does not hide an unpriced nested descendant", async () => {
	const eventTime = Date.now();
	const root = treeSnapshot("root-f23-nested", 0, []);
	const child = treeSnapshot("child-f23-nested", 0, [treeMessage(0, eventTime, { inputTokens: 1_000_000, outputTokens: 100_000 })]);
	const nested = treeSnapshot("nested-f23", 0, [treeMessage(0, eventTime, { inputTokens: 500, outputTokens: 50 }, "unpriced-test-model")]);
	const rows = [
		{ kind: "child", id: child.session.id, parentId: root.session.id, depth: 1, mode: "one-shot", activity: "inactive", hasChildren: true },
		{ kind: "child", id: nested.session.id, parentId: child.session.id, depth: 2, mode: "one-shot", activity: "inactive", hasChildren: false },
		{ kind: "child", id: "external-f23-nested", parentId: root.session.id, depth: 1, mode: "external", activity: "inactive", hasChildren: false }
	];
	const route = await makeUsageScopesRoute(makeTreeSessionQuery([root, child, nested]), makeTreeSubagents(rows));
	const { tree } = await readUsageScopes(route, root.session.id);
	assert.equal(tree.complete, false);
	assert.equal(tree.status, "partial");
	assert.equal(tree.subagentsAggregate.status, "unknown");
	assert.equal(tree.subagentsAggregate.pricingKnown, false);
	assert.equal(tree.subagentsAggregate.usageKnown, true);
	assert.equal(tree.observedPricingKnown, false);
	assert.equal(tree.observedUsageKnown, true);
	assert.equal(tree.subagentsAggregate.tokens.uncachedInput, 1_000_500);
	assert.deepEqual(tree.subagentsAggregate.cumulative, treeCost({ inputTokens: 1_000_000, outputTokens: 100_000 }, eventTime));
});

function makeUsageDeadlineClock() {
	let now = 0;
	let nextId = 0;
	const timers = new Map();
	return {
		setTimeout(callback, delay) {
			// The short pauses before a re-read run by themselves. They do not
			// advance this clock, which measures only request deadlines.
			if (delay <= 1_200) { this.pauses.push(delay); return setTimeout(callback, 0); }
			const id = ++nextId;
			timers.set(id, { callback, at: now + delay });
			return id;
		},
		clearTimeout(id) { if (!timers.delete(id)) clearTimeout(id); },
		advance(milliseconds) {
			const target = now + milliseconds;
			while (true) {
				const due = [...timers].filter(([, timer]) => timer.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
				if (!due) break;
				timers.delete(due[0]);
				now = due[1].at;
				due[1].callback();
			}
			now = target;
		},
		pauses: [],
		get pending() { return timers.size; }
	};
}

const flushUsageWork = () => new Promise((resolve) => setImmediate(resolve));

async function makeBoundedUsageHarness(sessionQuery, subagents = makeTreeSubagents([]), services = {}) {
	const clock = makeUsageDeadlineClock();
	const routes = new Map();
	const disposers = [];
	const connectionCtx = {
		connection: { fetch: { register(route) { routes.set(route.path, route); return () => {}; } } },
		get(name) {
			if (name === "sessionQuery") return sessionQuery;
			if (name === "subagents") return subagents;
			return services[name];
		},
		effect(effect) {
			const dispose = effect();
			if (typeof dispose === "function") disposers.push(dispose);
		}
	};
	await loadHostApplyFromSource({ setTimeout: (callback, delay) => clock.setTimeout(callback, delay), clearTimeout: (id) => clock.clearTimeout(id) })({
		sessionProjections: { register() {} },
		inject(_dependencies, callback) { callback(connectionCtx); }
	}, {
		enableCost: true,
		cnyEnabled: true,
		usdEnabled: true,
		peakHours: DOCUMENTED_PEAK_HOURS,
		balance: { enabled: false }
	});
	let requestNumber = 0;
	return {
		clock,
		dispose() { for (const dispose of disposers.splice(0)) dispose(); },
		async read(mode, { force = false, signal, sessionId = "bounded-root" } = {}) {
			const endpoint = mode === "daily" ? "getSessionDailyCost" : "getUsageScopes";
			const scopes = Array.isArray(mode) ? mode : mode === "fast" ? ["session", "tree"] : ["session", "tree", "local"].includes(mode) ? [mode] : undefined;
			const response = await makeRpcRequest(routes.get(`/api/usage-scope/${endpoint}`), {
				type: "client-request",
				rpcId: `bounded-usage-${++requestNumber}`,
				method: `usage-scope/${endpoint}`,
				payload: { force, timeZone: "Europe/Paris", sessionId, ...(scopes ? { scopes } : {}) }
			}, endpoint, signal);
			assert.equal(response.status, 200);
			const body = await response.json();
			assert.equal(body.result.ok, true);
			return body.result.value;
		}
	};
}

function assertUsageReady(value, mode) {
	if (mode === "daily") assert.equal(value.status, "ready");
	else if (["session", "tree", "local"].includes(mode)) {
		assert.equal(value[mode].status, "ready");
		for (const other of ["session", "tree", "local"]) if (other !== mode) assert.equal(value[other], null);
	} else {
		assert.equal(value.session.status, "ready");
		assert.equal(value.tree.status, "ready");
		if (mode === "full") assert.equal(value.local.status, "ready");
	}
}

function assertUsageUnavailable(value, mode) {
	if (mode === "daily") assert.equal(value.status, "unavailable");
	else if (["session", "tree", "local"].includes(mode)) {
		assert.equal(value[mode].status, "unavailable");
		for (const other of ["session", "tree", "local"]) if (other !== mode) assert.equal(value[other], null);
	} else {
		assert.equal(value.session.status, "unavailable");
		assert.equal(value.tree.status, "unavailable");
		if (mode === "fast") assert.equal(value.local, null);
		else assert.equal(value.local.status, "unavailable");
	}
}

function boundedUsageSnapshot(id, inputTokens = 100) {
	return treeSnapshot(id, 0, [treeMessage(0, Date.now(), { inputTokens, outputTokens: 10 })]);
}

test("usage deadline bounds every dependency and fences late results on split and legacy routes", async (t) => {
	const scenarios = [
		["session", "root"], ["tree", "root"], ["tree", "discovery"], ["tree", "child"],
		["fast", "root"], ["full", "root"],
		["fast", "discovery"], ["full", "discovery"],
		["fast", "child"], ["full", "child"],
		["local", "list"], ["full", "list"], ["daily", "list"],
		["local", "read"], ["full", "read"], ["daily", "read"],
		["local", "observation"], ["full", "observation"], ["daily", "observation"]
	];
	for (const [index, [mode, dependency]] of scenarios.entries()) {
		await t.test(`${mode}: never-settling ${dependency}`, async () => {
			const snapshots = [boundedUsageSnapshot("bounded-root"), boundedUsageSnapshot("bounded-child"), boundedUsageSnapshot("bounded-outside")];
			const byId = new Map(snapshots.map((snapshot) => [snapshot.session.id, snapshot]));
			const pending = deferred();
			const signals = [];
			const disposals = new Map();
			let blocked = true;
			let blockedCalls = 0;
			let calls = 0;
			const blockedRead = () => { blockedCalls += 1; return pending.promise; };
			const lease = (id, suffix) => ({
				header: { id }, inheritedEventCount: 0, events: byId.get(id).events,
				[Symbol.dispose]() { disposals.set(`${id}-${suffix}`, (disposals.get(`${id}-${suffix}`) ?? 0) + 1); }
			});
			const query = {
				listSessions(signal) {
					calls += 1;
					assert.ok(signal instanceof AbortSignal);
					signals.push(signal);
					return blocked && dependency === "list" ? blockedRead() : snapshots.map((snapshot) => ({ header: snapshot.session }));
				},
				readSession(...args) {
					calls += 1;
					assert.equal(args.length, 1, "readSession has no supported signal parameter");
					const [id] = args;
					const block = dependency === "root" && id === "bounded-root"
						|| dependency === "child" && id === "bounded-child"
						|| dependency === "read" && id === "bounded-outside";
					return blocked && block ? blockedRead() : byId.get(id);
				}
			};
			if (dependency === "observation") query.observeSession = (id, options) => {
				calls += 1;
				assert.equal(options.projectionMode, "none");
				assert.ok(options.signal instanceof AbortSignal);
				signals.push(options.signal);
				return blocked && id === "bounded-outside" ? blockedRead() : lease(id, blocked ? "early" : "healthy");
			};
			const subagents = {
				listDescendants(id, signal) {
					calls += 1;
					assert.equal(id, "bounded-root");
					assert.ok(signal instanceof AbortSignal);
					signals.push(signal);
					if (blocked && dependency === "discovery") return blockedRead();
					return dependency === "child" ? [{ kind: "child", id: "bounded-child", mode: "one-shot" }] : [];
				}
			};
			const harness = await makeBoundedUsageHarness(query, subagents);
			let settled = false;
			const first = harness.read(mode).then((value) => { settled = true; return value; });
			await flushUsageWork();
			assert.equal(blockedCalls, 1);
			assert.equal(harness.clock.pending, 1);
			harness.clock.advance(54_999);
			await flushUsageWork();
			assert.equal(settled, false);
			harness.clock.advance(1);
			await flushUsageWork();
			assert.equal(settled, true, "Host deadline settles before the client's 60-second deadline");
			assertUsageUnavailable(await first, mode);
			assert.equal(harness.clock.pending, 0);
			assert.ok(signals.every((signal) => signal.aborted));
			for (const count of disposals.values()) assert.equal(count, 1);

			blocked = false;
			const healthy = await harness.read(mode);
			assertUsageReady(healthy, mode);
			const callsAfterRecovery = calls;
			if (dependency === "observation" && mode !== "full") pending.resolve(lease("bounded-outside", "late"));
			else if (dependency === "observation") pending.reject(new Error("late observation failure"));
			else if (index % 2 === 0) pending.reject(new Error("private delayed dependency failure"));
			else if (dependency === "root" || dependency === "child" || dependency === "read") {
				pending.resolve(boundedUsageSnapshot(dependency === "root" ? "bounded-root" : dependency === "child" ? "bounded-child" : "bounded-outside", 900_000));
			} else pending.resolve([]);
			await flushUsageWork();
			assert.deepEqual(await harness.read(mode), healthy, "late work cannot overwrite the healthy cache");
			assert.equal(calls, callsAfterRecovery, "late work cannot resume additional reads or replace current cache ownership");
			if (dependency === "observation" && mode !== "full") assert.equal(disposals.get("bounded-outside-late"), 1);
			for (const count of disposals.values()) assert.equal(count, 1);
			harness.dispose();
		});
	}
});

test("usage cancellation releases the last waiter and permits a fresh retry without settling old I/O", async (t) => {
	for (const mode of ["fast", "local", "full", "daily"]) {
		for (const force of [false, true]) await t.test(`${mode}, force=${force}`, async () => {
			const root = boundedUsageSnapshot("bounded-root");
			const old = deferred();
			let calls = 0;
			const blockedRead = () => ++calls === 1 ? old.promise : mode === "local" || mode === "daily" ? [{ header: root.session }] : root;
			const query = {
				listSessions: mode === "local" || mode === "daily" ? blockedRead : () => [{ header: root.session }],
				readSession: mode === "fast" || mode === "full" ? blockedRead : () => root
			};
			const harness = await makeBoundedUsageHarness(query);
			const controller = new AbortController();
			const first = harness.read(mode, { signal: controller.signal });
			await flushUsageWork();
			assert.equal(calls, 1);
			controller.abort();
			assertUsageUnavailable(await first, mode);
			assert.equal(harness.clock.pending, 0);
			const recovered = await harness.read(mode, { force });
			assertUsageReady(recovered, mode);
			assert.equal(calls, 2);
			old.reject(new Error("late rejected noncooperative read"));
			await flushUsageWork();
			assert.deepEqual(await harness.read(mode), recovered);
			assert.equal(calls, 2);
			harness.dispose();
		});
	}
});

test("usage joiners share one flight, one abort leaves the other owner alive, and force supersedes it", async (t) => {
	for (const mode of ["fast", "local", "full", "daily"]) await t.test(mode, async () => {
		const root = boundedUsageSnapshot("bounded-root");
		const old = deferred();
		let calls = 0;
		const blockedRead = () => ++calls === 1 ? old.promise : mode === "local" || mode === "daily" ? [{ header: root.session }] : root;
		const query = {
			listSessions: mode === "local" || mode === "daily" ? blockedRead : () => [{ header: root.session }],
			readSession: mode === "fast" || mode === "full" ? blockedRead : () => root
		};
		const harness = await makeBoundedUsageHarness(query);
		const controller = new AbortController();
		const first = harness.read(mode, { signal: controller.signal });
		let secondSettled = false;
		const second = harness.read(mode).then((value) => { secondSettled = true; return value; });
		await flushUsageWork();
		assert.equal(calls, 1);
		controller.abort();
		assertUsageUnavailable(await first, mode);
		assert.equal(secondSettled, false);
		assert.equal(harness.clock.pending, 1, "another waiter still owns the original work");
		const fresh = await harness.read(mode, { force: true });
		assertUsageReady(fresh, mode);
		assertUsageUnavailable(await second, mode);
		assert.equal(calls, 2);
		old.resolve(mode === "local" || mode === "daily" ? [{ header: root.session }] : boundedUsageSnapshot("bounded-root", 900_000));
		await flushUsageWork();
		assert.deepEqual(await harness.read(mode), fresh);
		assert.equal(calls, 2);
		assert.equal(harness.clock.pending, 0);
		harness.dispose();
	});
});

test("forced fast and local usage flights complete independently and retain their caches", async () => {
	const root = boundedUsageSnapshot("bounded-root");
	const rootRead = deferred();
	const listing = deferred();
	let rootCalls = 0;
	let listCalls = 0;
	const query = {
		readSession() { rootCalls += 1; return rootRead.promise; },
		listSessions() { listCalls += 1; return listing.promise; }
	};
	const harness = await makeBoundedUsageHarness(query);
	const fast = harness.read("fast", { force: true });
	const local = harness.read("local", { force: true });
	await flushUsageWork();
	assert.equal(rootCalls, 1);
	assert.equal(listCalls, 1);
	assert.equal(harness.clock.pending, 2);
	rootRead.resolve(root);
	listing.resolve([]);
	const [fastValue, localValue] = await Promise.all([fast, local]);
	assertUsageReady(fastValue, "fast");
	assertUsageReady(localValue, "local");
	assert.deepEqual(await harness.read("fast"), fastValue);
	assert.deepEqual(await harness.read("local"), localValue);
	assert.equal(rootCalls, 1);
	assert.equal(listCalls, 1);
	assert.equal(harness.clock.pending, 0);
	harness.dispose();
});

test("usage flights retain per-key ownership while another root completes", async () => {
	const pending = deferred();
	const reads = new Map();
	const query = {
		listSessions() { return []; },
		readSession(id) {
			reads.set(id, (reads.get(id) ?? 0) + 1);
			return id === "bounded-root" ? pending.promise : boundedUsageSnapshot(id);
		}
	};
	const harness = await makeBoundedUsageHarness(query);
	const first = harness.read("fast");
	await flushUsageWork();
	assertUsageReady(await harness.read("fast", { sessionId: "another-root" }), "fast");
	const joined = harness.read("fast");
	await flushUsageWork();
	assert.equal(reads.get("bounded-root"), 1);
	pending.resolve(boundedUsageSnapshot("bounded-root"));
	assertUsageReady(await first, "fast");
	assertUsageReady(await joined, "fast");
	assert.equal(harness.clock.pending, 0);
	harness.dispose();
});

test("usage force invalidates related retained full and daily caches without cross-part revision loops", async () => {
	let inputTokens = 100;
	const query = {
		listSessions() { return [{ header: { id: "bounded-root" } }]; },
		readSession(id) { return boundedUsageSnapshot(id, inputTokens); }
	};
	const harness = await makeBoundedUsageHarness(query);
	await harness.read("full");
	await harness.read("daily");
	inputTokens = 200;
	await harness.read("fast", { force: true });
	assert.equal((await harness.read("full")).session.tokens.uncachedInput, 200);
	const daily200 = await harness.read("daily");
	assert.equal(daily200.currentSession.status, "ready");
	inputTokens = 300;
	await harness.read("local", { force: true });
	assert.equal((await harness.read("full")).local.tokens.uncachedInput, 300);
	assert.ok((await harness.read("daily")).totals.CNY > daily200.totals.CNY);
	inputTokens = 400;
	await harness.read("daily", { force: true });
	assert.equal((await harness.read("local")).local.tokens.uncachedInput, 400);
	assert.equal((await harness.read("full")).session.tokens.uncachedInput, 400);
	inputTokens = 500;
	await harness.read("full", { force: true });
	assert.equal((await harness.read("fast")).session.tokens.uncachedInput, 500);
	assert.equal((await harness.read("local")).local.tokens.uncachedInput, 500);
	harness.dispose();
});

test("observation batch ownership releases every lease once on malformed data or thrown processing", async (t) => {
	for (const failure of ["malformed", "event-getter", "aggregation", "dispose"]) await t.test(failure, async () => {
		const ids = ["bounded-root", "second", "third"];
		const disposals = new Map();
		const query = {
			listSessions() { return ids.map((id) => ({ header: { id } })); },
			readSession(id) { return boundedUsageSnapshot(id); },
			observeSession(id) {
				const observation = {
					header: { id }, inheritedEventCount: 0, events: boundedUsageSnapshot(id).events,
					[Symbol.dispose]() {
						disposals.set(id, (disposals.get(id) ?? 0) + 1);
						if (id === "bounded-root" && failure === "dispose") throw new Error("lease release failed");
					}
				};
				if (id === "bounded-root") {
					if (failure === "malformed") observation.events = null;
					if (failure === "event-getter") Object.defineProperty(observation, "events", { get() { throw new Error("invalid lease getter"); } });
					if (failure === "aggregation") observation.events = new Proxy(observation.events, {
						get(target, key) { if (key === Symbol.iterator) throw new Error("invalid event iterator"); return Reflect.get(target, key); }
					});
				}
				return observation;
			}
		};
		const harness = await makeBoundedUsageHarness(query);
		assertUsageUnavailable(await harness.read("local"), "local");
		assert.deepEqual([...disposals].sort(), ids.map((id) => [id, 1]).sort());
		harness.dispose();
	});
});

test("usage teardown cancels observation waits and disposes a late lease exactly once", async () => {
	const pending = deferred();
	let signal;
	let disposals = 0;
	const query = {
		listSessions() { return [{ header: { id: "bounded-root" } }]; },
		readSession(id) { return boundedUsageSnapshot(id); },
		observeSession(_id, options) { signal = options.signal; return pending.promise; }
	};
	const harness = await makeBoundedUsageHarness(query);
	const request = harness.read("local");
	await flushUsageWork();
	assert.equal(signal.aborted, false);
	harness.dispose();
	assertUsageUnavailable(await request, "local");
	assert.equal(signal.aborted, true);
	assert.equal(harness.clock.pending, 0);
	pending.resolve({ [Symbol.dispose]() { disposals += 1; } });
	await flushUsageWork();
	assert.equal(disposals, 1);
	harness.dispose();
	assert.equal(disposals, 1);
});

function perfOwnedObservation(snapshot, leases) {
	const owner = { id: snapshot.session.id, released: false, disposeCalls: 0 };
	leases.push(owner);
	return {
		header: snapshot.session,
		inheritedEventCount: snapshot.inheritedEventCount,
		events: new Proxy(snapshot.events, {
			get(target, key, receiver) {
				assert.equal(owner.released, false, "borrowed events are used only while their observation is owned");
				return Reflect.get(target, key, receiver);
			}
		}),
		[Symbol.dispose]() { owner.disposeCalls += 1; owner.released = true; }
	};
}

function assertPerfLeasesReleased(leases) {
	for (const lease of leases) {
		assert.equal(lease.disposeCalls, 1, `${lease.id}: exactly one release`);
		assert.equal(lease.released, true);
	}
}

test("PERF01 every scope selection reads through observation-none and returns only requested scopes", async (t) => {
	const selections = [["session"], ["tree"], ["local"], ["session", "tree"], ["session", "local"], ["tree", "local"], ["session", "tree", "local"]];
	for (const scopes of selections) await t.test(scopes.join(","), async () => {
		const leases = [];
		const reads = [];
		let lists = 0;
		let discoveries = 0;
		const ids = ["bounded-root", "bounded-child", "bounded-outside"];
		const query = {
			listSessions() { lists += 1; return ids.map((id) => ({ header: { id } })); },
			observeSession(id, options) {
				reads.push(id);
				assert.equal(options.projectionMode, "none");
				assert.ok(options.signal instanceof AbortSignal);
				return perfOwnedObservation(boundedUsageSnapshot(id), leases);
			}
		};
		const harness = await makeBoundedUsageHarness(query, {
			listDescendants() {
				discoveries += 1;
				assertPerfLeasesReleased(leases);
				return [{ kind: "child", id: "bounded-child", mode: "one-shot" }];
			}
		});
		const result = await harness.read(scopes);
		for (const part of ["session", "tree", "local"]) {
			if (scopes.includes(part)) assert.equal(result[part].status, "ready");
			else assert.equal(result[part], null);
		}
		assert.equal(discoveries, scopes.includes("tree") ? 1 : 0);
		assert.equal(lists, scopes.includes("local") ? 1 : 0);
		assert.deepEqual(reads, scopes.includes("local") ? ids : scopes.includes("tree") ? ids.slice(0, 2) : ids.slice(0, 1));
		assertPerfLeasesReleased(leases);
		const readCount = reads.length;
		assert.deepEqual(await harness.read([...scopes].reverse()), result, "selection order shares its canonical cache");
		assert.equal(reads.length, readCount);
		harness.dispose();
		assert.equal(harness.clock.pending, 0);
	});
});

test("PERF01 Session publishes and refreshes while Tree root, discovery or child I/O ignores cancellation", async (t) => {
	for (const site of ["root", "discovery", "child"]) await t.test(site, async () => {
		const pending = deferred();
		const leases = [];
		let issued = false;
		let discoveryCalls = 0;
		let blockedSignal;
		let treeSettled = false;
		const rows = [{ kind: "child", id: "bounded-child", mode: "continuable" }];
		const query = {
			observeSession(id, options) {
				if (!issued && ((site === "root" && id === "bounded-root") || (site === "child" && id === "bounded-child"))) {
					issued = true; blockedSignal = options.signal; return pending.promise;
				}
				return perfOwnedObservation(boundedUsageSnapshot(id), leases);
			}
		};
		const harness = await makeBoundedUsageHarness(query, {
			listDescendants(_id, signal) {
				discoveryCalls += 1;
				if (!issued && site === "discovery") { issued = true; blockedSignal = signal; return pending.promise; }
				return rows;
			}
		});
		const controller = new AbortController();
		const tree = harness.read("tree", { signal: controller.signal }).then((value) => { treeSettled = true; return value; });
		await flushUsageWork();
		assert.equal(issued, true);
		const discoveryBeforeSession = discoveryCalls;
		assertUsageReady(await harness.read("session"), "session");
		const session = await harness.read("session", { force: true });
		assertUsageReady(session, "session");
		assert.equal(treeSettled, false, "neither Session publication waits for Tree");
		assert.equal(blockedSignal.aborted, false, "Session force cannot cancel the independent Tree flight");
		assert.equal(discoveryCalls, discoveryBeforeSession, "Session never asks for membership");
		controller.abort();
		assertUsageUnavailable(await tree, "tree");
		assert.equal(blockedSignal.aborted, true);
		const healthy = await harness.read("tree", { force: true });
		assertUsageReady(healthy, "tree");
		assert.deepEqual(await harness.read("session"), session, "Tree force leaves Session cache untouched");
		if (site === "discovery") pending.resolve(rows);
		else pending.resolve(perfOwnedObservation(boundedUsageSnapshot(site === "root" ? "bounded-root" : "bounded-child", 900_000), leases));
		await flushUsageWork();
		assert.deepEqual(await harness.read("tree"), healthy, "late Tree work cannot overwrite its healthy successor");
		assertPerfLeasesReleased(leases);
		harness.dispose();
	});
});

test("PERF01 observation ownership survives cancel, force, deadline and teardown at root and child", async (t) => {
	for (const [mode, id] of [["session", "bounded-root"], ["tree", "bounded-root"], ["tree", "bounded-child"]]) {
		for (const action of ["cancel", "force", "deadline", "teardown"]) {
			for (const late of ["lease", "reject"]) await t.test(`${mode}/${id}/${action}/${late}`, async () => {
				const pending = deferred();
				const leases = [];
				let issued = false;
				let observedSignal;
				let calls = 0;
				const query = {
					observeSession(readId, options) {
						calls += 1;
						if (!issued && readId === id) { issued = true; observedSignal = options.signal; return pending.promise; }
						return perfOwnedObservation(boundedUsageSnapshot(readId), leases);
					}
				};
				const harness = await makeBoundedUsageHarness(query, makeTreeSubagents([{ kind: "child", id: "bounded-child", mode: "one-shot" }]));
				const controller = new AbortController();
				let settled = false;
				const first = harness.read(mode, { signal: controller.signal }).then((value) => { settled = true; return value; });
				await flushUsageWork();
				assert.equal(issued, true);
				assert.equal(settled, false);
				let healthy;
				if (action === "cancel") controller.abort();
				if (action === "force") healthy = await harness.read(mode, { force: true });
				if (action === "deadline") {
					harness.clock.advance(54_999); await flushUsageWork();
					assert.equal(settled, false);
					harness.clock.advance(1);
				}
				if (action === "teardown") harness.dispose();
				assertUsageUnavailable(await first, mode);
				assert.equal(observedSignal.aborted, true);
				if (action !== "teardown") {
					healthy ??= await harness.read(mode);
					assertUsageReady(healthy, mode);
				}
				const callsBeforeLate = calls;
				if (late === "lease") pending.resolve(perfOwnedObservation(boundedUsageSnapshot(id, 900_000), leases));
				else pending.reject(new Error("late read failed"));
				await flushUsageWork();
				assert.equal(calls, callsBeforeLate, "abandoned work does not start more I/O");
				if (action !== "teardown") assert.deepEqual(await harness.read(mode), healthy);
				assertPerfLeasesReleased(leases);
				harness.dispose();
				assert.equal(harness.clock.pending, 0);
			});
		}
	}
});

test("PERF01 invalid observations fail closed without fallback and release all root/child leases", async (t) => {
	for (const site of ["root", "child"]) {
		for (const failure of ["identity", "inherited", "events", "header-getter", "inherited-getter", "events-getter", "fold", "dispose", "reject"]) {
			await t.test(`${site}/${failure}`, async () => {
				const leases = [];
				let fallbackCalls = 0;
				const query = {
					readSession() { fallbackCalls += 1; throw new Error("fallback is forbidden when observation exists"); },
					observeSession(id) {
						const failing = id === (site === "root" ? "bounded-root" : "bounded-child");
						if (failing && failure === "reject") throw new Error("observation failed");
						const observation = perfOwnedObservation(boundedUsageSnapshot(id), leases);
						if (failing) {
							if (failure === "identity") observation.header = { id: "wrong-id" };
							if (failure === "inherited") observation.inheritedEventCount = -1;
							if (failure === "events") observation.events = null;
							for (const [label, key] of [["header-getter", "header"], ["inherited-getter", "inheritedEventCount"], ["events-getter", "events"]]) {
								if (failure === label) Object.defineProperty(observation, key, { get() { throw new Error("extraction failed"); } });
							}
							if (failure === "fold") observation.events = new Proxy(observation.events, {
								get(target, key, receiver) { if (key === Symbol.iterator) throw new Error("fold failed"); return Reflect.get(target, key, receiver); }
							});
							if (failure === "dispose") {
								const dispose = observation[Symbol.dispose];
								observation[Symbol.dispose] = () => { dispose(); throw new Error("release failed"); };
							}
						}
						return observation;
					}
				};
				const harness = await makeBoundedUsageHarness(query, makeTreeSubagents([{ kind: "child", id: "bounded-child", mode: "one-shot" }]));
				const value = await harness.read("fast");
				assert.equal(value.session.status, site === "root" ? "unavailable" : "ready");
				assert.equal(value.tree.status, site === "root" ? "unavailable" : "partial");
				assert.equal(value.tree.diagnostics.unreadable, true);
				assert.equal(fallbackCalls, 0);
				assertPerfLeasesReleased(leases);
				harness.dispose();
			});
		}
	}
});

test("PERF01 coalesced Session waiters retain one lease until the remaining caller completes", async () => {
	const pending = deferred();
	const leases = [];
	let reads = 0;
	let signal;
	const harness = await makeBoundedUsageHarness({
		observeSession(_id, options) { reads += 1; signal = options.signal; return pending.promise; }
	});
	const controller = new AbortController();
	const cancelled = harness.read("session", { signal: controller.signal });
	const survivor = harness.read("session");
	await flushUsageWork();
	controller.abort();
	assertUsageUnavailable(await cancelled, "session");
	assert.equal(signal.aborted, false);
	assert.equal(reads, 1);
	pending.resolve(perfOwnedObservation(boundedUsageSnapshot("bounded-root"), leases));
	assertUsageReady(await survivor, "session");
	assertPerfLeasesReleased(leases);
	harness.dispose();
});

test("PERF01 observation and API-absent fallback preserve complete billing and validity for every contract", async () => {
	const now = Date.now();
	const root = treeSnapshot("bounded-root", 1, [
		treeMessage(0, now, { inputTokens: 999_999, outputTokens: 999 }, "unpriced-inherited-model", 9, 9),
		treeMessage(1, now, { inputTokens: 500, outputTokens: 50 }, "unpriced-replaced-model"),
		treeMessage(2, now, { inputTokens: 100, outputTokens: 10, reasoningTokens: 0 })
	]);
	const child = treeSnapshot("bounded-child", 0, [treeMessage(0, now, { inputTokens: 200, outputTokens: 20 }, "unpriced-child-model")]);
	const outside = treeSnapshot("bounded-outside", 0, [treeMessage(0, now, { inputTokens: 300, outputTokens: 30, reasoningTokens: 0 })]);
	const inheritedOnly = treeSnapshot("inherited-only", 1, [treeMessage(0, now, { inputTokens: 999_999 }, "unpriced-inherited-model")]);
	const snapshots = [root, child, outside, inheritedOnly];
	const byId = new Map(snapshots.map((snapshot) => [snapshot.session.id, snapshot]));
	const leases = [];
	const rows = [{ kind: "child", id: "bounded-child", mode: "one-shot" }, { kind: "child", id: "external", mode: "external" }];
	const fallback = await makeBoundedUsageHarness(makeTreeSessionQuery(snapshots), makeTreeSubagents(rows));
	const observed = await makeBoundedUsageHarness({
		listSessions() { return snapshots.map((snapshot) => ({ header: snapshot.session })); },
		observeSession(id) { return perfOwnedObservation(byId.get(id), leases); }
	}, makeTreeSubagents(rows));
	const normalize = (value) => { const { generatedAt, fetchedAt, ...billing } = value; return billing; };
	for (const mode of ["session", "tree", "local", "fast", "full", "daily", ["session", "local"], ["tree", "local"]]) {
		const left = await fallback.read(mode, { force: true });
		const right = await observed.read(mode, { force: true });
		assert.deepEqual(normalize(right), normalize(left), `complete values/validity equality: ${mode}`);
		assertPerfLeasesReleased(leases);
	}
	const value = await observed.read("full");
	assert.equal(value.session.status, "ready");
	assert.equal(value.session.tokens.uncachedInput, 100, "replacement and inherited exclusion both survive observation folding");
	assert.equal(value.tree.status, "partial");
	assert.equal(value.tree.complete, false);
	assert.equal(value.tree.diagnostics.external, true);
	assert.equal(value.tree.observedPricingKnown, false);
	assert.equal(value.local.status, "unknown");
	assert.equal(value.local.sessionCount, 3, "inherited-only history is not a fourth contributing Session");
	assert.equal(value.local.tokens.uncachedInput, 600);
	fallback.dispose(); observed.dispose();
});

test("usage revisions reuse detached folds and apply live replacements across scopes", async () => {
	const now = Date.now();
	const header = { id: "bounded-root", createdAt: now, isSeeded: false };
	const events = [treeRequestHeader(0, now), treeMessage(1, now, { inputTokens: 100, outputTokens: 10 })];
	let reads = 0;
	const ranges = [];
	const live = {
		header, inheritedEventCount: 0,
		get seq() { return events.length; },
		async readEvents(from, to) { ranges.push([from, to]); return events.slice(from, to); }
	};
	const active = new Map([[header.id, live]]);
	const services = {
		sessions: { get: (id) => active.get(id), list: () => [...active.values()] },
		sessionPersistence: { identity: Symbol(), async list() { return []; }, async stat() { return undefined; } },
		sessionProjections: { getProjections: () => ({ values: { subagentCatalog: [] }, meta: { subagentCatalog: { seq: live.seq - 1 } } }) }
	};
	const query = {
		listSessions() { return [{ header }]; },
		observeSession(id) {
			reads++;
			const subject = active.get(id);
			if (!subject) throw new Error("detached");
			const cursor = subject.seq - 1;
			return { source: "live", cursor, header, inheritedEventCount: 0, events: events.slice(), [Symbol.dispose]() {} };
		}
	};
	let discoveries = 0;
	const harness = await makeBoundedUsageHarness(query, { async listDescendants() { discoveries++; return []; } }, services);
	try {
		const first = await harness.read("full", { force: true });
		assertUsageReady(first, "full");
		const initialReads = reads;
		const repeated = await harness.read("full", { force: true });
		assert.equal(repeated.local.tokens.uncachedInput, 100);
		assert.equal(reads, initialReads, "unchanged sources do not reobserve");
		assert.equal(discoveries, 1, "unchanged catalog is reused");
		events.push(treeMessage(2, now, { inputTokens: 200, outputTokens: 20 }));
		const changed = await harness.read("full", { force: true });
		assertUsageReady(changed, "full");
		for (const scope of ["session", "tree", "local"]) assert.equal(changed[scope].tokens.uncachedInput, 200);
		assert.deepEqual(ranges, [[2, 3]], "one shared append read serves all scopes");
		assert.equal(discoveries, 1, "unchanged live catalog survives unrelated usage append");
		active.delete(header.id);
		const detached = await harness.read("full", { force: true });
		assert.equal(detached.session.status, "unavailable");
		assert.equal(detached.local.tokens.uncachedInput, 0);
	} finally { harness.dispose(); }
});

test("usage stored revisions, replacement and detached live listings fail safely", async () => {
	const now = Date.now();
	const header = { id: "bounded-root", createdAt: now, isSeeded: false };
	let events = [treeRequestHeader(0, now), treeMessage(1, now, { inputTokens: 10, outputTokens: 1 })];
	let revision = "r1", opens = 0, changes = 0, changedDuringOpen = false, detached = false;
	const staleLive = { header, seq: 2, inheritedEventCount: 0 };
	const persistence = {
		identity: Symbol(),
		async list() { return detached ? [] : [{ header, revision }]; },
		async stat() { return detached ? undefined : { header, revision }; }
	};
	const services = {
		sessions: { get: () => undefined, list: () => detached ? [staleLive] : [] },
		sessionPersistence: persistence,
		sessionData: { async open() {
			opens++;
			if (changedDuringOpen) revision = `changed-${++changes}`;
			return { header, inheritedEventCount: 0, async readEvents() { return events.slice(); } };
		} }
	};
	const query = {
		listSessions() { return [{ header }]; },
		observeSession() { throw new Error("no live source"); }
	};
	const harness = await makeBoundedUsageHarness(query, makeTreeSubagents([]), services);
	try {
		const first = await harness.read("local", { force: true });
		assert.equal(first.local.tokens.uncachedInput, 10);
		assert.equal(opens, 1);
		await harness.read("local", { force: true });
		assert.equal(opens, 1);
		events = [treeRequestHeader(0, now), treeMessage(1, now, { inputTokens: 20, outputTokens: 1 })];
		revision = "r2";
		assert.equal((await harness.read("local", { force: true })).local.tokens.uncachedInput, 20);
		assert.equal(opens, 2);
		services.sessionPersistence = { ...persistence, identity: Symbol() };
		await harness.read("local", { force: true });
		assert.equal(opens, 3, "equal revision from another service is not proof");
		revision = "r4"; changedDuringOpen = true;
		assert.equal((await harness.read("local", { force: true })).local.status, "unavailable",
			"a log that changes during every read is never published");
		assert.equal(changes, 4, "the number of reads is limited");
		changedDuringOpen = false; detached = true;
		assert.equal((await harness.read("local", { force: true })).local.status, "unavailable",
			"a live listing that detached before the read is not a stored proof");
	} finally { harness.dispose(); }
});

test("usage cancellation stops a superseded source flight without aborting its successor", async () => {
	const now = Date.now(), header = { id: "bounded-root", createdAt: now, isSeeded: false };
	const events = [treeRequestHeader(0, now), treeMessage(1, now, { inputTokens: 10, outputTokens: 1 })];
	const live = { header, inheritedEventCount: 0, get seq() { return events.length; } };
	const pending = [], signals = [], leases = [];
	const query = { observeSession(_id, { signal }) {
		const wait = deferred();
		pending.push(wait); signals.push(signal);
		return wait.promise;
	} };
	const services = { sessions: { get: () => live, list: () => [live] } };
	const harness = await makeBoundedUsageHarness(query, makeTreeSubagents([]), services);
	const controller = new AbortController();
	try {
		const first = harness.read("session", { signal: controller.signal });
		await flushUsageWork();
		events.push(treeMessage(2, now, { inputTokens: 20, outputTokens: 2 }));
		const second = harness.read("tree");
		await flushUsageWork();
		assert.equal(pending.length, 2);
		controller.abort();
		assertUsageUnavailable(await first, "session");
		await flushUsageWork();
		assert.equal(signals[0].aborted, true);
		assert.equal(signals[1].aborted, false);
		pending[0].resolve(perfOwnedObservation(treeSnapshot(header.id, 0, events.slice(0, 2)), leases));
		pending[1].resolve({ ...perfOwnedObservation(treeSnapshot(header.id, 0, events), leases), source: "live", cursor: 2 });
		assertUsageReady(await second, "tree");
		await flushUsageWork();
		assertPerfLeasesReleased(leases);
	} finally { harness.dispose(); }
});

test("usage catalog changes invalidate Tree independently of log revision", async () => {
	const now = Date.now();
	const rootHeader = { id: "bounded-root", createdAt: now, isSeeded: false };
	const childHeader = { id: "child", createdAt: now, isSeeded: false };
	const headers = [rootHeader, childHeader];
	const logs = new Map(headers.map((header) => [header.id, [
		treeRequestHeader(0, now), treeMessage(1, now, { inputTokens: 10, outputTokens: 1 })
	]]));
	let catalog = [], calls = 0;
	const keys = new Set(["subagentCatalog"]);
	const services = {
		sessions: { get: () => undefined, list: () => [] },
		sessionPersistence: { identity: Symbol(), async list() { return headers.map((header) => ({ header, revision: "fixed" })); },
			async stat(id) { return { header: headers.find((header) => header.id === id), revision: "fixed" }; } },
		sessionData: { async open(id) { return { header: headers.find((header) => header.id === id),
			inheritedEventCount: 0, async readEvents() { return logs.get(id); } }; } },
		sessionProjections: { summaryKeys: () => keys, getProjectionsFromCache(header) {
			return { values: { subagentCatalog: header === rootHeader ? catalog : [] } };
		} }
	};
	const query = { listSessions() { return headers.map((header) => ({ header })); }, observeSession() { throw Error("unexpected"); } };
	const subagents = { async listDescendants() { calls++; return catalog.map(({ id, mode }) => ({ kind: "child", id, mode })); } };
	const harness = await makeBoundedUsageHarness(query, subagents, services);
	try {
		const initial = await harness.read("tree", { force: true });
		assert.equal(initial.tree.tokens.uncachedInput, 10);
		await harness.read("tree", { force: true });
		assert.equal(calls, 1);
		catalog = [{ id: "child", mode: "one-shot" }];
		const updated = await harness.read("tree", { force: true });
		assert.equal(updated.tree.tokens.uncachedInput, 20);
		assert.equal(calls, 2, "changed cached projection requires authoritative discovery");
		services.sessionPersistence.list = async () => { throw Error("unrelated listing failure"); };
		const fallback = await harness.read("tree", { force: true });
		assert.equal(fallback.tree.status, "unavailable", "multiple stored contributions require a common listing");
	} finally { harness.dispose(); }
});

test("usage rechecks contributing cuts after queued reads and never publishes stale ready", async (t) => {
	for (const mode of ["local", "daily", "full", "tree"]) {
		for (const change of ["delete", "replace", "live-advance", "detach", "attach"]) {
			await t.test(`${mode}: ${change}`, async () => {
				const now = Date.now();
				// Newest first, as in SessionQuery. The fifth read is a cached cut
				// when the first batch is blocked on a newly changed source.
				const records = Array.from({ length: 5 }, (_, index) => {
					const id = index === 4 ? "bounded-root" : `usage-${index}`;
					return { header: { id, createdAt: now - index, isSeeded: false }, revision: "r1",
						events: [treeRequestHeader(0, now), treeMessage(1, now, { inputTokens: 10, outputTokens: 1 })] };
				});
				const root = records[4];
				const live = { header: root.header, inheritedEventCount: 0,
					get seq() { return root.events.length; }, async readEvents(from, to) { return root.events.slice(from, to); } };
				let active = change === "live-advance" || change === "detach" ? live : null;
				const blocked = deferred(), entered = deferred();
				let block = false;
				const persistence = { identity: Symbol(),
					async list() { return records.filter((r) => !r.deleted).map(({ header, revision }) => ({ header, revision })); },
					async stat(id) { return this.list().then((rows) => rows.find((r) => r.header.id === id)); } };
				const services = {
					sessions: { get: (id) => id === root.header.id ? active : undefined, list: () => active ? [active] : [] },
					sessionPersistence: persistence,
					sessionData: { async open(id) {
						const record = records.find((r) => r.header.id === id && !r.deleted);
						if (!record) throw Error("missing");
						if (block && record === records[0]) { entered.resolve(); await blocked.promise; }
						return { header: record.header, inheritedEventCount: 0, async readEvents() { return record.events.slice(); } };
					} },
					sessionProjections: { summaryKeys: () => keys, getProjections: () => ({ values: { subagentCatalog: [] }, meta: { subagentCatalog: { seq: live.seq - 1 } } }),
						getProjectionsFromCache: () => ({ values: { subagentCatalog: [] } }) }
				};
				const keys = new Set(["subagentCatalog"]);
				const query = { listSessions: () => records.filter((r) => !r.deleted), observeSession(id) {
					if (id !== root.header.id || !active) throw Error("missing");
					return { source: "live", cursor: active.seq - 1, header: root.header, inheritedEventCount: 0,
						events: root.events.slice(), [Symbol.dispose]() {} };
				} };
				const subagents = { async listDescendants() { return records.slice(0, 4).filter((r) => !r.deleted)
					.map((r) => ({ kind: "child", id: r.header.id, mode: "one-shot" })); } };
				const harness = await makeBoundedUsageHarness(query, subagents, services);
				try {
					await harness.read("full", { force: true });
					// Tree reads its root before the blocked child. Local and daily
					// encounter the root after the first batch.
					records[0].revision = "r2"; block = true;
					const pending = harness.read(mode, { force: true });
					await entered.promise;
					if (change === "delete") root.deleted = true;
					if (change === "replace") { root.revision = "r2"; root.events = [treeRequestHeader(0, now), treeMessage(1, now, { inputTokens: 20, outputTokens: 2 })]; }
					if (change === "live-advance") root.events.push(treeMessage(2, now, { inputTokens: 20, outputTokens: 2 }));
					if (change === "detach") { active = null; root.deleted = true; }
					if (change === "attach") active = live;
					blocked.resolve();
					const result = await pending;
					const scope = mode === "daily" ? result : mode === "tree" ? result.tree : result.local;
					// The request reads the changed source again. It answers with the
					// current usage, never with the earlier or cached cut.
					const gone = change === "delete" || change === "detach";
					if (gone && (mode === "tree" || mode === "full")) {
						assert.equal(scope.status, "unavailable", "a deleted root has no usage");
						return;
					}
					assert.equal(scope.status, "ready");
					if (mode === "daily") {
						assert.equal(scope.sessionCount, gone ? 4 : 5);
						assert.equal(scope.totals.CNY, (await harness.read("daily", { force: true })).totals.CNY);
					} else assert.equal(scope.tokens.uncachedInput, gone ? 40 : change === "attach" ? 50 : 60);
				} finally { blocked.resolve(); harness.dispose(); }
			});
		}
	}
});

// DSH opens the Session that its window restores after a restart. The stored
// log gains an event and becomes live while the first usage requests read it.
test("a Session that DSH opens during the first usage requests is read again", async (t) => {
	const setup = async ({ logs = 6, onOpen = () => {} } = {}) => {
		const now = Date.now();
		const records = Array.from({ length: logs }, (_, index) => ({ revision: "r1",
			header: { id: index === 0 ? "bounded-root" : `other-${index}`, createdAt: now - index, isSeeded: false },
			events: [treeRequestHeader(0, now), treeMessage(1, now, { inputTokens: 10, outputTokens: 1 })] }));
		const root = records[0], opens = new Map(), state = { active: null, records, root, opens, now };
		const live = { header: root.header, inheritedEventCount: 0, get seq() { return root.events.length; },
			async readEvents(from, to) { return root.events.slice(from, to); } };
		state.attach = () => { root.events.push({ type: "session_opened", seq: 2, time: now, payload: {} }); root.revision = "r2"; state.active = live; };
		const persistence = { identity: Symbol(), async list() { return records.map(({ header, revision }) => ({ header, revision })); },
			async stat(id) { return records.find((r) => r.header.id === id); } };
		const services = {
			sessions: { get: (id) => id === root.header.id ? state.active ?? undefined : undefined, list: () => state.active ? [state.active] : [] },
			sessionPersistence: persistence,
			sessionData: { async open(id) {
				const record = records.find((r) => r.header.id === id);
				opens.set(id, (opens.get(id) ?? 0) + 1);
				const events = record.events.slice();
				await onOpen(id, state);
				return { header: record.header, inheritedEventCount: 0, async readEvents() { return events; } };
			} }
		};
		const query = { listSessions: () => records, observeSession() {
			if (!state.active) throw Error("not live");
			return { source: "live", cursor: live.seq - 1, header: root.header, inheritedEventCount: 0, events: root.events.slice(), [Symbol.dispose]() {} };
		} };
		services.subagents = makeTreeSubagents([]);
		return { ...state, state, services, query, harness: await makeBoundedUsageHarness(query, services.subagents, services) };
	};
	for (const mode of ["session", "tree", "local", "full", "daily"]) await t.test(`${mode} answers the same request`, async () => {
		const host = await setup({ onOpen(id, state) { if (id === "bounded-root" && !state.active) state.attach(); } });
		try {
			const value = await host.harness.read(mode, { force: true });
			if (mode === "daily") { assert.equal(value.status, "ready"); assert.equal(value.sessionCount, 6); }
			for (const scope of mode === "full" ? ["session", "tree", "local"] : mode === "daily" ? [] : [mode]) {
				assert.equal(value[scope].status, "ready", scope);
				assert.equal(value[scope].tokens.uncachedInput, scope === "local" ? 60 : 10, scope);
			}
			assert.ok(host.state.active, "the Session was opened meanwhile");
			for (const [id, count] of host.opens) if (id !== "bounded-root") assert.equal(count, 1, "an unchanged log is not opened again");
			assert.equal(host.harness.clock.pending, 0);
		} finally { host.harness.dispose(); }
	});
	await t.test("Local keeps logs it has read when the last one changes", async () => {
		const host = await setup({ onOpen(id, state) { if (id === "other-5" && !state.active) state.attach(); } });
		try {
			const value = await host.harness.read("local", { force: true });
			assert.equal(value.local.status, "ready");
			assert.equal(value.local.tokens.uncachedInput, 60);
			assert.deepEqual([...host.opens.values()], [1, 1, 1, 1, 1, 1]);
			assert.equal((await host.harness.read("local", { force: true })).local.tokens.uncachedInput, 60);
			assert.deepEqual([...host.opens.values()], [1, 1, 1, 1, 1, 1], "the next refresh uses the same folds");
		} finally { host.harness.dispose(); }
	});
	await t.test("a log that cannot be read but did not change is tried once", async () => {
		const host = await setup({ onOpen(id) { if (id === "bounded-root") throw Error("corrupt log"); } });
		try {
			assert.equal((await host.harness.read("session", { force: true })).session.status, "unavailable");
			assert.equal(host.opens.get("bounded-root"), 1);
		} finally { host.harness.dispose(); }
	});
	await t.test("the pauses are limited, and a cancelled one ends the request", async () => {
		const change = (id, state) => { state.root.revision = `r${state.opens.get(id) + 1}`; };
		const always = await setup({ onOpen: change });
		try {
			assert.equal((await always.harness.read("session", { force: true })).session.status, "unavailable");
			assert.deepEqual(always.harness.clock.pauses, [100, 400, 1_200]);
			assert.equal(always.opens.get("bounded-root"), 4);
		} finally { always.harness.dispose(); }
		const controller = new AbortController();
		const host = await setup({ onOpen: change });
		const { setTimeout: start, clearTimeout: end } = host.harness.clock;
		const cleared = [];
		host.harness.clock.setTimeout = function (callback, delay) {
			if (delay > 1_200) return start.call(this, callback, delay);
			queueMicrotask(() => controller.abort());
			return "pause";
		};
		host.harness.clock.clearTimeout = (id) => { cleared.push(id); if (id !== "pause") end(id); };
		try {
			assert.equal((await host.harness.read("session", { force: true, signal: controller.signal })).session.status, "unavailable");
			await new Promise((resolve) => setTimeout(resolve, 10));
			assert.equal(cleared.filter((id) => id === "pause").length, 1, "the pause ends with the request");
			assert.equal(host.opens.get("bounded-root"), 1);
		} finally { host.harness.dispose(); }
	});
	await t.test("an unreadable log is not read again because another one changes", async () => {
		const host = await setup({ onOpen(id, state) {
			if (id === "other-1") throw Error("corrupt log");
			if (id === "bounded-root") state.root.revision = `r${state.opens.get(id) + 1}`;
		} });
		try {
			assert.equal((await host.harness.read("local", { force: true })).local.status, "unavailable");
			assert.equal(host.opens.get("other-1"), 1);
		} finally { host.harness.dispose(); }
	});
	for (const scopes of [["tree"], ["session", "tree", "local"], ["session", "local"]]) await t.test(`an unreadable log does not stop the repeat for ${scopes}`, async () => {
		const host = await setup({ async onOpen(id, state) {
			if (id === "other-1") throw Error("corrupt log");
			if (id === "other-2" && !state.active) state.attach();
		} });
		host.services.subagents.listDescendants = async () => ["other-1", "other-2"].map((id) => ({ kind: "child", id, mode: "one-shot" }));
		const value = await host.harness.read(scopes, { force: true });
		host.harness.dispose();
		assert.ok(host.state.active, "the Session was opened meanwhile");
		if (scopes.includes("session")) assert.equal(value.session.tokens.uncachedInput, 10);
		if (scopes.includes("tree")) {
			assert.equal(value.tree.status, "partial");
			assert.equal(value.tree.tokens.uncachedInput, 20);
		}
		if (scopes.includes("local")) assert.equal(value.local.status, "unavailable");
	});
	await t.test("folds of every earlier attempt are kept", async () => {
		// Two different logs change in the first and in the second attempt.
		const host = await setup({ onOpen(id, state) {
			const record = state.records.find((r) => r.header.id === id);
			if (id === "other-4" && state.opens.get(id) === 1) record.revision = "r2";
			if (id === "other-4" && state.opens.get(id) === 2) state.records[5].revision = "r2";
		} });
		try {
			assert.equal((await host.harness.read("local", { force: true })).local.tokens.uncachedInput, 60);
			assert.deepEqual(["bounded-root", "other-1", "other-2", "other-3"].map((id) => host.opens.get(id)), [1, 1, 1, 1]);
		} finally { host.harness.dispose(); }
	});
	await t.test("a combined request keeps the scope it could read", async () => {
		const host = await setup({ onOpen(id) { if (id === "other-1") throw Error("corrupt log"); } });
		try {
			const value = await host.harness.read(["session", "local"], { force: true });
			assert.equal(value.session.tokens.uncachedInput, 10);
			assert.equal(value.local.status, "unavailable");
			assert.deepEqual(host.harness.clock.pauses, []);
		} finally { host.harness.dispose(); }
	});
	await t.test("a combined request falls back to its last checked attempt", async () => {
		// Another log becomes live and cannot be read in the first attempt.
		// The root changes at every listing after that attempt's own two.
		const host = await setup();
		const other = { header: host.records[1].header, inheritedEventCount: 0, seq: 3 };
		const { sessions, sessionData } = host.services, open = sessionData.open;
		let attached = false;
		sessions.get = (id) => attached && id === "other-1" ? other : undefined;
		sessionData.open = async (id) => {
			if (id === "other-1") attached = true;
			return open(id);
		};
		const list = host.services.sessionPersistence.list;
		let lists = 0;
		host.services.sessionPersistence.list = async () => { if (++lists > 2) host.root.revision += "+"; return list(); };
		host.query.observeSession = () => { throw Error("live log cannot be read"); };
		const value = await host.harness.read(["session", "local"], { force: true });
		host.harness.dispose();
		assert.equal(value.session.tokens.uncachedInput, 10);
		assert.equal(value.local.status, "unavailable");
		assert.ok(host.harness.clock.pauses.length > 0, "the request was repeated");
	});
	await t.test("a source that differs between two reads of one request is read again", async () => {
		// Without a cached catalog, Tree reads the root for its usage and again for its children.
		const host = await setup({ logs: 1 });
		const keys = new Set(["subagentCatalog"]);
		host.services.sessionProjections = { summaryKeys: () => keys, getProjectionsFromCache: () => undefined,
			getProjections: () => ({ values: { subagentCatalog: [] } }) };
		host.query.readTitleSnapshots = () => {};
		const list = host.services.sessionPersistence.list;
		let lists = 0;
		host.services.sessionPersistence.list = async () => {
			if (++lists === 1) { host.root.revision = "r2"; host.root.events[1] = treeMessage(1, host.now, { inputTokens: 25, outputTokens: 1 }); }
			return list();
		};
		const value = await host.harness.read("tree", { force: true });
		host.harness.dispose();
		assert.equal(value.tree.status, "ready");
		assert.equal(value.tree.tokens.uncachedInput, 25);
		assert.deepEqual(host.harness.clock.pauses, [100]);
	});
	await t.test("a subagent added during the request is included", async () => {
		const host = await setup();
		let calls = 0;
		host.services.subagents.listDescendants = async () => ++calls === 1 ? [] : [{ kind: "child", id: "other-1", mode: "one-shot" }];
		const value = await host.harness.read("tree", { force: true });
		host.harness.dispose();
		assert.equal(value.tree.status, "ready");
		assert.equal(value.tree.tokens.uncachedInput, 20);
	});
	await t.test("a Session without any source is looked up once", async () => {
		let lookups = 0;
		const harness = await makeBoundedUsageHarness({ listSessions: () => [], observeSession() { lookups++; throw Error("missing"); } }, makeTreeSubagents([]), {
			sessions: { get: () => undefined, list: () => [] }, sessionData: {},
			sessionPersistence: { identity: Symbol(), async list() { return []; }, async stat() { return undefined; } }
		});
		try {
			assert.equal((await harness.read("session", { force: true })).session.status, "unavailable");
			assert.equal(lookups, 1);
		} finally { harness.dispose(); }
	});
	await t.test("a cancelled request does not read again", async () => {
		const controller = new AbortController();
		const host = await setup({ onOpen(id, state) { state.root.revision = `r${state.opens.get(id) + 1}`; if (state.opens.get(id) === 2) controller.abort(); } });
		try {
			assert.equal((await host.harness.read("session", { force: true, signal: controller.signal })).session.status, "unavailable");
			await new Promise((resolve) => setTimeout(resolve, 20));
			assert.equal(host.opens.get("bounded-root"), 2);
		} finally { host.harness.dispose(); }
	});
});

test("usage validates sources after fallback discovery and other awaited proofs", async (t) => {
	for (const mode of ["tree", "full"]) for (const listing of mode === "full" ? ["healthy"] : ["healthy", "unavailable"]) {
		for (const change of ["advance", "detach", "stored-replace", "stored-delete"]) {
			await t.test(`${mode} ${listing} ${change}`, async () => {
				// Full needs a healthy listing to provide its Local scope.
				const now = Date.now(), header = { id: "bounded-root", createdAt: now, isSeeded: false };
				let events = [treeRequestHeader(0, now), treeMessage(1, now, { inputTokens: 10, outputTokens: 1 })];
				let active = !change.startsWith("stored"), exists = true, revision = "r1", calls = 0;
				let live = { header, inheritedEventCount: 0, get seq() { return events.length; },
					async readEvents(from, to) { return events.slice(from, to); } };
				const entered = deferred(), blocked = deferred();
				const persistence = { identity: Symbol(), async list() {
					if (listing === "unavailable") throw Error("listing unavailable");
					return exists ? [{ header, revision }] : [];
				}, async stat() { return exists ? { header, revision } : undefined; } };
				const services = { sessions: { get: () => active ? live : undefined, list: () => active ? [live] : [] },
					sessionPersistence: persistence, sessionData: { async open() { return { header, inheritedEventCount: 0,
						async readEvents() { return events.slice(); } }; } } };
				const query = { listSessions: () => exists ? [{ header }] : [], observeSession() {
					if (!active) throw Error("detached");
					return { source: "live", cursor: live.seq - 1, header, inheritedEventCount: 0,
						events: events.slice(), [Symbol.dispose]() {} };
				} };
				const subagents = { async listDescendants() {
					if (++calls === 2) { entered.resolve(); await blocked.promise; }
					return [];
				} };
				const harness = await makeBoundedUsageHarness(query, subagents, services);
				try {
					const pending = harness.read(mode, { force: true });
					await entered.promise;
					if (change === "advance") events.push(treeMessage(2, now, { inputTokens: 20, outputTokens: 2 }));
					if (change === "detach") { active = false; exists = false; }
					if (change.startsWith("stored")) {
						active = false;
						if (change === "stored-delete") exists = false;
						else { revision = "r2"; events = [treeRequestHeader(0, now), treeMessage(1, now, { inputTokens: 20, outputTokens: 2 })]; }
					}
					blocked.resolve();
					const value = await pending;
					if (change === "detach" || change === "stored-delete") {
						assert.notEqual(value.tree.status, "ready", "the earlier root must be rejected after discovery");
						if (mode === "full") {
							assert.equal(value.local.status, "unavailable");
							assert.equal(value.session.status, "unavailable");
						}
					} else {
						assert.equal(value.tree.status, "ready");
						assert.equal(value.tree.tokens.uncachedInput, 20, "the earlier root must be replaced by the current one");
						if (mode === "full") {
							assert.equal(value.local.tokens.uncachedInput, 20);
							assert.equal(value.session.tokens.uncachedInput, 20);
						}
					}
					active = true; exists = true; revision = "r3";
					events = [treeRequestHeader(0, now), treeMessage(1, now, { inputTokens: 20, outputTokens: 2 })];
				live = { header, inheritedEventCount: 0, get seq() { return events.length; },
					async readEvents(from, to) { return events.slice(from, to); } };
					const next = await harness.read(mode, { force: true });
					assert.equal(next.tree.tokens.uncachedInput, 20);
					if (mode === "full") assert.equal(next.local.tokens.uncachedInput, 20);
				} finally { blocked.resolve(); harness.dispose(); }
			});
		}
	}
});

test("usage rechecks live ownership after a later stored proof waits", async () => {
	const now = Date.now(), rootHeader = { id: "bounded-root", createdAt: now, isSeeded: false };
	const childHeader = { id: "child", createdAt: now - 1, isSeeded: false };
	const rootEvents = [treeRequestHeader(0, now), treeMessage(1, now, { inputTokens: 10, outputTokens: 1 })];
	const childEvents = [treeRequestHeader(0, now), treeMessage(1, now, { inputTokens: 10, outputTokens: 1 })];
	const live = { header: rootHeader, inheritedEventCount: 0, get seq() { return rootEvents.length; } };
	const entered = deferred(), blocked = deferred();
	let validating = false, block = true, discoveries = 0;
	const services = {
		sessions: { get: (id) => id === rootHeader.id ? live : undefined, list: () => [live] },
		sessionPersistence: { identity: Symbol(), async list() { throw Error("listing unavailable"); },
			async stat(id) {
				if (validating && block && id === childHeader.id) { entered.resolve(); await blocked.promise; }
				return id === childHeader.id ? { header: childHeader, revision: "r1" } : undefined;
			} },
		sessionData: { async open() { return { header: childHeader, inheritedEventCount: 0, async readEvents() { return childEvents; } }; } }
	};
	const query = { observeSession() { return { source: "live", cursor: live.seq - 1, header: rootHeader,
		inheritedEventCount: 0, events: rootEvents.slice(), [Symbol.dispose]() {} }; } };
	const subagents = { async listDescendants() {
		if (++discoveries % 2 === 0) validating = true;
		return [{ kind: "child", id: childHeader.id, mode: "one-shot" }];
	} };
	const harness = await makeBoundedUsageHarness(query, subagents, services);
	try {
		const pending = harness.read("tree", { force: true });
		await entered.promise;
		rootEvents.push(treeMessage(2, now, { inputTokens: 20, outputTokens: 2 }));
		block = false; blocked.resolve();
		const value = await pending;
		assert.equal(value.tree.status, "ready");
		assert.equal(value.tree.tokens.uncachedInput, 30, "the advanced live root is read again");
		const next = await harness.read("tree", { force: true });
		assert.equal(next.tree.status, "ready");
		assert.equal(next.tree.tokens.uncachedInput, 30);
	} finally { blocked.resolve(); harness.dispose(); }
});

test("Tree requires a fresh listing for multiple stored contributions", async (t) => {
	for (const listing of ["unavailable", "healthy"]) await t.test(listing, async () => {
		const now = Date.now();
		const headers = ["bounded-root", "child"].map((id, i) => ({ id, createdAt: now - i, isSeeded: false }));
		const events = [10, 4].map((inputTokens) => [treeRequestHeader(0, now), treeMessage(1, now, { inputTokens, outputTokens: 1 })]);
		const revisions = ["r1", "r1"];
		let available = listing === "healthy", validating = false, finalStats = 0;
		const persistence = { identity: Symbol(), async list() {
			if (!available) throw Error("listing unavailable");
			return headers.map((header, i) => ({ header, revision: revisions[i] }));
		}, async stat(id) {
			const i = headers.findIndex((header) => header.id === id);
			if (validating) finalStats++;
			return { header: headers[i], revision: revisions[i] };
		} };
		const services = { sessions: { get: () => undefined, list: () => [] }, sessionPersistence: persistence,
			sessionData: { async open(id) { const i = headers.findIndex((h) => h.id === id);
				return { header: headers[i], inheritedEventCount: 0, async readEvents() { return events[i]; } }; } } };
		const query = { listSessions: () => headers.map((header) => ({ header })), observeSession() { throw Error("unexpected"); } };
		let discoveries = 0;
		const subagents = { async listDescendants() {
			// With no catalog proof the second discovery is the final fallback.
			if (++discoveries % 2 === 0) validating = true;
			return [{ kind: "child", id: "child", mode: "one-shot" }];
		} };
		const harness = await makeBoundedUsageHarness(query, subagents, services);
		try {
			const result = await harness.read("tree", { force: true });
			if (listing === "unavailable") {
				assert.equal(result.tree.status, "unavailable");
				assert.equal(finalStats, 0, "no independent stat fan-out for the final cut");
			} else {
				assert.equal(result.tree.status, "ready");
				assert.equal(result.tree.tokens.uncachedInput, 14);
				assert.equal(finalStats, 0);
			}
			revisions[0] = "r2";
			events[0] = [treeRequestHeader(0, now), treeMessage(1, now, { inputTokens: 20, outputTokens: 2 })];
			available = true; validating = false;
			const recovered = await harness.read("tree", { force: true });
			assert.equal(recovered.tree.status, "ready");
			assert.equal(recovered.tree.tokens.uncachedInput, 24);
		} finally { harness.dispose(); }
	});
});

test("Tree permits a single stored contribution without a corpus listing", async () => {
	const now = Date.now(), header = { id: "bounded-root", createdAt: now, isSeeded: false };
	const events = [treeRequestHeader(0, now), treeMessage(1, now, { inputTokens: 10, outputTokens: 1 })];
	let stats = 0;
	const services = { sessions: { get: () => undefined, list: () => [] },
		sessionPersistence: { identity: Symbol(), async list() { throw Error("unavailable"); },
			async stat() { stats++; return { header, revision: "r1" }; } },
		sessionData: { async open() { return { header, inheritedEventCount: 0, async readEvents() { return events; } }; } } };
	const query = { observeSession() { throw Error("unexpected"); } };
	const harness = await makeBoundedUsageHarness(query, makeTreeSubagents([]), services);
	try {
		const result = await harness.read("tree", { force: true });
		assert.equal(result.tree.status, "ready");
		assert.equal(result.tree.tokens.uncachedInput, 10);
		assert.ok(stats > 0);
	} finally { harness.dispose(); }
});

test("catalog fast path follows checkpoint precedence and revalidates registration and live ownership", async (t) => {
	for (const scenario of ["log", "checkpoint", "registration", "live-takeover", "projection-error", "missing-service"]) {
		await t.test(scenario, async () => {
			const now = Date.now();
			const headers = ["bounded-root", "child", "other"].map((id, i) => ({ id, createdAt: now - i, isSeeded: false }));
			const events = headers.map((_, i) => [treeRequestHeader(0, now), treeMessage(1, now, { inputTokens: [10, 20, 40][i], outputTokens: 1 })]);
			const records = headers.map((header) => ({ header, revision: "r1" }));
			const child = { id: "child", mode: "one-shot" }, other = { id: "other", mode: "one-shot" };
			let keys = new Set(["subagentCatalog", "otherProjection"]);
			let active, calls = 0, allReads = 0, closes = 0, changed = false;
			const entered = deferred(), blocked = deferred();
			const persistence = { identity: Symbol(), async list() { return records.slice(); },
				async stat(id) { return records.find((r) => r.header.id === id); } };
			const catalog = (id, cached) => id === "bounded-root" ? [cached && scenario === "checkpoint" ? other : child] : [];
			const projections = {
				summaryKeys: () => keys,
				getProjectionsFromCache(header) {
					return scenario === "checkpoint" ? { values: { subagentCatalog: catalog(header.id, true) } } : undefined;
				},
				getProjections(subject, selection) {
					if (selection) return { values: { subagentCatalog: catalog(subject.header.id, false) },
						meta: { subagentCatalog: { seq: subject.seq - 1 } } };
					allReads++;
					if (scenario === "projection-error") return { values: { subagentCatalog: catalog(subject.header.id, false) }, error: Error("other projection failed") };
					return { values: { subagentCatalog: catalog(subject.header.id, false) } };
				}
			};
			const services = { sessions: { get: (id) => id === "bounded-root" ? active : undefined, list: () => active ? [active] : [] },
				sessionPersistence: persistence, sessionProjections: scenario === "missing-service" ? undefined : projections,
				sessionData: { async open(id) {
					const i = headers.findIndex((h) => h.id === id);
					const data = { header: headers[i], inheritedEventCount: 0, async readEvents() { return events[i]; },
						async close() { closes++; } };
					if ((scenario === "registration" || scenario === "live-takeover") && id === "child" && !changed) {
						changed = true; entered.resolve(); await blocked.promise;
					}
					return data;
				} } };
			const query = { readTitleSnapshots() {}, listSessions: () => records, observeSession() {
				if (!active) throw Error("unexpected observation");
				return { source: "live", cursor: active.seq - 1, header: headers[0], inheritedEventCount: 0,
					events: events[0], [Symbol.dispose]() {} };
			} };
			const subagents = { async listDescendants() {
				calls++;
				if (scenario === "projection-error") return [{ kind: "diagnostic", id: "child", reason: "corrupt" }];
				return [{ kind: "child", ...(scenario === "checkpoint" ? other : child) }];
			} };
			const harness = await makeBoundedUsageHarness(query, subagents, services);
			try {
				const pending = harness.read("tree", { force: true });
				if (scenario === "registration" || scenario === "live-takeover") {
					await entered.promise;
					if (scenario === "registration") keys = new Set(["subagentCatalog", "otherProjection"]);
					else active = { header: headers[0], seq: 2, inheritedEventCount: 0,
						async readEvents() { return events[0]; } };
					blocked.resolve();
					const value = await pending;
					assert.equal(value.tree.status, "ready");
					assert.equal(value.tree.tokens.uncachedInput, 30);
					active = undefined;
				} else {
					const value = await pending;
					if (scenario === "projection-error") {
						assert.notEqual(value.tree.status, "ready");
						assert.ok(calls > 0, "use the authoritative diagnostic");
					} else {
						assert.equal(value.tree.status, "ready");
						assert.equal(value.tree.tokens.uncachedInput, scenario === "checkpoint" ? 50 : 30);
						if (scenario === "checkpoint") assert.equal(allReads, 0, "use the checkpoint for discovery");
						if (scenario === "missing-service") assert.ok(calls > 0);
						if (scenario === "log") assert.ok(allReads > 0);
					}
				}
				assert.ok(closes > 0);
			} finally { blocked.resolve(); harness.dispose(); }
		});
	}
});

test("cancelled blocked stored reads do not starve independent Session or healthy retries", async () => {
	const now = Date.now();
	const headers = ["blocked-a", "blocked-b", "blocked-c", "bounded-root"].map((id, i) => ({ id, createdAt: now - i, isSeeded: false }));
	let events = [treeRequestHeader(0, now), treeMessage(1, now, { inputTokens: 10, outputTokens: 1 })];
	const entered = deferred(), blocked = deferred();
	let count = 0, healthyOpens = 0;
	const records = headers.map((header) => ({ header, revision: "r1" }));
	const services = { sessions: { get: () => undefined, list: () => [] },
		sessionPersistence: { identity: Symbol(), async list() { return records; }, async stat(id) { return records.find((r) => r.header.id === id); } },
		sessionData: { async open(id) {
			if (id.startsWith("blocked")) { if (++count === 2) entered.resolve(); await blocked.promise; }
			else healthyOpens++;
			return { header: headers.find((h) => h.id === id), inheritedEventCount: 0, async readEvents() { return events; }, async close() {} };
		} } };
	const query = { observeSession() { throw Error("unexpected"); }, listSessions: () => records };
	const harness = await makeBoundedUsageHarness(query, makeTreeSubagents([]), services);
	const controller = new AbortController();
	try {
		const pending = harness.read("local", { force: true, signal: controller.signal }).catch(() => null);
		await entered.promise;
		const session = await harness.read("session", { force: true });
		assert.equal(session.session.status, "ready", "Session has an independent lane");
		controller.abort();
		await pending;
		records[3].revision = "r2";
		events = [treeRequestHeader(0, now), treeMessage(1, now, { inputTokens: 20, outputTokens: 2 })];
		const beforeRetry = healthyOpens;
		const retry = await harness.read("session", { force: true });
		assert.equal(retry.session.tokens.uncachedInput, 20, "cancelled backend does not block a healthy retry");
		assert.equal(healthyOpens, beforeRetry + 1, "retry opens the changed source");
	} finally { controller.abort(); blocked.resolve(); harness.dispose(); }
});

test("standalone daily work never consumes the independent Session lane", async () => {
	const now = Date.now();
	const ids = ["daily-a", "daily-b", "daily-c", "bounded-root"];
	const headers = ids.map((id, i) => ({ id, createdAt: now - i, isSeeded: false }));
	const records = headers.map((header) => ({ header, revision: "r1" }));
	const events = new Map(ids.map((id, i) => [id, [
		treeRequestHeader(0, now),
		treeMessage(1, now, { inputTokens: (i + 1) * 10, outputTokens: 1 })
	]]));
	const held = new Set(ids.slice(0, 3));
	const gate = deferred(), twoHeld = deferred(), sessionOpened = deferred();
	let heldOpens = 0, dailyFinished = false, opens = 0, closes = 0;
	const services = {
		sessions: { get: () => undefined, list: () => [] },
		sessionPersistence: { identity: Symbol(), async list() { return records; },
			async stat(id) { return records.find((row) => row.header.id === id); } },
		sessionData: { async open(id) {
			opens++;
			if (held.has(id)) {
				heldOpens++;
				if (heldOpens === 2) twoHeld.resolve();
				await gate.promise;
			} else if (id === "bounded-root") sessionOpened.resolve();
			return { header: headers[ids.indexOf(id)], inheritedEventCount: 0,
				async readEvents() { return events.get(id); }, async close() { closes++; } };
		} }
	};
	const query = { listSessions() { return records; }, observeSession() { throw Error("unexpected"); } };
	const harness = await makeBoundedUsageHarness(query, makeTreeSubagents([]), services);
	try {
		const daily = harness.read("daily", { force: true }).then((value) => { dailyFinished = true; return value; });
		await twoHeld.promise;
		const session = await harness.read("session", { sessionId: "bounded-root" });
		await sessionOpened.promise;
		assert.equal(session.session.status, "ready");
		assert.equal(session.session.tokens.uncachedInput, 40);
		assert.equal(dailyFinished, false, "standalone Local work remains pending while its source gates are held");
		gate.resolve();
		const result = await daily;
		assert.equal(result.status, "ready");
		assert.equal(result.sessionCount, 4);
		assert.equal(result.currentSession.status, "ready");
		assert.ok(result.totals.CNY > 0);
		assert.equal(opens, closes, "all public read handles close exactly once");
		assert.equal(harness.clock.pending, 0);
	} finally { gate.resolve(); harness.dispose(); }
});

test("concurrent catalog misses stay bound to the registration that produced their rows", async () => {
	const now = Date.now();
	const ids = ["root-a", "root-b", "shared", "old-child", "new-child"];
	const headers = ids.map((id, i) => ({ id, createdAt: now - i, isSeeded: false }));
	const records = headers.map((header) => ({ header, revision: "r1" }));
	const tokenCounts = new Map([["root-a", 20], ["root-b", 20], ["shared", 30], ["old-child", 40], ["new-child", 80]]);
	const events = new Map(ids.map((id) => [id, [treeRequestHeader(0, now),
		treeMessage(1, now, { inputTokens: tokenCounts.get(id), outputTokens: 1 })]]));
	const edge = (id) => ({ id, mode: "one-shot" });
	const sharedProjected = deferred(), releaseFirstClose = deferred();
	let registration = "old", heldFirstClose = false, projectionCalls = 0, fallbackCalls = 0, opens = 0, closes = 0;
	let keys = new Set(["subagentCatalog", "testProjection"]);
	const persistence = { identity: Symbol(), async list() { return records; },
		async stat(id) { return records.find((row) => row.header.id === id); } };
	const services = {
		sessions: { get: () => undefined, list: () => [] },
		sessionPersistence: persistence,
		sessionProjections: {
			summaryKeys: () => keys,
			getProjectionsFromCache() { return undefined; },
			getProjections(subject) {
				projectionCalls++;
				const id = subject.header.id;
				const children = id === "root-a" || id === "root-b" ? [edge("shared")]
					: id === "shared" ? [edge(registration === "old" ? "old-child" : "new-child")] : [];
				return { values: { subagentCatalog: children } };
			}
		},
		sessionData: { async open(id) {
			opens++;
			let projected = false;
			return {
				header: headers[ids.indexOf(id)], inheritedEventCount: 0,
				async readEvents() { return events.get(id); },
				async close() {
					closes++;
					if (id === "shared" && projected && registration === "old" && !heldFirstClose) {
						heldFirstClose = true;
						sharedProjected.resolve();
						await releaseFirstClose.promise;
					}
				},
				// The production reader obtains projections from this same opened,
				// revision-validated data cut.
				markProjected() { projected = true; }
			};
		} }
	};
	// Mark the actual data object only when the full-projection miss is read.
	const originalGetProjections = services.sessionProjections.getProjections;
	services.sessionProjections.getProjections = function (subject, selection) {
		const snapshot = originalGetProjections.call(this, subject, selection);
		if (!selection && subject.header.id === "shared") subject.markProjected?.();
		return snapshot;
	};
	const query = { readTitleSnapshots() {}, listSessions() { return records; },
		observeSession() { throw Error("unexpected"); } };
	const subagents = { async listDescendants() {
		fallbackCalls++;
		throw Error("fast catalog path should be supported");
	} };
	const harness = await makeBoundedUsageHarness(query, subagents, services);
	try {
		const first = harness.read(["tree"], { force: true, sessionId: "root-a" });
		await sharedProjected.promise;
		registration = "new";
		keys = new Set(["subagentCatalog", "testProjection"]);
		const second = harness.read(["tree"], { force: true, sessionId: "root-b" });
		const current = await second;
		assert.equal(current.tree.status, "ready");
		assert.equal(current.tree.tokens.uncachedInput, 130, "new registration includes the current child");
		releaseFirstClose.resolve();
		const stale = await first;
		assert.equal(stale.tree.status, "ready");
		assert.equal(stale.tree.tokens.uncachedInput, 130, "the old traversal cannot publish under the new registration");
		const forced = await harness.read(["tree"], { force: true, sessionId: "root-b" });
		assert.equal(forced.tree.status, "ready");
		assert.equal(forced.tree.tokens.uncachedInput, 130, "forced refresh cannot reuse stale membership");
		assert.equal(fallbackCalls, 0);
		assert.ok(projectionCalls > 0);
		assert.equal(opens, closes, "all read handles close once across both traversals");
		assert.equal(harness.clock.pending, 0);
	} finally { releaseFirstClose.resolve(); harness.dispose(); }
});

async function makePriceHistoryRoute(config) {
	const routes = [];
	const connectionCtx = {
		connection: { fetch: { register(route) { routes.push(route); return () => {}; } } },
		get() { return undefined; },
		effect(effect) { effect(); }
	};
	await applyHost({ sessionProjections: { register() {} }, inject(_dependencies, callback) { callback(connectionCtx); } }, config);
	const route = routes.find((candidate) => candidate.path === "/api/usage-scope/getPriceHistory");
	assert.ok(route, "Host registers the price history route on the shared /api registry");
	assert.deepEqual(Array.from(route.methods), ["POST"]);
	assert.equal(route.requestBody, "buffered");
	return route;
}

const PRICE_HISTORY_RPC = { type: "client-request", rpcId: "rpc-price-history", method: "usage-scope/getPriceHistory", payload: {} };

test("the price history route answers with prices only, from the table that the ledger uses", async () => {
	const overridePricing = { "my-model": { cny: { peak: { cacheHit: 1, cacheMiss: 2, output: 3 }, valley: { cacheHit: 1, cacheMiss: 2, output: 3 } } } };
	const route = await makePriceHistoryRoute({
		enableCost: true, cnyEnabled: true, usdEnabled: false, overridePricing, peakHours: [9],
		balance: { enabled: true, apiBase: "https://private.example/secret-base" },
		localCache: { enabled: true, sourceRoot: "C:\\secret\\sessions", cacheDir: "C:\\secret\\cache" }
	});
	const response = await makeRpcRequest(route, PRICE_HISTORY_RPC, "getPriceHistory");
	assert.equal(response.status, 200);
	const text = await response.text();
	const message = JSON.parse(text);
	assert.equal(message.type, "server-response");
	assert.equal(message.rpcId, "rpc-price-history");
	assert.equal(message.result.ok, true);
	assert.deepEqual(message.result.value, JSON.parse(JSON.stringify(priceHistory(mergePricing(overridePricing), ["CNY"]))));
	assert.deepEqual(Object.keys(message.result.value), ["currencies", "models"]);
	assert.doesNotMatch(text, /secret|private\.example|peakHours|sourceRoot|apiKeyEnv/);
});

test("the price history route rejects invalid requests like the other routes", async () => {
	const route = await makePriceHistoryRoute({ enableCost: true, cnyEnabled: true });
	for (const [name, body] of [
		["no JSON", "not json"],
		["null", "null"],
		["no type", { ...PRICE_HISTORY_RPC, type: undefined }],
		["a response envelope", { ...PRICE_HISTORY_RPC, type: "server-response" }],
		["no rpcId", { ...PRICE_HISTORY_RPC, rpcId: undefined }],
		["a numeric rpcId", { ...PRICE_HISTORY_RPC, rpcId: 7 }],
		["another method", { ...PRICE_HISTORY_RPC, method: "usage-scope/getUsageScopes" }]
	]) {
		const response = await makeRpcRequest(route, body, "getPriceHistory");
		assert.equal(response.status, 400, name);
		assert.doesNotMatch(await response.text(), /deepseek/, name);
	}
});

test("price history leaves the billing projection state, wire view and version unchanged", async () => {
	const projection = await makeBillingProjection({ usdEnabled: true });
	assert.equal(projection.stateVersion, 10);
	const state = projection.init(undefined, 0);
	assert.deepEqual(Object.keys(state).sort(), ["cumulative", "pricingKnown", "today", "todayStamp", "unpricedSampleCount", "usage"]);
	assert.deepEqual(Object.keys(state.usage).sort(), ["currentModel", "currentProvider", "incompleteSampleCount", "inheritedEventCount",
		"last", "reasoningReported", "tokens", "unreportedReasoningSampleCount", "usageFatal", "usageKnown"]);
	assert.deepEqual(Object.keys(projection.wire.view(state)).sort(), ["balanceEnabled", "cumulative", "currencies", "enabled",
		"peakHours", "pricingKnown", "publicHolidaySpans", "reasoningReported", "today", "usageKnown"]);
});
