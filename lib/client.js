/**
 * dsh-usage-scope — browser half.
 *
 * DSH owns the native `stats`/Usage pills. This bundle contributes a
 * responsive Usage & Billing Zone in `conversation.composer.dock`: Current
 * Session, authoritative Multi-Agent Tree, Local Today, and Balance. It never
 * shadows or reimplements native token/timing/context execution UI.
 *
 * Format mirrors the shipped bundle: window.__ModuleLoader__.load({ id, factory }),
 * no build step required.
 */
window.__ModuleLoader__.load({
	id: "dsh-usage-scope",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
		let react = require("react");
		let reactDom = null;
		try {
			reactDom = require("react-dom");
		} catch {
			// Portal support is optional; the detail surface falls back inline.
		}

		const NS = "usage-scope";
		/** How many decimals to show for currency amounts (truncated, never rounded). */
		const AMOUNT_DECIMALS = 2;
		const USAGE_SCOPES_REFRESH_MS = 60 * 1000;
		const USAGE_SCOPES_RPC_TIMEOUT_MS = 60 * 1000;

		// ---- provider-scoped balance readout (via Host RPC, no Session events) ----
		// The browser sends only the active Session ID. The Host independently
		// reads DSH's Session Controller projection and chooses the balance source.
		// Credentials remain Host-side. A balance is never shared across Session
		// identities, and provider changes invalidate the old result immediately.
		const SOURCE_REFRESH_MS = 5 * 60 * 1000; // Poll external/profile-wide sources every five minutes.
		const BALANCE_RPC_TIMEOUT_MS = 165 * 1000; // The DSH account service may take up to 120 seconds.
		const BALANCE_STALE_TTL_MS = SOURCE_REFRESH_MS;
		const BALANCE_RETRY_DELAYS_MS = [1000, 3000];
		const BALANCE_RETRYABLE_ERRORS = new Set([
			"no-channel",
			"rpc-error",
			"session-authority-unavailable",
			"session-selection-timeout",
			"session-unavailable",
			"model-selection-unavailable",
			"default-model-unavailable",
			"selection-changed",
			"account-provider-unavailable",
			"account-balance-failed",
			"account-balance-unavailable",
			"no-account-session"
		]);
		const BALANCE_RETRY_RESET_MS = 30 * 1000;
		const BEIJING_HOUR_MS = 60 * 60 * 1000;
		const EVENT_REFRESH_DEBOUNCE_MS = 300;
		const refreshTasks = new Map();
		let refreshSchedulerTimer = null;
		// The shared Web client runs in a browser on Web and in Electron's renderer on Desktop.
		function currentTimeZone() {
			try {
				return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
			} catch {
				return "UTC";
			}
		}
		function dateKeyInTimeZone(timeEpochMs, timeZone = currentTimeZone()) {
			if (!Number.isFinite(timeEpochMs)) return null;
			try {
				const parts = Object.fromEntries(new Intl.DateTimeFormat("en-CA", {
					timeZone,
					year: "numeric",
					month: "2-digit",
					day: "2-digit"
				}).formatToParts(new Date(timeEpochMs))
					.filter((part) => part.type === "year" || part.type === "month" || part.type === "day")
					.map((part) => [part.type, part.value]));
				if (!parts.year || !parts.month || !parts.day) return null;
				return `${parts.year.padStart(4, "0")}-${parts.month}-${parts.day}`;
			} catch {
				return null;
			}
		}
		function nextBeijingHourBoundary(timeEpochMs) {
			const beijingEpochMs = timeEpochMs + 8 * BEIJING_HOUR_MS;
			return (Math.floor(beijingEpochMs / BEIJING_HOUR_MS) + 1) * BEIJING_HOUR_MS - 8 * BEIJING_HOUR_MS;
		}
		function nextLocalDayBoundary(timeEpochMs) {
			const nextDay = new Date(timeEpochMs);
			nextDay.setHours(24, 0, 0, 0);
			return nextDay.getTime();
		}
		function scheduleRefreshTasks() {
			if (refreshSchedulerTimer !== null) {
				clearTimeout(refreshSchedulerTimer);
				refreshSchedulerTimer = null;
			}
			const now = Date.now();
			let nextAt = Infinity;
			for (const task of refreshTasks.values()) {
				if (task.subscribers === 0 || task.inFlight) continue;
				nextAt = Math.min(nextAt, task.nextRunAt, task.requestedAt ?? Infinity);
			}
			if (Number.isFinite(nextAt)) {
				refreshSchedulerTimer = setTimeout(runScheduledRefreshTasks, Math.max(0, nextAt - now));
			}
		}
		function runScheduledRefreshTasks() {
			refreshSchedulerTimer = null;
			const now = Date.now();
			for (const task of refreshTasks.values()) {
				if (task.subscribers === 0 || task.inFlight) continue;
				const periodicDue = task.nextRunAt <= now;
				const eventDue = task.requestedAt !== null && task.requestedAt <= now;
				if (!periodicDue && !eventDue) continue;
				const force = task.forceRequested;
				task.requestedAt = null;
				task.forceRequested = false;
				task.nextRunAt = task.nextRunAtAfterRun(Date.now());
				task.inFlight = true;
				Promise.resolve()
					.then(() => task.run(force))
					.catch(() => {})
					.finally(() => {
						task.inFlight = false;
						if (task.subscribers === 0 && refreshTasks.get(task.key) === task) refreshTasks.delete(task.key);
						scheduleRefreshTasks();
					});
			}
			scheduleRefreshTasks();
		}
		function registerRefreshTask(key, run, options = {}) {
			let task = refreshTasks.get(key);
			if (!task) {
				task = {
					key,
					run,
					nextRunAtAfterRun: options.nextRunAtAfterRun ?? ((now) => now + SOURCE_REFRESH_MS),
					nextRunAt: options.initialRunAt ?? Date.now(),
					requestedAt: null,
					forceRequested: false,
					subscribers: 0,
					inFlight: false
				};
				refreshTasks.set(key, task);
			} else {
				task.run = run;
				task.nextRunAtAfterRun = options.nextRunAtAfterRun ?? task.nextRunAtAfterRun;
			}
			task.subscribers += 1;
			scheduleRefreshTasks();
			let released = false;
			return () => {
				if (released) return;
				released = true;
				task.subscribers = Math.max(0, task.subscribers - 1);
				if (task.subscribers === 0) {
					task.requestedAt = null;
					task.forceRequested = false;
					if (!task.inFlight && refreshTasks.get(key) === task) refreshTasks.delete(key);
				}
				scheduleRefreshTasks();
			};
		}
		function requestRefreshTask(key, { force = false, delayMs = 0, coalesce = false } = {}) {
			const task = refreshTasks.get(key);
			if (!task || task.subscribers === 0) return;
			const requestedAt = Date.now() + Math.max(0, delayMs);
			// A usage burst shares the first deadline rather than postponing
			// publication indefinitely as more ledger changes arrive.
			task.requestedAt = coalesce && task.requestedAt !== null
				? Math.min(task.requestedAt, requestedAt) : requestedAt;
			task.forceRequested = task.forceRequested || force;
			scheduleRefreshTasks();
		}
		/** `callGetBalance` is bound in `apply(ctx)` when `connection` is injected. */
		let callGetBalance = null;
		let callGetSessionDailyCost = null;
		let callGetUsageScopes = null;
		let callGetPriceHistory = null;

		/**
		 * Ask the Host to resolve this Session's provider and fetch its recharge
		 * balance. A caller deadline settles even if Connection ignores abort.
		 */
		async function rpcFetchBalance(sessionId, controller) {
			const empty = { enabled: true, sessionId, provider: null, balanceGeneration: null, balances: { CNY: null, USD: null }, error: null };
			if (typeof callGetBalance !== "function") return { ...empty, error: "no-channel" };
			if (controller.signal.aborted) return { ...empty, error: "rpc-cancelled" };
			let timer = null;
			let removeAbort = null;
			let deadlineHit = false;
			const aborted = new Promise((resolve) => {
				const onAbort = () => resolve({ status: deadlineHit ? "timeout" : "aborted" });
				if (controller.signal.aborted) onAbort();
				else {
					controller.signal.addEventListener("abort", onAbort, { once: true });
					removeAbort = () => controller.signal.removeEventListener("abort", onAbort);
				}
			});
			const timeout = new Promise((resolve) => {
				timer = setTimeout(() => {
					deadlineHit = true;
					controller.abort();
					resolve({ status: "timeout" });
				}, BALANCE_RPC_TIMEOUT_MS);
			});
			const request = Promise.resolve().then(() => callGetBalance(
				"/api", "usage-scope/getBalance", { sessionId }, controller.signal
			)).then((result) => ({ status: "fulfilled", result }), () => ({ status: "rejected" }));
			try {
				const outcome = await Promise.race([request, timeout, aborted]);
				if (outcome.status === "timeout") return { ...empty, error: "rpc-timeout" };
				if (outcome.status === "aborted") return { ...empty, error: "rpc-cancelled" };
				if (outcome.status !== "fulfilled" || outcome.result?.ok !== true) {
					return { ...empty, error: outcome.result?.error?.code ?? "rpc-error" };
				}
				const value = outcome.result.value ?? empty;
				return {
					...empty,
					enabled: Boolean(value?.enabled),
					provider: value?.provider === "deepseek-account" || value?.provider === "deepseek-official" ? value.provider : null,
					balanceGeneration: Number.isSafeInteger(value?.balanceGeneration) && value.balanceGeneration >= 0
						? value.balanceGeneration
						: null,
					balances: {
						CNY: safeBalance(value?.balances?.CNY),
						USD: safeBalance(value?.balances?.USD)
					},
					error: typeof value?.error === "string" ? value.error : null
				};
			} finally {
				if (timer !== null) clearTimeout(timer);
				removeAbort?.();
			}
		}
		function safeBalance(v) {
			return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;
		}
		/** Balance state is scoped to one mounted Session; overlapping rows share one task. */
		const balanceEntries = new Map();
		function balanceRefreshKey(sessionId) {
			return `balance:${sessionId}`;
		}
		function emitBalance(entry) {
			for (const listener of entry.listeners) listener(entry.value);
		}
		function invalidateBalanceEntry(entry, selectedProvider, identityEpoch = entry.identityEpoch) {
			if (entry.selectedProvider === selectedProvider && entry.identityEpoch === identityEpoch) return false;
			entry.selectedProvider = selectedProvider;
			entry.identityEpoch = identityEpoch;
			entry.generation += 1;
			entry.retryCount = 0;
			entry.lastRetryAt = null;
			entry.controller?.abort();
			entry.controller = null;
			if (entry.expiryTimer !== null) clearTimeout(entry.expiryTimer);
			entry.expiryTimer = null;
			entry.value = null;
			emitBalance(entry);
			return true;
		}
		function invalidateBalanceEntries(predicate = () => true) {
			for (const entry of balanceEntries.values()) {
				if (!predicate(entry)) continue;
				if (!invalidateBalanceEntry(entry, entry.selectedProvider, entry.identityEpoch + 1)) continue;
				requestRefreshTask(balanceRefreshKey(entry.sessionId), { delayMs: EVENT_REFRESH_DEBOUNCE_MS });
			}
		}
		function invalidateRemovedSessionBalance(sessionId) {
			if (typeof sessionId !== "string") return;
			const entry = balanceEntries.get(sessionId);
			if (!entry) return;
			entry.generation += 1;
			entry.controller?.abort();
			entry.controller = null;
			if (entry.expiryTimer !== null) clearTimeout(entry.expiryTimer);
			entry.expiryTimer = null;
			entry.value = null;
			entry.releaseRefresh?.();
			entry.releaseRefresh = null;
			balanceEntries.delete(sessionId);
			emitBalance(entry);
		}
		function subscribeBalance(sessionId, selectedProvider, listener) {
			if (typeof sessionId !== "string" || sessionId.length === 0) {
				listener(null);
				return () => {};
			}
			let entry = balanceEntries.get(sessionId);
			let selectionChanged = false;
			if (!entry) {
				entry = {
					sessionId,
					selectedProvider,
					identityEpoch: 0,
					generation: 0,
					retryCount: 0,
					lastRetryAt: null,
					value: null,
					listeners: new Set(),
					controller: null,
					expiryTimer: null,
					releaseRefresh: null
				};
				balanceEntries.set(sessionId, entry);
			} else {
				selectionChanged = invalidateBalanceEntry(entry, selectedProvider);
			}
			entry.listeners.add(listener);
			listener(entry.value);
			if (entry.releaseRefresh === null) {
				const refreshKey = balanceRefreshKey(sessionId);
				entry.releaseRefresh = registerRefreshTask(refreshKey, () => refreshBalance(sessionId));
				requestRefreshTask(refreshKey);
			} else if (selectionChanged) {
				requestRefreshTask(balanceRefreshKey(sessionId));
			}
			return () => {
				entry.listeners.delete(listener);
				if (entry.listeners.size !== 0) return;
				entry.releaseRefresh?.();
				entry.releaseRefresh = null;
				entry.controller?.abort();
				entry.controller = null;
				if (entry.expiryTimer !== null) clearTimeout(entry.expiryTimer);
				entry.expiryTimer = null;
				entry.generation += 1;
				if (balanceEntries.get(sessionId) === entry) balanceEntries.delete(sessionId);
			};
		}
		async function refreshBalance(sessionId) {
			const entry = balanceEntries.get(sessionId);
			if (!entry || entry.listeners.size === 0) return;
			if (entry.lastRetryAt !== null && Date.now() - entry.lastRetryAt >= BALANCE_RETRY_RESET_MS) {
				entry.retryCount = 0;
				entry.lastRetryAt = null;
			}
			const generation = entry.generation;
			const controller = new AbortController();
			entry.controller = controller;
			// Remove the previous success as soon as refresh starts. A hung provider
			// can never leave an old balance visible while this bounded RPC runs.
			entry.value = {
				enabled: true,
				sessionId,
				provider: entry.selectedProvider,
					balanceGeneration: null,
				generation,
				fetchedAt: Date.now(),
				loading: true,
				balances: { CNY: null, USD: null },
				error: null
			};
			emitBalance(entry);
			let result = await rpcFetchBalance(sessionId, controller);
			if (balanceEntries.get(sessionId) !== entry || entry.generation !== generation) return;
			if (entry.selectedProvider !== null && result.provider !== null && result.provider !== entry.selectedProvider) {
				entry.value = {
					enabled: true,
					sessionId,
					provider: null,
					generation,
					fetchedAt: Date.now(),
					loading: false,
					balances: { CNY: null, USD: null },
					error: "selection-changed"
				};
				requestRefreshTask(balanceRefreshKey(sessionId), { delayMs: EVENT_REFRESH_DEBOUNCE_MS });
			} else {
				if (result.provider === "deepseek-official" && result.balanceGeneration === null) {
					result = { ...result, balances: { CNY: null, USD: null }, error: "balance-identity-unavailable" };
				}
				entry.value = { ...result, generation, fetchedAt: Date.now(), loading: false };
				if (BALANCE_RETRYABLE_ERRORS.has(entry.value.error)) {
					const delayMs = BALANCE_RETRY_DELAYS_MS[entry.retryCount];
					if (delayMs !== undefined) {
						entry.retryCount += 1;
						entry.lastRetryAt = Date.now();
						requestRefreshTask(balanceRefreshKey(sessionId), { delayMs });
					}
				} else {
					entry.retryCount = 0;
					entry.lastRetryAt = null;
				}
			}
			if (entry.expiryTimer !== null) clearTimeout(entry.expiryTimer);
			entry.expiryTimer = setTimeout(() => {
				if (balanceEntries.get(sessionId) !== entry || entry.generation !== generation) return;
				entry.value = null;
				entry.expiryTimer = null;
				emitBalance(entry);
			}, BALANCE_STALE_TTL_MS);
			entry.controller = null;
			emitBalance(entry);
		}
		async function rpcFetchSessionDailyCost(force = false, sessionId) {
			const timeZone = currentTimeZone();
			const unavailable = {
				status: "unavailable",
				date: dateKeyInTimeZone(Date.now(), timeZone),
				timeZone,
				sessionCount: 0,
				currentSession: { status: "unavailable", totals: null }
			};
			if (typeof callGetSessionDailyCost !== "function") return unavailable;
			try {
				const result = await callGetSessionDailyCost("/api", "usage-scope/getSessionDailyCost", { force, timeZone, sessionId });
				if (result?.ok !== true) return unavailable;
				const value = result.value ?? {};
				const status = ["ready", "unknown", "unavailable"].includes(value.status) ? value.status : "unavailable";
				const date = typeof value.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value.date)
					? value.date
					: unavailable.date;
				const resolvedTimeZone = typeof value.timeZone === "string" && value.timeZone.length > 0
					? value.timeZone
					: timeZone;
				const sessionCount = Number.isSafeInteger(value.sessionCount) && value.sessionCount >= 0 ? value.sessionCount : 0;
				const totals = {
					CNY: safeCost(value.totals?.CNY),
					USD: safeCost(value.totals?.USD)
				};
				if (status === "ready" && (totals.CNY === null || totals.USD === null)) return unavailable;
				const currentSessionStatus = ["ready", "unknown", "unavailable"].includes(value.currentSession?.status)
					? value.currentSession.status
					: "unavailable";
				const currentSessionTotals = {
					CNY: safeCost(value.currentSession?.totals?.CNY),
					USD: safeCost(value.currentSession?.totals?.USD)
				};
				const currentSession = currentSessionStatus === "ready"
					&& (currentSessionTotals.CNY === null || currentSessionTotals.USD === null)
					? unavailable.currentSession
					: { status: currentSessionStatus, totals: currentSessionTotals };
				return { status, date, timeZone: resolvedTimeZone, totals, sessionCount, currentSession };
			} catch {
				return unavailable;
			}
		}
		function safeCost(value) {
			return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
		}
		function parseStatus(value, allowed) {
			return typeof value === "string" && allowed.includes(value) ? value : "unavailable";
		}
		function parseMoney(value) {
			if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
			return { CNY: safeCost(value.CNY), USD: safeCost(value.USD) };
		}
		function parseTokens(value) {
			if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
			const tokens = {};
			for (const key of ["uncachedInput", "cacheRead", "cacheWrite", "output", "reasoning"]) {
				const entry = value[key];
				tokens[key] = Number.isSafeInteger(entry) && entry >= 0 ? entry : null;
			}
			return tokens;
		}
		function parseCacheHit(value) {
			return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1 ? value : null;
		}
		function parseDiagnostics(value) {
			const source = value !== null && typeof value === "object" && !Array.isArray(value) ? value : {};
			const diagnostics = {};
			for (const key of ["external", "unsupported", "corrupt", "unreadable", "duplicate", "malformed", "membershipUnavailable"]) {
				diagnostics[key] = source[key] === true;
			}
			return diagnostics;
		}
		function parseReasoningReported(value) {
			return value === true ? true : value === false ? false : null;
		}
		function parseScope(value, allowed, tree = false) {
			const status = parseStatus(value?.status, allowed);
			const scope = {
				cumulative: parseMoney(value?.cumulative),
				today: parseMoney(value?.today),
				tokens: parseTokens(value?.tokens),
				reasoningReported: parseReasoningReported(value?.reasoningReported),
				cacheHit: parseCacheHit(value?.cacheHit),
				pricingKnown: value?.pricingKnown === true,
				usageKnown: value?.usageKnown === true,
				reasoningReported: value?.reasoningReported === true
					? true
					: value?.reasoningReported === false
						? false
						: null,
				status
			};
			if (tree) {
				scope.complete = value?.complete === true;
				scope.observedPricingKnown = value?.observedPricingKnown === true;
				scope.observedUsageKnown = value?.observedUsageKnown === true;
				scope.hasDescendants = value?.hasDescendants === true
					? true
					: value?.hasDescendants === false
						? false
						: null;
				scope.coordinatorDirect = value?.coordinatorDirect === null || value?.coordinatorDirect === void 0
					? null
					: {
						cumulative: parseMoney(value.coordinatorDirect.cumulative),
						today: parseMoney(value.coordinatorDirect.today),
						tokens: parseTokens(value.coordinatorDirect.tokens),
						reasoningReported: parseReasoningReported(value.coordinatorDirect.reasoningReported)
					};
				scope.subagentsAggregate = value?.subagentsAggregate === null || value?.subagentsAggregate === void 0
					? null
					: {
						cumulative: parseMoney(value.subagentsAggregate.cumulative),
						today: parseMoney(value.subagentsAggregate.today),
						tokens: parseTokens(value.subagentsAggregate.tokens),
						reasoningReported: parseReasoningReported(value.subagentsAggregate.reasoningReported),
						pricingKnown: value.subagentsAggregate.pricingKnown === true,
						usageKnown: value.subagentsAggregate.usageKnown === true,
						status: parseStatus(value.subagentsAggregate.status, ["ready", "partial", "unknown", "unavailable"])
					};
				scope.diagnostics = parseDiagnostics(value?.diagnostics);
			}
			return scope;
		}
		function unavailableUsageScopes(error = null, timeZone = currentTimeZone()) {
			const date = dateKeyInTimeZone(Date.now(), timeZone);
			return {
				date,
				timeZone,
				session: parseScope(null, ["ready", "unknown", "unavailable"]),
				tree: parseScope(null, ["ready", "partial", "unknown", "unavailable"], true),
				local: parseScope(null, ["ready", "unknown", "unavailable"]),
				generatedAt: null,
				error
			};
		}
		const ACCELERATION_STATES = {
			cache: ["idle", "on", "restart", "sourceRoot", "cacheDir", "overlap", "profile", "host", "none", "slow", "unsaved"],
			reads: ["idle", "used", "restart", "host", "capacity", "failed"]
		};
		/** State of the configured experimental options, or null when none is configured. */
		function parseAcceleration(value) {
			const cache = ACCELERATION_STATES.cache.includes(value?.restartCache) ? value.restartCache : null;
			const reads = ACCELERATION_STATES.reads.includes(value?.parallelReads) ? value.parallelReads : null;
			if (cache === null && reads === null) return null;
			const count = (number) => Number.isSafeInteger(number) && number >= 0 ? number : 0;
			return { cache, reads, configured: count(value.configured), effective: count(value.effective), actual: count(value.actual) };
		}
		function parseUsageScopes(value, error = null, timeZone = currentTimeZone()) {
			if (value === null || typeof value !== "object" || Array.isArray(value)) {
				return unavailableUsageScopes(error, timeZone);
			}
			const resolvedTimeZone = typeof value.timeZone === "string" && value.timeZone.length > 0 ? value.timeZone : timeZone;
			const date = typeof value.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value.date)
				? value.date
				: dateKeyInTimeZone(Date.now(), resolvedTimeZone);
			const generatedAt = Number.isFinite(value.generatedAt) ? value.generatedAt : null;
			const local = parseScope(value.local, ["ready", "unknown", "unavailable"]);
			local.sessionCount = Number.isSafeInteger(value.local?.sessionCount) && value.local.sessionCount >= 0
				? value.local.sessionCount
				: null;
			local.acceleration = parseAcceleration(value.local?.acceleration);
			return {
				date,
				timeZone: resolvedTimeZone,
				session: parseScope(value.session, ["ready", "unknown", "unavailable"]),
				tree: parseScope(value.tree, ["ready", "partial", "unknown", "unavailable"], true),
				local,
				generatedAt,
				error
			};
		}
		async function rpcFetchUsageScopes(force, sessionId, scopes) {
			const timeZone = currentTimeZone();
			if (typeof callGetUsageScopes !== "function") return unavailableUsageScopes("no-channel", timeZone);
			const controller = new AbortController();
			const timer = setTimeout(() => controller.abort(), USAGE_SCOPES_RPC_TIMEOUT_MS);
			try {
				const result = await callGetUsageScopes(
					"/api",
					"usage-scope/getUsageScopes",
					{ force, timeZone, sessionId, scopes },
					controller.signal
				);
				if (result?.ok !== true) return unavailableUsageScopes(result?.error?.code ?? "rpc-error", timeZone);
				return parseUsageScopes(result.value, null, timeZone);
			} catch {
				return unavailableUsageScopes(controller.signal.aborted ? "rpc-timeout" : "rpc-error", timeZone);
			} finally {
				clearTimeout(timer);
			}
		}
		const usageScopeParts = ["session", "tree", "local"];
		const usageScopesEntries = new Map();
		let releaseUsageScopesBoundaryRefresh = null;
		let localUsageRevision = 0;
		let localUsageRequestedRevision = 0;
		let localUsageFlight = null;
		function usageScopesRefreshKey(sessionId, part) {
			return `usage-scopes:${part}:${sessionId}`;
		}
		function usageScopesSnapshotValue(entry) {
			return {
				sessionId: entry?.sessionId ?? null,
				sessionValue: entry?.sessionValue ?? null,
				treeValue: entry?.treeValue ?? null,
				localValue: entry?.localValue ?? null,
				sessionRefreshing: entry?.sessionRefreshing === true,
				treeRefreshing: entry?.treeRefreshing === true,
				localRefreshing: entry?.localRefreshing === true,
				sessionError: entry?.sessionError ?? null,
				treeError: entry?.treeError ?? null,
				localError: entry?.localError ?? null
			};
		}
		function emitUsageScopes(entry) {
			const snapshot = usageScopesSnapshotValue(entry);
			for (const listener of entry.listeners) listener(snapshot);
		}
		function usageScopesSnapshot(sessionId) {
			return usageScopesSnapshotValue(typeof sessionId === "string" ? usageScopesEntries.get(sessionId) : undefined);
		}
		function requestUsageScopesRefresh(sessionId, options = {}) {
			const entry = usageScopesEntries.get(sessionId);
			if (!entry || entry.listeners.size === 0) return;
			if (options.force) {
				entry.sessionRevision += 1;
				entry.treeRevision += 1;
				localUsageRevision += 1;
			}
			if (options.clearValues) {
				for (const part of usageScopeParts) {
					entry[`${part}Value`] = null;
					entry[`${part}Error`] = null;
				}
				emitUsageScopes(entry);
			}
			for (const part of usageScopeParts) requestRefreshTask(usageScopesRefreshKey(sessionId, part), options);
		}
		function requestAllUsageScopesRefreshes(options) {
			for (const [sessionId, entry] of usageScopesEntries) {
				if (entry.listeners.size === 0) continue;
				requestUsageScopesRefresh(sessionId, options);
			}
		}
		function fetchLocalUsageScopes(force, sessionId, contextKey, revision) {
			const key = `${contextKey}:${revision}`;
			if (localUsageFlight?.key === key) return localUsageFlight.promise;
			// Local Today is one profile/day view shared by mounted roots. One
			// event burst must not issue competing forced scans for that view.
			const forceRead = force || localUsageRequestedRevision !== revision;
			localUsageRequestedRevision = revision;
			const flight = { key, promise: null };
			flight.promise = rpcFetchUsageScopes(forceRead, sessionId, ["local"]).finally(() => {
				if (localUsageFlight === flight) localUsageFlight = null;
			});
			localUsageFlight = flight;
			return flight.promise;
		}
		async function refreshUsageScopesPart(sessionId, part, force = false) {
			const entry = usageScopesEntries.get(sessionId);
			if (!entry || entry.listeners.size === 0) return;
			const refreshingKey = `${part}Refreshing`;
			const valueKey = `${part}Value`;
			const errorKey = `${part}Error`;
			const timeZone = currentTimeZone();
			const contextKey = `${timeZone}:${dateKeyInTimeZone(Date.now(), timeZone)}`;
			const revision = part === "local" ? localUsageRevision : entry[`${part}Revision`];
			entry[refreshingKey] = true;
			emitUsageScopes(entry);
			const result = part === "local"
				? await fetchLocalUsageScopes(force, sessionId, contextKey, revision)
				: await rpcFetchUsageScopes(force, sessionId, [part]);
			if (usageScopesEntries.get(sessionId) !== entry) return;
			entry[refreshingKey] = false;
			const currentZone = currentTimeZone();
			const currentContext = `${currentZone}:${dateKeyInTimeZone(Date.now(), currentZone)}`;
			if (contextKey !== currentContext || revision !== (part === "local" ? localUsageRevision : entry[`${part}Revision`])) {
				requestRefreshTask(usageScopesRefreshKey(sessionId, part), { force: true });
				emitUsageScopes(entry);
				return;
			}
			entry[valueKey] = result;
			entry[errorKey] = result.error;
			emitUsageScopes(entry);
		}
		function subscribeUsageScopes(sessionId, listener) {
			if (typeof sessionId !== "string" || sessionId.length === 0) {
				listener(usageScopesSnapshotValue(null));
				return () => {};
			}
			let entry = usageScopesEntries.get(sessionId);
			if (!entry) {
				entry = { sessionId, listeners: new Set() };
				for (const part of usageScopeParts) {
					entry[`${part}Revision`] = 0;
					entry[`${part}Value`] = null;
					entry[`${part}Refreshing`] = false;
					entry[`${part}Error`] = null;
					entry[`${part}Release`] = null;
				}
				usageScopesEntries.set(sessionId, entry);
			}
			entry.listeners.add(listener);
			listener(usageScopesSnapshotValue(entry));
			for (const part of usageScopeParts) {
				if (entry[`${part}Release`] !== null) continue;
				entry[`${part}Release`] = registerRefreshTask(
					usageScopesRefreshKey(sessionId, part),
					(force) => refreshUsageScopesPart(sessionId, part, force),
					{ nextRunAtAfterRun: (now) => now + USAGE_SCOPES_REFRESH_MS }
				);
				requestRefreshTask(usageScopesRefreshKey(sessionId, part));
			}
			if (releaseUsageScopesBoundaryRefresh === null) {
				releaseUsageScopesBoundaryRefresh = registerRefreshTask(
					"usage-scopes-boundary",
					() => requestAllUsageScopesRefreshes({ force: true, clearValues: true }),
					{ initialRunAt: nextLocalDayBoundary(Date.now()), nextRunAtAfterRun: nextLocalDayBoundary }
				);
			}
			return () => {
				entry.listeners.delete(listener);
				if (entry.listeners.size === 0) {
					for (const part of usageScopeParts) {
						entry[`${part}Release`]?.();
						entry[`${part}Release`] = null;
					}
					usageScopesEntries.delete(sessionId);
				}
				if (usageScopesEntries.size === 0 && releaseUsageScopesBoundaryRefresh !== null) {
					releaseUsageScopesBoundaryRefresh?.();
					releaseUsageScopesBoundaryRefresh = null;
				}
			};
		}
		function invalidateRemovedUsageScopes(sessionId) {
			if (typeof sessionId !== "string") return;
			const entry = usageScopesEntries.get(sessionId);
			if (!entry) return;
			for (const part of usageScopeParts) {
				entry[`${part}Release`]?.();
				entry[`${part}Release`] = null;
			}
			usageScopesEntries.delete(sessionId);
			emitUsageScopes(entry);
		}

		// ---- price history data ----
		const PRICE_HISTORY_RPC_TIMEOUT_MS = 20 * 1000;
		const PRICE_HISTORY_DEFAULT_MODEL = "deepseek-flash";
		const PRICE_ITEMS = ["cacheHit", "cacheMiss", "output"];
		const PRICE_BANDS = ["peak", "valley"];
		const PRICE_SOURCE_PREFIX = "https://api-docs.deepseek.com/";
		function parsePriceHistory(value) {
			if (!Array.isArray(value?.currencies) || !Array.isArray(value.models)) return null;
			const currencies = value.currencies.filter((iso) => iso === "CNY" || iso === "USD");
			const link = (url) => typeof url === "string" && url.startsWith(PRICE_SOURCE_PREFIX) ? url : null;
			const source = (entry) => ({
				source: entry?.source === "pricing-page" ? "pricing-page" : "announcement",
				links: { zhCN: link(entry?.links?.zhCN), en: link(entry?.links?.en) }
			});
			const prices = (entry) => Object.fromEntries(currencies.map((iso) => [iso, Object.fromEntries(PRICE_BANDS.map((band) => {
				const price = entry?.[iso]?.[band];
				return [band, price === null || typeof price !== "object" ? null
					: Object.fromEntries(PRICE_ITEMS.map((item) => [item, safeCost(price[item])]))];
			}))]));
			const models = value.models.filter((model) => typeof model?.id === "string" && model.id !== ""
				&& Array.isArray(model.periods) && model.periods.length > 0
				&& (model.custom === true || model.periods.every((period) => Number.isFinite(period?.from))))
				.map((model) => ({
					id: model.id,
					custom: model.custom === true,
					periods: model.periods.map((period) => ({
						from: model.custom === true ? null : period.from,
						precision: period?.precision === "instant" ? "instant" : "date",
						reason: model.custom !== true && typeof period?.reason === "string" ? period.reason : null,
						...source(period),
						prices: prices(period?.prices)
					})),
					notices: (model.custom !== true && Array.isArray(model.notices) ? model.notices : [])
						.filter((notice) => typeof notice?.id === "string")
						.map((notice) => ({
							id: notice.id,
							announcedOn: typeof notice.announcedOn === "string" ? notice.announcedOn : "",
							effectiveAt: Date.parse(notice.effectiveAt),
							...source(notice)
						}))
				}));
			return currencies.length > 0 && models.length > 0 ? { currencies, models } : null;
		}
		/** The parsed history, or null for a failed, late or unusable answer. */
		async function rpcFetchPriceHistory(controller) {
			if (typeof callGetPriceHistory !== "function") return null;
			let timer = null;
			const stopped = new Promise((resolve) => {
				controller.signal.addEventListener("abort", () => resolve(null), { once: true });
				timer = setTimeout(() => controller.abort(), PRICE_HISTORY_RPC_TIMEOUT_MS);
			});
			const request = Promise.resolve()
				.then(() => callGetPriceHistory("/api", "usage-scope/getPriceHistory", {}, controller.signal))
				.then((result) => result?.ok === true ? parsePriceHistory(result.value) : null)
				.catch(() => null);
			try {
				return await Promise.race([request, stopped]);
			} finally {
				clearTimeout(timer);
			}
		}
		/** A price exactly as published or configured: no rounding, truncation or exponent. */
		function formatRate(value) {
			const text = String(value);
			const exponent = /^(\d)(?:\.(\d+))?e([+-]\d+)$/.exec(text);
			if (!exponent) return text;
			const digits = exponent[1] + (exponent[2] ?? "");
			const point = 1 + Number(exponent[3]);
			return point <= 0 ? `0.${"0".repeat(-point)}${digits}` : digits.padEnd(point, "0");
		}
		/** Beijing time at UTC+8; a date-precision entry has no time of day. */
		function formatPriceDate(epochMs, precision) {
			const iso = new Date(epochMs + 8 * BEIJING_HOUR_MS).toISOString();
			return precision === "instant" ? `${iso.slice(0, 10)} ${iso.slice(11, 16)}` : iso.slice(0, 10);
		}
		/** Whether any band of any period has a price. */
		function hasKnownPrice(model) {
			return model.periods.some((period) => Object.values(period.prices)
				.some((bands) => Object.values(bands).some((price) => price !== null && Object.values(price).some((rate) => rate !== null))));
		}
		/** The Session's model if it has a price, otherwise the built-in default. */
		function defaultPriceModel(models, sessionModel) {
			return models.find((model) => model.id === sessionModel && hasKnownPrice(model))
				?? models.find((model) => model.id === PRICE_HISTORY_DEFAULT_MODEL)
				?? models[0];
		}
		/**
		 * The time axis of one model: where each period starts, from 0 to 1,
		 * followed by the end, and labels at Beijing month starts. Custom pricing
		 * has one undated period.
		 */
		function priceTimeAxis(model, now) {
			if (model.custom) return { positions: [0, 1], ticks: [] };
			const starts = model.periods.map((period) => period.from);
			const first = starts[0];
			const last = starts[starts.length - 1];
			// Keep the last step visible also when it has only just begun.
			const span = Math.max(now, last + Math.max((last - first) * 0.1, 30 * 24 * BEIJING_HOUR_MS)) - first;
			const month = new Date(first + 8 * BEIJING_HOUR_MS);
			const ticks = [];
			for (let offset = 1; ; offset += 1) {
				const at = Date.UTC(month.getUTCFullYear(), month.getUTCMonth() + offset, 1) - 8 * BEIJING_HOUR_MS;
				const position = (at - first) / span;
				if (position > 0.88) break;
				if (position >= 0.12) ticks.push({ position, label: formatPriceDate(at, "date").slice(0, 7) });
			}
			// Three labels at most, so that they do not touch in the narrow popup.
			const step = Math.max(1, Math.ceil(ticks.length / 3));
			return { positions: [...starts.map((start) => (start - first) / span), 1], ticks: ticks.filter((_tick, index) => index % step === 0) };
		}
		/** A step line; an unknown price leaves a gap. */
		function priceStepPath(values, positions, y) {
			let path = "";
			let open = false;
			values.forEach((value, index) => {
				if (value === null) {
					open = false;
					return;
				}
				path += `${open ? "L" : "M"}${positions[index] * 1000} ${y(value)}L${positions[index + 1] * 1000} ${y(value)}`;
				open = true;
			});
			return path;
		}

		/**
		 * The price history of one model. It is mounted only while the view is
		 * shown, so the data is requested on demand and an answer that arrives
		 * after the view was left is ignored.
		 */
		function PriceHistoryView({ t, sessionModel, onLayout, onRetry }) {
			const [attempt, setAttempt] = react.useState(0);
			const [result, setResult] = react.useState({ status: "loading", data: null });
			const [modelChoice, setModelChoice] = react.useState(null);
			const [currencyChoice, setCurrencyChoice] = react.useState(null);
			const [periodChoice, setPeriodChoice] = react.useState(null);
			react.useEffect(() => {
				let current = true;
				const controller = new AbortController();
				setResult({ status: "loading", data: null });
				rpcFetchPriceHistory(controller).then((data) => {
					if (current) setResult({ status: data === null ? "error" : "ready", data });
				});
				return () => {
					current = false;
					controller.abort();
				};
			}, [attempt]);
			const data = result.data;
			const model = data === null ? null
				: data.models.find((entry) => entry.id === modelChoice) ?? defaultPriceModel(data.models, sessionModel);
			const currency = data === null ? null
				: data.currencies.includes(currencyChoice) ? currencyChoice : data.currencies[0];
			// The popup is positioned from its height.
			react.useLayoutEffect(() => {
				onLayout?.();
			}, [result.status, model?.id, currency]);
			const h = react.createElement;
			if (result.status === "loading") {
				return h("div", { className: "dsh-us-note", role: "status" }, t("usageScope.history.loading"));
			}
			if (result.status !== "ready" || model === null) {
				return h("div", { className: "dsh-us-history", role: "alert" },
					h("div", { className: "dsh-us-note" }, t("usageScope.history.error")),
					h("button", {
						type: "button",
						className: "dsh-us-button dsh-us-retry",
						onClick: () => {
							onRetry?.();
							setAttempt((value) => value + 1);
						}
					}, t("usageScope.history.retry")));
			}
			const periods = model.periods;
			const count = periods.length;
			const index = Number.isInteger(periodChoice) && periodChoice >= 0 && periodChoice < count ? periodChoice : count - 1;
			const { positions, ticks } = priceTimeAxis(model, Date.now());
			const symbol = currencySymbol(currency);
			const rate = (period, band, item) => period.prices[currency]?.[band]?.[item] ?? null;
			const rateText = (value, prefix = "") => value === null ? t("usageScope.history.unknown") : `${prefix}${formatRate(value)}`;
			const dateText = (period) => period.from === null ? t("usageScope.history.allDates") : formatPriceDate(period.from, period.precision);
			const reasonText = (period) => t(`usageScope.history.reason.${period.reason ?? "custom"}`);
			const sourceLink = (entry, label) => {
				const href = entry.links[t("usageScope.history.linkLanguage") === "zhCN" ? "zhCN" : "en"];
				if (href === null) return null;
				const text = t(entry.source === "pricing-page" ? "usageScope.history.pricePage" : "usageScope.history.announcement");
				return h("a", { className: "dsh-us-link", href, target: "_blank", rel: "noopener noreferrer", "aria-label": `${text}, ${label}` }, text);
			};
			const filter = (key, value, options, onChange) => h("label", { className: "dsh-us-history-filter", key },
				h("span", null, t(`usageScope.history.${key}`)),
				h("select", { "data-filter": key, value, onChange: (event) => onChange(event.target.value) },
					options.map((option) => h("option", { key: option, value: option }, option))));
			const selectAt = (event) => {
				const bounds = event.currentTarget.getBoundingClientRect();
				if (!(bounds.width > 0)) return;
				const at = (event.clientX - bounds.left) / bounds.width;
				let found = 0;
				for (let position = 1; position < count; position += 1) if (positions[position] <= at) found = position;
				setPeriodChoice(found);
			};
			const chart = (item) => {
				const series = PRICE_BANDS.map((band) => periods.map((period) => rate(period, band, item)));
				const known = series.flat().filter((value) => value !== null);
				const max = known.length > 0 ? Math.max(...known) : 0;
				const y = (value) => 94 - (max > 0 ? value / max : 0) * 88;
				const level = (name, at) => h("line", { className: "dsh-us-line-grid", "data-level": name, x1: 0, x2: 1000, y1: at, y2: at });
				return h("div", { className: "dsh-us-chart", key: item, "data-item": item },
					h("div", { className: "dsh-us-chart-title" }, t(`usageScope.history.item.${item}`)),
					h("div", { className: "dsh-us-chart-body" },
						h("div", { className: "dsh-us-chart-axis", "aria-hidden": "true" },
							h("span", { className: "dsh-us-chart-max" }, max > 0 ? `${symbol}${formatRate(max)}` : ""),
							h("span", { className: "dsh-us-chart-zero" }, "0")),
						h("div", { className: "dsh-us-chart-plot", onPointerMove: selectAt, onPointerDown: selectAt },
							h("svg", { viewBox: "0 0 1000 100", preserveAspectRatio: "none", "aria-hidden": "true", focusable: "false" },
								count > 1 ? h("rect", { className: "dsh-us-chart-selected", x: positions[index] * 1000, y: 0,
									width: Math.max(6, (positions[index + 1] - positions[index]) * 1000), height: 100 }) : null,
								max > 0 ? level("max", y(max)) : null,
								level("zero", y(0)),
								h("path", { className: "dsh-us-line-peak", d: priceStepPath(series[0], positions, y) }),
								h("path", { className: "dsh-us-line-valley", d: priceStepPath(series[1], positions, y) })),
							known.length > 0 ? null : h("span", { className: "dsh-us-chart-empty" }, t("usageScope.history.unknown")))));
			};
			const selected = periods[index];
			const selectedText = [dateText(selected), reasonText(selected), ...PRICE_ITEMS.map((item) => `${t(`usageScope.history.item.${item}`)}: ${PRICE_BANDS
				.map((band) => `${t(`usageScope.history.band.${band}`)} ${rateText(rate(selected, band, item), symbol)}`).join(", ")}`)].join("; ");
			const readout = h("div", { className: "dsh-us-selection" },
				count > 1 ? h("label", { className: "dsh-us-selection-slider" },
					h("span", null, t("usageScope.history.period")),
					h("input", { type: "range", min: 0, max: count - 1, step: 1, value: index, "aria-valuetext": selectedText,
						onChange: (event) => setPeriodChoice(Number(event.target.value)) })) : null,
				h("div", { className: "dsh-us-selection-date" }, dateText(selected)),
				h("div", { className: "dsh-us-selection-reason" }, reasonText(selected)),
				h("div", { className: "dsh-us-selection-values" },
					h("span", null, ""),
					PRICE_BANDS.map((band) => h("span", { className: "dsh-us-selection-band", key: band }, t(`usageScope.history.band.${band}`))),
					PRICE_ITEMS.map((item) => h(react.Fragment, { key: item },
						h("span", { className: "dsh-us-detail-label" }, t(`usageScope.history.item.${item}`)),
						PRICE_BANDS.map((band) => h("span", { className: "dsh-us-selection-value", key: band, "data-band": band, "data-item": item },
							rateText(rate(selected, band, item), symbol)))))));
			const notes = model.notices.length === 0 ? null : h("ul", { className: "dsh-us-history-notes" }, model.notices.map((notice) => {
				const effective = Number.isFinite(notice.effectiveAt);
				return h("li", { key: notice.id, "data-notice": notice.id },
					t(`usageScope.history.note.${notice.id}`, {
						announced: notice.announcedOn,
						date: effective ? formatPriceDate(notice.effectiveAt, "date") : "",
						time: effective ? formatPriceDate(notice.effectiveAt, "instant") : ""
					}), " ", sourceLink(notice, notice.announcedOn));
			}));
			const table = h("table", { className: "dsh-us-history-table" },
				h("caption", null, t("usageScope.history.caption", { currency })),
				h("thead", null, h("tr", null,
					h("th", { scope: "col" }, h("span", { className: "dsh-us-sr" }, t("usageScope.history.bandColumn"))),
					PRICE_ITEMS.map((item) => h("th", { scope: "col", key: item }, t(`usageScope.history.item.${item}`))))),
				periods.map((period, position) => h("tbody", { key: position },
					h("tr", null, h("th", { className: "dsh-us-history-period", colSpan: 4, scope: "rowgroup" },
						h("span", { className: "dsh-us-history-date" }, dateText(period)),
						h("span", null, reasonText(period)),
						sourceLink(period, dateText(period)))),
					PRICE_BANDS.map((band) => h("tr", { key: band, "data-band": band },
						h("th", { scope: "row" }, t(`usageScope.history.band.${band}`)),
						PRICE_ITEMS.map((item) => h("td", { key: item, "data-item": item }, rateText(rate(period, band, item)))))))).reverse());
			return h("div", { className: "dsh-us-history" },
				h("div", { className: "dsh-us-history-filters" },
					filter("model", model.id, data.models.map((entry) => entry.id), (value) => {
						setModelChoice(value);
						setPeriodChoice(null);
					}),
					filter("currency", currency, data.currencies, setCurrencyChoice)),
				model.custom ? h("div", { className: "dsh-us-history-custom" },
					t(hasKnownPrice(model) ? "usageScope.history.custom" : "usageScope.history.customUnknown")) : null,
				h("div", { className: "dsh-us-history-legend" }, PRICE_BANDS.map((band) => h("span", { className: "dsh-us-legend-item", key: band },
					h("span", { className: `dsh-us-legend-${band}`, "aria-hidden": "true" }),
					h("span", null, t(`usageScope.history.band.${band}`))))),
				h("div", { className: "dsh-us-charts" }, PRICE_ITEMS.map(chart),
					h("div", { className: "dsh-us-time-axis", "aria-hidden": "true" },
						h("span", null, ""),
						h("div", { className: "dsh-us-time-ticks" }, model.custom
							? h("span", { className: "dsh-us-time-all" }, t("usageScope.history.allDates"))
							: ticks.map((tick) => h("span", { className: "dsh-us-time-tick", key: tick.label,
								style: { left: `${tick.position * 100}%` } }, tick.label))))),
				readout,
				notes,
				table,
				h("div", { className: "dsh-us-note dsh-us-detail-footer" }, t("usageScope.history.footnote")));
		}

		const ZONE_MEDIUM_MIN = 400;
		/**
		 * Keep the plugin row after every native dock item. Native slot entries and
		 * the composer's Context Meter sibling use the default flex order (0);
		 * using the smallest positive order moves only this Zone after them, so a
		 * wrapped full-width Zone cannot push native content below itself.
		 */
		const ZONE_DOCK_ORDER = 1;
		function layoutModeForWidth(width) {
			if (!Number.isFinite(width)) return "narrow";
			return width >= ZONE_MEDIUM_MIN ? "medium" : "narrow";
		}
		/**
		 * Height of the DSH Desktop title bar on Windows, 0 without one. It lies over
		 * the top of the page as a window drag row, which takes the pointer from
		 * anything under it, and holds the native window buttons. The Desktop preload
		 * marks the root element and publishes the height.
		 */
		function titlebarHeight(root) {
			if (!root?.hasAttribute("data-windows-titlebar")) return 0;
			const height = Number.parseFloat(root.style.getPropertyValue("--dsh-windows-titlebar-height"));
			return Number.isFinite(height) ? height : 0;
		}
		function computeDetailPosition(trigger, panel, viewport) {
			const margin = 12;
			const gap = 8;
			const minTop = (viewport.titlebar ?? 0) + margin;
			const width = Math.max(0, Math.min(panel.width, viewport.width - margin * 2));
			const left = Math.max(margin, Math.min(trigger.left + trigger.width / 2 - width / 2, viewport.width - width - margin));
			const panelHeight = Math.max(120, Math.min(panel.height, viewport.height - minTop - margin));
			const below = viewport.height - trigger.bottom - gap - margin;
			const above = trigger.top - gap - minTop;
			const placeAbove = below < Math.min(panelHeight, 260) && above > below;
			const top = placeAbove
				? Math.max(minTop, trigger.top - gap - panelHeight)
				: Math.max(minTop, Math.min(trigger.bottom + gap, viewport.height - margin - panelHeight));
			return {
				left,
				top,
				width,
				maxHeight: Math.max(120, placeAbove ? above : below),
				placement: placeAbove ? "above" : "below"
			};
		}
		function formatCacheHit(value) {
			if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
			return `${Math.floor(Math.min(value, 1) * 10000) / 100}%`;
		}
		const TOKEN_COUNT_FORMAT = new Intl.NumberFormat("en-US", {
			useGrouping: true,
			maximumFractionDigits: 0
		});
		function formatTokenCount(value) {
			return Number.isSafeInteger(value) && value >= 0 ? TOKEN_COUNT_FORMAT.format(value) : "–";
		}
		/** One daily aggregate snapshot and refresh lifecycle per mounted Session. */
		const sessionDailyEntries = new Map();
		let releaseSessionDailyBoundaryRefresh = null;
		function sessionDailyRefreshKey(sessionId) {
			return `session-daily:${sessionId}`;
		}
		function subscribeSessionDaily(sessionId, listener) {
			if (typeof sessionId !== "string" || sessionId.length === 0) {
				listener();
				return () => {};
			}
			let entry = sessionDailyEntries.get(sessionId);
			if (!entry) {
				entry = { value: null, listeners: new Set(), releaseRefresh: null };
				sessionDailyEntries.set(sessionId, entry);
			}
			entry.listeners.add(listener);
			listener();
			if (entry.releaseRefresh === null) {
				const refreshKey = sessionDailyRefreshKey(sessionId);
				entry.releaseRefresh = registerRefreshTask(refreshKey, (force) => refreshSessionDailyCost(sessionId, force));
				requestRefreshTask(refreshKey);
			}
			if (releaseSessionDailyBoundaryRefresh === null) {
				releaseSessionDailyBoundaryRefresh = registerRefreshTask(
					"session-daily-boundary",
					() => requestAllSessionDailyRefreshes({ force: true }),
					{ initialRunAt: nextLocalDayBoundary(Date.now()), nextRunAtAfterRun: nextLocalDayBoundary }
				);
			}
			return () => {
				entry.listeners.delete(listener);
				if (entry.listeners.size === 0) {
					entry.releaseRefresh?.();
					entry.releaseRefresh = null;
					sessionDailyEntries.delete(sessionId);
				}
				if (sessionDailyEntries.size === 0 && releaseSessionDailyBoundaryRefresh !== null) {
					releaseSessionDailyBoundaryRefresh?.();
					releaseSessionDailyBoundaryRefresh = null;
				}
			};
		}
		function requestAllSessionDailyRefreshes(options) {
			for (const [activeSessionId, entry] of sessionDailyEntries) {
				if (entry.listeners.size > 0) requestRefreshTask(sessionDailyRefreshKey(activeSessionId), options);
			}
		}
		function emitSessionDailyCost(entry) {
			for (const listener of entry.listeners) listener();
		}
		async function refreshSessionDailyCost(sessionId, force = false) {
			const entry = sessionDailyEntries.get(sessionId);
			if (!entry) return;
			const result = await rpcFetchSessionDailyCost(force, sessionId);
			if (sessionDailyEntries.get(sessionId) !== entry) return;
			entry.value = result;
			emitSessionDailyCost(entry);
		}
		// ---- display helpers ----
		/** Currency symbol by iso code. */
		function currencySymbol(iso) {
			return iso === "CNY" ? "¥" : iso === "USD" ? "$" : `${iso} `;
		}
		/** Format a non-negative amount with a fixed number of decimals, sign
		 *  always shown, truncated down (never rounded up): integer math on the
		 *  scaled value so float representation cannot round 2.999… up into a
		 *  higher cent. */
		function formatAmount(value, iso, decimals) {
			const v = Number.isFinite(value) && value >= 0 ? value : 0;
			const scale = Math.pow(10, decimals);
			const truncated = Math.floor(v * scale) / scale;
			return `${currencySymbol(iso)}${truncated.toFixed(decimals)}`;
		}
		/** Classify the current Beijing date and pricing period for the status pill. */
		function currentPeriodStatus(timeEpochMs, peakHours, publicHolidaySpans) {
			const beijingTime = new Date(timeEpochMs + 8 * 60 * 60 * 1000);
			const beijingDate = beijingTime.toISOString().slice(0, 10);
			const holiday = Array.isArray(publicHolidaySpans) && publicHolidaySpans.find((span) =>
				typeof span?.startDate === "string"
					&& typeof span?.endDate === "string"
					&& span.startDate <= beijingDate
					&& beijingDate <= span.endDate
			);
			if (holiday) {
				return {
					dayType: "holiday",
					band: "valley",
					name: typeof holiday.name === "string" && holiday.name ? holiday.name : "法定节假日",
					nameEn: typeof holiday.nameEn === "string" && holiday.nameEn ? holiday.nameEn : "Public holiday"
				};
			}
			const beijingDay = beijingTime.getUTCDay();
			if (beijingDay === 0 || beijingDay === 6) return { dayType: "weekend", band: "valley" };
			const isPeak = Array.isArray(peakHours) && peakHours.includes(beijingTime.getUTCHours());
			return { dayType: "weekday", band: isPeak ? "peak" : "valley" };
		}
		// ---- plugin-owned locale templates ----
		const zh = {
			"usageScope.costUnknown": "费用未知",
			"usageScope.dailyCostUnavailable": "–",
			"usageScope.periodWeekdayPeak": "工作日 · 高峰时段",
			"usageScope.periodWeekdayOffPeak": "工作日 · 空闲时段",
			"usageScope.periodWeekendOffPeak": "周末 · 空闲时段",
			"usageScope.periodHolidayOffPeak": "{name} · 空闲时段",
			"usageScope.zone.open": "打开用量与费用详情",
			"usageScope.zone.ariaSummary": "用量与费用。{summary}。打开详情。",
			"usageScope.compact.session": "会话",
			"usageScope.compact.tree": "多智能体",
			"usageScope.compact.subagents": "子智能体",
			"usageScope.compact.local": "本地今日",
			"usageScope.compact.balance": "余额",
			"usageScope.compact.separator": " / ",
			"usageScope.compact.partial": "部分",
			"usageScope.compact.notUsed": "未使用",
			"usageScope.compact.unknown": "未知",
			"usageScope.compact.unavailable": "不可用",
			"usageScope.compact.loading": "…",
			"usageScope.compact.disabled": "已禁用",
			"usageScope.compact.aria.pair": "累计 {cumulative}，今日 {today}",
			"usageScope.compact.aria.local": "今日 {today}",
			"usageScope.compact.aria.balance": "{balance}",
			"usageScope.scope.currentSession": "当前会话",
			"usageScope.scope.tree": "多智能体树",
			"usageScope.scope.subagents": "子智能体",
			"usageScope.scope.local": "本地今日",
			"usageScope.scope.balance": "余额",
			"usageScope.label.cumulative": "累计",
			"usageScope.label.today": "今日",
			"usageScope.label.direct": "协调器直接用量",
			"usageScope.label.subagents": "子智能体合计",
			"usageScope.status.ready": "正常",
			"usageScope.status.partial": "部分",
			"usageScope.status.unknown": "未知",
			"usageScope.status.unavailable": "不可用",
			"usageScope.status.loading": "加载中…",
			"usageScope.valueSeparator": " · ",
			"usageScope.detail.title": "用量与费用 — 用量估算",
			"usageScope.detail.close": "关闭",
			"usageScope.detail.tokens": "Token",
			"usageScope.detail.cacheHit": "缓存命中",
			"usageScope.detail.status": "状态",
			"usageScope.detail.coverage": "今日观测到的会话",
			"usageScope.detail.noDescendants": "当前会话未使用子智能体。",
			"usageScope.detail.subagentsMembershipUnknown": "子智能体成员信息不可用。",
			"usageScope.detail.treeTotal": "多智能体树合计 {total}；子智能体 {subagents}",
			"usageScope.detail.diagnostics": "统计诊断",
			"usageScope.detail.pricingUnknown": "部分用量缺少价格配置，费用保持未知。",
			"usageScope.detail.usageIncomplete": "部分用量数据不完整，统计保持未知。",
			"usageScope.detail.updated": "更新于 {time}",
			"usageScope.detail.balanceSource": "来源：{source}",
			"usageScope.detail.context": "{date} · {timeZone}",
			"usageScope.detail.period": "定价时段：{period}",
			"usageScope.detail.transportError": "账务数据暂时无法刷新；显示不可用状态，不显示虚构金额。",
			"usageScope.detail.disclaimer": "基于本地 DSH 会话日志估算。提供商/平台账单为准。可能未包含非 Token 或提供商侧费用。",
			"usageScope.token.uncachedInput": "未缓存输入",
			"usageScope.token.cacheRead": "缓存读取",
			"usageScope.token.cacheWrite": "缓存写入",
			"usageScope.token.output": "输出",
			"usageScope.token.reasoning": "推理",
			"usageScope.token.in": "输入",
			"usageScope.token.cache": "缓存",
			"usageScope.token.write": "写入",
			"usageScope.token.out": "输出",
			"usageScope.token.reason": "推理",
			"usageScope.token.reasoningSubset": "（输出的一部分）",
			"usageScope.token.reasoningSubset": "（输出的一部分）",
			"usageScope.history.open": "价格历史",
			"usageScope.history.title": "价格历史",
			"usageScope.history.back": "返回",
			"usageScope.history.loading": "正在加载价格历史…",
			"usageScope.history.error": "无法加载价格历史。如果刚更新过插件，请重启 DSH。",
			"usageScope.history.retry": "重试",
			"usageScope.history.model": "模型",
			"usageScope.history.currency": "币种",
			"usageScope.history.custom": "自定义价格（overridePricing）：这些价格适用于全部历史。",
			"usageScope.history.customUnknown": "自定义价格（overridePricing）：配置并非在每个启用币种下都完整，因此价格未知。",
			"usageScope.history.item.cacheHit": "缓存命中",
			"usageScope.history.item.cacheMiss": "缓存未命中",
			"usageScope.history.item.output": "输出",
			"usageScope.history.band.peak": "高峰",
			"usageScope.history.band.valley": "空闲",
			"usageScope.history.bandColumn": "时段",
			"usageScope.history.unknown": "未知",
			"usageScope.history.allDates": "全部日期",
			"usageScope.history.period": "价格区间",
			"usageScope.history.caption": "全部价格区间，从新到旧。单位：{currency}／百万 token。",
			"usageScope.history.announcement": "公告",
			"usageScope.history.pricePage": "价格页",
			"usageScope.history.linkLanguage": "zhCN",
			"usageScope.history.footnote": "价格按每百万 token 计。时间为北京时间（UTC+8）。",
			"usageScope.history.reason.v4-launch": "V4 预览版发布",
			"usageScope.history.reason.v4-pro-promo": "限时 2.5 折",
			"usageScope.history.reason.v4-cache-hit-cut": "缓存命中降价",
			"usageScope.history.reason.v4-peak-pricing": "启用峰谷定价",
			"usageScope.history.reason.v4-flash-vision-launch": "Vision 模型发布",
			"usageScope.history.reason.v41-flash-pricing": "V4.1 Flash 价格",
			"usageScope.history.reason.custom": "自定义价格",
			"usageScope.history.note.v4-pro-permanent-price": "{date}：2.5 折价格转为正式价格，实付金额未变。",
			"usageScope.history.note.v4-pro-routing-to-flash": "{announced} 公布、后已撤回：原计划自 {time} 起将 Pro 路由到 V4.1 Flash。Pro 继续使用自己的价格。",
			"usageScope.acceleration.title": "本地今日的实验选项",
			"usageScope.acceleration.cache.idle": "重启缓存：尚未使用",
			"usageScope.acceleration.cache.on": "重启缓存：已启用",
			"usageScope.acceleration.cache.restart": "重启缓存：未启用，请重启 DSH",
			"usageScope.acceleration.cache.sourceRoot": "重启缓存：未启用，请检查 sourceRoot",
			"usageScope.acceleration.cache.cacheDir": "重启缓存：未启用，请检查 cacheDir",
			"usageScope.acceleration.cache.overlap": "重启缓存：未启用，两个目录不能互相包含",
			"usageScope.acceleration.cache.profile": "重启缓存：未启用，sourceRoot 不是当前 profile 的会话目录",
			"usageScope.acceleration.cache.host": "重启缓存：当前 DSH 不支持",
			"usageScope.acceleration.cache.none": "重启缓存：没有可缓存的日志",
			"usageScope.acceleration.cache.slow": "重启缓存：存储响应过慢，仅部分使用",
			"usageScope.acceleration.cache.unsaved": "重启缓存：无法写入 cacheDir",
			"usageScope.acceleration.reads.idle": "并行读取（设置 {configured}）：尚未需要",
			"usageScope.acceleration.reads.used": "并行读取（设置 {configured}）：启动 {effective} 个进程，{actual} 个返回结果",
			"usageScope.acceleration.reads.restart": "并行读取（设置 {configured}）：未启用，请重启 DSH Desktop",
			"usageScope.acceleration.reads.host": "并行读取（设置 {configured}）：当前 DSH 不支持",
			"usageScope.acceleration.reads.capacity": "并行读取（设置 {configured}）：处理器或可用内存不足",
			"usageScope.acceleration.reads.failed": "并行读取（设置 {configured}）：启动 {effective} 个进程，均未返回结果",
			"usageScope.diagnostic.external": "外部用量未计入",
			"usageScope.diagnostic.unreadable": "不可读用量未计入",
			"usageScope.diagnostic.unsupported": "不支持的子分支",
			"usageScope.diagnostic.corrupt": "损坏的子分支",
			"usageScope.diagnostic.duplicate": "重复子分支",
			"usageScope.diagnostic.malformed": "异常成员数据",
			"usageScope.diagnostic.membershipUnavailable": "成员信息不可用"
		};
		const en = {
			"usageScope.costUnknown": "Cost unknown",
			"usageScope.dailyCostUnavailable": "–",
			"usageScope.periodWeekdayPeak": "Weekday · PEAK",
			"usageScope.periodWeekdayOffPeak": "Weekday · OFF-PEAK",
			"usageScope.periodWeekendOffPeak": "Weekend · OFF-PEAK",
			"usageScope.periodHolidayOffPeak": "{nameEn} · OFF-PEAK",
			"usageScope.zone.open": "Open usage and billing details",
			"usageScope.zone.ariaSummary": "Usage & Billing. {summary}. Open details.",
			"usageScope.compact.session": "Session",
			"usageScope.compact.tree": "Multi-Agent",
			"usageScope.compact.subagents": "Subagents",
			"usageScope.compact.local": "Local Today",
			"usageScope.compact.balance": "Balance",
			"usageScope.compact.separator": " / ",
			"usageScope.compact.partial": "Partial",
			"usageScope.compact.notUsed": "Not used",
			"usageScope.compact.unknown": "Unknown",
			"usageScope.compact.unavailable": "Unavailable",
			"usageScope.compact.loading": "…",
			"usageScope.compact.disabled": "Disabled",
			"usageScope.compact.aria.pair": "Cumulative {cumulative}, Today {today}",
			"usageScope.compact.aria.local": "Today {today}",
			"usageScope.compact.aria.balance": "{balance}",
			"usageScope.scope.currentSession": "Current Session",
			"usageScope.scope.tree": "Multi-Agent Tree",
			"usageScope.scope.subagents": "Subagents",
			"usageScope.scope.local": "Local Today",
			"usageScope.scope.balance": "Balance",
			"usageScope.label.cumulative": "Cumulative",
			"usageScope.label.today": "Today",
			"usageScope.label.direct": "Coordinator Direct",
			"usageScope.label.subagents": "Subagents Aggregate",
			"usageScope.status.ready": "Ready",
			"usageScope.status.partial": "Partial",
			"usageScope.status.unknown": "Unknown",
			"usageScope.status.unavailable": "Unavailable",
			"usageScope.status.loading": "Loading…",
			"usageScope.valueSeparator": " · ",
			"usageScope.detail.title": "Usage & Billing — Estimated usage",
			"usageScope.detail.close": "Close",
			"usageScope.detail.tokens": "Tokens",
			"usageScope.detail.cacheHit": "Cache hit",
			"usageScope.detail.status": "Status",
			"usageScope.detail.coverage": "Sessions observed today",
			"usageScope.detail.noDescendants": "This Session did not use subagents.",
			"usageScope.detail.subagentsMembershipUnknown": "Subagent membership is unavailable.",
			"usageScope.detail.treeTotal": "Multi-Agent tree total {total}; Subagents {subagents}",
			"usageScope.detail.diagnostics": "Accounting diagnostics",
			"usageScope.detail.pricingUnknown": "Some usage has no configured price; cost remains unknown.",
			"usageScope.detail.usageIncomplete": "Some usage is incomplete; accounting remains unknown.",
			"usageScope.detail.updated": "Updated {time}",
			"usageScope.detail.balanceSource": "Source: {source}",
			"usageScope.detail.context": "{date} · {timeZone}",
			"usageScope.detail.period": "Pricing period: {period}",
			"usageScope.detail.transportError": "Accounting data could not be refreshed; an unavailable state is shown instead of fabricated amounts.",
			"usageScope.detail.disclaimer": "Estimated from local DSH Session logs. Provider/platform billing remains authoritative. Non-token/provider-side fees may not be represented.",
			"usageScope.token.uncachedInput": "Uncached input",
			"usageScope.token.cacheRead": "Cache read",
			"usageScope.token.cacheWrite": "Cache write",
			"usageScope.token.output": "Output",
			"usageScope.token.reasoning": "Reasoning",
			"usageScope.token.in": "In",
			"usageScope.token.cache": "Cache",
			"usageScope.token.write": "Write",
			"usageScope.token.out": "Out",
			"usageScope.token.reason": "Reasoning",
			"usageScope.token.reasoningSubset": "(subset of output)",
			"usageScope.history.open": "Price history",
			"usageScope.history.title": "Price history",
			"usageScope.history.back": "Back",
			"usageScope.history.loading": "Loading price history…",
			"usageScope.history.error": "Price history could not be loaded. If the plugin was just updated, restart DSH.",
			"usageScope.history.retry": "Retry",
			"usageScope.history.model": "Model",
			"usageScope.history.currency": "Currency",
			"usageScope.history.custom": "Custom pricing (overridePricing): these prices apply to the whole history.",
			"usageScope.history.customUnknown": "Custom pricing (overridePricing): the price is unknown because the configuration is not complete in every enabled currency.",
			"usageScope.history.item.cacheHit": "Cache hit",
			"usageScope.history.item.cacheMiss": "Cache miss",
			"usageScope.history.item.output": "Output",
			"usageScope.history.band.peak": "Peak",
			"usageScope.history.band.valley": "Off-peak",
			"usageScope.history.bandColumn": "Period",
			"usageScope.history.unknown": "Unknown",
			"usageScope.history.allDates": "All dates",
			"usageScope.history.period": "Price period",
			"usageScope.history.caption": "All price periods, newest first. {currency} per million tokens.",
			"usageScope.history.announcement": "Announcement",
			"usageScope.history.pricePage": "Price page",
			"usageScope.history.linkLanguage": "en",
			"usageScope.history.footnote": "Prices are per million tokens. Times are Beijing time (UTC+8).",
			"usageScope.history.reason.v4-launch": "V4 Preview launch",
			"usageScope.history.reason.v4-pro-promo": "75% limited-time discount",
			"usageScope.history.reason.v4-cache-hit-cut": "Cache-hit price cut",
			"usageScope.history.reason.v4-peak-pricing": "Peak/off-peak pricing begins",
			"usageScope.history.reason.v4-flash-vision-launch": "Vision model launch",
			"usageScope.history.reason.v41-flash-pricing": "V4.1 Flash pricing",
			"usageScope.history.reason.custom": "Custom pricing",
			"usageScope.history.note.v4-pro-permanent-price": "{date}: the 75% discount became the permanent price. The amount paid did not change.",
			"usageScope.history.note.v4-pro-routing-to-flash": "Announced {announced}, later withdrawn: Pro was to route to V4.1 Flash from {time}. Pro keeps its own price.",
			"usageScope.acceleration.title": "Experimental Local Today options",
			"usageScope.acceleration.cache.idle": "Restart cache: not used yet",
			"usageScope.acceleration.cache.on": "Restart cache: on",
			"usageScope.acceleration.cache.restart": "Restart cache: off, restart DSH",
			"usageScope.acceleration.cache.sourceRoot": "Restart cache: off, check sourceRoot",
			"usageScope.acceleration.cache.cacheDir": "Restart cache: off, check cacheDir",
			"usageScope.acceleration.cache.overlap": "Restart cache: off, the two directories must not contain each other",
			"usageScope.acceleration.cache.profile": "Restart cache: off, sourceRoot is not the Session directory of this profile",
			"usageScope.acceleration.cache.host": "Restart cache: not supported by this DSH",
			"usageScope.acceleration.cache.none": "Restart cache: no log can be cached",
			"usageScope.acceleration.cache.slow": "Restart cache: storage answers slowly, only partly used",
			"usageScope.acceleration.cache.unsaved": "Restart cache: cannot write to cacheDir",
			"usageScope.acceleration.reads.idle": "Parallel reads (set to {configured}): not needed yet",
			"usageScope.acceleration.reads.used": "Parallel reads (set to {configured}): {effective} processes started, {actual} returned results",
			"usageScope.acceleration.reads.restart": "Parallel reads (set to {configured}): off, restart DSH Desktop",
			"usageScope.acceleration.reads.host": "Parallel reads (set to {configured}): not supported by this DSH",
			"usageScope.acceleration.reads.capacity": "Parallel reads (set to {configured}): too few processors or too little free memory",
			"usageScope.acceleration.reads.failed": "Parallel reads (set to {configured}): {effective} processes started, none returned a result",
			"usageScope.diagnostic.external": "external usage excluded",
			"usageScope.diagnostic.unreadable": "unreadable usage excluded",
			"usageScope.diagnostic.unsupported": "unsupported branch",
			"usageScope.diagnostic.corrupt": "corrupt branch",
			"usageScope.diagnostic.duplicate": "duplicate branch",
			"usageScope.diagnostic.malformed": "malformed membership data",
			"usageScope.diagnostic.membershipUnavailable": "membership unavailable"
		};

		const ZONE_CSS = `
[data-usage-scope-zone]{box-sizing:border-box;flex:1 1 100%;order:${ZONE_DOCK_ORDER};min-width:0;width:100%;color:var(--dsw-alias-label-secondary);font-size:var(--dsh-content-font-size-secondary,12px);line-height:18px;text-align:left}
[data-usage-scope-zone] .dsh-us-responsive{container-type:inline-size;display:block;width:100%;min-width:0}
[data-usage-scope-zone] .dsh-us-inset{padding:0 calc(var(--dsh-composer-side-clearance) + 16px);min-width:0}
[data-composer-dock]:has([data-usage-scope-zone]){width:100%;min-width:0;max-width:var(--dsh-composer-card-max-width,100%);flex-wrap:wrap;row-gap:4px}
[data-usage-scope-zone] .dsh-us-trigger{display:block;box-sizing:border-box;width:100%;min-width:0;margin:0;padding:0;border:0;background:none;color:inherit;font:inherit;text-align:inherit;cursor:pointer;border-radius:8px}
[data-usage-scope-zone] .dsh-us-trigger:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px}
[data-usage-scope-zone] .dsh-us-pills{display:grid;grid-template-columns:minmax(0,1fr);gap:4px 10px;min-width:0}
[data-usage-scope-zone] .dsh-us-pill{box-sizing:border-box;display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:baseline;gap:5px;min-width:0;min-height:21px;padding:1px 8px;border:.5px solid var(--dsw-alias-border-l1);border-radius:6px;background:transparent;line-height:18px;white-space:normal}
[data-usage-scope-zone] .dsh-us-pill-label{color:var(--dsw-alias-label-secondary);font-size:11px;white-space:normal;overflow-wrap:anywhere;min-width:0;justify-self:start;text-align:left}
[data-usage-scope-zone] .dsh-us-pill-value-group{display:flex;align-items:baseline;justify-content:flex-end;gap:4px;min-width:0;justify-self:end}
[data-usage-scope-zone] .dsh-us-pill-value{color:var(--dsw-alias-label-primary);font-variant-numeric:tabular-nums;min-width:0;white-space:normal;overflow-wrap:anywhere;text-align:right}
[data-usage-scope-zone] .dsh-us-partial{color:var(--dsw-alias-state-warn-primary);font-size:10px;flex:none;white-space:nowrap}
[data-usage-scope-zone] .dsh-us-pill-period{display:flex;align-items:center;background:var(--dsw-alias-bg-layer-2);border-color:var(--dsw-alias-border-l2);color:var(--dsw-alias-label-primary);font-weight:600}
[data-usage-scope-zone] .dsh-us-pill-period::before{content:"";flex:none;width:5px;height:5px;border-radius:50%;background:var(--dsw-alias-brand-primary)}
[data-usage-scope-zone] .dsh-us-band-value{flex:0 1 auto;color:var(--dsw-alias-label-primary)}
[data-usage-scope-zone] .dsh-us-band-row{display:flex;align-items:center;justify-content:center;padding:0 2px 3px;min-width:0}
[data-usage-scope-zone] .dsh-us-band-row .dsh-us-pill-period{flex:0 1 auto}
.dsh-us-detail{position:fixed;width:min(600px,calc(100vw - 24px));max-height:min(82vh,760px);z-index:10000;box-sizing:border-box;display:flex;flex-direction:column;gap:6px;padding:10px 12px;overflow-y:auto;overscroll-behavior:contain;background:var(--dsw-alias-bg-overlay);border:1px solid var(--dsw-alias-border-l2);border-radius:12px;box-shadow:0 10px 30px rgba(0,0,0,.18);color:var(--dsw-alias-label-primary);font-size:12px;line-height:1.5;text-align:left;pointer-events:auto;container-type:inline-size}
.dsh-us-detail:focus{outline:none}
.dsh-us-detail-head{display:flex;align-items:flex-start;justify-content:space-between;gap:10px;min-width:0}
.dsh-us-detail-title{font-weight:600;white-space:normal;overflow-wrap:anywhere}
.dsh-us-close,.dsh-us-button{padding:2px 6px;border:1px solid var(--dsw-alias-border-l1);border-radius:6px;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;cursor:pointer;white-space:normal}
.dsh-us-detail-actions{display:flex;flex:none;align-items:flex-start;gap:6px}
.dsh-us-history{display:flex;flex-direction:column;gap:8px;min-width:0}
.dsh-us-retry{align-self:flex-start}
.dsh-us-history-filters{display:flex;flex-wrap:wrap;gap:6px 14px;min-width:0}
.dsh-us-history-filter{display:flex;align-items:center;gap:6px;min-width:0;max-width:100%;color:var(--dsw-alias-label-secondary)}
.dsh-us-history-filter select{min-width:0;max-width:100%;padding:2px 4px;border:1px solid var(--dsw-alias-border-l2);border-radius:6px;background:var(--dsw-alias-bg-overlay);color:var(--dsw-alias-label-primary);font:inherit}
.dsh-us-history-custom{font-weight:600;overflow-wrap:anywhere}
.dsh-us-history-legend{display:flex;flex-wrap:wrap;gap:2px 16px;font-size:11px;color:var(--dsw-alias-label-secondary)}
.dsh-us-legend-item{display:inline-flex;align-items:center;gap:6px}
.dsh-us-legend-peak{width:22px;height:6px;background:var(--dsw-alias-label-primary);opacity:.35}
.dsh-us-legend-valley{width:22px;border-top:2px dashed var(--dsw-alias-label-primary)}
.dsh-us-charts{display:flex;flex-direction:column;gap:5px;min-width:0}
.dsh-us-chart{min-width:0}
.dsh-us-chart-title{font-weight:600}
.dsh-us-chart-body,.dsh-us-time-axis{display:grid;grid-template-columns:58px minmax(0,1fr);gap:6px;min-width:0}
.dsh-us-chart-axis{display:flex;flex-direction:column;justify-content:space-between;align-items:flex-end;min-width:0;height:60px;color:var(--dsw-alias-label-secondary);font-size:10px;line-height:12px;font-variant-numeric:tabular-nums;text-align:right;overflow-wrap:anywhere}
.dsh-us-chart-plot{position:relative;min-width:0;height:60px;cursor:crosshair}
.dsh-us-chart-plot svg{display:block;width:100%;height:100%;overflow:visible}
.dsh-us-chart-plot path,.dsh-us-chart-plot line{fill:none;vector-effect:non-scaling-stroke}
.dsh-us-line-grid{stroke:var(--dsw-alias-border-l2);stroke-width:1}
.dsh-us-line-peak{stroke:var(--dsw-alias-label-primary);stroke-opacity:.35;stroke-width:6}
.dsh-us-line-valley{stroke:var(--dsw-alias-label-primary);stroke-width:1.75;stroke-dasharray:4 3}
.dsh-us-chart-selected{fill:var(--dsw-alias-label-primary);fill-opacity:.09}
.dsh-us-chart-empty{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;color:var(--dsw-alias-label-secondary)}
.dsh-us-time-ticks{position:relative;height:14px;min-width:0;color:var(--dsw-alias-label-secondary);font-size:10px;line-height:14px}
.dsh-us-time-tick{position:absolute;top:0;transform:translateX(-50%);white-space:nowrap}
.dsh-us-time-all{display:block;text-align:center}
.dsh-us-selection{display:flex;flex-direction:column;gap:2px;min-width:0;padding-top:5px;border-top:1px solid var(--dsw-alias-border-l1)}
.dsh-us-selection-slider{display:flex;align-items:center;gap:8px;min-width:0;color:var(--dsw-alias-label-secondary)}
.dsh-us-selection-slider input{flex:1 1 auto;min-width:0;margin:0;accent-color:var(--dsw-alias-brand-primary)}
.dsh-us-selection-date{font-weight:600;font-variant-numeric:tabular-nums}
.dsh-us-selection-reason{color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}
.dsh-us-selection-values{display:grid;grid-template-columns:minmax(0,1.3fr) minmax(0,1fr) minmax(0,1fr);gap:1px 8px;min-width:0}
.dsh-us-selection-band,.dsh-us-selection-value{text-align:right;font-variant-numeric:tabular-nums;overflow-wrap:anywhere;min-width:0}
.dsh-us-selection-band{color:var(--dsw-alias-label-secondary)}
.dsh-us-history-notes{display:flex;flex-direction:column;gap:3px;margin:0;padding-left:16px;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}
.dsh-us-history-table{width:100%;border-collapse:collapse;table-layout:fixed;font-variant-numeric:tabular-nums}
.dsh-us-history-table caption{text-align:left;color:var(--dsw-alias-label-secondary);font-size:11px;padding-bottom:2px}
.dsh-us-history-table th,.dsh-us-history-table td{padding:1px 0 1px 6px;text-align:right;font-weight:400;vertical-align:bottom;overflow-wrap:break-word}
.dsh-us-history-table thead th{color:var(--dsw-alias-label-secondary);font-size:11px}
.dsh-us-history-table tr>th:first-child{padding-left:0;text-align:left}
.dsh-us-history-table tbody th[scope="row"]{color:var(--dsw-alias-label-secondary)}
.dsh-us-history-table .dsh-us-history-period{padding-top:5px;border-top:1px solid var(--dsw-alias-border-l1)}
.dsh-us-history-period>*{margin-right:8px}
.dsh-us-history-date{font-weight:600}
.dsh-us-link{color:var(--dsw-alias-label-primary);text-decoration:underline;white-space:nowrap}
.dsh-us-sr{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
.dsh-us-detail-meta{display:flex;flex-wrap:wrap;gap:2px 12px;color:var(--dsw-alias-label-secondary);font-size:11px;min-width:0}
.dsh-us-meta-item{white-space:normal;overflow-wrap:anywhere}
.dsh-us-detail-grid{display:grid;grid-template-columns:minmax(0,1fr);gap:7px 20px;min-width:0;margin-top:2px}
.dsh-us-detail-card{box-sizing:border-box;min-width:0;padding-top:4px;border-top:1px solid var(--dsw-alias-border-l1)}
.dsh-us-detail-card-head{display:flex;align-items:baseline;justify-content:space-between;gap:8px;min-width:0}
.dsh-us-detail-card-title{font-weight:600;color:var(--dsw-alias-label-primary);white-space:normal;overflow-wrap:anywhere}
.dsh-us-detail-status{font-size:11px;color:var(--dsw-alias-label-secondary);white-space:normal;overflow-wrap:anywhere}
.dsh-us-detail-card[data-status="partial"] .dsh-us-detail-status,.dsh-us-detail-card[data-status="unknown"] .dsh-us-detail-status{color:var(--dsw-alias-state-warn-primary)}
.dsh-us-detail-card[data-status="unavailable"] .dsh-us-detail-status{color:var(--dsw-alias-state-error-primary)}
.dsh-us-detail-rows{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:1px 8px;min-width:0}
.dsh-us-detail-row{display:contents}
.dsh-us-detail-label{color:var(--dsw-alias-label-secondary);white-space:normal;overflow-wrap:anywhere;min-width:0;justify-self:start}
.dsh-us-detail-value{font-variant-numeric:tabular-nums;text-align:right;justify-self:end;white-space:normal;overflow-wrap:anywhere;min-width:0}
.dsh-us-token-block{display:grid;gap:2px;min-width:0;margin-top:5px;padding-top:4px;border-top:1px dashed var(--dsw-alias-border-l1)}
.dsh-us-token-title{font-size:11px;color:var(--dsw-alias-label-secondary);white-space:normal}
.dsh-us-token-list{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:1px 8px;min-width:0}
.dsh-us-token-item{display:contents}
.dsh-us-token-label{color:var(--dsw-alias-label-secondary);white-space:normal;overflow-wrap:anywhere;min-width:0;justify-self:start}
.dsh-us-token-value{font-variant-numeric:tabular-nums;text-align:right;justify-self:end;white-space:normal;overflow-wrap:anywhere;min-width:0}
.dsh-us-note{color:var(--dsw-alias-label-secondary);white-space:normal;overflow-wrap:anywhere}
.dsh-us-tree-total{color:var(--dsw-alias-label-secondary);font-size:11px;line-height:1.45;padding-top:3px;white-space:normal;overflow-wrap:anywhere}
.dsh-us-detail-footer{font-size:11px;padding-top:4px;border-top:1px solid var(--dsw-alias-border-l1)}
@container (min-width:520px){.dsh-us-detail-grid{grid-template-columns:repeat(2,minmax(0,1fr))}}@container (min-width:${ZONE_MEDIUM_MIN}px){[data-usage-scope-zone] .dsh-us-pills{grid-template-columns:repeat(2,minmax(0,1fr))}}
`;
		let detailSequence = 0;
		function zoneStatusText(status, t, partial = false) {
			if (partial && status !== "partial") {
				return `${zoneStatusText(status, t)}${t("usageScope.valueSeparator")}${t("usageScope.status.partial")}`;
			}
			if (status === "loading") return t("usageScope.status.loading");
			if (status === "partial") return t("usageScope.status.partial");
			if (status === "unknown") return t("usageScope.status.unknown");
			if (status === "unavailable") return t("usageScope.status.unavailable");
			if (status === "disabled") return t("usageScope.compact.disabled");
			return t("usageScope.status.ready");
		}
		function zoneAmountText(status, money, currencies, t) {
			if (status === "loading") return t("usageScope.status.loading");
			if (status === "unavailable") return t("usageScope.status.unavailable");
			if (status === "unknown") return t("usageScope.costUnknown");
			if (money === null || money === void 0) return t("usageScope.dailyCostUnavailable");
			const separator = t("usageScope.valueSeparator");
			const values = [];
			for (const iso of currencies) {
				if (iso !== "CNY" && iso !== "USD") continue;
				const value = money[iso];
				values.push(Number.isFinite(value) ? formatAmount(value, iso, AMOUNT_DECIMALS) : t("usageScope.dailyCostUnavailable"));
			}
			return values.length > 0 ? values.join(separator) : t("usageScope.dailyCostUnavailable");
		}
		/**
		 * One compact value for the first enabled/displayed currency. The caller
		 * supplies the currency order; no currency is preferred here.
		 */
		function compactSingleText(status, money, currency, t) {
			if (status === "loading") return t("usageScope.compact.loading");
			if (status === "unavailable") return t("usageScope.compact.unavailable");
			if (status === "unknown") return t("usageScope.compact.unknown");
			if (status === "disabled") return t("usageScope.compact.disabled");
			if (typeof currency !== "string" || money === null || money === void 0) {
				return t("usageScope.compact.unavailable");
			}
			const value = money[currency];
			if (!Number.isFinite(value)) return t("usageScope.compact.unavailable");
			return formatAmount(value, currency, AMOUNT_DECIMALS);
		}
		function compactPairText(status, cumulative, today, currency, t) {
			if (status === "loading" || status === "unavailable" || status === "unknown") {
				return compactSingleText(status, cumulative, currency, t);
			}
			if (typeof currency !== "string") return t("usageScope.compact.unavailable");
			return `${compactSingleText(status, cumulative, currency, t)}${t("usageScope.compact.separator")}${compactSingleText(status, today, currency, t)}`;
		}
		function compactAriaLabel(kind, status, cumulative, today, currency, t, isPartial = status === "partial") {
			const label = t(`usageScope.compact.${kind}`);
			const partial = isPartial ? ` (${t("usageScope.compact.partial")})` : "";
			if (kind === "local") {
				return `${label}: ${t("usageScope.compact.aria.local", { today: compactSingleText(status, today, currency, t) })}${partial}`;
			}
			if (kind === "balance") {
				return `${label}: ${compactSingleText(status, cumulative, currency, t)}${partial}`;
			}
			return `${label}: ${t("usageScope.compact.aria.pair", {
				cumulative: compactSingleText(status, cumulative, currency, t),
				today: compactSingleText(status, today, currency, t)
			})}${partial}`;
		}
		function cacheHitFromTokens(tokens) {
			if (tokens === null || tokens === void 0) return null;
			const denominator = tokens.uncachedInput + tokens.cacheRead + tokens.cacheWrite;
			if (!Number.isFinite(denominator) || denominator <= 0) return null;
			return tokens.cacheRead / denominator;
		}
		function firstAvailableBalanceCurrency(currencies, balances) {
			for (const iso of currencies) {
				if (iso !== "CNY" && iso !== "USD") continue;
				const value = balances?.[iso];
				if (typeof value === "number" && Number.isFinite(value) && value >= 0) return iso;
			}
			return null;
		}
		function balanceDisplayStatus(balanceEnabled, loading, visibleBalance, currencies) {
			if (!balanceEnabled) return "disabled";
			if (loading) return "loading";
			if (visibleBalance === null || visibleBalance === void 0) return "unavailable";
			return firstAvailableBalanceCurrency(currencies, visibleBalance.balances) === null ? "unavailable" : "ready";
		}
		function subagentsDisplayStatus(treeScope, status) {
			if (status === "loading" || status === "unavailable") return status;
			if (treeScope?.complete === true && treeScope?.hasDescendants === false) return "ready";
			const subagents = treeScope?.subagentsAggregate;
			if (subagents === null || subagents === void 0 || subagents.status === "unavailable") return "unavailable";
			if (treeScope?.hasDescendants !== true || subagents.pricingKnown !== true || subagents.usageKnown !== true) return "unknown";
			return treeScope.complete === true ? "ready" : "partial";
		}
		function treeAmountStatus(treeScope, status) {
			if (status === "loading" || status === "unavailable") return status;
			return treeScope?.observedPricingKnown === true && treeScope?.observedUsageKnown === true ? status : "unknown";
		}
		function subagentsArePartial(treeScope, status) {
			return status !== "loading" && status !== "unavailable" && treeScope?.complete === false;
		}
		function compactSubagentsText(treeScope, status, currency, t) {
			const displayStatus = subagentsDisplayStatus(treeScope, status);
			if (displayStatus === "ready" && treeScope?.hasDescendants === false) return t("usageScope.compact.notUsed");
			const subagents = treeScope?.subagentsAggregate ?? null;
			return compactPairText(displayStatus, subagents?.cumulative ?? null, subagents?.today ?? null, currency, t);
		}
		function compactSubagentsAriaLabel(treeScope, status, currency, t) {
			const displayStatus = subagentsDisplayStatus(treeScope, status);
			if (displayStatus === "ready" && treeScope?.hasDescendants === false) {
				return `${t("usageScope.compact.subagents")}: ${t("usageScope.compact.notUsed")}`;
			}
			const subagents = treeScope?.subagentsAggregate ?? null;
			return compactAriaLabel("subagents", displayStatus, subagents?.cumulative ?? null, subagents?.today ?? null, currency, t, subagentsArePartial(treeScope, status));
		}
		function zoneTokenRows(tokens, reasoningReported, t) {
			if (tokens === null || tokens === void 0) return [];
			const reasoning = reasoningReported === true && Number.isSafeInteger(tokens.reasoning)
				? formatTokenCount(tokens.reasoning)
				: "—";
			return [
				["usageScope.token.in", formatTokenCount(tokens.uncachedInput)],
				["usageScope.token.cacheRead", formatTokenCount(tokens.cacheRead)],
				["usageScope.token.cacheWrite", formatTokenCount(tokens.cacheWrite)],
				["usageScope.token.output", formatTokenCount(tokens.output)],
				["usageScope.token.reason", reasoning, t("usageScope.token.reasoningSubset")]
			];
		}
		function zoneDiagnosticsText(diagnostics, t) {
			if (diagnostics === null || diagnostics === void 0) return null;
			const labels = [];
			if (diagnostics.external) labels.push(t("usageScope.diagnostic.external"));
			if (diagnostics.unreadable) labels.push(t("usageScope.diagnostic.unreadable"));
			if (diagnostics.unsupported) labels.push(t("usageScope.diagnostic.unsupported"));
			if (diagnostics.corrupt) labels.push(t("usageScope.diagnostic.corrupt"));
			if (diagnostics.duplicate) labels.push(t("usageScope.diagnostic.duplicate"));
			if (diagnostics.malformed) labels.push(t("usageScope.diagnostic.malformed"));
			if (diagnostics.membershipUnavailable) labels.push(t("usageScope.diagnostic.membershipUnavailable"));
			return labels.length > 0 ? labels.join(t("usageScope.valueSeparator")) : null;
		}
		function zoneUpdatedText(generatedAt, t) {
			if (!Number.isFinite(generatedAt)) return null;
			try {
				return t("usageScope.detail.updated", { time: new Date(generatedAt).toLocaleString() });
			} catch {
				return null;
			}
		}
		function BillingStatus({ useProjection, t, sessionId }) {
			const ledgerVal = useProjection("billingLedger");
			const modelSelectionVal = useProjection("modelSelection");
			const enabled = ledgerVal !== null && ledgerVal !== void 0 && ledgerVal.enabled === true;
			const balanceEnabled = ledgerVal !== null && ledgerVal !== void 0 && ledgerVal.balanceEnabled === true;
			const selectedProvider = selectedProviderFromProjection(modelSelectionVal);
			const [balanceVal, setBalanceVal] = react.useState(null);
			react.useEffect(() => {
				if (!enabled || !balanceEnabled) {
					setBalanceVal(null);
					return undefined;
				}
				return subscribeBalance(sessionId, selectedProvider, setBalanceVal);
			}, [enabled, balanceEnabled, sessionId, selectedProvider]);

			const [usageSnapshot, setUsageSnapshot] = react.useState(() => ({
				...usageScopesSnapshot(sessionId),
				sessionId
			}));
			react.useEffect(() => {
				if (!enabled) return undefined;
				return subscribeUsageScopes(sessionId, (snapshot) => setUsageSnapshot({ ...snapshot, sessionId }));
			}, [enabled, sessionId]);
			const usageSnapshotMatchesSession = usageSnapshot?.sessionId === sessionId;
			const sessionValue = usageSnapshotMatchesSession ? (usageSnapshot.sessionValue ?? null) : null;
			const treeValue = usageSnapshotMatchesSession ? (usageSnapshot.treeValue ?? null) : null;
			const localValue = usageSnapshotMatchesSession ? (usageSnapshot.localValue ?? null) : null;
			const sessionLoading = usageSnapshotMatchesSession
				? sessionValue === null && usageSnapshot.sessionError === null
				: true;
			const treeLoading = usageSnapshotMatchesSession
				? treeValue === null && usageSnapshot.treeError === null
				: true;
			const localLoading = usageSnapshotMatchesSession
				? localValue === null && usageSnapshot.localError === null
				: true;

			const [now, setNow] = react.useState(() => Date.now());
			react.useEffect(() => {
				if (!enabled) return undefined;
				return registerRefreshTask("period-label", () => setNow(Date.now()), {
					initialRunAt: nextBeijingHourBoundary(Date.now()),
					nextRunAtAfterRun: nextBeijingHourBoundary
				});
			}, [enabled]);

			const ledgerKey = `${ledgerVal?.cumulative?.CNY}:${ledgerVal?.cumulative?.USD}:${ledgerVal?.pricingKnown}:${ledgerVal?.usageKnown}:${ledgerVal?.reasoningReported}`;
			const lastLedgerKey = react.useRef(null);
			react.useEffect(() => {
				if (!enabled) {
					lastLedgerKey.current = null;
					return;
				}
				const previous = lastLedgerKey.current;
				lastLedgerKey.current = ledgerKey;
				if (previous !== null && previous !== ledgerKey && typeof sessionId === "string") {
					requestUsageScopesRefresh(sessionId, { force: true, delayMs: EVENT_REFRESH_DEBOUNCE_MS, coalesce: true });
				}
			}, [enabled, sessionId, ledgerKey]);
			const timeZoneKey = currentTimeZone();
			const lastTimeZone = react.useRef(timeZoneKey);
			react.useEffect(() => {
				if (!enabled) return;
				if (lastTimeZone.current === timeZoneKey) return;
				lastTimeZone.current = timeZoneKey;
				if (typeof sessionId === "string") requestUsageScopesRefresh(sessionId, { force: true, clearValues: true });
			}, [enabled, sessionId, timeZoneKey]);
			react.useEffect(() => {
				if (!enabled) return undefined;
				return registerRefreshTask("usage-scope-local-day", () => setNow(Date.now()), {
					initialRunAt: nextLocalDayBoundary(Date.now()),
					nextRunAtAfterRun: nextLocalDayBoundary
				});
			}, [enabled]);

			const [detailOpen, setDetailOpen] = react.useState(false);
			const [detailReady, setDetailReady] = react.useState(false);
			const [detailPosition, setDetailPosition] = react.useState(null);
			// The popup shows either the usage accounting or the price history.
			const [detailView, setDetailView] = react.useState("usage");
			const [historyLayout, setHistoryLayout] = react.useState(0);
			const historyButtonRef = react.useRef(null);
			const backButtonRef = react.useRef(null);
			const returnFocusRef = react.useRef(false);
			const triggerRef = react.useRef(null);
			const panelRef = react.useRef(null);
			const detailIdRef = react.useRef(`usage-scope-detail-${++detailSequence}`);
			const detailId = detailIdRef.current;
			const closeDetail = () => {
				setDetailOpen(false);
				setDetailReady(false);
				setDetailPosition(null);
				setDetailView("usage");
				triggerRef.current?.focus?.();
			};
			const openDetail = () => {
				setDetailPosition(null);
				setDetailReady(false);
				setDetailView("usage");
				returnFocusRef.current = false;
				setDetailOpen(true);
			};
			const closePriceHistory = () => {
				returnFocusRef.current = true;
				setDetailView("usage");
			};
			react.useEffect(() => {
				setDetailOpen(false);
				setDetailReady(false);
				setDetailPosition(null);
				setDetailView("usage");
			}, [sessionId]);
			// A view switch removes the control that had focus.
			react.useEffect(() => {
				if (!detailOpen) return;
				if (panelRef.current) panelRef.current.scrollTop = 0;
				if (detailView === "history") backButtonRef.current?.focus?.();
				else if (returnFocusRef.current) {
					returnFocusRef.current = false;
					historyButtonRef.current?.focus?.();
				}
			}, [detailView]);
			react.useEffect(() => {
				if (!detailOpen) return undefined;
				const onKeyDown = (event) => {
					if (event.key === "Escape") {
						event.preventDefault();
						closeDetail();
					}
				};
				const onPointerDown = (event) => {
					const target = event.target;
					if (panelRef.current?.contains?.(target) || triggerRef.current?.contains?.(target)) return;
					closeDetail();
				};
				document.addEventListener("keydown", onKeyDown);
				document.addEventListener("pointerdown", onPointerDown, true);
				return () => {
					document.removeEventListener("keydown", onKeyDown);
					document.removeEventListener("pointerdown", onPointerDown, true);
				};
			}, [detailOpen]);
			react.useEffect(() => {
				if (detailOpen && detailReady) panelRef.current?.focus?.();
			}, [detailOpen, detailReady]);
			react.useLayoutEffect(() => {
				if (!detailOpen || typeof window === "undefined") return undefined;
				let frame = null;
				const measure = () => {
					const trigger = triggerRef.current;
					const panel = panelRef.current;
					if (!trigger || !panel) return false;
					const triggerRect = trigger.getBoundingClientRect();
					const panelRect = panel.getBoundingClientRect();
					if (panelRect.width < 2 || panelRect.height < 2) return false;
					setDetailPosition(computeDetailPosition(triggerRect, panelRect, {
						width: window.innerWidth,
						height: window.innerHeight,
						titlebar: titlebarHeight(typeof document === "undefined" ? null : document.documentElement)
					}));
					return true;
				};
				const update = () => {
					if (measure()) setDetailReady(true);
				};
				measure();
				if (typeof window.requestAnimationFrame === "function") {
					frame = window.requestAnimationFrame(() => {
						frame = null;
						if (measure()) setDetailReady(true);
					});
				} else {
					setDetailReady(true);
				}
				window.addEventListener("resize", update);
				window.addEventListener("scroll", update, true);
				return () => {
					if (frame !== null && typeof window.cancelAnimationFrame === "function") window.cancelAnimationFrame(frame);
					window.removeEventListener("resize", update);
					window.removeEventListener("scroll", update, true);
				};
			}, [detailOpen, sessionValue, treeValue, localValue, balanceVal, detailView, historyLayout]);

			if (!enabled) return null;

			const currencies = Array.isArray(ledgerVal.currencies) ? ledgerVal.currencies : [];
			const entry = typeof sessionId === "string" ? balanceEntries.get(sessionId) : null;
			const balanceMatchesSelection = balanceVal?.sessionId === sessionId
				&& (selectedProvider === null || balanceVal.provider === selectedProvider)
				&& (balanceVal.provider !== "deepseek-official" || Number.isSafeInteger(balanceVal.balanceGeneration))
				&& balanceVal.generation === entry?.generation
				&& balanceVal.loading !== true
				&& Date.now() - balanceVal.fetchedAt <= BALANCE_STALE_TTL_MS;
			const visibleBalance = balanceEnabled && balanceMatchesSelection ? balanceVal : null;
			const balanceLoading = balanceEnabled && (balanceVal === null || balanceVal?.loading === true);
			const sessionScope = sessionValue?.session ?? null;
			const treeScope = treeValue?.tree ?? null;
			const localScope = localValue?.local ?? null;
			const sessionStatus = sessionLoading ? "loading" : (sessionScope?.status ?? "unavailable");
			const treeStatus = treeLoading ? "loading" : (treeScope?.status ?? "unavailable");
			const subagentsStatus = subagentsDisplayStatus(treeScope, treeStatus);
			const subagentsPartial = subagentsArePartial(treeScope, treeStatus);
			const localStatus = localLoading ? "loading" : (localScope?.status ?? "unavailable");
			const date = sessionValue?.date ?? treeValue?.date ?? localValue?.date ?? dateKeyInTimeZone(now);
			const timeZone = sessionValue?.timeZone ?? treeValue?.timeZone ?? localValue?.timeZone ?? currentTimeZone();
			const periodStatus = currentPeriodStatus(now, ledgerVal.peakHours, ledgerVal.publicHolidaySpans);
			const periodKey = periodStatus.dayType === "holiday"
				? "usageScope.periodHolidayOffPeak"
				: periodStatus.dayType === "weekend"
					? "usageScope.periodWeekendOffPeak"
					: periodStatus.band === "peak"
						? "usageScope.periodWeekdayPeak"
						: "usageScope.periodWeekdayOffPeak";
			const period = t(periodKey, { name: periodStatus.name, nameEn: periodStatus.nameEn });
			const h = react.createElement;
			const moneyText = (status, money) => zoneAmountText(status, money, currencies, t);
			const compactCurrency = currencies.find((iso) => iso === "CNY" || iso === "USD") ?? null;
			const balanceStatus = balanceDisplayStatus(balanceEnabled, balanceLoading, visibleBalance, currencies);
			const balanceDisplayCurrency = balanceStatus === "ready"
				? firstAvailableBalanceCurrency(currencies, visibleBalance?.balances)
				: compactCurrency;
			const sessionCompact = compactPairText(
				sessionStatus,
				sessionScope?.cumulative ?? null,
				sessionScope?.today ?? null,
				compactCurrency,
				t
			);
			const subagentsCompact = compactSubagentsText(treeScope, treeStatus, compactCurrency, t);
			const localCompact = compactSingleText(localStatus, localScope?.today ?? null, compactCurrency, t);
			const balanceCompact = compactSingleText(balanceStatus, visibleBalance?.balances ?? null, balanceDisplayCurrency, t);
			const sessionAria = compactAriaLabel("session", sessionStatus, sessionScope?.cumulative ?? null, sessionScope?.today ?? null, compactCurrency, t);
			const subagentsAria = compactSubagentsAriaLabel(treeScope, treeStatus, compactCurrency, t);
			const localAria = compactAriaLabel("local", localStatus, null, localScope?.today ?? null, compactCurrency, t);
			const balanceAria = compactAriaLabel("balance", balanceStatus, visibleBalance?.balances ?? null, null, balanceDisplayCurrency, t);
			const compactPill = (key, label, value, status, accessibleTitle, partial = status === "partial") => h("span", {
				className: "dsh-us-pill",
				key,
				"data-scope": key,
				"data-status": status,
				title: accessibleTitle
			},
				h("span", { className: "dsh-us-pill-label" }, label),
				h("span", { className: "dsh-us-pill-value-group" },
					h("span", { className: "dsh-us-pill-value" }, value),
					partial ? h("span", { className: "dsh-us-partial" }, t("usageScope.compact.partial")) : null));
			const pricingPill = h("span", {
				className: "dsh-us-pill dsh-us-pill-period",
				key: "period",
				"data-scope": "period",
				"data-status": "ready",
				title: t("usageScope.detail.period", { period }),
				"aria-label": t("usageScope.detail.period", { period })
			}, h("span", { className: "dsh-us-pill-value dsh-us-band-value" }, period));
			const compactPills = [
				compactPill("session", t("usageScope.compact.session"), sessionCompact, sessionStatus, sessionAria),
				compactPill("subagents", t("usageScope.compact.subagents"), subagentsCompact, subagentsStatus, subagentsAria, subagentsPartial),
				compactPill("local", t("usageScope.compact.local"), localCompact, localStatus, localAria),
				compactPill("balance", t("usageScope.compact.balance"), balanceCompact, balanceStatus, balanceAria)
			];
			const compactSummary = [period, sessionAria, subagentsAria, localAria, balanceAria].join(t("usageScope.valueSeparator"));
			const zone = h("div", {
				ref: triggerRef,
				className: "dsh-us-trigger",
				"data-usage-scope-zone": "",
				role: "button",
				tabIndex: 0,
				"aria-haspopup": "dialog",
				"aria-expanded": detailOpen,
				"aria-controls": detailId,
				"aria-label": t("usageScope.zone.ariaSummary", { summary: compactSummary }),
				title: t("usageScope.zone.open"),
				onClick: () => {
					if (detailOpen) closeDetail();
					else openDetail();
				},
				onKeyDown: (event) => {
					if (event.key === "Enter" || event.key === " ") {
						event.preventDefault();
						if (detailOpen) closeDetail();
						else openDetail();
					}
				}
			},
				h("div", { className: "dsh-us-responsive" },
					h("div", { className: "dsh-us-inset" },
						h("div", { className: "dsh-us-band-row" }, pricingPill),
						h("div", { className: "dsh-us-pills" }, compactPills))));

			const detailRows = (rows) => rows.map(([label, value], index) => h("div", { className: "dsh-us-detail-row", key: index },
				h("span", { className: "dsh-us-detail-label" }, label),
				h("span", { className: "dsh-us-detail-value" }, value)));
			const tokenGrid = (tokens, reasoningReported) => {
				const rows = zoneTokenRows(tokens, reasoningReported, t);
				if (rows.length === 0) return null;
				return h("div", { className: "dsh-us-token-block" },
					h("div", { className: "dsh-us-token-title" }, t("usageScope.detail.tokens")),
					h("div", { className: "dsh-us-token-list" }, rows.map(([label, value, title], index) => h("div", { className: "dsh-us-token-item", key: index, title },
						h("span", { className: "dsh-us-token-label" }, t(label)),
						h("span", { className: "dsh-us-token-value" }, value)))));
			};
			const detailCard = (key, title, status, rows, note, tokens, reasoningReported = null, partial = false) => h("section", {
				className: "dsh-us-detail-card",
				key,
				"data-scope": key,
				"data-status": status,
				title: `${title}: ${zoneStatusText(status, t, partial)}`
			},
				h("div", { className: "dsh-us-detail-card-head" },
					h("span", { className: "dsh-us-detail-card-title" }, title),
					status === "ready" && !partial ? null : h("span", { className: "dsh-us-detail-status" }, zoneStatusText(status, t, partial))),
				rows.length > 0 ? h("div", { className: "dsh-us-detail-rows" }, detailRows(rows)) : null,
				tokenGrid(tokens, reasoningReported),
				note === null ? null : h("div", { className: "dsh-us-note" }, note));
			const sessionDetailRows = [
				[t("usageScope.label.cumulative"), moneyText(sessionStatus, sessionScope?.cumulative ?? null)],
				[t("usageScope.label.today"), moneyText(sessionStatus, sessionScope?.today ?? null)],
				[t("usageScope.detail.cacheHit"), sessionScope?.cacheHit !== null && sessionScope?.cacheHit !== void 0 ? formatCacheHit(sessionScope.cacheHit) ?? "–" : "–"],
				...(sessionStatus === "ready" ? [] : [[t("usageScope.detail.status"), zoneStatusText(sessionStatus, t)]])
			];
			const subagentsScope = treeScope?.subagentsAggregate ?? null;
			const subagentsCacheHit = cacheHitFromTokens(subagentsScope?.tokens);
			const subagentsDetailRows = [
				[t("usageScope.label.cumulative"), moneyText(subagentsStatus, subagentsScope?.cumulative ?? null)],
				[t("usageScope.label.today"), moneyText(subagentsStatus, subagentsScope?.today ?? null)],
				[t("usageScope.detail.cacheHit"), subagentsCacheHit !== null ? formatCacheHit(subagentsCacheHit) ?? "–" : "–"],
				...(subagentsStatus === "ready" ? [] : [[t("usageScope.detail.status"), zoneStatusText(subagentsStatus, t, subagentsPartial)]])
			];
			const localDetailRows = [
				[t("usageScope.label.today"), moneyText(localStatus, localScope?.today ?? null)],
				[t("usageScope.detail.cacheHit"), localScope?.cacheHit !== null && localScope?.cacheHit !== void 0 ? formatCacheHit(localScope.cacheHit) ?? "–" : "–"],
				...(localStatus === "ready" ? [] : [[t("usageScope.detail.status"), zoneStatusText(localStatus, t)]]),
				[t("usageScope.detail.coverage"), Number.isSafeInteger(localScope?.sessionCount) ? String(localScope.sessionCount) : "–"]
			];
			const balanceDetailRows = currencies.filter((iso) => iso === "CNY" || iso === "USD").map((iso) => {
				const value = visibleBalance?.balances?.[iso];
				return [iso, balanceEnabled && Number.isFinite(value) ? formatAmount(value, iso, AMOUNT_DECIMALS) : t("usageScope.dailyCostUnavailable")];
			});
			const generatedAt = Math.max(
				Number.isFinite(sessionValue?.generatedAt) ? sessionValue.generatedAt : 0,
				Number.isFinite(treeValue?.generatedAt) ? treeValue.generatedAt : 0,
				Number.isFinite(localValue?.generatedAt) ? localValue.generatedAt : 0
			) || null;
			const generatedAtText = zoneUpdatedText(generatedAt, t);
			const diagnosticsText = zoneDiagnosticsText(treeScope?.diagnostics, t);
			const subagentsNotes = [];
			if (diagnosticsText !== null) subagentsNotes.push(`${t("usageScope.detail.diagnostics")}: ${diagnosticsText}`);
			if (subagentsScope?.pricingKnown === false) subagentsNotes.push(t("usageScope.detail.pricingUnknown"));
			if (subagentsScope?.usageKnown === false) subagentsNotes.push(t("usageScope.detail.usageIncomplete"));
			const subagentsNote = subagentsNotes.length > 0 ? subagentsNotes.join(t("usageScope.valueSeparator")) : null;
			const sessionNotes = [];
			if (sessionScope?.pricingKnown === false) sessionNotes.push(t("usageScope.detail.pricingUnknown"));
			if (sessionScope?.usageKnown === false) sessionNotes.push(t("usageScope.detail.usageIncomplete"));
			const sessionNote = sessionNotes.length > 0 ? sessionNotes.join(t("usageScope.valueSeparator")) : null;
			const localNotes = [];
			if (localScope?.pricingKnown === false) localNotes.push(t("usageScope.detail.pricingUnknown"));
			if (localScope?.usageKnown === false) localNotes.push(t("usageScope.detail.usageIncomplete"));
			const localNote = localNotes.length > 0 ? localNotes.join(t("usageScope.valueSeparator")) : null;
			const acceleration = localScope?.acceleration ?? null;
			const accelerationText = acceleration === null ? null : [
				acceleration.cache === null ? null : t(`usageScope.acceleration.cache.${acceleration.cache}`),
				acceleration.reads === null ? null : t(`usageScope.acceleration.reads.${acceleration.reads}`, {
					configured: acceleration.configured, effective: acceleration.effective, actual: acceleration.actual
				})
			].filter((value) => value !== null).join(t("usageScope.valueSeparator"));
			const treeHasDescendants = treeScope?.hasDescendants === false && treeScope.complete !== true ? null : treeScope?.hasDescendants;
			const subagentsCard = treeHasDescendants === false
				? detailCard("subagents", t("usageScope.scope.subagents"), subagentsStatus, [], t("usageScope.detail.noDescendants"), null)
				: treeHasDescendants === null
					? detailCard("subagents", t("usageScope.scope.subagents"), subagentsStatus, [], t("usageScope.detail.subagentsMembershipUnknown"), null, null, subagentsPartial)
					: detailCard("subagents", t("usageScope.scope.subagents"), subagentsStatus, subagentsDetailRows, subagentsNote, subagentsScope?.tokens, subagentsScope?.reasoningReported, subagentsPartial);
			// Session and Tree publish independent cuts; do not present them as one equation.
			const treeTotal = treeHasDescendants === true && treeScope !== null && subagentsScope !== null
				? h("div", { className: "dsh-us-tree-total" }, t("usageScope.detail.treeTotal", {
					total: moneyText(treeAmountStatus(treeScope, treeStatus), treeScope?.cumulative ?? null),
					subagents: moneyText(subagentsStatus, subagentsScope?.cumulative ?? null)
				}))
				: null;
			const metaParts = [generatedAtText, t("usageScope.detail.context", { date, timeZone }), t("usageScope.detail.period", { period })].filter((value) => value !== null);
			const hasTransportError = usageSnapshotMatchesSession && usageScopeParts.some((part) => usageSnapshot?.[`${part}Error`] != null);
			const showHistory = detailView === "history";
			const detail = detailOpen ? h("div", {
				ref: panelRef,
				id: detailId,
				className: "dsh-us-detail",
				role: "dialog",
				"aria-modal": "false",
				"aria-labelledby": `${detailId}-detail-title`,
				tabIndex: -1,
				style: detailPosition === null ? { visibility: "hidden" } : {
					top: detailPosition.top,
					left: detailPosition.left,
					width: detailPosition.width,
					maxHeight: detailPosition.maxHeight,
					visibility: detailReady ? "visible" : "hidden"
				}
			},
				h("div", { className: "dsh-us-detail-head" },
					h("span", { className: "dsh-us-detail-title", id: `${detailId}-detail-title` }, t(showHistory ? "usageScope.history.title" : "usageScope.detail.title")),
					h("span", { className: "dsh-us-detail-actions" },
						showHistory
							? h("button", { key: "back", ref: backButtonRef, type: "button", className: "dsh-us-button", "data-action": "back", onClick: closePriceHistory }, t("usageScope.history.back"))
							: h("button", { key: "history", ref: historyButtonRef, type: "button", className: "dsh-us-button", "data-action": "history", onClick: () => setDetailView("history") }, t("usageScope.history.open")),
						h("button", { type: "button", className: "dsh-us-close", onClick: closeDetail, "aria-label": t("usageScope.detail.close") }, t("usageScope.detail.close")))),
				showHistory ? h(PriceHistoryView, {
					t,
					sessionModel: (modelSelectionVal?.next ?? modelSelectionVal?.lastUsed)?.model ?? null,
					onLayout: () => setHistoryLayout((value) => value + 1),
					onRetry: () => panelRef.current?.focus?.()
				}) : h(react.Fragment, null,
					h("div", { className: "dsh-us-detail-meta" }, metaParts.map((part, index) => h("span", { className: "dsh-us-meta-item", key: index }, part))),
					hasTransportError ? h("div", { className: "dsh-us-note" }, t("usageScope.detail.transportError")) : null,
					h("div", { className: "dsh-us-detail-grid" },
						detailCard("session", t("usageScope.scope.currentSession"), sessionStatus, sessionDetailRows, sessionNote, sessionScope?.tokens, sessionScope?.reasoningReported),
						subagentsCard,
						detailCard("local", t("usageScope.scope.local"), localStatus, localDetailRows, localNote, localScope?.tokens, localScope?.reasoningReported),
						detailCard("balance", t("usageScope.scope.balance"), balanceStatus, balanceDetailRows,
							visibleBalance?.provider ? t("usageScope.detail.balanceSource", { source: visibleBalance.provider }) : null,
							null)),
					treeTotal,
					accelerationText === null ? null : h("div", { className: "dsh-us-note" }, `${t("usageScope.acceleration.title")}: ${accelerationText}`),
					h("div", { className: "dsh-us-note dsh-us-detail-footer" }, t("usageScope.detail.disclaimer")))) : null;
			const portal = detail !== null && reactDom?.createPortal && typeof document !== "undefined"
				? reactDom.createPortal(detail, document.body)
				: detail;
			return h(react.Fragment, null,
				h("style", { key: "usage-scope-zone-style", "data-plugin": "dsh-usage-scope", "data-plugin-css": "usage-scope-zone", "data-usage-scope-style": "" }, ZONE_CSS),
				zone,
				portal);
		}

		function selectedProviderFromProjection(value) {
			const selection = value?.next ?? value?.lastUsed;
			return typeof selection?.provider === "string" && selection.provider.length > 0
				? selection.provider
				: null;
		}

		function apply(ctx) {
			const bindConnectionRpc = () => {
				const rpc = ctx.connection?.rpc;
				if (!rpc || typeof rpc.call !== "function") return;
				callGetBalance = rpc.call.bind(rpc);
				callGetSessionDailyCost = rpc.call.bind(rpc);
				callGetUsageScopes = rpc.call.bind(rpc);
				callGetPriceHistory = rpc.call.bind(rpc);
			};
			// Bind the balance RPC client from the injected connection service.
			bindConnectionRpc();
			if (typeof ctx.remote?.$on === "function") {
				ctx.effect(() => ctx.remote.$on("api-session/removed", (sessionId) => {
					invalidateRemovedSessionBalance(sessionId);
					invalidateRemovedUsageScopes(sessionId);
					requestAllUsageScopesRefreshes({ force: true, delayMs: EVENT_REFRESH_DEBOUNCE_MS });
					requestAllSessionDailyRefreshes({ force: true, delayMs: EVENT_REFRESH_DEBOUNCE_MS });
				}), "usage-scope: session removal invalidation");
				const invalidateOfficialBalances = () => invalidateBalanceEntries((entry) => entry.selectedProvider !== "deepseek-account");
				for (const event of ["settings/document-updated", "llm/adapters-updated", "credentials/reference-updated"]) {
					ctx.effect(() => ctx.remote.$on(event, invalidateOfficialBalances), `usage-scope: ${event} balance invalidation`);
				}
			}
		if (typeof ctx.on === "function") {
			ctx.effect(() => ctx.on("connection/reset", () => {
				bindConnectionRpc();
				invalidateBalanceEntries();
			}), "usage-scope: connection reset balance invalidation");
			}
			ctx.effect(() => ctx.locale.register(NS, {
				zh,
				en
			}), "usage-scope: dictionaries");
			// Keep DSH's native stats item intact; add billing after it in the slot.
			ctx.slots.inject("conversation.composer.dock", () => ctx.slots.register({
				name: "conversation.composer.dock",
				id: "usage-scope-billing",
				order: 10,
				locale: NS
			}, BillingStatus));
		}

		exports.apply = apply;
		exports.inject = ["slots", "locale", "connection", "remote"];
		return module.exports;
	}
});
