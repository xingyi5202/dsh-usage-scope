import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import { holidaySpansForClient } from "../lib/billing-calendar/index.js";
import { PRICE_HISTORY, PRICE_NOTICES, mergePricing, priceHistory } from "../lib/pricing.js";

const source = await readFile(new URL("../lib/client.js", import.meta.url), "utf8");

function loadBalanceTestApi(reactOverride, initialTime = Date.UTC(2026, 9, 10, 12), browser = {}) {
	let clientExports;
	let testTimeZone = "UTC";
	const testIntl = Object.create(Intl);
	testIntl.DateTimeFormat = function (locales, options) {
		return new Intl.DateTimeFormat(locales, options ?? { timeZone: testTimeZone });
	};
	const instrumented = source.replace(
		"\n\t\tfunction apply(ctx)",
		"\n\t\texports.__balanceTestApi = { subscribeBalance, refreshBalance, balanceEntries, refreshTasks, selectedProviderFromProjection, invalidateBalanceEntries, invalidateRemovedSessionBalance, BillingStatus, apply, parseUsageScopes, zoneAmountText, compactSingleText, compactPairText, compactAriaLabel, compactSubagentsText, compactSubagentsAriaLabel, cacheHitFromTokens, firstAvailableBalanceCurrency, balanceDisplayStatus, layoutModeForWidth, computeDetailPosition, formatCacheHit, formatTokenCount, zoneTokenRows, ZONE_CSS, ZONE_DOCK_ORDER, usageScopesSnapshot, subscribeUsageScopes, refreshUsageScopesPart, requestUsageScopesRefresh, usageScopesEntries, PriceHistoryView, parsePriceHistory, formatRate, formatPriceDate, priceTimeAxis, priceStepPath, zh, en, bindBalanceRpc(fn) { callGetBalance = fn; }, bindUsageScopesRpc(fn) { callGetUsageScopes = fn; }, bindPriceHistoryRpc(fn) { callGetPriceHistory = fn; } };\n\t\tfunction apply(ctx)"
	);
	assert.notEqual(instrumented, source, "balance test hook insertion point should exist");
	let now = initialTime;
	let nextTimerId = 1;
	const timers = new Map();
	const fakeSetTimeout = (callback, delay = 0) => {
		const id = nextTimerId++;
		timers.set(id, { callback, at: now + Math.max(0, Number(delay) || 0) });
		return id;
	};
	const fakeClearTimeout = (id) => timers.delete(id);
	class FakeDate extends Date {
		constructor(...args) { super(...(args.length === 0 ? [now] : args)); }
		static now() { return now; }
	}
	const react = reactOverride ?? {
		useState(initial) { return [typeof initial === "function" ? initial() : initial, () => {}]; },
		useEffect(effect) { return effect(); },
		useLayoutEffect() {},
		useRef(initial) { return { current: initial }; },
		createElement(type, props, ...children) { return { type, props: props ?? {}, children }; }
	};
	vm.runInNewContext(instrumented, {
		window: { __ModuleLoader__: { load: ({ factory }) => { clientExports = factory(() => react); } }, ...browser.window },
		...(browser.document ? { document: browser.document } : {}),
		AbortController,
		Intl: testIntl,
		Date: FakeDate,
		setTimeout: fakeSetTimeout,
		clearTimeout: fakeClearTimeout
	});
	async function advance(ms = 0) {
		const end = now + ms;
		let idleTurns = 0;
		for (;;) {
			const due = [...timers.entries()]
				.filter(([, timer]) => timer.at <= end)
				.sort((left, right) => left[1].at - right[1].at || left[0] - right[0])[0];
			if (!due) {
				if (idleTurns > 0) break;
				for (let i = 0; i < 5; i += 1) await Promise.resolve();
				await new Promise((resolve) => setImmediate(resolve));
				idleTurns += 1;
				continue;
			}
			const [id, timer] = due;
			timers.delete(id);
			now = timer.at;
			timer.callback();
			for (let i = 0; i < 5; i += 1) await Promise.resolve();
			await new Promise((resolve) => setImmediate(resolve));
			idleTurns = 0;
		}
		now = end;
	}
	return { api: clientExports.__balanceTestApi, advance, timers, setTimeZone(value) { testTimeZone = value; } };
}

function installClientEvents(api, rpcCall) {
	const remoteListeners = new Map();
	const localListeners = new Map();
	const cleanups = [];
	const ctx = {
		connection: { rpc: { call: rpcCall } },
		remote: {
			$on(event, listener) {
				const listeners = remoteListeners.get(event) ?? new Set();
				listeners.add(listener);
				remoteListeners.set(event, listeners);
				return () => listeners.delete(listener);
			}
		},
		on(event, listener) {
			const listeners = localListeners.get(event) ?? new Set();
			listeners.add(listener);
			localListeners.set(event, listeners);
			return () => listeners.delete(listener);
		},
		effect(effect) {
			const cleanup = effect();
			if (typeof cleanup === "function") cleanups.push(cleanup);
		},
		locale: { register() { return () => {}; } },
		slots: { inject() {}, register() {} }
	};
	api.apply(ctx);
	return {
		ctx,
		cleanups,
		emitRemote(event, ...args) { for (const listener of remoteListeners.get(event) ?? []) listener(...args); },
		emitLocal(event, ...args) { for (const listener of localListeners.get(event) ?? []) listener(...args); }
	};
}

test("client preserves DSH native stats and registers a separate billing cell", () => {
	assert.match(source, /id: "usage-scope-billing"/);
	assert.doesNotMatch(source, /id: "stats"/);
	assert.doesNotMatch(source, /priority: -1/);
});

test("balance RPC polling is gated by the Host balanceEnabled projection flag", () => {
	assert.match(source, /const balanceEnabled = ledgerVal !== null && ledgerVal !== void 0 && ledgerVal\.balanceEnabled === true/);
	assert.match(source, /if \(!enabled \|\| !balanceEnabled\)/);
	assert.match(source, /useProjection\("modelSelection"\)/);
	assert.match(source, /getBalance", \{ sessionId \}, controller\.signal/);
});

test("multiple rows for one Session share one balance RPC and a different Session gets isolated state", async () => {
	const { api, advance } = loadBalanceTestApi();
	const calls = [];
	api.bindBalanceRpc(async (_channel, _endpoint, payload, signal) => {
		calls.push({ sessionId: payload.sessionId, signal });
		return { ok: true, value: { enabled: true, provider: "deepseek-account", balances: { CNY: 8.5, USD: null }, error: null } };
	});
	const first = [];
	const second = [];
	const other = [];
	const releaseFirst = api.subscribeBalance("session-a", "deepseek-account", (value) => first.push(value));
	const releaseSecond = api.subscribeBalance("session-a", "deepseek-account", (value) => second.push(value));
	await advance(0);
	assert.equal(calls.length, 1);
	assert.equal(first.at(-1).balances.CNY, 8.5);
	assert.equal(second.at(-1).sessionId, "session-a");
	const releaseOther = api.subscribeBalance("session-b", "deepseek-account", (value) => other.push(value));
	await advance(0);
	assert.equal(calls.length, 2);
	assert.deepEqual(calls.map((call) => call.sessionId), ["session-a", "session-b"]);
	assert.equal(other.at(-1).sessionId, "session-b");
	releaseFirst();
	assert.equal(api.balanceEntries.has("session-a"), true, "the remaining same-Session row keeps the shared entry alive");
	releaseSecond();
	releaseOther();
	assert.equal(api.balanceEntries.size, 0);
});

test("provider changes invalidate the generation and ignore a late prior-provider response", async () => {
	const { api, advance } = loadBalanceTestApi();
	let resolveOld;
	const calls = [];
	api.bindBalanceRpc((_channel, _endpoint, payload, signal) => {
		calls.push({ payload, signal });
		if (calls.length === 1) return new Promise((resolve) => { resolveOld = resolve; });
		return Promise.resolve({ ok: true, value: { enabled: true, provider: "deepseek-official", balanceGeneration: 1, balances: { CNY: null, USD: 3.2 }, error: null } });
	});
	const oldValues = [];
	const newValues = [];
	const releaseOld = api.subscribeBalance("session-switch", "deepseek-account", (value) => oldValues.push(value));
	await advance(0);
	const entry = api.balanceEntries.get("session-switch");
	const generation = entry.generation;
	const oldSignal = calls[0].signal;
	assert.equal(oldValues.at(-1).loading, true);
	const releaseNew = api.subscribeBalance("session-switch", "deepseek-official", (value) => newValues.push(value));
	assert.ok(entry.generation > generation);
	assert.equal(oldSignal.aborted, true);
	assert.equal(newValues.at(-1), null, "old provider balance is cleared immediately");
	await advance(0);
	assert.equal(calls.length, 2);
	assert.equal(newValues.at(-1).provider, "deepseek-official");
	resolveOld({ ok: true, value: { enabled: true, provider: "deepseek-account", balances: { CNY: 88, USD: null }, error: null } });
	await advance(0);
	assert.equal(api.balanceEntries.get("session-switch").value.balances.USD, 3.2);
	assert.doesNotMatch(JSON.stringify(newValues), /88/);
	releaseOld();
	releaseNew();
});

test("session unmount cancels its RPC and discards a later result", async () => {
	const { api, advance } = loadBalanceTestApi();
	let resolvePending;
	let signal;
	const values = [];
	api.bindBalanceRpc((_channel, _endpoint, _payload, requestSignal) => {
		signal = requestSignal;
		return new Promise((resolve) => { resolvePending = resolve; });
	});
	const release = api.subscribeBalance("unmount-session", null, (value) => values.push(value));
	await advance(0);
	release();
	assert.equal(signal.aborted, true);
	assert.equal(api.balanceEntries.has("unmount-session"), false);
	resolvePending({ ok: true, value: { enabled: true, provider: "deepseek-official", balanceGeneration: 1, balances: { CNY: 90, USD: 1 }, error: null } });
	await advance(0);
	assert.equal(api.balanceEntries.has("unmount-session"), false);
	assert.doesNotMatch(JSON.stringify(values), /90/);
});

test("an indefinitely pending RPC times out, releases the scheduler, and permits a later refresh", async () => {
	const { api, advance } = loadBalanceTestApi();
	let calls = 0;
	const values = [];
	api.bindBalanceRpc(() => { calls += 1; return new Promise(() => {}); });
	const release = api.subscribeBalance("timeout-session", "deepseek-official", (value) => values.push(value));
	await advance(0);
	assert.equal(calls, 1);
	await advance(165_000);
	const entry = api.balanceEntries.get("timeout-session");
	assert.equal(entry.value.error, "rpc-timeout");
	assert.equal(entry.value.loading, false);
	assert.equal(api.refreshTasks.get("balance:timeout-session").inFlight, false);
	await advance(135_000);
	assert.equal(calls, 2, "the normal periodic refresh is available after timeout");
	release();
});

test("successful balances expire before a hung refresh can leave the old value visible", async () => {
	const { api, advance } = loadBalanceTestApi();
	let calls = 0;
	const values = [];
	api.bindBalanceRpc(() => {
		calls += 1;
		if (calls === 1) return Promise.resolve({ ok: true, value: { enabled: true, provider: "deepseek-account", balances: { CNY: 7, USD: null }, error: null } });
		return new Promise(() => {});
	});
	const release = api.subscribeBalance("stale-session", "deepseek-account", (value) => values.push(value));
	await advance(0);
	assert.equal(api.balanceEntries.get("stale-session").value.balances.CNY, 7);
	await advance(300_000);
	assert.equal(calls, 2);
	const value = api.balanceEntries.get("stale-session").value;
	assert.ok(value === null || value.loading === true || value.balances.CNY === null);
	assert.doesNotMatch(JSON.stringify(values.slice(-2)), /"CNY":7/);
	release();
});

test("a Connection failure recovers on the next bounded periodic refresh", async () => {
	const { api, advance } = loadBalanceTestApi();
	let calls = 0;
	api.bindBalanceRpc(async () => {
		calls += 1;
		if (calls === 1) return { ok: false, error: { code: "connection-unavailable", message: "private transport detail" } };
		return { ok: true, value: { enabled: true, provider: "deepseek-official", balanceGeneration: 2, balances: { CNY: 1.25, USD: 0.4 }, error: null } };
	});
	const release = api.subscribeBalance("reconnect-session", "deepseek-official", () => {});
	await advance(0);
	assert.equal(api.balanceEntries.get("reconnect-session").value.balances.CNY, null);
	await advance(300_000);
	assert.equal(calls, 2);
	assert.equal(api.balanceEntries.get("reconnect-session").value.balances.CNY, 1.25);
	release();
});

test("official Host error without a generation settles as unavailable without retaining a balance", async () => {
	const { api, advance } = loadBalanceTestApi();
	api.bindBalanceRpc(async () => ({ ok: true, value: {
		enabled: true,
		provider: "deepseek-official",
		balances: { CNY: 91, USD: 7 },
		error: "private-route-inspection-detail"
	} }));
	const release = api.subscribeBalance("official-error-without-generation", "deepseek-official", () => {});
	await advance(0);
	const entry = api.balanceEntries.get("official-error-without-generation");
	assert.equal(entry.value.provider, "deepseek-official");
	assert.equal(entry.value.balanceGeneration, null, "an unverified result keeps no generation");
	assert.equal(entry.value.error, "balance-identity-unavailable");
	assert.equal(entry.value.balances.CNY, null);
	assert.equal(entry.value.balances.USD, null);
	assert.equal(entry.value.loading, false);
	assert.equal(entry.controller, null);
	assert.equal(api.refreshTasks.get("balance:official-error-without-generation").inFlight, false);
	assert.doesNotMatch(JSON.stringify(entry.value), /private-route-inspection-detail/);
	release();
});

test("same-provider route and credential notifications clear balances before refreshing", async () => {
	const { api, advance } = loadBalanceTestApi();
	let calls = 0;
	const client = installClientEvents(api, async () => {
		calls += 1;
		return { ok: true, value: {
			enabled: true,
			provider: "deepseek-official",
			balanceGeneration: calls,
			balances: { CNY: calls, USD: null },
			error: null
		} };
	});
	const values = [];
	const release = api.subscribeBalance("same-provider-route", "deepseek-official", (value) => values.push(value));
	await advance(0);
	const entry = api.balanceEntries.get("same-provider-route");
	assert.equal(entry.value.balances.CNY, 1);
	client.emitRemote("settings/document-updated", { namespace: "llm-deepseek-api-key" });
	assert.equal(entry.value, null, "same-provider endpoint/apiKeyEnv edits clear the old balance immediately");
	await advance(300);
	assert.equal(entry.value.balanceGeneration, 2);
	client.emitRemote("credentials/reference-updated", "PRIVATE_REFERENCE_NAME");
	assert.equal(entry.value, null, "credential rotation clears an official balance without storing the reference");
	assert.doesNotMatch(JSON.stringify(entry), /PRIVATE_REFERENCE_NAME/);
	await advance(300);
	assert.equal(entry.value.balanceGeneration, 3);
	release();
});

test("removed Sessions discard their balance and ignore a late RPC response", async () => {
	const { api, advance } = loadBalanceTestApi();
	let resolvePending;
	const client = installClientEvents(api, () => new Promise((resolve) => { resolvePending = resolve; }));
	const sessionId = "removed-session-balance";
	const release = api.subscribeBalance(sessionId, "deepseek-official", () => {});
	await advance(0);
	const entry = api.balanceEntries.get(sessionId);
	const oldSignal = entry.controller.signal;
	assert.equal(oldSignal.aborted, false);
	client.emitRemote("api-session/removed", sessionId);
	assert.equal(oldSignal.aborted, true);
	assert.equal(api.balanceEntries.has(sessionId), false);
	resolvePending({ ok: true, value: {
		enabled: true,
		provider: "deepseek-official",
		balanceGeneration: 2,
		balances: { CNY: 88, USD: null },
		error: null
	} });
	await advance(0);
	assert.equal(api.balanceEntries.has(sessionId), false);
	release();
});

test("connection reset clears balances and rebinds the RPC client before reconnect refresh", async () => {
	const { api, advance } = loadBalanceTestApi();
	let firstCalls = 0;
	let secondCalls = 0;
	const client = installClientEvents(api, async () => {
		firstCalls += 1;
		return { ok: true, value: { enabled: true, provider: "deepseek-official", balanceGeneration: 1, balances: { CNY: 6, USD: null }, error: null } };
	});
	const entryValues = [];
	const release = api.subscribeBalance("reconnect-invalidates", "deepseek-official", (value) => entryValues.push(value));
	await advance(0);
	const entry = api.balanceEntries.get("reconnect-invalidates");
	assert.equal(entry.value.balances.CNY, 6);
	client.ctx.connection.rpc = { call: async () => {
		secondCalls += 1;
		return { ok: true, value: { enabled: true, provider: "deepseek-official", balanceGeneration: 2, balances: { CNY: 9, USD: null }, error: null } };
	} };
	client.emitLocal("connection/reset");
	assert.equal(entry.value, null);
	await advance(300);
	assert.equal(firstCalls, 1);
	assert.equal(secondCalls, 1);
	assert.equal(entry.value.balances.CNY, 9);
	release();
});

test("a late response after credential invalidation cannot overwrite the newer balance", async () => {
	const { api, advance } = loadBalanceTestApi();
	let oldResolve;
	let calls = 0;
	const client = installClientEvents(api, (_channel, _endpoint, _payload, signal) => {
		calls += 1;
		if (calls === 1) {
			return new Promise((resolve) => { oldResolve = resolve; });
		}
		return Promise.resolve({ ok: true, value: {
			enabled: true,
			provider: "deepseek-official",
			balanceGeneration: 8,
			balances: { CNY: 8, USD: null },
			error: null
		} });
	});
	const release = api.subscribeBalance("late-credential-rotation", "deepseek-official", () => {});
	await advance(0);
	const entry = api.balanceEntries.get("late-credential-rotation");
	const oldSignal = entry.controller.signal;
	client.emitRemote("credentials/reference-updated", "DO_NOT_RETAIN_THIS_REFERENCE");
	assert.equal(oldSignal.aborted, true);
	assert.equal(entry.value, null);
	await advance(300);
	assert.equal(calls, 2);
	assert.equal(entry.value.balances.CNY, 8);
	oldResolve({ ok: true, value: {
		enabled: true,
		provider: "deepseek-official",
		balanceGeneration: 7,
		balances: { CNY: 77, USD: null },
		error: null
	} });
	await advance(0);
	assert.equal(entry.value.balances.CNY, 8);
	assert.doesNotMatch(JSON.stringify(entry), /DO_NOT_RETAIN_THIS_REFERENCE/);
	release();
});

test("rapid official to account to official changes do not accept the first official response", async () => {
	const { api, advance } = loadBalanceTestApi();
	let firstResolve;
	let calls = 0;
	api.bindBalanceRpc(() => {
		calls += 1;
		if (calls === 1) return new Promise((resolve) => { firstResolve = resolve; });
		return Promise.resolve({ ok: true, value: {
			enabled: true,
			provider: "deepseek-official",
			balanceGeneration: 4,
			balances: { CNY: 4, USD: null },
			error: null
		} });
	});
	const releaseOfficial = api.subscribeBalance("rapid-aba", "deepseek-official", () => {});
	await advance(0);
	const entry = api.balanceEntries.get("rapid-aba");
	const releaseAccount = api.subscribeBalance("rapid-aba", "deepseek-account", () => {});
	const releaseOfficialAgain = api.subscribeBalance("rapid-aba", "deepseek-official", () => {});
	firstResolve({ ok: true, value: {
		enabled: true,
		provider: "deepseek-official",
		balanceGeneration: 3,
		balances: { CNY: 33, USD: null },
		error: null
	} });
	await advance(0);
	assert.equal(calls, 2);
	assert.equal(entry.value.provider, "deepseek-official");
	assert.equal(entry.value.balances.CNY, 4);
	assert.equal(entry.value.balances.CNY === 33, false);
	releaseOfficial();
	releaseAccount();
	releaseOfficialAgain();
});

test("disabled balances do not subscribe to balance RPC polling", () => {
	const cleanups = [];
	const react = {
		useState(initial) { return [typeof initial === "function" ? initial() : initial, () => {}]; },
		useEffect(effect) { const cleanup = effect(); if (typeof cleanup === "function") cleanups.push(cleanup); },
		useLayoutEffect() {},
		useRef(initial) { return { current: initial }; },
		createElement(type, props, ...children) { return { type, props: props ?? {}, children }; }
	};
	const { api, timers } = loadBalanceTestApi(react);
	let balanceCalls = 0;
	api.bindBalanceRpc(async () => { balanceCalls += 1; return { ok: true, value: {} }; });
	const view = api.BillingStatus({
		useProjection(name) {
			return name === "billingLedger"
				? { enabled: true, balanceEnabled: false, currencies: ["CNY"], peakHours: [], publicHolidaySpans: [], cumulative: { CNY: 1, USD: 0 }, today: { CNY: 0, USD: 0 }, pricingKnown: true }
				: { next: null, lastUsed: null };
		},
		t: (key) => key,
		sessionId: "disabled-balance-session"
	});
	assert.ok(view);
	assert.equal(balanceCalls, 0);
	for (const cleanup of cleanups) cleanup();
	assert.equal(timers.size, 0);
});

test("pricing-period labels use only the official bilingual names", () => {
	for (const label of ["空闲时段", "高峰时段", "OFF-PEAK", "PEAK"]) assert.match(source, new RegExp(label));
	assert.doesNotMatch(source, /梁文[峰谷]/);
});

test("current-period calculation mirrors the fixed Beijing weekday and holiday rule", () => {
	assert.match(source, /timeEpochMs \+ 8 \* 60 \* 60 \* 1000/);
	assert.match(source, /beijingDay === 0 \|\| beijingDay === 6/);
	assert.match(source, /beijingDate <= span\.endDate/);
	assert.match(source, /currentPeriodStatus\(now, ledgerVal\.peakHours, ledgerVal\.publicHolidaySpans\)/);
	assert.match(source, /peakHours\.includes\(beijingTime\.getUTCHours\(\)\)/);
});

test("browser current-period logic honors Host-supplied holiday spans", () => {
	let clientExports;
	const instrumented = source.replace(
		"\n\t\t// ---- plugin-owned locale templates ----",
		"\n\t\texports.__currentPeriodStatusForTest = currentPeriodStatus;\n\t\t// ---- plugin-owned locale templates ----"
	);
	assert.notEqual(instrumented, source, "test hook insertion point should exist");
	vm.runInNewContext(instrumented, {
		window: {
			__ModuleLoader__: {
				load: ({ factory }) => {
					clientExports = factory(() => ({}));
				}
			}
		}
	});

	const peakHours = [9, 10, 11, 14, 15, 16, 17];
	const hostHolidaySpans = [{ startDate: "2026-09-25", endDate: "2026-09-27" }];
	assert.equal(clientExports.__currentPeriodStatusForTest(Date.UTC(2026, 8, 25, 1), peakHours, hostHolidaySpans).band, "valley");
	assert.equal(clientExports.__currentPeriodStatusForTest(Date.UTC(2026, 8, 28, 1), peakHours, hostHolidaySpans).band, "peak");

	const currentPeriodStatus = clientExports.__currentPeriodStatusForTest;
	const bundledSpans = holidaySpansForClient();
	for (const date of ["2027-01-02", "2027-02-05", "2027-04-03", "2027-05-01", "2027-06-09", "2027-09-15", "2027-10-01"]) {
		const status = currentPeriodStatus(Date.parse(`${date}T09:00:00+08:00`), peakHours, bundledSpans);
		assert.equal(status.dayType, "holiday", `${date} holiday takes precedence over weekend`);
		assert.equal(status.band, "valley");
	}
	const dragonBoat = currentPeriodStatus(Date.parse("2027-06-09T09:00:00+08:00"), peakHours, bundledSpans);
	assert.equal(dragonBoat.name, "端午节");
	assert.equal(dragonBoat.nameEn, "Dragon Boat Festival");
	const makeupWeekend = currentPeriodStatus(Date.parse("2027-02-14T09:00:00+08:00"), peakHours, bundledSpans);
	assert.equal(makeupWeekend.dayType, "weekend");
	assert.equal(makeupWeekend.band, "valley");
	const unknownYear = currentPeriodStatus(Date.parse("2028-01-03T09:00:00+08:00"), peakHours, bundledSpans);
	assert.equal(unknownYear.dayType, "weekday");
	assert.equal(unknownYear.band, "peak");
});

test("currency formatting truncates at display boundaries and handles defensive inputs", () => {
	let clientExports;
	const instrumented = source.replace(
		"\n\t\tfunction formatAmount(",
		"\n\t\texports.__formatAmountForTest = formatAmount;\n\t\tfunction formatAmount("
	);
	assert.notEqual(instrumented, source, "test hook insertion point should exist");
	vm.runInNewContext(instrumented, {
		window: {
			__ModuleLoader__: {
				load: ({ factory }) => {
					clientExports = factory(() => ({}));
				}
			}
		}
	});

	const format = clientExports.__formatAmountForTest;
	assert.equal(format(12.34, "CNY", 2), "¥12.34"); // exact cent
	assert.equal(format(12.349, "CNY", 2), "¥12.34"); // below the next cent
	assert.equal(format(12.350001, "USD", 2), "$12.35"); // above the display boundary
	assert.equal(format(1.005, "USD", 2), "$1.00");
	assert.equal(format(0.009999, "CNY", 2), "¥0.00"); // very small positive amount
	assert.equal(format(0, "USD", 2), "$0.00");
	assert.equal(format(Number.NaN, "USD", 2), "$0.00");
	assert.equal(format(Number.POSITIVE_INFINITY, "USD", 2), "$0.00");
	assert.equal(format(-0.01, "USD", 2), "$0.00");
});

test("usage scopes parser preserves Host statuses and never converts unknown or unavailable into zero", () => {
	const { api } = loadBalanceTestApi();
	const payload = {
		date: "2026-11-08",
		timeZone: "Europe/Paris",
		generatedAt: 123456,
		session: {
			status: "ready",
			cumulative: { CNY: 1.25, USD: 0.2 },
			today: { CNY: 0.5, USD: 0.1 },
			tokens: { uncachedInput: 10, cacheRead: 20, cacheWrite: 0, output: 5, reasoning: 2 },
			cacheHit: 0.5,
			pricingKnown: true,
			usageKnown: true
		},
		tree: {
			status: "partial",
			cumulative: { CNY: 3.4, USD: 0.47 },
			today: { CNY: 1.2, USD: 0.17 },
			tokens: { uncachedInput: 30, cacheRead: 40, cacheWrite: 0, output: 15, reasoning: 3 },
			cacheHit: 0.6,
			pricingKnown: false,
			usageKnown: true,
			complete: false,
			observedPricingKnown: true,
			observedUsageKnown: true,
			hasDescendants: true,
			coordinatorDirect: {
				cumulative: { CNY: 2.4, USD: 0.33 },
				today: { CNY: 0.7, USD: 0.09 },
				tokens: { uncachedInput: 20, cacheRead: 30, cacheWrite: 0, output: 10, reasoning: 2 }
			},
			subagentsAggregate: {
				cumulative: { CNY: 1, USD: 0.14 },
				today: { CNY: 0.5, USD: 0.08 },
				tokens: { uncachedInput: 10, cacheRead: 10, cacheWrite: 0, output: 5, reasoning: 1 },
				pricingKnown: true,
				usageKnown: true,
				status: "partial"
			},
			diagnostics: { external: true, unreadable: false }
		},
		local: {
			status: "unknown",
			today: { CNY: 9.22, USD: 1.38 },
			tokens: null,
			cacheHit: null,
			pricingKnown: false,
			usageKnown: true,
			sessionCount: 30
		}
	};
	const parsed = api.parseUsageScopes(payload);
	assert.equal(parsed.date, "2026-11-08");
	assert.equal(parsed.timeZone, "Europe/Paris");
	assert.equal(parsed.generatedAt, 123456);
	assert.equal(parsed.session.status, "ready");
	assert.equal(parsed.session.cumulative.CNY, 1.25);
	assert.equal(parsed.session.cumulative.USD, 0.2);
	assert.equal(parsed.tree.status, "partial");
	assert.equal(parsed.tree.complete, false);
	assert.equal(parsed.tree.hasDescendants, true);
	assert.equal(parsed.tree.observedPricingKnown, true);
	assert.equal(parsed.tree.observedUsageKnown, true);
	assert.equal(parsed.tree.subagentsAggregate.pricingKnown, true);
	assert.equal(parsed.tree.subagentsAggregate.usageKnown, true);
	assert.equal(parsed.tree.subagentsAggregate.status, "partial");
	assert.equal(parsed.tree.coordinatorDirect.cumulative.CNY, 2.4);
	assert.equal(parsed.tree.subagentsAggregate.today.USD, 0.08);
	assert.equal(parsed.tree.diagnostics.external, true);
	assert.equal(parsed.local.status, "unknown");
	assert.equal(parsed.local.sessionCount, 30);
	assert.equal(parsed.session.tokens.reasoning, 2);
	assert.equal(parsed.tree.tokens.cacheRead, 40);

	const unavailable = api.parseUsageScopes(null, "rpc-error");
	assert.equal(unavailable.session.status, "unavailable");
	assert.equal(unavailable.tree.status, "unavailable");
	assert.equal(unavailable.local.status, "unavailable");
	assert.equal(unavailable.session.cumulative, null);
	assert.equal(unavailable.tree.cumulative, null);
	assert.equal(unavailable.local.today, null);
});

test("usage scopes amount presentation is status-aware and never fabricates zero", () => {
	const { api } = loadBalanceTestApi();
	const t = (key) => key === "usageScope.valueSeparator" ? " · " : key;
	assert.equal(api.zoneAmountText("ready", { CNY: 12.34, USD: 1.5 }, ["CNY", "USD"], t), "¥12.34 · $1.50");
	assert.equal(api.zoneAmountText("partial", { CNY: 12.34, USD: 1.5 }, ["CNY"], t), "¥12.34");
	assert.equal(api.zoneAmountText("unknown", { CNY: 12.34 }, ["CNY"], t), "usageScope.costUnknown");
	assert.equal(api.zoneAmountText("unavailable", null, ["CNY"], t), "usageScope.status.unavailable");
	assert.equal(api.zoneAmountText("loading", null, ["CNY"], t), "usageScope.status.loading");
	assert.equal(api.zoneAmountText("ready", { CNY: null }, ["CNY"], t), "usageScope.dailyCostUnavailable");
	assert.equal(api.formatCacheHit(0.12345), "12.34%");
	assert.equal(api.formatCacheHit(null), null);
});

test("compact summaries use the first configured currency and never fabricate zero", () => {
	const { api } = loadBalanceTestApi();
	const t = (key) => key === "usageScope.compact.separator" ? " / " : key === "usageScope.valueSeparator" ? " · " : key;
	assert.equal(api.compactSingleText("ready", { USD: 1.25, CNY: 9.2 }, "USD", t), "$1.25");
	assert.equal(api.compactPairText("ready", { USD: 1.25 }, { USD: 0.5 }, "USD", t), "$1.25 / $0.50");
	assert.equal(api.compactSingleText("partial", { USD: 1.25 }, "USD", t), "$1.25");
	assert.equal(api.compactSingleText("unknown", { USD: 1.25 }, "USD", t), "usageScope.compact.unknown");
	assert.equal(api.compactSingleText("unavailable", { USD: 1.25 }, "USD", t), "usageScope.compact.unavailable");
	assert.equal(api.compactSingleText("loading", null, "USD", t), "usageScope.compact.loading");
	assert.equal(api.compactSingleText("disabled", null, "USD", t), "usageScope.compact.disabled");
	assert.equal(api.compactSingleText("ready", { USD: 1.25 }, null, t), "usageScope.compact.unavailable");
	assert.equal(api.compactSubagentsText({ hasDescendants: false, complete: true }, "ready", "USD", t), "usageScope.compact.notUsed");
	assert.equal(api.compactSubagentsText({ hasDescendants: true, complete: true, cumulative: { USD: 99 }, today: { USD: 99 }, subagentsAggregate: { cumulative: { USD: 1.25 }, today: { USD: 0.5 }, pricingKnown: true, usageKnown: true, status: "ready" } }, "ready", "USD", t), "$1.25 / $0.50");
	assert.equal(api.compactSubagentsText({ hasDescendants: null, subagentsAggregate: { cumulative: { USD: 1.25 }, today: { USD: 0.5 } } }, "ready", "USD", t), "usageScope.compact.unknown");
	assert.equal(api.compactSubagentsText({ hasDescendants: null, subagentsAggregate: { cumulative: { USD: 1.25 }, today: { USD: 0.5 } } }, "unknown", "USD", t), "usageScope.compact.unknown");
	assert.equal(api.compactSubagentsAriaLabel({ hasDescendants: false, complete: true }, "ready", "USD", t), "usageScope.compact.subagents: usageScope.compact.notUsed");
	assert.equal(api.cacheHitFromTokens({ uncachedInput: 1, cacheRead: 9, cacheWrite: 0 }), 0.9);
	assert.equal(api.cacheHitFromTokens({ uncachedInput: 0, cacheRead: 0, cacheWrite: 0 }), null);
	assert.match(source, /"usageScope\.compact\.subagents": "子智能体"/);
	assert.match(source, /"usageScope\.scope\.subagents": "子智能体"/);
	assert.equal(
		api.compactAriaLabel("local", "ready", null, { USD: 1.25 }, "USD", t),
		"usageScope.compact.local: usageScope.compact.aria.local"
	);
	assert.equal(
		api.zoneAmountText("ready", { CNY: 1.25, USD: 0.2 }, ["USD", "CNY"], t),
		"$0.20 · ¥1.25"
	);
});

test("Subagents compact and aggregate values are non-overlapping with Session", () => {
	const { api } = loadBalanceTestApi();
	const t = (key) => key === "usageScope.compact.separator" ? " / " : key;
	const parsed = api.parseUsageScopes({
		date: "2026-11-08",
		timeZone: "Europe/Paris",
		session: {
			status: "ready",
			cumulative: { CNY: 1.25, USD: 0.2 },
			today: { CNY: 0.75, USD: 0.1 },
			tokens: { uncachedInput: 20, cacheRead: 30, cacheWrite: 0, output: 10, reasoning: 2 },
			cacheHit: 0.6,
			pricingKnown: true,
			usageKnown: true
		},
		tree: {
			status: "ready",
			cumulative: { CNY: 3.4, USD: 0.47 },
			today: { CNY: 1.2, USD: 0.17 },
			tokens: { uncachedInput: 30, cacheRead: 40, cacheWrite: 0, output: 15, reasoning: 3 },
			cacheHit: 0.57,
			pricingKnown: true,
			usageKnown: true,
			observedPricingKnown: true,
			observedUsageKnown: true,
			complete: true,
			hasDescendants: true,
			subagentsAggregate: {
				cumulative: { CNY: 2.15, USD: 0.27 },
				today: { CNY: 0.45, USD: 0.07 },
				tokens: { uncachedInput: 10, cacheRead: 10, cacheWrite: 0, output: 5, reasoning: 1 },
				pricingKnown: true,
				usageKnown: true,
				status: "ready"
			}
		},
		local: { status: "ready", today: { CNY: 0, USD: 0 }, tokens: null, cacheHit: null, pricingKnown: true, usageKnown: true, sessionCount: 0 }
	});
	assert.equal(api.compactSubagentsText(parsed.tree, "ready", "USD", t), "$0.27 / $0.07");
	assert.equal(api.compactSubagentsText(parsed.tree, "ready", "USD", t).includes("$0.47"), false);
	assert.equal(api.cacheHitFromTokens(parsed.tree.subagentsAggregate.tokens), 0.5);
	assert.equal(parsed.session.tokens.uncachedInput + parsed.tree.subagentsAggregate.tokens.uncachedInput, parsed.tree.tokens.uncachedInput);
	assert.ok(Math.abs((parsed.session.cumulative.USD + parsed.tree.subagentsAggregate.cumulative.USD) - parsed.tree.cumulative.USD) < 1e-12);
});

test("Balance display status requires an actual numeric amount and agrees across surfaces", () => {
	const { api } = loadBalanceTestApi();
	const currencies = ["CNY", "USD"];
	assert.equal(api.balanceDisplayStatus(true, true, null, currencies), "loading");
	assert.equal(api.balanceDisplayStatus(false, false, null, currencies), "disabled");
	assert.equal(api.balanceDisplayStatus(true, false, null, currencies), "unavailable");
	assert.equal(api.balanceDisplayStatus(true, false, { balances: { CNY: null, USD: null }, provider: "deepseek-account" }, currencies), "unavailable");
	assert.equal(api.balanceDisplayStatus(true, false, { balances: { CNY: null, USD: 0 }, provider: "deepseek-account" }, currencies), "ready");
	assert.equal(api.balanceDisplayStatus(true, false, { balances: { CNY: 8.5, USD: null }, provider: "deepseek-account" }, currencies), "ready");
	assert.equal(api.firstAvailableBalanceCurrency(currencies, { CNY: null, USD: 3.2 }), "USD");
	assert.equal(api.firstAvailableBalanceCurrency(currencies, { CNY: null, USD: null }), null);
	assert.equal(api.compactSingleText("unavailable", { CNY: null, USD: null }, "CNY", (key) => key), "usageScope.compact.unavailable");
	assert.match(source, /const balanceStatus = balanceDisplayStatus\(balanceEnabled, balanceLoading, visibleBalance, currencies\)/);
	assert.match(source, /detailCard\("balance", t\("usageScope\.scope\.balance"\), balanceStatus/);
	assert.match(source, /visibleBalance\?\.provider \? t\("usageScope\.detail\.balanceSource"/);
});

test("usage scopes layout breakpoints are container thresholds, not viewport/sidebar state", () => {
	const { api } = loadBalanceTestApi();
	assert.equal(api.layoutModeForWidth(800), "medium");
	assert.equal(api.layoutModeForWidth(1000), "medium");
	assert.equal(api.layoutModeForWidth(799), "medium");
	assert.equal(api.layoutModeForWidth(400), "medium");
	assert.equal(api.layoutModeForWidth(399), "narrow");
	assert.match(api.ZONE_CSS, /container-type:inline-size/);
	assert.match(api.ZONE_CSS, /\.dsh-us-responsive\{container-type:inline-size/);
	assert.match(api.ZONE_CSS, /\.dsh-us-inset\{[^}]*padding:0 calc\(var\(--dsh-composer-side-clearance\) \+ 16px\)/);
	assert.doesNotMatch(api.ZONE_CSS, /\[data-usage-scope-zone\]\{[^}]*container-type/);
	assert.match(source, /className: "dsh-us-responsive"/);
	assert.match(source, /className: "dsh-us-inset"/);
	assert.match(api.ZONE_CSS, /@container \(min-width:400px\)/);
	assert.match(api.ZONE_CSS, /grid-template-columns:repeat\(2,minmax\(0,1fr\)\)/);
	assert.doesNotMatch(api.ZONE_CSS, /grid-template-columns:repeat\(4,minmax\(0,1fr\)\)/);
	assert.doesNotMatch(api.ZONE_CSS, /ZONE_WIDE_MIN|min-width:800px/);
	assert.doesNotMatch(source, /ZONE_WIDE_MIN|repeat\(4,minmax\(0,1fr\)\)/);
	assert.match(api.ZONE_CSS, /font-variant-numeric:tabular-nums/);
	assert.equal((source.match(/data-composer-dock/g) ?? []).length, 1);
	assert.doesNotMatch(source, /textOverflow|text-overflow|ellipsis/);
	assert.doesNotMatch(source, /closest\('\[data-slot|parentElement/);
	assert.doesNotMatch(source, /sidebar|innerWidth ===|innerWidth </);
	assert.doesNotMatch(source, /overflow-x\s*:/);
});

test("dock adapter orders the plugin after native items, not native content after the plugin", () => {
	const { api } = loadBalanceTestApi();
	assert.equal(api.ZONE_DOCK_ORDER, 1);
	assert.match(api.ZONE_CSS, /\[data-usage-scope-zone\]\{[^}]*order:1/);
	assert.match(api.ZONE_CSS, /flex-wrap:wrap/);
	assert.match(api.ZONE_CSS, /flex:1 1 100%/);
	assert.doesNotMatch(source, /ContextMeter|A6Bq1a|21%|nth-child|nextElementSibling|previousElementSibling/);

	// Observed DOM order in DSH: slot entries (activity, usage, plugin) followed
	// by the Context Meter sibling. CSS order 0 is native; the plugin is after
	// every native item, so native relative order is unchanged.
	const dockItems = [
		{ key: "native-activity", order: 0 },
		{ key: "native-usage", order: 0 },
		{ key: "plugin-zone", order: api.ZONE_DOCK_ORDER },
		{ key: "native-context", order: 0 }
	];
	const visualOrder = [...dockItems]
		.sort((left, right) => left.order - right.order)
		.map((item) => item.key);
	assert.deepEqual(visualOrder, [
		"native-activity",
		"native-usage",
		"native-context",
		"plugin-zone"
	]);
});

test("detail opening does not start a unique accounting computation path", () => {
	assert.match(source, /const usageScopeParts = \["session", "tree", "local"\]/);
	assert.match(source, /requestRefreshTask\(usageScopesRefreshKey\(sessionId, part\)\)/);
	assert.match(source, /subscribeUsageScopes\(sessionId, \(snapshot\) => setUsageSnapshot/);
	const triggerBlock = source.slice(source.indexOf("const zone = h"), source.indexOf("const detailRows ="));
	assert.doesNotMatch(triggerBlock, /requestRefreshTask|rpcFetchUsageScopes/);
});

test("detail positioning passes through a hidden first measurement and rAF settle", () => {
	const { api } = loadBalanceTestApi();
	const right = api.computeDetailPosition(
		{ left: 950, top: 300, width: 40, height: 40, bottom: 340 },
		{ width: 300, height: 180 },
		{ width: 1000, height: 800 }
	);
	assert.equal(right.placement, "below");
	assert.ok(right.left + right.width <= 988);
	const small = api.computeDetailPosition(
		{ left: 10, top: 180, width: 40, height: 40, bottom: 220 },
		{ width: 460, height: 500 },
		{ width: 320, height: 240 }
	);
	assert.ok(small.width <= 296);
	assert.ok(small.left >= 12);
	assert.ok(small.top >= 12);
	assert.ok(small.maxHeight >= 120);
	assert.match(source, /visibility: detailReady \? "visible" : "hidden"/);
	assert.match(source, /requestAnimationFrame/);
	assert.match(source, /const openDetail = \(\) =>/);
	assert.match(source, /setDetailPosition\(null\)/);
});

test("usage scopes detail positioning stays inside the viewport and flips near the bottom", () => {
	const { api } = loadBalanceTestApi();
	const below = api.computeDetailPosition(
		{ left: 400, top: 300, width: 100, height: 40, bottom: 340 },
		{ width: 300, height: 180 },
		{ width: 1000, height: 800 }
	);
	assert.equal(below.placement, "below");
	assert.ok(below.left >= 12);
	assert.ok(below.top >= 12);
	assert.ok(below.left + below.width <= 988);

	const above = api.computeDetailPosition(
		{ left: 400, top: 700, width: 100, height: 40, bottom: 740 },
		{ width: 300, height: 500 },
		{ width: 1000, height: 800 }
	);
	assert.equal(above.placement, "above");
	assert.ok(above.top >= 12);
	assert.ok(above.maxHeight >= 120);
});

test("detail positioning keeps the popup below a Desktop title bar", () => {
	const { api } = loadBalanceTestApi();
	const viewport = { width: 1280, height: 820, titlebar: 40 };
	const tall = { width: 600, height: 760 };
	// Above the trigger: the popup ends 8px over it and starts 12px under the title bar.
	const above = api.computeDetailPosition({ left: 400, top: 700, width: 600, height: 60, bottom: 760 }, tall, viewport);
	assert.equal(above.placement, "above");
	assert.equal(above.top, 52);
	assert.equal(above.maxHeight, 640);
	// A trigger in the upper part of the window leaves the room below it unchanged.
	const below = api.computeDetailPosition({ left: 400, top: 60, width: 600, height: 40, bottom: 100 }, { width: 600, height: 500 }, viewport);
	assert.equal(below.placement, "below");
	assert.equal(below.top, 108);
	assert.equal(below.maxHeight, 700);
});

test("progressive usage scopes deliver Session/Tree before Local Today resolves", async () => {
	const { api, advance } = loadBalanceTestApi();
	let releaseLocal;
	const localGate = new Promise((resolve) => { releaseLocal = resolve; });
	api.bindUsageScopesRpc(async (_base, _method, payload) => {
		if (payload.scopes.includes("local")) {
			await localGate;
			return {
				ok: true,
				value: {
					date: "2026-11-08",
					timeZone: "Europe/Paris",
					session: null,
					tree: null,
					local: {
						status: "ready",
						today: { CNY: 5, USD: 1 },
						tokens: null,
						cacheHit: null,
						pricingKnown: true,
						usageKnown: true,
						sessionCount: 4
					},
					generatedAt: 2
				}
			};
		}
		return {
			ok: true,
			value: {
				date: "2026-11-08",
				timeZone: "Europe/Paris",
				session: {
					status: "ready",
					cumulative: { CNY: 1, USD: 0.2 },
					today: { CNY: 0.5, USD: 0.1 },
					tokens: null,
					cacheHit: null,
					pricingKnown: true,
					usageKnown: true
				},
				tree: {
					status: "ready",
					cumulative: { CNY: 1, USD: 0.2 },
					today: { CNY: 0.5, USD: 0.1 },
					tokens: null,
					cacheHit: null,
					pricingKnown: true,
					usageKnown: true,
					complete: true,
					hasDescendants: false,
					diagnostics: {}
				},
				local: null,
				generatedAt: 1
			}
		};
	});
	const updates = [];
	const release = api.subscribeUsageScopes("progressive-session", (snapshot) => updates.push(snapshot));
	await advance(0);
	assert.ok(updates.some((snapshot) => snapshot.sessionValue?.session?.status === "ready" && snapshot.treeValue?.tree?.status === "ready" && snapshot.localValue === null));
	releaseLocal();
	await advance(0);
	assert.ok(updates.some((snapshot) => snapshot.sessionValue?.session?.status === "ready" && snapshot.treeValue?.tree?.status === "ready" && snapshot.localValue?.local?.today?.CNY === 5));
	release();
});

test("a Local Today failure does not erase fast Session/Tree data", async () => {
	const { api, advance } = loadBalanceTestApi();
	api.bindUsageScopesRpc(async (_base, _method, payload) => {
		if (payload.scopes.includes("local")) return { ok: false, error: { code: "rpc-error" } };
		return {
			ok: true,
			value: {
				date: "2026-11-08",
				timeZone: "Europe/Paris",
				session: {
					status: "ready",
					cumulative: { CNY: 1, USD: 0.2 },
					today: { CNY: 0.5, USD: 0.1 },
					tokens: null,
					cacheHit: null,
					pricingKnown: true,
					usageKnown: true
				},
				tree: {
					status: "ready",
					cumulative: { CNY: 1, USD: 0.2 },
					today: { CNY: 0.5, USD: 0.1 },
					tokens: null,
					cacheHit: null,
					pricingKnown: true,
					usageKnown: true,
					complete: true,
					hasDescendants: false,
					diagnostics: {}
				},
				local: null,
				generatedAt: 1
			}
		};
	});
	const updates = [];
	const release = api.subscribeUsageScopes("independent-session", (snapshot) => updates.push(snapshot));
	await advance(0);
	assert.ok(updates.some((snapshot) => snapshot.sessionValue?.session?.status === "ready" && snapshot.treeValue?.tree?.status === "ready"));
	assert.ok(updates.some((snapshot) => snapshot.sessionValue?.session?.status === "ready" && snapshot.treeValue?.tree?.status === "ready" && snapshot.localError !== null));
	release();
});

test("usage scopes compact Zone is on the accepted dock slot and removes the old private DOM layout", () => {
	assert.match(source, /name: "conversation\.composer\.dock"/);
	assert.match(source, /id: "usage-scope-billing"/);
	assert.match(source, /order: 10/);
	assert.match(source, /data-usage-scope-zone/);
	assert.match(source, /"data-plugin": "dsh-usage-scope"/);
	assert.match(source, /dsh-us-pills/);
	assert.doesNotMatch(source, /dsh-us-grid|dsh-us-header|dsh-us-card|dsh-us-period|dsh-us-date/);
	assert.match(source, /dsh-us-detail/);
	assert.match(source, /role: "dialog"/);
	assert.match(source, /Escape/);
	assert.match(source, /pointerdown/);
	assert.match(source, /aria-expanded/);
	assert.match(source, /createPortal/);
	assert.match(source, /aria-modal/);
	assert.match(source, /triggerRef\.current\?\.focus\?\./);
	assert.match(source, /panelRef\.current\?\.focus\?\./);
	assert.match(source, /usageScope\.detail\.disclaimer/);
	assert.doesNotMatch(source, /data-slot="conversation\.composer\.dock"/);
	assert.doesNotMatch(source, /usageScope\.currency|currencyLedgerSegment\(/);
});

test("usage scopes uses only the aggregate Host read model and the existing balance source", () => {
	assert.match(source, /usage-scope\/getUsageScopes/);
	assert.match(source, /callGetUsageScopes\(\s*"\/api",\s*"usage-scope\/getUsageScopes"/s);
	assert.match(source, /usageScopesSnapshot/);
	assert.match(source, /generatedAt/);
	assert.match(source, /usage-scope\/getBalance/);
	assert.doesNotMatch(source, /listDescendants|parentSession|childId/);
	assert.match(source, /usageScopesEntries\.get\(sessionId\) !== entry/);
	assert.match(source, /usageSnapshotMatchesSession/);
	assert.match(source, /usageSnapshot\?\.sessionId === sessionId/);
	assert.match(source, /usageScope\.detail\.transportError/);
	assert.match(source, /usageScope\.detail\.period/);
	assert.match(source, /const localCompact = compactSingleText\(localStatus, localScope\?\.today/);
});

test("dense detail uses a two-column wide layout with compact token grids and no-descendant suppression", () => {
	const { api } = loadBalanceTestApi();
	assert.match(api.ZONE_CSS, /\.dsh-us-detail\{[^}]*width:min\(600px/);
	assert.doesNotMatch(api.ZONE_CSS, /width:min\(620px/);
	assert.doesNotMatch(api.ZONE_CSS, /width:min\(820px/);
	assert.doesNotMatch(api.ZONE_CSS, /width:min\(820px/);
	assert.match(api.ZONE_CSS, /@container \(min-width:520px\)\{\.dsh-us-detail-grid\{grid-template-columns:repeat\(2,minmax\(0,1fr\)\)\}\}/);
	assert.match(api.ZONE_CSS, /\.dsh-us-token-list\{[^}]*display:grid/);
	assert.doesNotMatch(api.ZONE_CSS, /\.dsh-us-token-grid/);
	assert.match(source, /treeScope\?\.subagentsAggregate/);
	assert.match(source, /className: "dsh-us-detail-grid"/);
	assert.match(source, /className: "dsh-us-token-list"/);
	assert.match(source, /const detailCard =/);
	assert.match(source, /treeHasDescendants === false/);
	assert.match(source, /usageScope\.detail\.noDescendants/);
	assert.match(source, /sessionStatus === "ready" \? \[\]/);
	assert.match(source, /subagentsStatus === "ready" \? \[\]/);
	assert.match(source, /function compactSubagentsAriaLabel/);
	assert.match(source, /treeScope\?\.hasDescendants === false/);
	assert.match(source, /usageScope\.compact\.notUsed/);
	assert.match(source, /usageScope\.detail\.treeTotal/);
	assert.match(source, /const subagentsCard =/);
	assert.match(source, /detailCard\("subagents", t\("usageScope\.scope\.subagents"\), subagentsStatus, \[\], t\("usageScope\.detail\.noDescendants"\), null\)/);
	assert.match(source, /detailCard\("subagents", t\("usageScope\.scope\.subagents"\), subagentsStatus, \[\], t\("usageScope\.detail\.subagentsMembershipUnknown"\), null, null, subagentsPartial\)/);
	assert.match(source, /detailCard\("subagents", t\("usageScope\.scope\.subagents"\), subagentsStatus, subagentsDetailRows, subagentsNote, subagentsScope\?\.tokens, subagentsScope\?\.reasoningReported, subagentsPartial\)/);
	assert.match(source, /const treeTotal = treeHasDescendants === true/);
	assert.doesNotMatch(source, /treeScope\?\.coordinatorDirect/);
	assert.doesNotMatch(source, /detailCard\("subagents".*treeScope\?\.tokens/);
	assert.doesNotMatch(source, /detailCard\("subagents".*treeScope\?\.reasoningReported/);
	assert.doesNotMatch(source, /detailSection\(/);
});

test("usage scopes detail exposes Subagents aggregate values only in the detail surface", () => {
	const detailSection = source.indexOf("const detailRows =");
	const compactSection = source.indexOf("const sessionCompact =");
	assert.ok(compactSection >= 0);
	assert.ok(detailSection > compactSection);
	const compactSlice = source.slice(compactSection, detailSection);
	assert.doesNotMatch(compactSlice, /Coordinator Direct|Subagents Aggregate|usageScope\.token\.|cacheHit|sessionCount|detail\.coverage/);
	assert.match(source, /const subagentsScope = treeScope\?\.subagentsAggregate/);
	assert.match(source, /subagentsScope\?\.tokens/);
	assert.match(source, /usageScope\.scope\.subagents/);
	assert.match(source, /usageScope\.token\.reasoning/);
	assert.match(source, /const localNote =/);
	assert.match(source, /detailCard\("local", t\("usageScope\.scope\.local"\), localStatus, localDetailRows, localNote, localScope\?\.tokens, localScope\?\.reasoningReported\)/);
	assert.match(source, /const sessionNote =/);
	const balanceStart = source.indexOf("const balanceCompact =");
	const balanceEnd = source.indexOf("const compactPill =");
	assert.ok(balanceStart >= 0 && balanceEnd > balanceStart);
	assert.doesNotMatch(source.slice(balanceStart, balanceEnd), /usageScope\.label\.(cumulative|today)/);
});

test("compact Zone renders four scopes with status-aware values and no detail-only concepts", () => {
	const react = {
		Fragment: Symbol("Fragment"),
		useState(initial) { return [typeof initial === "function" ? initial() : initial, () => {}]; },
		useEffect(effect) { return effect(); },
		useLayoutEffect() {},
		useRef(initial) { return { current: initial }; },
		createElement(type, props, ...children) { return { type, props: props ?? {}, children }; }
	};
	const { api } = loadBalanceTestApi(react);
	const parsed = api.parseUsageScopes({
		date: "2026-11-08",
		timeZone: "Europe/Paris",
		generatedAt: 123456,
		session: {
			status: "ready",
			cumulative: { CNY: 9.2, USD: 1.25 },
			today: { CNY: 3.6, USD: 0.5 },
			tokens: null,
			cacheHit: 0.5,
			pricingKnown: true,
			usageKnown: true
		},
		tree: {
			status: "partial",
			cumulative: { CNY: 24.9, USD: 3.4 },
			today: { CNY: 8.8, USD: 1.2 },
			tokens: null,
			cacheHit: null,
			pricingKnown: false,
			usageKnown: true,
			complete: false,
			hasDescendants: true,
			observedPricingKnown: true,
			observedUsageKnown: true,
			subagentsAggregate: {
				cumulative: { CNY: 15.7, USD: 2.15 },
				today: { CNY: 5.2, USD: 0.7 },
				pricingKnown: true,
				usageKnown: true,
				status: "partial"
			},
			diagnostics: { external: true }
		},
		local: {
			status: "unknown",
			today: { CNY: 9.22, USD: 1.38 },
			tokens: null,
			cacheHit: null,
			pricingKnown: false,
			usageKnown: true,
			sessionCount: 30
		}
	});
	api.usageScopesEntries.set("zone-preview-session", {
		sessionId: "zone-preview-session",
		sessionValue: parsed, treeValue: parsed,
		localValue: parsed,
		sessionRefreshing: false, treeRefreshing: false,
		localRefreshing: false,
		sessionError: null, treeError: null,
		localError: null,
		listeners: new Set(),
		sessionRelease: null, treeRelease: null,
		localRelease: null
	});
	const view = api.BillingStatus({
		useProjection(name) {
			return name === "billingLedger"
				? {
					enabled: true,
					balanceEnabled: false,
					currencies: ["USD", "CNY"],
					peakHours: [],
					publicHolidaySpans: [],
					cumulative: { CNY: 0, USD: 0 },
					today: { CNY: 0, USD: 0 },
					pricingKnown: true
				}
				: { next: null, lastUsed: null };
		},
		t: (key) => key === "usageScope.compact.separator" ? " / " : key,
		sessionId: "zone-preview-session"
	});
	const text = (node) => {
		if (node === null || node === void 0 || typeof node === "boolean") return "";
		if (typeof node === "string" || typeof node === "number") return String(node);
		if (Array.isArray(node)) return node.map(text).join(" ");
		if (node.type === "style") return "";
		return (node.children ?? []).map(text).join(" ");
	};
	const rendered = text(view);
	const findNode = (node, predicate) => {
		if (node === null || node === void 0 || typeof node !== "object") return null;
		if (Array.isArray(node)) {
			for (const child of node) {
				const found = findNode(child, predicate);
				if (found !== null) return found;
			}
			return null;
		}
		if (predicate(node)) return node;
		for (const child of node.children ?? []) {
			const found = findNode(child, predicate);
			if (found !== null) return found;
		}
		return null;
	};
	const trigger = findNode(view, (node) => node.props?.role === "button");
	assert.ok(trigger);
	assert.equal(trigger.props["aria-haspopup"], "dialog");
	assert.equal(trigger.props["aria-expanded"], false);
	assert.equal(typeof trigger.props.onClick, "function");
	assert.equal(typeof trigger.props.onKeyDown, "function");
	assert.equal(typeof trigger.props["aria-label"], "string");
	assert.match(rendered, /usageScope\.compact\.session/);
	assert.match(rendered, /usageScope\.compact\.subagents/);
	assert.match(rendered, /usageScope\.compact\.local/);
	assert.match(rendered, /usageScope\.compact\.balance/);
	assert.match(rendered, /\$1\.25 \/ \$0\.50/);
	assert.match(rendered, /usageScope\.compact\.partial/);
	assert.match(rendered, /usageScope\.compact\.unknown/);
	assert.match(rendered, /usageScope\.compact\.disabled/);
	assert.doesNotMatch(rendered, /¥1\.25/);
	assert.doesNotMatch(rendered, /¥9\.22/);
	assert.doesNotMatch(rendered, /usageScope\.label\.(cumulative|today)/);
	assert.doesNotMatch(rendered, /2026-11-08/);
	assert.match(rendered, /usageScope\.periodWeekendOffPeak/);
	assert.doesNotMatch(rendered, /Europe\/Paris/);
	assert.doesNotMatch(rendered, /usageScope\.detail\.disclaimer/);
	assert.doesNotMatch(rendered, /usageScope\.zone\.estimated/);
	assert.doesNotMatch(rendered, /usageScope\.label\.direct/);
	assert.doesNotMatch(rendered, /usageScope\.label\.subagents/);
	assert.doesNotMatch(rendered, /usageScope\.detail\.tokens/);
	assert.doesNotMatch(rendered, /usageScope\.detail\.diagnostics/);
	assert.doesNotMatch(rendered, /zone-preview-session/);
	assert.doesNotMatch(rendered, /source/);
});

test("token counts render as grouped integers without changing values", () => {
	const { api } = loadBalanceTestApi();
	assert.equal(api.formatTokenCount(2214866), "2,214,866");
	assert.equal(api.formatTokenCount(252979328), "252,979,328");
	assert.equal(api.formatTokenCount(811427456), "811,427,456");
	assert.equal(api.formatTokenCount(0), "0");
	assert.equal(api.formatTokenCount(-1), "–");
	assert.equal(api.formatTokenCount(1.5), "–");
});

test("token rows stay sequential and distinguish unreported reasoning from a reported zero", () => {
	const { api } = loadBalanceTestApi();
	const tokens = { uncachedInput: 2214866, cacheRead: 252979328, cacheWrite: 0, output: 667221, reasoning: 0 };
	const labels = (rows) => rows.map(([label]) => label);
	const reported = api.zoneTokenRows(tokens, true, (key) => key);
	const absent = api.zoneTokenRows(tokens, false, (key) => key);
	const unknown = api.zoneTokenRows(tokens, null, (key) => key);
	assert.equal(JSON.stringify(labels(reported)), JSON.stringify([
		"usageScope.token.in",
		"usageScope.token.cacheRead",
		"usageScope.token.cacheWrite",
		"usageScope.token.output",
		"usageScope.token.reason"
	]));
	assert.equal(reported[0][1], "2,214,866");
	assert.equal(reported[1][1], "252,979,328");
	assert.equal(reported[4][1], "0");
	const nonZero = api.zoneTokenRows({ ...tokens, reasoning: 1234 }, true, (key) => key);
	assert.equal(nonZero[4][1], "1,234");
	assert.equal(absent[4][1], "—");
	assert.equal(unknown[4][1], "—");
});

test("detail density uses compact label/value grids and a permanent pricing-band pill", () => {
	const { api } = loadBalanceTestApi();
	assert.match(api.ZONE_CSS, /\.dsh-us-detail-rows\{[^}]*grid-template-columns:minmax\(0,1fr\) auto/);
	assert.match(api.ZONE_CSS, /\.dsh-us-detail-row\{display:contents\}/);
	assert.match(api.ZONE_CSS, /\.dsh-us-detail-label\{[^}]*justify-self:start/);
	assert.match(api.ZONE_CSS, /\.dsh-us-detail-value\{[^}]*text-align:right[^}]*justify-self:end/);
	assert.match(api.ZONE_CSS, /\.dsh-us-token-list\{[^}]*grid-template-columns:minmax\(0,1fr\) auto/);
	assert.match(api.ZONE_CSS, /\.dsh-us-token-item\{display:contents\}/);
	assert.match(api.ZONE_CSS, /\.dsh-us-token-label\{[^}]*justify-self:start/);
	assert.match(api.ZONE_CSS, /\.dsh-us-token-value\{[^}]*text-align:right[^}]*justify-self:end/);
	assert.match(api.ZONE_CSS, /\.dsh-us-detail-label\{[^}]*min-width:0/);
	assert.doesNotMatch(api.ZONE_CSS, /\.dsh-us-detail-card-title\{[^}]*text-align:center/);
	assert.doesNotMatch(api.ZONE_CSS, /\.dsh-us-token-grid/);
	assert.match(api.ZONE_CSS, /\.dsh-us-band-row\{[^}]*justify-content:center/);
	assert.match(api.ZONE_CSS, /\.dsh-us-band-row \.dsh-us-pill-period\{flex:0 1 auto\}/);
	assert.match(api.ZONE_CSS, /\.dsh-us-detail-grid\{[^}]*gap:7px 20px/);
	assert.match(api.ZONE_CSS, /\.dsh-us-pills\{[^}]*gap:4px 10px/);
	assert.match(api.ZONE_CSS, /\.dsh-us-pill\{[^}]*grid-template-columns:minmax\(0,1fr\) auto/);
	assert.match(api.ZONE_CSS, /\.dsh-us-pill-label\{[^}]*justify-self:start/);
	assert.match(api.ZONE_CSS, /\.dsh-us-pill-value-group\{[^}]*justify-self:end/);
	assert.match(api.ZONE_CSS, /\.dsh-us-pill-value\{[^}]*text-align:right/);
	assert.match(source, /className: "dsh-us-pill-value-group"/);
	assert.match(source, /partial \? h\("span", \{ className: "dsh-us-partial"/);
	assert.match(source, /className: "dsh-us-pill dsh-us-pill-period"/);
	assert.match(source, /h\("div", \{ className: "dsh-us-band-row" \}, pricingPill\)/);
	assert.match(source, /const compactPills = \[\s*compactPill\("session"/);
	assert.match(source, /data-scope": "period"/);
	assert.doesNotMatch(source, /const compactPills = \[\s*pricingPill,/);
	assert.match(source, /className: "dsh-us-detail-rows"/);
	assert.match(source, /rows.length > 0 \? h\("div", \{ className: "dsh-us-detail-rows"/);
	assert.match(source, /className: "dsh-us-token-list"/);
	assert.match(source, /detailCard\("balance"/);
	assert.doesNotMatch(source, /className: "dsh-us-token-grid"/);
});

test("usage scopes parser preserves reasoning presence metadata", () => {
	const { api } = loadBalanceTestApi();
	const parsed = api.parseUsageScopes({
		date: "2026-11-08",
		timeZone: "Europe/Paris",
		session: { status: "ready", cumulative: null, today: null, tokens: { uncachedInput: 1, cacheRead: 0, cacheWrite: 0, output: 1, reasoning: 0 }, reasoningReported: true, cacheHit: null, pricingKnown: true, usageKnown: true },
		tree: { status: "ready", cumulative: null, today: null, tokens: null, reasoningReported: null, cacheHit: null, pricingKnown: true, usageKnown: true, hasDescendants: false, coordinatorDirect: null, subagentsAggregate: null, diagnostics: {} },
		local: { status: "ready", today: null, tokens: null, reasoningReported: false, cacheHit: null, pricingKnown: true, usageKnown: true, sessionCount: 1 }
	});
	assert.equal(parsed.session.reasoningReported, true);
	assert.equal(parsed.local.reasoningReported, false);
	assert.equal(parsed.tree.reasoningReported, null);
});

function findRenderedNode(node, predicate) {
	if (node === null || typeof node !== "object") return null;
	if (!Array.isArray(node) && predicate(node)) return node;
	for (const child of Array.isArray(node) ? node : node.children ?? []) {
		const found = findRenderedNode(child, predicate);
		if (found !== null) return found;
	}
	return null;
}

function renderedNodeText(node) {
	if (node === null || node === undefined || typeof node === "boolean") return "";
	if (typeof node === "string" || typeof node === "number") return String(node);
	if (node.type === "style") return "";
	return (Array.isArray(node) ? node : node.children ?? []).map(renderedNodeText).filter(Boolean).join(" ");
}

// Exercise the real component and its detail-open handler. DOM placement and
// runtime effects are intentionally outside this deterministic render harness.
function renderUsageScopeSurfaces(payload, currencies, scopeState = {}) {
	const states = [];
	let cursor = 0;
	const react = {
		Fragment: Symbol("Fragment"),
		useState(initial) {
			const index = cursor++;
			if (!(index in states)) states[index] = typeof initial === "function" ? initial() : initial;
			return [states[index], (next) => { states[index] = typeof next === "function" ? next(states[index]) : next; }];
		},
		useEffect() {},
		useLayoutEffect() {},
		useRef(initial) { return { current: initial }; },
		createElement(type, props, ...children) { return { type, props: props ?? {}, children }; }
	};
	const { api } = loadBalanceTestApi(react);
	const parsed = api.parseUsageScopes(payload);
	api.usageScopesEntries.set("f23-render", {
		sessionId: "f23-render", sessionValue: parsed, treeValue: parsed, localValue: parsed,
		sessionRefreshing: false, treeRefreshing: false, localRefreshing: false, sessionError: null, treeError: null, localError: null,
		listeners: new Set(), sessionRelease: null, treeRelease: null, localRelease: null,
		...scopeState
	});
	const translate = (key, values) => {
		if (key === "usageScope.valueSeparator") return " · ";
		if (key === "usageScope.compact.separator") return " / ";
		if (key === "usageScope.zone.ariaSummary") return values.summary;
		return values ? `${key} ${JSON.stringify(values)}` : key;
	};
	const props = {
		sessionId: "f23-render", t: translate,
		useProjection: (name) => name === "billingLedger"
			? { enabled: true, balanceEnabled: false, currencies, peakHours: [], publicHolidaySpans: [], cumulative: { CNY: 0, USD: 0 }, today: { CNY: 0, USD: 0 }, pricingKnown: true }
			: { next: null, lastUsed: null }
	};
	const render = () => { cursor = 0; return api.BillingStatus(props); };
	const compact = render();
	const trigger = findRenderedNode(compact, (node) => node.props?.role === "button");
	assert.ok(trigger);
	trigger.props.onClick();
	const detail = render();
	assert.ok(findRenderedNode(detail, (node) => node.props?.role === "dialog"));
	return {
		compact, detail, trigger,
		pill: findRenderedNode(compact, (node) => node.props?.["data-scope"] === "subagents"),
		card: findRenderedNode(detail, (node) => node.type === "section" && node.props?.["data-scope"] === "subagents"),
		treeTotal: findRenderedNode(detail, (node) => node.props?.className === "dsh-us-tree-total")
	};
}

function f23ScopePayload({ rootState = "priced", childState = "priced", complete = true, hasDescendants = true } = {}) {
	const rootKnown = rootState === "priced";
	const childKnown = childState === "priced";
	const childMoney = childKnown || childState === "mixed" ? { CNY: 2.8, USD: 0.42 } : { CNY: 0, USD: 0 };
	const rootMoney = rootKnown ? { CNY: 9.2, USD: 1.25 } : { CNY: 0, USD: 0 };
	const usageKnown = rootState !== "malformed" && childState !== "malformed";
	const pricingKnown = rootKnown && childKnown;
	const treeStatus = !complete ? "partial" : pricingKnown && usageKnown ? "ready" : "unknown";
	return {
		date: "2026-11-08", timeZone: "Europe/Paris", generatedAt: 123456,
		session: { status: rootKnown ? "ready" : "unknown", cumulative: rootMoney, today: rootMoney, tokens: null, pricingKnown: rootKnown, usageKnown: rootState !== "malformed" },
		tree: {
			status: treeStatus, complete, hasDescendants,
			cumulative: { CNY: rootMoney.CNY + childMoney.CNY, USD: rootMoney.USD + childMoney.USD },
			today: { CNY: rootMoney.CNY + childMoney.CNY, USD: rootMoney.USD + childMoney.USD },
			pricingKnown: complete && pricingKnown, usageKnown: complete && usageKnown,
			observedPricingKnown: pricingKnown, observedUsageKnown: usageKnown,
			subagentsAggregate: {
				status: !childKnown ? "unknown" : complete ? "ready" : "partial",
				pricingKnown: childKnown, usageKnown: childState !== "malformed",
				cumulative: childMoney, today: childMoney,
				tokens: { uncachedInput: 1_000_000, cacheRead: 0, cacheWrite: 0, output: 100_000, reasoning: 0 }
			},
			diagnostics: { external: !complete }
		},
		local: { status: "ready", today: { CNY: 0, USD: 0 }, pricingKnown: true, usageKnown: true }
	};
}

test("F2/F3 Subagents compact, detail, ARIA and total preserve independent validity and partial state", async (t) => {
	for (const rootState of ["priced", "unpriced", "malformed"]) {
		for (const childState of ["priced", "unpriced", "malformed", "mixed"]) {
			for (const complete of [true, false]) {
				for (const currencies of [["USD", "CNY"], ["CNY", "USD"]]) {
					await t.test(`${rootState} root / ${childState} child / ${complete ? "complete" : "partial"} / ${currencies[0]}`, () => {
						const { pill, card, trigger, treeTotal } = renderUsageScopeSurfaces(f23ScopePayload({ rootState, childState, complete }), currencies);
						const childKnown = childState === "priced";
						const expectedStatus = !childKnown ? "unknown" : complete ? "ready" : "partial";
						assert.equal(pill.props["data-status"], expectedStatus);
						assert.equal(card.props["data-status"], expectedStatus);
						const compactText = renderedNodeText(pill);
						const detailText = renderedNodeText(card);
						const value = findRenderedNode(pill, (node) => node.props?.className === "dsh-us-pill-value");
						const expectedValue = childKnown ? currencies[0] === "USD" ? "$0.42 / $0.42" : "¥2.80 / ¥2.80" : "usageScope.compact.unknown";
						assert.equal(renderedNodeText(value), expectedValue);
						assert.equal(compactText.includes("usageScope.compact.partial"), !complete);
						assert.equal(pill.props.title.includes("usageScope.compact.partial"), !complete);
						assert.equal(detailText.includes("usageScope.status.partial"), !complete);
						assert.equal(detailText.includes("usageScope.costUnknown"), !childKnown);
						assert.equal(detailText.includes("usageScope.detail.pricingUnknown"), !childKnown);
						assert.equal(detailText.includes("usageScope.detail.usageIncomplete"), childState === "malformed");
						assert.equal(pill.props.title.includes("usageScope.compact.unknown"), !childKnown);
						assert.ok(trigger.props["aria-label"].includes(pill.props.title));
						const treeText = renderedNodeText(treeTotal);
						const values = JSON.parse(treeText.slice(treeText.indexOf("{")));
						assert.equal(values.total === "usageScope.costUnknown", rootState !== "priced" || !childKnown);
						assert.equal(values.subagents === "usageScope.costUnknown", !childKnown);
						if (childKnown) {
							assert.ok(detailText.includes("$0.42") && detailText.includes("¥2.80"));
							assert.doesNotMatch(detailText, /\$1\.25|¥9\.20|usageScope\.status\.unknown/);
						} else {
							assert.doesNotMatch(compactText, /\$[0-9]|¥[0-9]/);
							assert.doesNotMatch(detailText, /\$[0-9]|¥[0-9]/);
						}
					});
				}
			}
		}
	}
});

test("F2/F3 Not used requires confirmed empty membership, regardless of root price validity", () => {
	for (const rootState of ["priced", "unpriced", "malformed"]) {
		for (const [hasDescendants, complete] of [[false, true], [null, false], [false, false]]) {
			const payload = f23ScopePayload({ rootState, complete, hasDescendants });
			payload.tree.subagentsAggregate.cumulative = { CNY: 0, USD: 0 };
			payload.tree.subagentsAggregate.today = { CNY: 0, USD: 0 };
			const { pill, card, treeTotal } = renderUsageScopeSurfaces(payload, ["USD"]);
			const confirmedEmpty = hasDescendants === false && complete;
			assert.equal(renderedNodeText(pill).includes("usageScope.compact.notUsed"), confirmedEmpty);
			assert.equal(pill.props.title.includes("usageScope.compact.notUsed"), confirmedEmpty);
			assert.equal(renderedNodeText(card).includes("usageScope.detail.noDescendants"), confirmedEmpty);
			assert.equal(renderedNodeText(card).includes("usageScope.detail.subagentsMembershipUnknown"), !confirmedEmpty);
			assert.equal(pill.props["data-status"], confirmedEmpty ? "ready" : "unknown");
			assert.equal(card.props["data-status"], confirmedEmpty ? "ready" : "unknown");
			assert.doesNotMatch(renderedNodeText(card), /\$[0-9]|¥[0-9]|usageScope\.token\./);
			assert.equal(treeTotal, null);
		}
	}
});

// F1 regression helpers execute the real BillingStatus effects and scheduler.
function makeBillingEffectRenderer() {
	const slots = [];
	let cursor = 0;
	let effects = [];
	const react = {
		Fragment: Symbol("Fragment"),
		useState(initial) {
			const index = cursor++;
			if (!slots[index]) slots[index] = { value: typeof initial === "function" ? initial() : initial };
			return [slots[index].value, (value) => { slots[index].value = typeof value === "function" ? value(slots[index].value) : value; }];
		},
		useRef(initial) {
			const index = cursor++;
			if (!slots[index]) slots[index] = { current: initial };
			return slots[index];
		},
		useEffect(effect, dependencies) {
			const index = cursor++;
			const previous = slots[index];
			if (previous && dependencies?.length === previous.dependencies?.length
				&& dependencies.every((value, i) => Object.is(value, previous.dependencies[i]))) return;
			slots[index] = { dependencies, cleanup: previous?.cleanup };
			effects.push(() => {
				slots[index].cleanup?.();
				slots[index].cleanup = effect();
			});
		},
		useLayoutEffect() { cursor += 1; },
		createElement(type, props, ...children) { return { type, props: props ?? {}, children }; }
	};
	return {
		react,
		render(api, ledger, sessionId = "refresh-root") {
			cursor = 0;
			effects = [];
			const view = api.BillingStatus({
				useProjection: (name) => name === "billingLedger" ? ledger : { next: null, lastUsed: null },
				t: (key) => key,
				sessionId
			});
			for (const effect of effects) effect();
			return view;
		},
		dispose() { for (const slot of slots) slot?.cleanup?.(); }
	};
}

function refreshLedger(amount = 1) {
	return {
		enabled: true, balanceEnabled: false, currencies: ["CNY", "USD"], peakHours: [], publicHolidaySpans: [],
		cumulative: { CNY: amount, USD: amount }, today: { CNY: amount, USD: amount }, pricingKnown: true
	};
}

function refreshResponse(payload, amount = 1) {
	const money = { CNY: amount, USD: amount };
	const scope = { status: "ready", cumulative: money, today: money, tokens: null, cacheHit: null, pricingKnown: true, usageKnown: true };
	return { ok: true, value: {
		date: "2026-10-10", timeZone: payload.timeZone, generatedAt: amount,
		session: scope, tree: { ...scope, complete: true, hasDescendants: false, diagnostics: {} },
		local: { ...scope, sessionCount: 2 }
	} };
}

test("F1 ledger effects coalesce a forced refresh of all three displayed scopes before polling", async () => {
	const renderer = makeBillingEffectRenderer();
	const { api, advance, timers } = loadBalanceTestApi(renderer.react);
	const calls = [];
	const cached = new Map();
	let amount = 1;
	api.bindUsageScopesRpc(async (_base, _method, payload) => {
		calls.push(payload);
		const key = payload.scopes.join(",");
		if (payload.force || !cached.has(key)) cached.set(key, refreshResponse(payload, amount));
		return cached.get(key);
	});
	renderer.render(api, refreshLedger());
	await advance(0);
	assert.equal(calls.length, 3);
	assert.deepEqual(calls.map((payload) => Array.from(payload.scopes)), [["session"], ["tree"], ["local"]]);
	amount = 3;
	renderer.render(api, refreshLedger(2));
	await advance(150);
	renderer.render(api, refreshLedger(3));
	await advance(149);
	assert.equal(calls.length, 3, "bursts remain debounced");
	await advance(1);
	assert.equal(calls.length, 6, "all split scopes refresh after the bounded usage debounce");
	assert.ok(calls.slice(3).every((payload) => payload.force === true), "changed data bypasses the Host TTL cache");
	assert.equal(api.usageScopesSnapshot("refresh-root").sessionValue.session.cumulative.CNY, 3);
	assert.equal(api.usageScopesSnapshot("refresh-root").treeValue.tree.cumulative.CNY, 3);
	assert.equal(api.usageScopesSnapshot("refresh-root").localValue.local.today.CNY, 3);
	renderer.dispose();
	assert.equal(timers.size, 0);
});

test("F1 time-zone effects clear obsolete daily values and refresh all split scopes", async () => {
	const renderer = makeBillingEffectRenderer();
	const { api, advance, setTimeZone } = loadBalanceTestApi(renderer.react);
	const calls = [];
	api.bindUsageScopesRpc(async (_base, _method, payload) => { calls.push(payload); return refreshResponse(payload); });
	renderer.render(api, refreshLedger());
	await advance(0);
	setTimeZone("Asia/Tokyo");
	renderer.render(api, refreshLedger());
	for (const part of ["session", "tree", "local"]) assert.equal(api.usageScopesSnapshot("refresh-root")[`${part}Value`], null, "the former day/zone is not shown as current");
	await advance(0);
	assert.equal(calls.length, 6);
	assert.ok(calls.slice(3).every((payload) => payload.force && payload.timeZone === "Asia/Tokyo"));
	for (const part of ["session", "tree", "local"]) assert.equal(api.usageScopesSnapshot("refresh-root")[`${part}Value`].timeZone, "Asia/Tokyo");
	renderer.dispose();
});

test("F1 removing another Session refreshes active roots and coalesces their Local Today request", async () => {
	const { api, advance } = loadBalanceTestApi();
	const calls = [];
	let amount = 5;
	const client = installClientEvents(api, async (_base, _method, payload) => {
		calls.push(payload);
		return refreshResponse(payload, amount);
	});
	const releaseA = api.subscribeUsageScopes("root-a", () => {});
	const releaseB = api.subscribeUsageScopes("root-b", () => {});
	await advance(0);
	const initial = calls.length;
	amount = 2;
	client.emitRemote("api-session/removed", "another-contributing-session");
	await advance(300);
	const refreshed = calls.slice(initial);
	assert.equal(refreshed.filter((payload) => payload.scopes.includes("tree")).length, 2);
	assert.equal(refreshed.filter((payload) => payload.scopes.includes("local")).length, 1, "one shared profile-day refresh avoids competing forces");
	assert.ok(refreshed.every((payload) => payload.force === true));
	assert.equal(api.usageScopesSnapshot("root-a").localValue.local.today.CNY, 2);
	assert.equal(api.usageScopesSnapshot("root-b").localValue.local.today.CNY, 2);
	releaseA(); releaseB();
	for (const cleanup of client.cleanups) cleanup();
});

test("F1 an outstanding old-zone response cannot republish obsolete Today values", async () => {
	const renderer = makeBillingEffectRenderer();
	const { api, advance, setTimeZone } = loadBalanceTestApi(renderer.react);
	const pending = [];
	const updates = [];
	api.bindUsageScopesRpc((_base, _method, payload) => {
		if (payload.timeZone === "UTC") return new Promise((resolve) => pending.push(() => resolve(refreshResponse(payload, 99))));
		return Promise.resolve(refreshResponse(payload, 2));
	});
	renderer.render(api, refreshLedger());
	const release = api.subscribeUsageScopes("refresh-root", (snapshot) => updates.push(snapshot));
	await advance(0);
	assert.equal(pending.length, 3);
	setTimeZone("Asia/Tokyo");
	renderer.render(api, refreshLedger());
	for (const resolve of pending) resolve();
	await advance(0);
	assert.ok(updates.every((snapshot) => ["session", "tree", "local"].every((part) => snapshot[`${part}Value`]?.[part]?.today?.CNY !== 99)));
	assert.equal(api.usageScopesSnapshot("refresh-root").sessionValue.timeZone, "Asia/Tokyo");
	assert.equal(api.usageScopesSnapshot("refresh-root").treeValue.timeZone, "Asia/Tokyo");
	assert.equal(api.usageScopesSnapshot("refresh-root").localValue.local.today.CNY, 2);
	release(); renderer.dispose();
});

test("F1/F5 validity-only projection changes refresh all displayed scopes with unchanged money", async (t) => {
	for (const field of ["usageKnown", "reasoningReported"]) {
		await t.test(field, async () => {
			const renderer = makeBillingEffectRenderer();
			const { api, advance, timers } = loadBalanceTestApi(renderer.react);
			const calls = [];
			api.bindUsageScopesRpc(async (_base, _method, payload) => {
				calls.push(payload);
				return refreshResponse(payload, 1);
			});
			const ledger = { ...refreshLedger(1), usageKnown: true, reasoningReported: true, [field]: false };
			renderer.render(api, ledger);
			await advance(0);
			assert.equal(calls.length, 3);
			renderer.render(api, { ...ledger, [field]: true });
			await advance(2000);
			assert.equal(calls.length, 6, `${field} recovery triggers a fresh read without a monetary change`);
			assert.ok(calls.slice(3).every((payload) => payload.force === true));
			assert.equal(api.usageScopesSnapshot("refresh-root").sessionValue.session.cumulative.CNY, 1);
			assert.equal(api.usageScopesSnapshot("refresh-root").treeValue.tree.cumulative.CNY, 1);
			renderer.dispose();
			assert.equal(timers.size, 0);
		});
	}
});

test("PERF01 Session publishes while Tree and Local are pending, then each publishes independently", async () => {
	const { api, advance, timers } = loadBalanceTestApi();
	const pending = new Map();
	const calls = [];
	const updates = [];
	api.bindUsageScopesRpc((_base, _method, payload) => {
		assert.equal(payload.scopes.length, 1, "every scheduled computation has one scope");
		const part = payload.scopes[0];
		calls.push(part);
		if (part === "session") return Promise.resolve(refreshResponse(payload, 7));
		return new Promise((resolve) => pending.set(part, () => resolve(refreshResponse(payload, part === "tree" ? 11 : 13))));
	});
	const release = api.subscribeUsageScopes("perf-publication", (snapshot) => updates.push(snapshot));
	await advance(0);
	assert.deepEqual(calls, ["session", "tree", "local"]);
	const first = api.usageScopesSnapshot("perf-publication");
	assert.equal(first.sessionValue.session.cumulative.CNY, 7);
	assert.equal(first.sessionRefreshing, false);
	assert.equal(first.treeValue, null);
	assert.equal(first.treeRefreshing, true);
	assert.equal(first.localValue, null);
	assert.ok(updates.some((snapshot) => snapshot.sessionValue?.session.status === "ready" && snapshot.treeValue === null));
	pending.get("local")(); await advance(0);
	assert.equal(api.usageScopesSnapshot("perf-publication").localValue.local.today.CNY, 13);
	assert.equal(api.usageScopesSnapshot("perf-publication").treeValue, null);
	pending.get("tree")(); await advance(0);
	const final = api.usageScopesSnapshot("perf-publication");
	assert.equal(final.treeValue.tree.cumulative.CNY, 11);
	assert.equal(final.sessionValue, first.sessionValue, "Tree cannot overwrite the Session publication");
	release();
	assert.equal(timers.size, 0);
});

test("the detail popup shows the state of configured experimental options", () => {
	const shown = (acceleration) => {
		const payload = f23ScopePayload();
		payload.local = { ...payload.local, acceleration };
		const text = renderedNodeText(renderUsageScopeSurfaces(payload, ["CNY", "USD"]).detail);
		return text.includes("usageScope.acceleration.title") ? text : null;
	};
	assert.equal(shown(undefined), null, "nothing is shown without a configured option");
	assert.equal(shown({ restartCache: "C:/private", parallelReads: "toString" }), null, "only known states are shown");
	assert.match(shown({ restartCache: "on" }), /acceleration\.cache\.on/);
	assert.doesNotMatch(shown({ restartCache: "on" }), /acceleration\.reads/);
	assert.match(shown({ restartCache: "profile", parallelReads: "used", configured: 8, effective: 7, actual: 3 }), /cache\.profile · usageScope\.acceleration\.reads\.used \{"configured":8,"effective":7,"actual":3\}/);
	const states = source.match(/const ACCELERATION_STATES = \{([\s\S]*?)\n\t\t\};/)[1];
	for (const [, option, list] of states.matchAll(/(cache|reads): \[([^\]]+)\]/g)) {
		for (const state of JSON.parse(`[${list}]`)) {
			assert.equal(source.split(`"usageScope.acceleration.${option}.${state}": `).length, 3, `${option}.${state} has a Chinese and an English text`);
		}
	}
});

test("PERF01 compact and detail surfaces show ready Session beside loading Tree", () => {
	const surfaces = renderUsageScopeSurfaces(f23ScopePayload(), ["CNY", "USD"], { treeValue: null, localValue: null });
	const session = findRenderedNode(surfaces.compact, (node) => node.props?.["data-scope"] === "session");
	const local = findRenderedNode(surfaces.compact, (node) => node.props?.["data-scope"] === "local");
	assert.equal(session.props["data-status"], "ready");
	assert.match(renderedNodeText(session), /9\.19/);
	assert.equal(surfaces.pill.props["data-status"], "loading");
	assert.equal(local.props["data-status"], "loading");
	const sessionCard = findRenderedNode(surfaces.detail, (node) => node.type === "section" && node.props?.["data-scope"] === "session");
	assert.match(renderedNodeText(sessionCard), /9\.19/);
	assert.equal(surfaces.treeTotal, null, "no synthetic Tree total is inferred from the Session response");
});

test("PERF01 Tree total does not equate independently sampled Session and Tree cuts", () => {
	const payload = f23ScopePayload();
	payload.session.cumulative = { CNY: 20, USD: 3 };
	const surfaces = renderUsageScopeSurfaces(payload, ["CNY", "USD"]);
	const text = renderedNodeText(surfaces.treeTotal);
	const values = JSON.parse(text.slice(text.indexOf("{")));
	assert.equal(Object.hasOwn(values, "session"), false, "an independently refreshed Session cannot be an equality term in the Tree cut");
	assert.match(values.total, /¥12\.00/);
	assert.match(values.total, /\$1\.67/);
	const pendingSession = renderUsageScopeSurfaces(payload, ["CNY", "USD"], { sessionValue: null });
	assert.ok(pendingSession.treeTotal, "Tree total publication does not depend on Session publication");
});

test("PERF01 transport failures are isolated to the failing scope", async (t) => {
	for (const failedPart of ["session", "tree", "local"]) await t.test(failedPart, async () => {
		const { api, advance, timers } = loadBalanceTestApi();
		api.bindUsageScopesRpc(async (_base, _method, payload) => payload.scopes[0] === failedPart
			? { ok: false, error: { code: "rpc-error" } } : refreshResponse(payload, 2));
		const release = api.subscribeUsageScopes("perf-failure", () => {});
		await advance(0);
		const snapshot = api.usageScopesSnapshot("perf-failure");
		for (const part of ["session", "tree", "local"]) {
			assert.equal(snapshot[`${part}Error`], part === failedPart ? "rpc-error" : null);
			assert.equal(snapshot[`${part}Value`][part].status, part === failedPart ? "unavailable" : "ready");
		}
		release(); assert.equal(timers.size, 0);
	});
});

test("PERF01 per-scope revision fences discard old results without delaying Session behind Tree", async () => {
	const { api, advance, timers } = loadBalanceTestApi();
	const pending = new Map();
	const calls = [];
	const updates = [];
	api.bindUsageScopesRpc((_base, _method, payload) => {
		calls.push(payload);
		if (payload.force) return Promise.resolve(refreshResponse(payload, 5));
		return new Promise((resolve) => pending.set(payload.scopes[0], () => resolve(refreshResponse(payload, 99))));
	});
	const release = api.subscribeUsageScopes("perf-revision", (snapshot) => updates.push(snapshot));
	await advance(0);
	api.requestUsageScopesRefresh("perf-revision", { force: true, clearValues: true });
	pending.get("session")(); await advance(0);
	const first = api.usageScopesSnapshot("perf-revision");
	assert.equal(first.sessionValue.session.cumulative.CNY, 5);
	assert.equal(first.treeValue, null);
	assert.equal(first.localValue, null);
	pending.get("tree")(); await advance(0);
	assert.equal(api.usageScopesSnapshot("perf-revision").treeValue.tree.cumulative.CNY, 5);
	pending.get("local")(); await advance(0);
	assert.equal(api.usageScopesSnapshot("perf-revision").localValue.local.today.CNY, 5);
	for (const part of ["session", "tree", "local"]) {
		assert.equal(calls.filter((payload) => payload.scopes[0] === part).length, 2, "one obsolete read plus one forced successor, no revision loop");
		assert.ok(updates.every((snapshot) => snapshot[`${part}Value`]?.[part]?.today?.CNY !== 99));
	}
	release(); assert.equal(timers.size, 0);
});

test("PERF01 each scope rejects a late response across the browser-date boundary", async () => {
	const { api, advance, timers } = loadBalanceTestApi(undefined, Date.UTC(2026, 9, 10, 23, 59, 59));
	const pending = [];
	const updates = [];
	api.bindUsageScopesRpc((_base, _method, payload) => {
		if (!payload.force) return new Promise((resolve) => pending.push(() => resolve(refreshResponse(payload, 99))));
		const response = refreshResponse(payload, 3);
		response.value.date = "2026-10-11";
		return Promise.resolve(response);
	});
	const release = api.subscribeUsageScopes("perf-midnight", (snapshot) => updates.push(snapshot));
	await advance(0);
	assert.equal(pending.length, 3);
	await advance(2000);
	for (const resolve of pending) resolve();
	await advance(0);
	for (const part of ["session", "tree", "local"]) {
		assert.equal(api.usageScopesSnapshot("perf-midnight")[`${part}Value`].date, "2026-10-11");
		assert.ok(updates.every((snapshot) => snapshot[`${part}Value`]?.[part]?.today?.CNY !== 99));
	}
	release(); assert.equal(timers.size, 0);
});

test("PERF01 late responses from an unmounted entry cannot publish into its replacement", async () => {
	const { api, advance, timers } = loadBalanceTestApi();
	const pending = [];
	const calls = new Map();
	api.bindUsageScopesRpc((_base, _method, payload) => {
		const part = payload.scopes[0];
		const count = (calls.get(part) ?? 0) + 1;
		calls.set(part, count);
		if (count === 1) return new Promise((resolve) => pending.push(() => resolve(refreshResponse(payload, 99))));
		return Promise.resolve(refreshResponse(payload, 4));
	});
	const releaseOld = api.subscribeUsageScopes("perf-remount", () => {});
	await advance(0);
	releaseOld();
	const updates = [];
	const releaseNew = api.subscribeUsageScopes("perf-remount", (snapshot) => updates.push(snapshot));
	for (const resolve of pending) resolve();
	await advance(0);
	for (const part of ["session", "tree", "local"]) {
		assert.equal(api.usageScopesSnapshot("perf-remount")[`${part}Value`][part].today.CNY, 4);
		assert.ok(updates.every((snapshot) => snapshot[`${part}Value`]?.[part]?.today?.CNY !== 99));
	}
	releaseNew(); assert.equal(timers.size, 0);
});

// ---- price history view ----

// Hooks with dependency tracking, so that the real effects and their cleanups
// run. Refs of rendered elements are attached before the effects, as in React.
function makeHookRenderer({ attach = () => {} } = {}) {
	const slots = [];
	let cursor = 0;
	let pending = [];
	let rendered = null;
	let renderNow = null;
	let writes = 0;
	const changed = (index, dependencies) => {
		const previous = slots[index];
		return !previous || dependencies === undefined || dependencies.length !== previous.dependencies.length
			|| dependencies.some((value, i) => !Object.is(value, previous.dependencies[i]));
	};
	const effect = (run, dependencies) => {
		const index = cursor++;
		if (!changed(index, dependencies)) return;
		const cleanup = slots[index]?.cleanup;
		slots[index] = { dependencies, cleanup };
		pending.push(() => {
			slots[index].cleanup?.();
			slots[index].cleanup = run();
		});
	};
	const react = {
		Fragment: Symbol("Fragment"),
		useState(initial) {
			const index = cursor++;
			if (!slots[index]) slots[index] = { value: typeof initial === "function" ? initial() : initial };
			return [slots[index].value, (next) => {
				writes += 1;
				slots[index].value = typeof next === "function" ? next(slots[index].value) : next;
			}];
		},
		useRef(initial) {
			const index = cursor++;
			if (!slots[index]) slots[index] = { current: initial };
			return slots[index];
		},
		useEffect: effect,
		useLayoutEffect: effect,
		createElement(type, props, ...children) { return { type, props: props ?? {}, children }; }
	};
	const render = (next) => {
		if (next) renderNow = next;
		cursor = 0;
		pending = [];
		rendered = renderNow();
		attach(rendered);
		for (const run of pending) run();
		cursor = 0;
		pending = [];
		rendered = renderNow();
		attach(rendered);
		for (const run of pending) run();
		return rendered;
	};
	return {
		react,
		render,
		get writes() { return writes; },
		unmount() { for (const slot of slots) slot?.cleanup?.(); }
	};
}

function allNodes(node, predicate, found = []) {
	if (node === null || typeof node !== "object") return found;
	if (!Array.isArray(node) && predicate(node)) found.push(node);
	for (const child of Array.isArray(node) ? node : node.children ?? []) allNodes(child, predicate, found);
	return found;
}

const hasClass = (name) => (node) => node.props?.className === name;

const customPricing = {
	// No USD prices: unknown to a ledger that has both currencies enabled.
	"cny-only": { cny: { peak: { cacheHit: 1, cacheMiss: 2, output: 3 }, valley: { cacheHit: 1, cacheMiss: 2, output: 3 } } },
	"my-model": {
		cny: { peak: { cacheHit: 0.04, cacheMiss: 2, output: 8 }, valley: { cacheHit: 0.02, cacheMiss: 1 } },
		usd: { peak: { cacheHit: 0.006, cacheMiss: 0.3, output: 1.2 }, valley: { cacheHit: 0.003, cacheMiss: 0.15, output: 0.6 } }
	}
};

// The real Host data, through JSON as it travels, into the real client view.
function priceAnswer(override = {}, currencies = ["CNY", "USD"]) {
	return { ok: true, value: JSON.parse(JSON.stringify(priceHistory(mergePricing(override), currencies))) };
}

async function mountPriceHistory({ sessionModel = null, locale = "en", rpc, override = customPricing, currencies } = {}) {
	const renderer = makeHookRenderer();
	const harness = loadBalanceTestApi(renderer.react);
	const { api } = harness;
	const calls = [];
	api.bindPriceHistoryRpc((channel, endpoint, payload, signal) => {
		calls.push({ channel, endpoint, payload, signal });
		return rpc ? rpc(calls.length) : Promise.resolve(priceAnswer(override, currencies));
	});
	const layouts = [];
	const dictionary = api[locale];
	const t = (key, values = {}) => (dictionary[key] ?? key).replace(/\{(\w+)\}/g, (_match, name) => String(values[name] ?? ""));
	const props = { t, sessionModel, onLayout: () => layouts.push(true), onRetry: () => layouts.push("retry") };
	const render = () => renderer.render(() => api.PriceHistoryView(props));
	render();
	await harness.advance(0);
	return {
		...harness, renderer, calls, layouts, render,
		view: render(),
		choose(filter, value) {
			const select = allNodes(render(), (node) => node.type === "select" && node.props["data-filter"] === filter)[0];
			select.props.onChange({ target: { value } });
			return render();
		}
	};
}

const selectValue = (view, filter) => allNodes(view, (node) => node.type === "select" && node.props["data-filter"] === filter)[0].props.value;
const tableRows = (view) => allNodes(view, (node) => node.type === "tbody").map((body) => ({
	head: renderedNodeText(body.children.flat()[0]),
	links: allNodes(body, (node) => node.type === "a").map((link) => link.props.href),
	cells: allNodes(body, (node) => node.type === "td").map(renderedNodeText)
}));

test("price history asks once, on mount, and lists every period newest first with its announcement", async () => {
	const { view, calls, layouts } = await mountPriceHistory({ sessionModel: "deepseek-v4-pro" });
	assert.equal(calls.length, 1);
	assert.equal(calls[0].channel, "/api");
	assert.equal(calls[0].endpoint, "usage-scope/getPriceHistory");
	assert.deepEqual(Object.keys(calls[0].payload), []);
	assert.ok(layouts.length >= 2, "the popup is told to reposition for the loading and the loaded height");
	assert.equal(selectValue(view, "model"), "deepseek-v4-pro");
	assert.equal(selectValue(view, "currency"), "CNY");
	const rows = tableRows(view);
	assert.deepEqual(rows.map((row) => row.head.match(/^\d{4}-\d{2}-\d{2}(?: \d{2}:\d{2})?/)[0]),
		["2026-08-17 00:00", "2026-04-26", "2026-04-25", "2026-04-24"]);
	assert.deepEqual(rows[0].cells, ["0.3", "9", "27", "0.15", "4.5", "13.5"]);
	assert.deepEqual(rows[1].cells, ["0.025", "3", "6", "0.025", "3", "6"]);
	assert.deepEqual(rows[0].links, ["https://api-docs.deepseek.com/news/news260813/"]);
	assert.deepEqual(rows[1].links, ["https://api-docs.deepseek.com/quick_start/pricing/"]);
	assert.match(rows[0].head, /Announcement/);
	assert.match(rows[1].head, /Price page/);
	for (const link of allNodes(view, (node) => node.type === "a")) {
		assert.equal(link.props.target, "_blank");
		assert.equal(link.props.rel, "noopener noreferrer");
	}
	assert.deepEqual(allNodes(view, (node) => node.props?.["data-notice"] !== undefined).map((node) => node.props["data-notice"]),
		["v4-pro-permanent-price", "v4-pro-routing-to-flash"]);
	const notes = renderedNodeText(allNodes(view, hasClass("dsh-us-history-notes"))[0]);
	assert.match(notes, /2026-06-01: the 75% discount/);
	assert.match(notes, /2026-09-10.*2026-09-14 12:00/);
});

test("price history uses the interface language for text, links and dates", async () => {
	const { view } = await mountPriceHistory({ sessionModel: "deepseek-v4-pro", locale: "zh" });
	const rows = tableRows(view);
	assert.deepEqual(rows[0].links, ["https://api-docs.deepseek.com/zh-cn/news/news260813/"]);
	assert.match(rows[0].head, /启用峰谷定价.*公告/);
	for (const link of allNodes(view, (node) => node.type === "a")) assert.match(link.props.href, /\/zh-cn\//);
	// One wording for the discount, in the table and in the note.
	const notes = renderedNodeText(allNodes(view, hasClass("dsh-us-history-notes"))[0]);
	assert.match(notes, /2\.5 折价格转为正式价格/);
	assert.doesNotMatch(renderedNodeText(view), /75%/);
	assert.match(rows[2].head, /限时 2\.5 折/);
});

test("price history defaults to the Session model only when it has a price", async () => {
	for (const [sessionModel, expected] of [
		["deepseek-v4-flash-vision-exp", "deepseek-v4-flash-vision-exp"],
		["my-model", "my-model"],
		["cny-only", "deepseek-flash"],
		["no-such-model", "deepseek-flash"],
		["empty-model", "deepseek-flash"],
		[null, "deepseek-flash"]
	]) {
		const { view } = await mountPriceHistory({ sessionModel, override: { ...customPricing, "empty-model": {} } });
		assert.equal(selectValue(view, "model"), expected, String(sessionModel));
	}
});

test("custom pricing is labelled, undated and without official steps, links or notes", async () => {
	const history = await mountPriceHistory({ override: { ...customPricing, "deepseek-v4-pro": { cny: { peak: { output: 99 } } } } });
	for (const model of ["my-model", "deepseek-v4-pro"]) {
		const view = history.choose("model", model);
		assert.match(renderedNodeText(allNodes(view, hasClass("dsh-us-history-custom"))[0]), /Custom pricing/);
		const rows = tableRows(view);
		assert.equal(rows.length, 1);
		assert.match(rows[0].head, /^All dates Custom pricing/);
		assert.equal(allNodes(view, (node) => node.type === "a").length, 0);
		assert.equal(allNodes(view, (node) => node.props?.["data-notice"] !== undefined).length, 0);
		assert.equal(allNodes(view, (node) => node.type === "input").length, 0);
		assert.equal(allNodes(view, hasClass("dsh-us-time-tick")).length, 0);
	}
	const view = history.choose("model", "my-model");
	assert.deepEqual(tableRows(view)[0].cells, ["0.04", "2", "8", "Unknown", "Unknown", "Unknown"]);
	const dollars = history.choose("currency", "USD");
	// The CNY price that is missing makes the band unknown in USD as well.
	assert.deepEqual(tableRows(dollars)[0].cells, ["0.006", "0.3", "1.2", "Unknown", "Unknown", "Unknown"]);
	assert.match(renderedNodeText(allNodes(dollars, (node) => node.type === "caption")[0]), /USD per million tokens/);
});

test("a model missing an enabled currency is unknown in the chart, table and readout", async () => {
	const history = await mountPriceHistory();
	for (const currency of ["CNY", "USD"]) {
		history.choose("model", "cny-only");
		const view = history.choose("currency", currency);
		assert.equal(allNodes(view, hasClass("dsh-us-history-custom")).length, 1);
		assert.deepEqual(tableRows(view)[0].cells, Array(6).fill("Unknown"));
		assert.deepEqual(allNodes(view, hasClass("dsh-us-selection-value")).map(renderedNodeText), Array(6).fill("Unknown"));
		assert.equal(allNodes(view, hasClass("dsh-us-chart-empty")).length, 3);
		assert.deepEqual(allNodes(view, (node) => node.type === "path").map((node) => node.props.d), Array(6).fill(""));
	}
	// With CNY alone enabled the ledger prices it, and the view shows it.
	const single = await mountPriceHistory({ sessionModel: "cny-only", currencies: ["CNY"] });
	assert.equal(selectValue(single.view, "model"), "cny-only");
	assert.deepEqual(tableRows(single.view)[0].cells, ["1", "2", "3", "1", "2", "3"]);
});

const customLabelText = {
	en: {
		priced: "Custom pricing (overridePricing): these prices apply to the whole history.",
		unpriced: "Custom pricing (overridePricing): the price is unknown because the configuration is not complete in every enabled currency."
	},
	zh: {
		priced: "自定义价格（overridePricing）：这些价格适用于全部历史。",
		unpriced: "自定义价格（overridePricing）：配置并非在每个启用币种下都完整，因此价格未知。"
	}
};
const customLabels = (view) => allNodes(view, hasClass("dsh-us-history-custom")).map(renderedNodeText);

test("custom pricing without any known price says why the price is unknown", async () => {
	for (const locale of ["en", "zh"]) {
		const history = await mountPriceHistory({ locale, override: { ...customPricing, "empty-model": {} } });
		for (const model of ["cny-only", "empty-model"]) {
			for (const currency of ["CNY", "USD"]) {
				history.choose("model", model);
				const view = history.choose("currency", currency);
				assert.deepEqual(customLabels(view), [customLabelText[locale].unpriced], `${locale}/${model}/${currency}`);
			}
		}
	}
});

test("custom pricing with a known price keeps its label and official pricing has none", async () => {
	for (const locale of ["en", "zh"]) {
		const history = await mountPriceHistory({ locale });
		const unknown = locale === "zh" ? "未知" : "Unknown";
		for (const currency of ["CNY", "USD"]) {
			// my-model: a known peak band and an unknown off-peak band.
			history.choose("model", "my-model");
			let view = history.choose("currency", currency);
			assert.deepEqual(tableRows(view)[0].cells.slice(3), Array(3).fill(unknown));
			assert.deepEqual(customLabels(view), [customLabelText[locale].priced], `${locale}/my-model/${currency}`);
			view = history.choose("model", "deepseek-v4-pro");
			assert.deepEqual(customLabels(view), [], `${locale}/deepseek-v4-pro/${currency}`);
		}
		// With CNY alone enabled the same configuration has known prices.
		const single = await mountPriceHistory({ locale, sessionModel: "cny-only", currencies: ["CNY"] });
		assert.deepEqual(customLabels(single.view), [customLabelText[locale].priced], `${locale}/cny-only`);
	}
});

test("the three charts share one time axis and start their price axis at zero", async () => {
	const history = await mountPriceHistory({ sessionModel: "deepseek-v4-pro" });
	const charts = allNodes(history.view, hasClass("dsh-us-chart"));
	assert.deepEqual(charts.map((chart) => chart.props["data-item"]), ["cacheHit", "cacheMiss", "output"]);
	assert.deepEqual(charts.map((chart) => renderedNodeText(allNodes(chart, hasClass("dsh-us-chart-max"))[0])), ["¥1", "¥12", "¥27"]);
	const paths = charts.map((chart) => ["dsh-us-line-peak", "dsh-us-line-valley"]
		.map((name) => allNodes(chart, hasClass(name))[0].props.d));
	const starts = paths[0][0].match(/[ML][\d.]+/g).map((point) => point.slice(1));
	for (const [peak, valley] of paths) {
		assert.deepEqual(peak.match(/[ML][\d.]+/g).map((point) => point.slice(1)), starts, "common time axis");
		assert.equal(valley.split("M").length, 2, "one unbroken line");
	}
	// Equal until peak/off-peak pricing began, different afterwards.
	assert.equal(paths[2][0].split("L").slice(0, -2).join("L"), paths[2][1].split("L").slice(0, -2).join("L"));
	assert.notEqual(paths[2][0], paths[2][1]);
	// The launch price is the highest and the peak price of August the highest of its chart.
	assert.match(paths[1][0], /^M0 6L/);
	assert.match(paths[2][0], / 6L1000 6$/);
	const gap = history.choose("model", "my-model");
	const unknown = allNodes(gap, hasClass("dsh-us-line-valley")).map((node) => node.props.d);
	assert.deepEqual(unknown, ["", "", ""], "an unknown price draws no line, not a line at zero");
});

test("pointer and keyboard select a period and read its values", async () => {
	const history = await mountPriceHistory({ sessionModel: "deepseek-v4-pro" });
	const values = (view) => allNodes(view, hasClass("dsh-us-selection-value")).map(renderedNodeText);
	assert.deepEqual(values(history.view), ["¥0.3", "¥0.15", "¥9", "¥4.5", "¥27", "¥13.5"]);
	const slider = (view) => allNodes(view, (node) => node.type === "input")[0];
	assert.deepEqual([slider(history.view).props.type, slider(history.view).props.min, slider(history.view).props.max, slider(history.view).props.value],
		["range", 0, 3, 3]);
	slider(history.view).props.onChange({ target: { value: "1" } });
	let view = history.render();
	assert.deepEqual(values(view), ["¥0.25", "¥0.25", "¥3", "¥3", "¥6", "¥6"]);
	assert.match(slider(view).props["aria-valuetext"], /^2026-04-25; 75% limited-time discount; Cache hit: Peak ¥0\.25, Off-peak ¥0\.25;/);
	const plot = allNodes(view, hasClass("dsh-us-chart-plot"))[0];
	const pointer = (clientX) => ({ clientX, currentTarget: { getBoundingClientRect: () => ({ left: 100, width: 200 }) } });
	plot.props.onPointerMove(pointer(100));
	assert.equal(slider(history.render()).props.value, 0);
	plot.props.onPointerDown(pointer(299));
	assert.equal(slider(history.render()).props.value, 3);
	view = history.choose("model", "deepseek-v4-flash");
	assert.equal(slider(view).props.value, slider(view).props.max, "another model starts at its latest period");
});

test("a failed, missing or unusable route shows a retry that asks again", async () => {
	for (const [name, answer] of [
		["a missing route", () => Promise.reject(new Error("transport failure for /api/usage-scope/getPriceHistory: HTTP 404"))],
		["a refused call", () => Promise.resolve({ ok: false, error: { code: "x" } })],
		["another shape", () => Promise.resolve({ ok: true, value: {} })],
		["a synchronous failure", () => { throw new Error("no channel"); }]
	]) {
		const history = await mountPriceHistory({ rpc: (call) => call === 1 ? answer() : Promise.resolve(priceAnswer()) });
		assert.equal(history.view.props.role, "alert", name);
		assert.match(renderedNodeText(history.view), /could not be loaded/);
		allNodes(history.view, hasClass("dsh-us-button dsh-us-retry"))[0].props.onClick();
		history.render();
		await history.advance(0);
		assert.equal(history.calls.length, 2, name);
		assert.equal(tableRows(history.render()).length, 1, name);
		assert.ok(history.layouts.includes("retry"), "focus is moved off the button that disappears");
	}
});

test("an unanswered price history request times out into the retry state", async () => {
	const history = await mountPriceHistory({ rpc: () => new Promise(() => {}) });
	assert.match(renderedNodeText(history.view), /Loading price history/);
	await history.advance(20_000);
	assert.equal(history.calls[0].signal.aborted, true);
	assert.equal(history.render().props.role, "alert");
});

test("a late answer neither writes to a closed view nor replaces a newer one", async () => {
	const pending = [];
	const history = await mountPriceHistory({ rpc: () => new Promise((resolve) => pending.push(resolve)) });
	history.renderer.unmount();
	assert.equal(history.calls[0].signal.aborted, true, "leaving the view cancels the request");
	const writes = history.renderer.writes;
	pending[0](priceAnswer());
	await history.advance(0);
	assert.equal(history.renderer.writes, writes, "no state write after the view was left");

	// An answer that arrives after a newer one does not replace it.
	const answers = [];
	const next = await mountPriceHistory({ rpc: () => new Promise((resolve) => answers.push(resolve)) });
	await next.advance(20_000);
	allNodes(next.render(), hasClass("dsh-us-button dsh-us-retry"))[0].props.onClick();
	next.render();
	await next.advance(0);
	answers[1](priceAnswer({}, ["USD"]));
	await next.advance(0);
	answers[0](priceAnswer({}, ["CNY"]));
	await next.advance(0);
	assert.equal(selectValue(next.render(), "currency"), "USD");
});

test("price numbers are shown as published or configured, without rounding or exponents", () => {
	const { api } = loadBalanceTestApi();
	assert.deepEqual([0, 0.003625, 0.03625, 0.1, 27, 13.5, 1e-7, 1.25e-9, 1e21, 0.30000000000000004, 123.456789].map(api.formatRate),
		["0", "0.003625", "0.03625", "0.1", "27", "13.5", "0.0000001", "0.00000000125", "1000000000000000000000", "0.30000000000000004", "123.456789"]);
	assert.equal(api.formatPriceDate(Date.parse("2026-09-10T04:00:00Z"), "instant"), "2026-09-10 12:00");
	assert.equal(api.formatPriceDate(Date.parse("2026-04-23T16:00:00Z"), "date"), "2026-04-24");
});

test("every price period reason and Pro note has a translation in both languages", () => {
	const { api } = loadBalanceTestApi();
	const keys = (dictionary) => Object.keys(dictionary).sort().join();
	assert.equal(keys(api.zh), keys(api.en));
	for (const dictionary of [api.zh, api.en]) {
		for (const entries of Object.values(PRICE_HISTORY)) {
			for (const entry of entries) assert.ok(dictionary[`usageScope.history.reason.${entry.noticeId}`], entry.noticeId);
		}
		for (const notice of PRICE_NOTICES.filter((candidate) => candidate.noteFor)) {
			assert.ok(dictionary[`usageScope.history.note.${notice.id}`], notice.id);
		}
	}
});

test("the popup switches between usage and price history and places focus after each switch", async () => {
	const focused = [];
	const element = (name) => ({ focus: () => focused.push(name), contains: () => false, scrollTop: 40,
		getBoundingClientRect: () => ({ width: 0, height: 0 }) });
	const panel = element("panel");
	const renderer = makeHookRenderer({ attach(view) {
		for (const node of allNodes(view, (candidate) => candidate.props?.ref)) {
			const name = node.props["data-action"] ?? (node.props.role === "dialog" ? "panel" : "trigger");
			node.props.ref.current = name === "panel" ? panel : element(name);
		}
	} });
	const listeners = {};
	const browser = {
		document: { body: {}, addEventListener: (name, listener) => { listeners[name] = listener; },
			removeEventListener: (name) => { delete listeners[name]; } },
		window: { innerWidth: 1024, innerHeight: 768, addEventListener() {}, removeEventListener() {} }
	};
	const { api, advance } = loadBalanceTestApi(renderer.react, undefined, browser);
	let historyCalls = 0;
	api.bindPriceHistoryRpc(async () => { historyCalls += 1; return priceAnswer(); });
	api.bindUsageScopesRpc(async (_base, _method, payload) => refreshResponse(payload));
	let sessionId = "history-root";
	const render = () => renderer.render(() => api.BillingStatus({
		useProjection: (name) => name === "billingLedger" ? refreshLedger() : { next: null, lastUsed: { model: "deepseek-v4-pro" } },
		t: (key) => key, sessionId
	}));
	const find = (view, action) => allNodes(view, (node) => node.props?.["data-action"] === action)[0];
	const historyView = (view) => allNodes(view, (node) => node.type === api.PriceHistoryView)[0];
	try {
		let view = render();
		findRenderedNode(view, (node) => node.props?.role === "button").props.onClick();
		view = render();
		assert.equal(historyView(view), undefined, "no price history request while usage is shown");
		find(view, "history").props.onClick();
		panel.scrollTop = 40;
		view = render();
		assert.equal(historyView(view).props.sessionModel, "deepseek-v4-pro");
		assert.equal(focused.at(-1), "back");
		assert.equal(panel.scrollTop, 0);
		assert.equal(find(view, "history"), undefined);
		assert.equal(allNodes(view, (node) => node.type === "section").length, 0);
		find(view, "back").props.onClick();
		view = render();
		assert.equal(historyView(view), undefined);
		assert.equal(focused.at(-1), "history");
		assert.equal(allNodes(view, (node) => node.type === "section").length, 4);
		find(view, "history").props.onClick();
		view = render();
		allNodes(view, hasClass("dsh-us-close"))[0].props.onClick();
		view = render();
		assert.equal(focused.at(-1), "trigger");
		assert.equal(allNodes(view, (node) => node.props?.role === "dialog").length, 0);
		findRenderedNode(view, (node) => node.props?.role === "button").props.onClick();
		view = render();
		assert.equal(historyView(view), undefined, "a reopened popup starts with usage");
		find(view, "history").props.onClick();
		render();
		// Escape closes the popup from the price history as from the usage view.
		listeners.keydown({ key: "Escape", preventDefault() {} });
		view = render();
		assert.equal(allNodes(view, (node) => node.props?.role === "dialog").length, 0);
		assert.equal(focused.at(-1), "trigger");
		findRenderedNode(view, (node) => node.props?.role === "button").props.onClick();
		view = render();
		find(view, "history").props.onClick();
		render();
		sessionId = "other-root";
		view = render();
		view = render();
		assert.equal(allNodes(view, (node) => node.props?.role === "dialog").length, 0, "another Session closes the popup");
		assert.equal(historyCalls, 0, "the request belongs to the mounted view");
		await advance(0);
	} finally {
		renderer.unmount();
	}
});
