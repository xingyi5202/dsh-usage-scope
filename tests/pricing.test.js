import assert from "node:assert/strict";
import test from "node:test";
import { PRICE_HISTORY, PRICE_NOTICES, PRICES, bandForTime, costOf, mergePricing, priceHistory, pricingAt } from "../lib/pricing.js";
import { holidaySpansForClient, isStatutoryPublicHoliday } from "../lib/billing-calendar/index.js";

const FLASH_IDS = [
	"deepseek-flash",
	"deepseek-v4-flash",
	"deepseek-v4-flash-vision-exp"
];

const HOLIDAYS_2027 = [
	{ startDate: "2027-01-01", endDate: "2027-01-03", name: "元旦", nameEn: "New Year's Day" },
	{ startDate: "2027-02-05", endDate: "2027-02-13", name: "春节", nameEn: "Spring Festival" },
	{ startDate: "2027-04-03", endDate: "2027-04-05", name: "清明节", nameEn: "Qingming Festival" },
	{ startDate: "2027-05-01", endDate: "2027-05-05", name: "劳动节", nameEn: "Labour Day" },
	{ startDate: "2027-06-09", endDate: "2027-06-09", name: "端午节", nameEn: "Dragon Boat Festival" },
	{ startDate: "2027-09-15", endDate: "2027-09-15", name: "中秋节", nameEn: "Mid-Autumn Festival" },
	{ startDate: "2027-10-01", endDate: "2027-10-07", name: "国庆节", nameEn: "National Day" }
];

test("all accepted Flash ids use the current V4.1 Flash prices", () => {
	for (const model of FLASH_IDS) assert.deepEqual(PRICES[model], PRICES["deepseek-flash"]);
	assert.deepEqual(PRICES["deepseek-flash"], {
		cny: {
			peak: { cacheHit: 0.04, cacheMiss: 2, output: 8 },
			valley: { cacheHit: 0.02, cacheMiss: 1, output: 4 }
		},
		usd: {
			peak: { cacheHit: 0.006, cacheMiss: 0.3, output: 1.2 },
			valley: { cacheHit: 0.003, cacheMiss: 0.15, output: 0.6 }
		}
	});
});

test("V4 Pro prices remain unchanged", () => {
	assert.deepEqual(PRICES["deepseek-v4-pro"], {
		cny: {
			peak: { cacheHit: 0.3, cacheMiss: 9, output: 27 },
			valley: { cacheHit: 0.15, cacheMiss: 4.5, output: 13.5 }
		},
		usd: {
			peak: { cacheHit: 0.044, cacheMiss: 1.32, output: 3.96 },
			valley: { cacheHit: 0.022, cacheMiss: 0.66, output: 1.98 }
		}
	});
});

test("historical prices switch at the exact official August and September boundaries", () => {
	const beforePeak = Date.parse("2026-08-16T15:59:59.999Z");
	const peakStart = Date.parse("2026-08-16T16:00:00Z");
	const beforeV41 = Date.parse("2026-09-10T03:59:59.999Z");
	const v41Start = Date.parse("2026-09-10T04:00:00Z");

	assert.deepEqual(pricingAt("deepseek-v4-flash", beforePeak).cny.peak, { cacheHit: 0.02, cacheMiss: 1, output: 2 });
	assert.deepEqual(pricingAt("deepseek-v4-flash", peakStart).cny.peak, { cacheHit: 0.1, cacheMiss: 3, output: 9 });
	assert.deepEqual(pricingAt("deepseek-v4-flash", beforeV41).usd.valley, { cacheHit: 0.007, cacheMiss: 0.22, output: 0.66 });
	assert.deepEqual(pricingAt("deepseek-v4-flash", v41Start).usd.valley, { cacheHit: 0.003, cacheMiss: 0.15, output: 0.6 });
});

test("Pro keeps its own price after the cancelled September routing plan", () => {
	const afterCancelledPlan = Date.parse("2026-09-14T04:00:00Z");
	assert.deepEqual(pricingAt("deepseek-v4-pro", afterCancelledPlan), PRICES["deepseek-v4-pro"]);
	assert.equal(PRICE_HISTORY["deepseek-v4-pro"].at(-1).noticeId, "v4-peak-pricing");
	const cancelled = PRICE_NOTICES.find((notice) => notice.id === "v4-pro-routing-to-flash");
	assert.equal(cancelled?.status, "cancelled");
	assert.match(cancelled?.sources.zhCN, /\/zh-cn\/quick_start\/pricing\/$/);
	assert.match(cancelled?.sources.en, /\/quick_start\/pricing\/$/);
});

test("price-related news keeps paired Chinese and English official sources", () => {
	const release = PRICE_NOTICES.find((notice) => notice.id === "v41-flash-pricing");
	assert.equal(release?.sources.zhCN, "https://api-docs.deepseek.com/zh-cn/news/news260910/");
	assert.equal(release?.sources.en, "https://api-docs.deepseek.com/news/news260910/");
	assert.equal(PRICE_NOTICES.find((notice) => notice.id === "context-cache-pricing")?.sources.zhCN, "https://api-docs.deepseek.com/zh-cn/news/news0802/");
	assert.equal(PRICE_NOTICES.find((notice) => notice.id === "v31-pricing")?.effectiveAt, "2025-09-06T00:00:00+08:00");
});

test("new model ids remain unknown before they existed", () => {
	assert.equal(pricingAt("deepseek-flash", Date.parse("2026-09-10T03:59:59.999Z")), null);
	assert.equal(pricingAt("deepseek-v4-flash-vision-exp", Date.parse("2026-08-20T15:59:59.999Z")), null);
});

test("April date-precision periods retain launch, promo, and cache-cut prices", () => {
	assert.deepEqual(pricingAt("deepseek-v4-pro", Date.parse("2026-04-24T12:00:00+08:00")).cny.valley, { cacheHit: 1, cacheMiss: 12, output: 24 });
	assert.deepEqual(pricingAt("deepseek-v4-pro", Date.parse("2026-04-25T12:00:00+08:00")).cny.valley, { cacheHit: 0.25, cacheMiss: 3, output: 6 });
	assert.deepEqual(pricingAt("deepseek-v4-pro", Date.parse("2026-04-26T12:00:00+08:00")).cny.valley, { cacheHit: 0.025, cacheMiss: 3, output: 6 });
	assert.equal(PRICE_HISTORY["deepseek-v4-pro"][0].effectivePrecision, "date");
});

test("costOf uses historical prices when an event timestamp is supplied", () => {
	const usage = { uncachedInputTokens: 1_000_000, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 1_000_000 };
	assert.deepEqual(costOf(usage, "deepseek-v4-flash", "valley", ["CNY", "USD"], PRICES, Date.parse("2026-08-01T00:00:00Z")), {
		CNY: 3,
		USD: 0.42
	});
});

test("Beijing weekday peak hours, weekends, and makeup weekends classify correctly", () => {
	const peakHours = [9, 10, 11, 14, 15, 16, 17];
	assert.equal(bandForTime(Date.UTC(2026, 8, 14, 1, 0), peakHours), "peak");
	assert.equal(bandForTime(Date.UTC(2026, 8, 14, 4, 0), peakHours), "valley");
	assert.equal(bandForTime(Date.UTC(2026, 8, 12, 2, 0), peakHours), "valley");
	assert.equal(bandForTime(Date.UTC(2026, 8, 13, 1, 0), peakHours), "valley");
	assert.equal(bandForTime(Date.UTC(2026, 8, 20, 1, 0), peakHours), "valley");
	assert.equal(bandForTime(Date.UTC(2026, 9, 10, 1, 0), peakHours), "valley");
	assert.equal(bandForTime(Date.UTC(2026, 8, 14, 1, 0), []), "valley");
});

test("bundled 2026 statutory holidays are off-peak for historical pricing", () => {
	const peakHours = [9, 10, 11, 14, 15, 16, 17];
	const sep25AtPeak = Date.UTC(2026, 8, 25, 1, 0);
	const oct1AtPeak = Date.UTC(2026, 9, 1, 1, 0);
	assert.equal(bandForTime(sep25AtPeak, peakHours), "valley");
	assert.equal(bandForTime(oct1AtPeak, peakHours), "valley");
	for (const { endDate } of holidaySpansForClient().filter(({ startDate }) => startDate.startsWith("2026-"))) {
		assert.equal(bandForTime(Date.parse(`${endDate}T01:00:00Z`), peakHours), "valley", `${endDate} remains a holiday`);
	}
	assert.equal(bandForTime(Date.UTC(2026, 8, 28, 1, 0), peakHours), "peak");
	assert.equal(bandForTime(Date.UTC(2026, 9, 8, 1, 0), peakHours), "peak");

	const usage = { uncachedInputTokens: 1_000_000 };
	const historicalBand = bandForTime(sep25AtPeak, peakHours);
	assert.deepEqual(costOf(usage, "deepseek-flash", historicalBand, ["CNY"], PRICES, sep25AtPeak), { CNY: 1 });
});

test("Beijing holiday lookup uses UTC epoch boundaries and falls back outside bundled years", () => {
	const peakHours = [9, 10, 11, 14, 15, 16, 17];
	assert.equal(bandForTime(Date.UTC(2026, 8, 24, 1, 0), peakHours), "peak");
	assert.equal(isStatutoryPublicHoliday(Date.UTC(2026, 8, 24, 15, 59, 59)), false);
	assert.equal(isStatutoryPublicHoliday(Date.UTC(2026, 8, 24, 16, 0, 0)), true);
	assert.equal(isStatutoryPublicHoliday(Date.parse("2028-01-03T09:00:00+08:00")), false);
	assert.equal(bandForTime(Date.parse("2028-01-03T09:00:00+08:00"), peakHours), "peak");
	assert.equal(isStatutoryPublicHoliday(Date.parse("2028-01-01T09:00:00+08:00")), false);
	assert.equal(bandForTime(Date.parse("2028-01-01T09:00:00+08:00"), peakHours), "valley");
});

test("every 2027 holiday date is off-peak with exact Beijing midnight boundaries", () => {
	const peakHours = [9, 10, 11, 14, 15, 16, 17];
	const dayMs = 24 * 60 * 60 * 1000;
	for (const { startDate, endDate } of HOLIDAYS_2027) {
		const start = Date.parse(`${startDate}T00:00:00+08:00`);
		const end = Date.parse(`${endDate}T23:59:59.999+08:00`);
		assert.equal(isStatutoryPublicHoliday(start - 1), false, `${startDate} before Beijing midnight`);
		assert.equal(isStatutoryPublicHoliday(start), true, `${startDate} at Beijing midnight`);
		assert.equal(isStatutoryPublicHoliday(end), true, `${endDate} final millisecond`);
		assert.equal(isStatutoryPublicHoliday(end + 1), false, `${endDate} after Beijing midnight`);
		for (let date = start; date <= end; date += dayMs) {
			assert.equal(isStatutoryPublicHoliday(date), true);
			assert.equal(bandForTime(date + 9 * 60 * 60 * 1000, peakHours), "valley");
		}
	}
	for (const date of ["2027-01-04", "2027-02-15", "2027-04-06", "2027-05-06", "2027-06-10", "2027-09-16", "2027-10-08"]) {
		assert.equal(bandForTime(Date.parse(`${date}T09:00:00+08:00`), peakHours), "peak", `${date} resumes weekday pricing`);
	}
});

test("all five 2027 makeup weekends remain off-peak without becoming holidays", () => {
	for (const date of ["2027-01-31", "2027-02-14", "2027-05-08", "2027-09-26", "2027-10-09"]) {
		const time = Date.parse(`${date}T09:00:00+08:00`);
		assert.equal(isStatutoryPublicHoliday(time), false, `${date} is not a holiday span`);
		assert.equal(bandForTime(time, [9]), "valley", `${date} retains weekend pricing`);
	}
});

test("browser calendar payload contains the complete 2026 and 2027 official spans", () => {
	assert.deepEqual(holidaySpansForClient(), [
		{ startDate: "2026-01-01", endDate: "2026-01-03", name: "元旦", nameEn: "New Year's Day" },
		{ startDate: "2026-02-15", endDate: "2026-02-23", name: "春节", nameEn: "Spring Festival" },
		{ startDate: "2026-04-04", endDate: "2026-04-06", name: "清明节", nameEn: "Qingming Festival" },
		{ startDate: "2026-05-01", endDate: "2026-05-05", name: "劳动节", nameEn: "Labour Day" },
		{ startDate: "2026-06-19", endDate: "2026-06-21", name: "端午节", nameEn: "Dragon Boat Festival" },
		{ startDate: "2026-09-25", endDate: "2026-09-27", name: "中秋节", nameEn: "Mid-Autumn Festival" },
		{ startDate: "2026-10-01", endDate: "2026-10-07", name: "国庆节", nameEn: "National Day" },
		...HOLIDAYS_2027
	]);
	assert.equal(holidaySpansForClient().some(({ startDate, endDate }) => startDate <= "2026-09-20" && "2026-09-20" <= endDate), false);
	assert.equal(holidaySpansForClient().some(({ startDate, endDate }) => startDate <= "2026-10-10" && "2026-10-10" <= endDate), false);
});

test("costOf uses an explicit optional cache-write rate with the other buckets", () => {
	const usage = {
		uncachedInputTokens: 1_000_000,
		cacheReadTokens: 500_000,
		cacheWriteTokens: 500_000,
		outputTokens: 1_000_000
	};
	const custom = mergePricing({
		"deepseek-flash": {
			cny: { peak: { cacheWrite: 0.01 } },
			usd: { peak: { cacheWrite: 0.001 } }
		}
	});
	assert.deepEqual(costOf(usage, "deepseek-flash", "peak", ["CNY", "USD"], custom), {
		CNY: 10.025,
		USD: 1.5035
	});
});

test("unknown and incomplete models remain unpriced", () => {
	const usage = { uncachedInputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 };
	assert.equal(costOf(usage, "unknown", "peak", ["CNY"]), null);
	const incomplete = mergePricing({ partial: { cny: { peak: { cacheHit: 1 } } } });
	assert.equal(costOf(usage, "partial", "peak", ["CNY"]), null);
});

test("a complete custom model can be priced without falling back to built-ins", () => {
	const custom = mergePricing({
		custom: {
			cny: {
				peak: { cacheHit: 1, cacheMiss: 2, output: 3 },
				valley: { cacheHit: 0.5, cacheMiss: 1, output: 1.5 }
			},
			usd: {
				peak: { cacheHit: 0.1, cacheMiss: 0.2, output: 0.3 },
				valley: { cacheHit: 0.05, cacheMiss: 0.1, output: 0.15 }
			}
		}
	});
	assert.deepEqual(costOf({ uncachedInputTokens: 1_000_000 }, "custom", "valley", ["CNY", "USD"], custom), {
		CNY: 1,
		USD: 0.1
	});
});

test("a built-in model override deliberately applies across its whole history", () => {
	const overridden = mergePricing({
		"deepseek-v4-flash": {
			cny: {
				peak: { cacheHit: 1, cacheMiss: 2, output: 3 },
				valley: { cacheHit: 1, cacheMiss: 2, output: 3 }
			}
		}
	});
	assert.deepEqual(pricingAt("deepseek-v4-flash", Date.parse("2026-04-24T00:00:00Z"), overridden).cny.valley, { cacheHit: 1, cacheMiss: 2, output: 3 });
});

const BOTH = ["CNY", "USD"];
const ONE_MILLION = { cacheHit: "cacheReadTokens", cacheMiss: "uncachedInputTokens", output: "outputTokens" };

// What the ledger charges for a million tokens of one item, or null. The ledger
// prices with every enabled currency at once.
function ledgerRate(table, model, band, currencies, currency, item, time) {
	const cost = costOf({ [ONE_MILLION[item]]: 1_000_000 }, model, band, currencies, table, time);
	return cost === null ? null : cost[currency];
}

function assertLedgerRates(shown, table, model, time, currencies = BOTH) {
	assert.deepEqual(Object.keys(shown), currencies);
	for (const currency of currencies) {
		for (const band of ["peak", "valley"]) {
			for (const item of Object.keys(ONE_MILLION)) {
				const charged = ledgerRate(table, model, band, currencies, currency, item, time);
				const listed = shown[currency][band]?.[item] ?? null;
				const label = `${model} ${currency} ${band} ${item} at ${time}`;
				if (charged === null || listed === null) assert.equal(listed, charged, label);
				else assert.ok(Math.abs(listed - charged) <= charged * 1e-12, `${label}: shows ${listed}, ledger charges ${charged}`);
			}
		}
	}
}

test("the price history lists the rates that the ledger charges, at both ends of every period", () => {
	const table = mergePricing({});
	const history = priceHistory(table, BOTH);
	assert.deepEqual(history.currencies, BOTH);
	assert.deepEqual(history.models.map((model) => model.id), Object.keys(PRICE_HISTORY));
	for (const model of history.models) {
		assert.equal(model.custom, false);
		assert.deepEqual(model.periods.map((period) => [period.from, period.precision, period.reason]),
			PRICE_HISTORY[model.id].map((entry) => [entry.effectiveFrom, entry.effectivePrecision, entry.noticeId]));
		model.periods.forEach((period, index) => {
			const next = model.periods[index + 1]?.from;
			for (const time of [period.from, (next ?? Date.parse("2027-06-01T00:00:00+08:00")) - 1]) {
				assertLedgerRates(period.prices, table, model.id, time);
			}
			assert.match(period.links.zhCN, /^https:\/\/api-docs\.deepseek\.com\/zh-cn\//);
			assert.match(period.links.en, /^https:\/\/api-docs\.deepseek\.com\/(?!zh-cn)/);
		});
		assert.equal(costOf({ uncachedInputTokens: 1 }, model.id, "valley", ["CNY"], table, model.periods[0].from - 1), null,
			"no price is shown or charged before the first period");
	}
	const pro = history.models.find((model) => model.id === "deepseek-v4-pro");
	assert.equal(pro.periods[1].prices.USD.valley.cacheHit, 0.03625);
	assert.equal(pro.periods[2].prices.USD.peak.cacheHit, 0.003625);
	assert.deepEqual(pro.periods.map((period) => period.source), ["announcement", "pricing-page", "pricing-page", "announcement"]);
});

test("Flash IDs show equal prices while they share the official table", () => {
	const models = Object.fromEntries(priceHistory(mergePricing({}), BOTH).models.map((model) => [model.id, model]));
	const latest = models["deepseek-flash"].periods.at(-1);
	assert.deepEqual(models["deepseek-v4-flash"].periods.at(-1), latest);
	assert.deepEqual(models["deepseek-v4-flash-vision-exp"].periods.at(-1), latest);
});

test("a cancelled notice and a notice without a rate change are Pro notes and never price steps", () => {
	const history = priceHistory(mergePricing({}), BOTH);
	const notes = ["v4-pro-permanent-price", "v4-pro-routing-to-flash"];
	for (const model of history.models) {
		assert.deepEqual(model.notices.map((notice) => notice.id), model.id === "deepseek-v4-pro" ? notes : []);
		for (const period of model.periods) {
			assert.ok(!notes.includes(period.reason));
			assert.ok(period.from !== Date.parse("2026-09-14T12:00:00+08:00"));
			assert.ok(period.from !== Date.parse("2026-06-01T00:00:00+08:00"));
		}
	}
	for (const notice of PRICE_NOTICES.filter((candidate) => candidate.status !== "effective")) {
		for (const entries of Object.values(PRICE_HISTORY)) assert.ok(entries.every((entry) => entry.noticeId !== notice.id));
	}
});

test("only the enabled currencies appear in the price history", () => {
	const history = priceHistory(mergePricing({}), ["USD"]);
	assert.deepEqual(history.currencies, ["USD"]);
	for (const model of history.models) {
		for (const period of model.periods) assert.deepEqual(Object.keys(period.prices), ["USD"]);
	}
});

test("a price missing in one enabled currency is unknown in all of them, as in the ledger", () => {
	const rates = { cacheHit: 1, cacheMiss: 2, output: 3 };
	const table = mergePricing({
		"cny-only": { cny: { peak: rates, valley: rates } },
		"deepseek-v4-pro": { usd: { peak: { output: -1 } } }
	});
	const periodOf = (currencies, id) => priceHistory(table, currencies).models.find((model) => model.id === id).periods[0];
	const time = Date.parse("2026-12-03T12:00:00+08:00");
	for (const currencies of [BOTH, ["CNY"], ["USD"]]) {
		for (const id of ["cny-only", "deepseek-v4-pro"]) assertLedgerRates(periodOf(currencies, id).prices, table, id, time, currencies);
	}
	assert.equal(costOf({ outputTokens: 1 }, "cny-only", "peak", BOTH, table, time), null);
	assert.deepEqual(periodOf(BOTH, "cny-only").prices, { CNY: { peak: null, valley: null }, USD: { peak: null, valley: null } });
	assert.deepEqual(periodOf(["CNY"], "cny-only").prices, { CNY: { peak: rates, valley: rates } });
	assert.equal(periodOf(BOTH, "deepseek-v4-pro").prices.CNY.peak, null);
	assert.notEqual(periodOf(BOTH, "deepseek-v4-pro").prices.CNY.valley, null);
});

test("overridden and added models show what the ledger applies to their whole history", () => {
	const override = {
		"deepseek-v4-pro": { cny: { peak: { output: 99 } } },
		"zero-model": {
			cny: { peak: { cacheHit: 0, cacheMiss: 0.1, output: 0.0000001 }, valley: { cacheHit: 1, cacheMiss: 2 } },
			usd: { peak: { cacheHit: 0, cacheMiss: 1, output: 1 }, valley: { cacheHit: 1, cacheMiss: 1, output: 1 } }
		},
		"my-model": {
			cny: { peak: { cacheHit: 0, cacheMiss: 0.1, output: 0.0000001 }, valley: { cacheHit: 1, cacheMiss: 2 } },
			usd: { peak: { cacheHit: -1, cacheMiss: 1, output: 1 }, valley: { cacheHit: 1, cacheMiss: "1", output: 1 } },
			apiKey: "sk-not-a-price"
		},
		"write-model": {
			cny: { peak: { cacheHit: 1, cacheMiss: 1, output: 1, cacheWrite: Number.NaN }, valley: { cacheHit: 1, cacheMiss: 1, output: 1 } },
			usd: { peak: { cacheHit: 1, cacheMiss: 1, output: 1 }, valley: { cacheHit: 1, cacheMiss: 1, output: 1 } }
		}
	};
	const table = mergePricing(override);
	const history = priceHistory(table, BOTH);
	const models = Object.fromEntries(history.models.map((model) => [model.id, model]));
	for (const id of Object.keys(override)) {
		const model = models[id];
		assert.equal(model.custom, true, id);
		assert.deepEqual(model.notices, [], `${id}: no announcements for custom pricing`);
		assert.equal(model.periods.length, 1, `${id}: no official steps`);
		const [period] = model.periods;
		assert.deepEqual([period.from, period.reason, period.links], [null, null, null]);
		// Before launch, between official changes and afterwards alike.
		for (const time of ["2026-01-01", "2026-04-25", "2026-09-14", "2027-06-01"]) {
			assertLedgerRates(period.prices, table, id, Date.parse(`${time}T12:00:00+08:00`));
		}
	}
	assert.equal(models["deepseek-v4-pro"].periods[0].prices.CNY.peak.output, 99);
	assert.equal(models["zero-model"].periods[0].prices.CNY.peak.cacheHit, 0, "a configured zero stays zero");
	assert.equal(models["zero-model"].periods[0].prices.CNY.valley, null, "an incomplete band is unknown");
	assert.equal(models["zero-model"].periods[0].prices.USD.valley, null, "in every enabled currency");
	assert.deepEqual(models["my-model"].periods[0].prices, { CNY: { peak: null, valley: null }, USD: { peak: null, valley: null } });
	for (const currency of BOTH) {
		assert.equal(models["write-model"].periods[0].prices[currency].peak, null);
		assert.deepEqual(models["write-model"].periods[0].prices[currency].valley, { cacheHit: 1, cacheMiss: 1, output: 1 });
	}
	assert.doesNotMatch(JSON.stringify(history), /sk-not-a-price|apiKey/);
	assert.equal(models["deepseek-flash"].custom, false);
	assert.equal(models["deepseek-v4-flash"].periods.length, 4);
});
