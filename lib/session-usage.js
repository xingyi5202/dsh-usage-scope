/**
 * dsh-usage-scope — the fold of one Session's events into cost and tokens.
 *
 * Pure and free of Host services, so the Host and its read-only worker processes
 * run the same code. It only consumes events that DSH has already read,
 * decoded and validated.
 */
import { bandForTime, costOf } from "./pricing.js";
import { addBuckets, applyUsageEvent, cacheHitOf, emptyUsageState, subtractBuckets } from "./usage.js";

/** Price one authoritative usage sample. Missing model attribution is unknown,
 *  never guessed from another request or Session. */
export function priceSample(sample, peakHours, currencies, table) {
	if (!sample || typeof sample.model !== "string" || sample.model.length === 0) return null;
	return costOf({
		uncachedInputTokens: sample.buckets.uncachedInput,
		cacheReadTokens: sample.buckets.cacheRead,
		cacheWriteTokens: sample.buckets.cacheWrite,
		outputTokens: sample.buckets.output
	}, sample.model, bandForTime(sample.time, peakHours), currencies, table, sample.time);
}

export function finiteCost(delta, currencies) {
	return delta !== null && typeof delta === "object"
		&& currencies.every((currency) => Number.isFinite(delta[currency]) && delta[currency] >= 0);
}

export function dateKeyFormatter(timeZone) {
	return new Intl.DateTimeFormat("en-CA", {
		timeZone,
		year: "numeric",
		month: "2-digit",
		day: "2-digit"
	});
}

export function dateKeyFromFormatter(timeEpochMs, formatter) {
	if (!Number.isFinite(timeEpochMs)) return null;
	const parts = Object.fromEntries(formatter.formatToParts(new Date(timeEpochMs))
		.filter((part) => part.type === "year" || part.type === "month" || part.type === "day")
		.map((part) => [part.type, part.value]));
	if (!parts.year || !parts.month || !parts.day) return null;
	return `${parts.year.padStart(4, "0")}-${parts.month.padStart(2, "0")}-${parts.day.padStart(2, "0")}`;
}

export function zeroTokenTotals() {
	return { uncachedInput: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0 };
}

export function adjustCost(target, delta, sign, currencies) {
	for (const currency of currencies) {
		target[currency] = Math.max(0, target[currency] + sign * (delta[currency] ?? 0));
	}
}

/**
 * Aggregate one Session's own provider usage into cumulative and requested-day
 * dimensions. This is the single Session-level bridge between the shared pure
 * fold and every Host read model; it never walks parents or siblings.
 */
export function aggregateSessionUsage(snapshot, date, formatter, peakHours, currencies, table, previous = null) {
	const prior = previous?.continuation;
	const cumulative = prior ? { ...previous.cumulative } : { CNY: 0, USD: 0 };
	const today = prior ? { ...previous.today } : { CNY: 0, USD: 0 };
	let todayTokens = prior ? { ...previous.todayTokens } : zeroTokenTotals();
	let usageState = prior?.usageState ?? emptyUsageState(snapshot.inheritedEventCount);
	let unpricedSampleCount = prior?.unpricedSampleCount ?? 0;
	let usageKnown = prior?.usageKnown ?? true;
	let todayUsageKnown = prior?.todayUsageKnown ?? true;
	let todayIncompleteSampleCount = prior?.todayIncompleteSampleCount ?? 0;
	let todayUnknownSampleCount = prior?.todayUnknownSampleCount ?? 0;
	let todayReasoningSamples = prior?.todayReasoningSamples ?? 0;
	let todayReasoningUnreported = prior?.todayReasoningUnreported ?? 0;
	let todayFatal = prior?.todayFatal ?? false;
	let earliest = prior?.earliest ?? Infinity;
	let latest = prior?.latest ?? -Infinity;
	let hasUsage = previous?.hasUsage ?? false;
	let hasUsageToday = previous?.hasUsageToday ?? false;

	const applySample = (sample, sign) => {
		if (sample === void 0) return;
		earliest = Math.min(earliest, sample.time);
		latest = Math.max(latest, sample.time);
		hasUsage = true;
		const inToday = dateKeyFromFormatter(sample.time, formatter) === date;
		if (inToday) hasUsageToday = true;
		const delta = priceSample(sample, peakHours, currencies, table);
		const priced = finiteCost(delta, currencies);
		if (!priced) unpricedSampleCount += sign;
		if (!priced || sample.complete === false) {
			if (inToday) todayUnknownSampleCount = Math.max(0, todayUnknownSampleCount + sign);
		}
		if (priced) {
			adjustCost(cumulative, delta, sign, currencies);
			if (inToday) adjustCost(today, delta, sign, currencies);
		}
		if (inToday) {
			if (sample.complete === false) todayIncompleteSampleCount += sign;
			todayTokens = sign > 0
				? addBuckets(todayTokens, sample.buckets, sample.reasoning)
				: subtractBuckets(todayTokens, sample.buckets, sample.reasoning);
			if (sign > 0) {
				todayReasoningSamples += 1;
				if (sample.reasoningReported !== true) todayReasoningUnreported += 1;
			} else {
				todayReasoningSamples = Math.max(0, todayReasoningSamples - 1);
				if (sample.reasoningReported !== true) todayReasoningUnreported = Math.max(0, todayReasoningUnreported - 1);
			}
			if (todayTokens === null) {
				todayTokens = zeroTokenTotals();
				todayUsageKnown = false;
				todayFatal = true;
				usageKnown = false;
			}
		}
	};

	for (const event of snapshot.events) {
		// Most log entries cannot affect usage or its model/retry context.
		// Avoid calendar formatting and fold allocation for those entries.
		if (event?.type !== "request/header" && event?.type !== "request/context"
			&& event?.type !== "llm/retry-started" && event?.type !== "assistant/message"
			&& event?.type !== "assistant/attempt") continue;
		const transition = applyUsageEvent(usageState, event);
		usageState = transition.state;
		if (transition.malformed === true) {
			hasUsage = true;
			if (Number.isFinite(event.time)) {
				earliest = Math.min(earliest, event.time);
				latest = Math.max(latest, event.time);
			}
			if (dateKeyFromFormatter(event.time, formatter) === date) {
				hasUsageToday = true;
				todayUsageKnown = false;
				todayFatal = true;
			}
			usageKnown = false;
			continue;
		}
		if (transition.removed !== void 0) applySample(transition.removed, -1);
		if (transition.added !== void 0) applySample(transition.added, 1);
	}

	return {
		cumulative,
		today,
		tokens: usageState.tokens,
		todayTokens,
		cacheHit: cacheHitOf(usageState.tokens),
		todayCacheHit: cacheHitOf(todayTokens),
		pricingKnown: usageKnown && usageState.usageKnown && unpricedSampleCount === 0,
		usageKnown: usageKnown && usageState.usageKnown,
		reasoningReported: usageState.reasoningReported,
		todayReasoningReported: todayReasoningSamples === 0 ? null : todayReasoningUnreported === 0,
		todayPricingKnown: !todayFatal && todayUsageKnown && todayUnknownSampleCount === 0,
		todayUsageKnown: todayUsageKnown && todayIncompleteSampleCount === 0,
		hasUsage,
		hasUsageToday,
		// Only normalized values survive a read. No event or observation is retained.
		continuation: {
			usageState, unpricedSampleCount, usageKnown, todayUsageKnown,
			todayIncompleteSampleCount, todayUnknownSampleCount, todayReasoningSamples,
			todayReasoningUnreported, todayFatal, earliest, latest
		}
	};
}
