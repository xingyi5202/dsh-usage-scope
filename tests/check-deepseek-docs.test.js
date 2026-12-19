import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import {
	SOURCE_URLS,
	compare,
	currentSnapshot,
	runCheck
} from "../scripts/check-deepseek-docs.mjs";

const fixtureRoot = new URL("./fixtures/deepseek-docs/", import.meta.url);
const repositoryRoot = fileURLToPath(new URL("../", import.meta.url));
const checkerPath = fileURLToPath(new URL("../scripts/check-deepseek-docs.mjs", import.meta.url));
const cliPreloadPath = fileURLToPath(new URL("./fixtures/deepseek-docs/cli-fetch-preload.mjs", import.meta.url));
const newsUrl = "https://api-docs.deepseek.com/news/news261017/";
const fixtureFiles = {
	[SOURCE_URLS.enRoot]: "en-home.html",
	[SOURCE_URLS.enPricing]: "en-pricing.html",
	[SOURCE_URLS.zhPricing]: "zh-pricing.html",
	[SOURCE_URLS.enSearchFetchMarkdown]: "en-pricing.md",
	[SOURCE_URLS.zhSearchFetchMarkdown]: "zh-pricing.md",
	[SOURCE_URLS.enUpdates]: "en-updates.html",
	[newsUrl]: "en-news.html"
};
const FIXED_NOW = () => new Date("2026-10-17T12:00:00.000Z");

async function readFixtures() {
	return Object.fromEntries(await Promise.all(Object.entries(fixtureFiles).map(async ([url, name]) => [
		url,
		await readFile(new URL(name, fixtureRoot), "utf8")
	])));
}

function fetcherFor(sources) {
	return async (url) => {
		if (!(url in sources)) throw new Error("Missing local fixture for " + url);
		return sources[url];
	};
}

function replaceOnce(source, before, after) {
	assert.ok(source.includes(before), "Fixture marker was not found: " + before);
	return source.replace(before, after);
}

function wrapSourceRegion(source, startBefore, endBefore, opening, closing) {
	const start = source.indexOf(startBefore);
	const end = source.indexOf(endBefore, start + startBefore.length);
	assert.ok(start >= 0 && end > start, "Fixture region markers were not found");
	return source.slice(0, start) + opening + source.slice(start, end) + closing + source.slice(end);
}

function replaceOcrTable(markdown, locale, table) {
	const marker = markdown.indexOf('<a id="ocr-pricing"></a>');
	const rowStart = markdown.indexOf(locale === "en" ? "| Item" : "| \u9879\u76ee", marker);
	const tableEnd = markdown.indexOf("\n\n", rowStart);
	assert.ok(marker >= 0 && rowStart > marker && tableEnd > rowStart, "OCR table fixture was not found");
	return markdown.slice(0, rowStart) + table + markdown.slice(tableEnd);
}

function withCompetingOcrBoundary(markdown, locale, genuineHeading) {
	const title = locale === "en" ? "File Parsing & OCR Pricing" : "\u6587\u4ef6\u89e3\u6790\u4e0e OCR \u4ef7\u683c";
	const markerAndTitle = '<a id="ocr-pricing"></a>\n\n## ' + title + "\n\n";
	const feeTable = locale === "en"
		? "| Item | Unit | Price |\n| --- | --- | --- |\n| Enterprise Lookup | Per 1,000 successful requests | $1.25 |"
		: "| \u9879\u76ee | \u8ba1\u8d39\u5355\u4f4d | \u4ef7\u683c |\n| --- | --- | --- |\n| Enterprise Lookup | \u6bcf 1,000 \u6b21\u6210\u529f\u8bf7\u6c42 | 10\u5143 |";
	const replacement = "## " + title + "\n\n" + feeTable + '\n\n<a id="ocr-pricing"></a>\n\n' + genuineHeading + "\n\n";
	return replaceOnce(markdown, markerAndTitle, replacement);
}

async function assertCompareAndSnapshotFail(url, markdown, reason) {
	for (const snapshotOnly of [false, true]) {
		const changed = { ...BASE_SOURCES, [url]: markdown };
		const result = await runCheck({
			sourceFetcher: fetcherFor(changed), baseline: BASELINE, snapshotOnly, now: FIXED_NOW
		});
		assert.equal(result.exitCode, 1, reason + (snapshotOnly ? " (snapshot)" : " (compare)"));
	}
}

async function assertCompareAndSnapshotPass(url, markdown, reason) {
	for (const snapshotOnly of [false, true]) {
		const changed = { ...BASE_SOURCES, [url]: markdown };
		const result = await runCheck({
			sourceFetcher: fetcherFor(changed), baseline: BASELINE, snapshotOnly, now: FIXED_NOW
		});
		assert.equal(result.exitCode, 0, reason + (snapshotOnly ? " (snapshot)" : " (compare)"));
	}
}

const BASE_SOURCES = await readFixtures();
const BASELINE = await currentSnapshot(fetcherFor(BASE_SOURCES), FIXED_NOW);

test("checker returns exit 0 when normalized official facts match, regardless of checkedAt", async () => {
	const result = await runCheck({
		sourceFetcher: fetcherFor(BASE_SOURCES),
		baseline: { ...BASELINE, checkedAt: "2026-10-16T00:00:00.000Z" },
		now: FIXED_NOW
	});

	assert.equal(result.exitCode, 0);
	assert.match(result.report[1], /No semantic changes/);
});

test("checker returns exit 2 for a newly listed official News entry", async () => {
	const changed = { ...BASE_SOURCES };
	changed[newsUrl] = replaceOnce(
		changed[newsUrl],
		"</nav>",
		'<a class="menu__link" href="/news/news261018/">DeepSeek API Update 2026/10/18</a></nav>'
	);

	const result = await runCheck({
		sourceFetcher: fetcherFor(changed),
		baseline: BASELINE,
		now: FIXED_NOW
	});

	assert.equal(result.exitCode, 2);
	assert.ok(result.report.some((line) => line.includes("Added news /news/news261018")));
});

test("checker returns exit 2 for a new dated /updates entry", async () => {
	const changed = { ...BASE_SOURCES };
	changed[SOURCE_URLS.enUpdates] = replaceOnce(
		changed[SOURCE_URLS.enUpdates],
		"</main>",
		"<h2>Date: 2026-10-18</h2><h3>New model update</h3></main>"
	);

	const result = await runCheck({
		sourceFetcher: fetcherFor(changed),
		baseline: BASELINE,
		now: FIXED_NOW
	});

	assert.equal(result.exitCode, 2);
	assert.ok(result.report.some((line) => line.includes("Added update 2026-10-18  New model update")));
});

test("checker returns exit 2 when an official model token-price marker changes", async () => {
	const changed = { ...BASE_SOURCES };
	changed[SOURCE_URLS.enPricing] = replaceOnce(changed[SOURCE_URLS.enPricing], "$0.003", "$0.004");

	const result = await runCheck({
		sourceFetcher: fetcherFor(changed),
		baseline: BASELINE,
		now: FIXED_NOW
	});

	assert.equal(result.exitCode, 2);
	assert.ok(result.report.includes("[deepseek-docs] Changed model token pricing"));
});

test("model version and numeric token pricing changes are reported independently", () => {
	for (const [version, price] of [[true, false], [false, true], [true, true]]) {
		const current = structuredClone(BASELINE);
		const model = current.tokenPricing.models["deepseek-flash"];
		if (version) model.modelVersion = "DeepSeek-V4.1-Flash-test";
		if (price) model.usd.cacheHit.offPeak += 0.001;
		const result = compare(current, BASELINE);
		assert.equal(result.hasChanges, true);
		assert.equal(result.changedFacts.includes("model version"), version);
		assert.equal(result.changedFacts.includes("model token pricing"), price);
	}
});

test("checker returns exit 2 when a Search or Fetch request rate changes", async () => {
	const changed = { ...BASE_SOURCES };
	changed[SOURCE_URLS.enSearchFetchMarkdown] = replaceOnce(
		changed[SOURCE_URLS.enSearchFetchMarkdown],
		"$0.75",
		"$0.80"
	);

	const result = await runCheck({
		sourceFetcher: fetcherFor(changed),
		baseline: BASELINE,
		now: FIXED_NOW
	});

	assert.equal(result.exitCode, 2);
	assert.ok(result.report.includes("[deepseek-docs] Changed Search/Fetch pricing or server-side policy"));
});

test("checker returns exit 2 when the bilingual server-side policy effective time changes", async () => {
	const changed = { ...BASE_SOURCES };
	changed[SOURCE_URLS.enSearchFetchMarkdown] = replaceOnce(
		changed[SOURCE_URLS.enSearchFetchMarkdown],
		"November 18, 2026",
		"November 19, 2026"
	);
	changed[SOURCE_URLS.zhSearchFetchMarkdown] = replaceOnce(
		changed[SOURCE_URLS.zhSearchFetchMarkdown],
		"2026 年 11 月 18 日",
		"2026 年 11 月 19 日"
	);

	const result = await runCheck({
		sourceFetcher: fetcherFor(changed),
		baseline: BASELINE,
		now: FIXED_NOW
	});

	assert.equal(result.exitCode, 2);
	assert.equal(result.snapshot.searchFetchPricing.serverSideTools.policyEffectiveAt, "2026-11-19T12:00:00+08:00");
	assert.ok(result.report.includes("[deepseek-docs] Changed Search/Fetch pricing or server-side policy"));
});

test("HTML returned for the Markdown fee source fails closed without using the human page", async () => {
	const changed = { ...BASE_SOURCES, [SOURCE_URLS.zhSearchFetchMarkdown]: "<html><body><table></table></body></html>" };
	const result = await runCheck({
		sourceFetcher: fetcherFor(changed),
		baseline: BASELINE,
		now: FIXED_NOW
	});

	assert.equal(result.exitCode, 1);
	assert.match(result.error, /HTML response is not an approved Markdown pricing source/);
});

test("live Search/Fetch Markdown fetches require the published Markdown content type", async () => {
	const originalFetch = globalThis.fetch;
	try {
		globalThis.fetch = async (input) => new Response(BASE_SOURCES[String(input)], {
			status: 200,
			headers: { "content-type": "text/html; charset=utf-8" }
		});
		const result = await runCheck({ baseline: BASELINE, now: FIXED_NOW });
		assert.equal(result.exitCode, 1);
		assert.match(result.error, /expected text\/markdown, received text\/html/);
	} finally {
		globalThis.fetch = originalFetch;
	}
});

test("checker rejects a dated update marker moved outside the supported heading structure", async () => {
	const changed = { ...BASE_SOURCES };
	changed[SOURCE_URLS.enUpdates] = replaceOnce(
		changed[SOURCE_URLS.enUpdates],
		"<h2>Date: 2026-10-17</h2>",
		"<p>Date: 2026-10-17</p>"
	);

	const result = await runCheck({
		sourceFetcher: fetcherFor(changed),
		baseline: BASELINE,
		now: FIXED_NOW
	});

	assert.equal(result.exitCode, 1);
	assert.match(result.error, /dated update marker was outside the supported level-two heading structure/);
});

test("the published v2 baseline preserves the November 1 start and migrates to current v3 facts", async () => {
	const legacy = JSON.parse(await readFile(new URL("baseline-v2.json", fixtureRoot), "utf8"));
	const result = await runCheck({
		sourceFetcher: fetcherFor(BASE_SOURCES),
		baseline: legacy,
		now: FIXED_NOW
	});

	assert.equal(result.exitCode, 2);
	assert.equal(result.differences.migrationRequired, true);
	assert.equal(legacy.searchFetchPricing.apis.search.cny, 5);
	assert.equal(legacy.searchFetchPricing.apis.search.usd, 0.75);
	assert.equal(legacy.searchFetchPricing.dshServerSideToolsBillableFrom, "2026-11-01T00:00:00+08:00");
	assert.equal(result.snapshot.searchFetchPricing.serverSideTools.policyEffectiveAt, "2026-11-18T12:00:00+08:00");
	assert.ok(result.report.some((line) => line.includes("Baseline schema migration required")));
});

test("snapshot mode returns a candidate without comparing or writing a baseline", async () => {
	const result = await runCheck({
		sourceFetcher: fetcherFor(BASE_SOURCES),
		snapshotOnly: true,
		now: FIXED_NOW
	});

	assert.equal(result.exitCode, 0);
	assert.equal(result.snapshot.schemaVersion, 3);
	assert.equal(result.snapshot.searchFetchPricing.serverSideTools.policyDirection, "per-tool-charge-ends");
	assert.equal(result.snapshot.searchFetchPricing.serverSideTools.policyEffectiveAt, "2026-11-18T12:00:00+08:00");
	assert.equal("report" in result, false);
});

test("the tracked schema-v3 baseline matches captured Search/Fetch and token-price facts", async () => {
	const baselinePath = new URL("../docs/deepseek-docs-baseline.json", import.meta.url);
	const approved = JSON.parse(await readFile(baselinePath, "utf8"));
	const candidate = await currentSnapshot(fetcherFor(BASE_SOURCES), FIXED_NOW);
	assert.deepEqual(candidate.searchFetchPricing, approved.searchFetchPricing);
	assert.equal(candidate.tokenPricing.models["deepseek-flash"].modelVersion, "DeepSeek-V4.1-Flash-1017");
	assert.equal(approved.tokenPricing.models["deepseek-flash"].modelVersion, "DeepSeek-V4.1-Flash-1214");
	assert.equal(candidate.tokenPricing.models["deepseek-v4-pro"].modelVersion, "DeepSeek-V4-Pro-0813");
	assert.equal(approved.tokenPricing.models["deepseek-v4-pro"].modelVersion, "DeepSeek-V4-Pro-0813");
	for (const id of Object.keys(candidate.tokenPricing.models)) {
		assert.deepEqual(candidate.tokenPricing.models[id].cny, approved.tokenPricing.models[id].cny);
		assert.deepEqual(candidate.tokenPricing.models[id].usd, approved.tokenPricing.models[id].usd);
	}
	assert.ok(compare(candidate, approved).changedFacts.includes("model version"));
	assert.ok(!compare(candidate, approved).changedFacts.includes("model token pricing"));
});

test("fixture assertions independently pin identifiers, representative prices, request rates, and billing time", async () => {
	const snapshot = await currentSnapshot(fetcherFor(BASE_SOURCES), FIXED_NOW);
	assert.deepEqual(Object.keys(snapshot.tokenPricing.models), ["deepseek-flash", "deepseek-v4-pro"]);
	assert.equal(snapshot.tokenPricing.models["deepseek-flash"].modelVersion, "DeepSeek-V4.1-Flash-1017");
	assert.equal(snapshot.tokenPricing.models["deepseek-v4-pro"].modelVersion, "DeepSeek-V4-Pro-0813");
	assert.equal(snapshot.tokenPricing.models["deepseek-flash"].usd.cacheHit.offPeak, 0.003);
	assert.equal(snapshot.tokenPricing.models["deepseek-flash"].cny.output.peak, 8);
	assert.equal(snapshot.tokenPricing.models["deepseek-v4-pro"].usd.cacheMiss.peak, 1.32);
	assert.equal(snapshot.tokenPricing.models["deepseek-v4-pro"].cny.output.offPeak, 13.5);
	assert.equal(snapshot.searchFetchPricing.unit, "per 1,000 successful requests");
	assert.deepEqual(Object.keys(snapshot.searchFetchPricing.apis), ["search", "fetch"]);
	assert.deepEqual(snapshot.searchFetchPricing.apis, {
		search: { cny: 5, usd: 0.75 },
		fetch: { cny: 5, usd: 0.75 }
	});
	assert.deepEqual(snapshot.searchFetchPricing.serverSideTools, {
		policyDirection: "per-tool-charge-ends",
		policyEffectiveAt: "2026-11-18T12:00:00+08:00"
	});
	assert.deepEqual(snapshot.sources.searchFetchPricing, {
		enPricingMarkdown: SOURCE_URLS.enSearchFetchMarkdown,
		zhPricingMarkdown: SOURCE_URLS.zhSearchFetchMarkdown
	});
	assert.equal(snapshot.sources.tokenPricing.en, SOURCE_URLS.enPricing);
});

test("a complete recognized model token-pricing table remains accepted", async () => {
	const result = await runCheck({ sourceFetcher: fetcherFor(BASE_SOURCES), baseline: BASELINE, now: FIXED_NOW });

	assert.equal(result.exitCode, 0);
	assert.match(result.report[1], /No semantic changes/);
});

test("an unknown priced row after the final token metric fails closed", async () => {
	const changed = { ...BASE_SOURCES };
	changed[SOURCE_URLS.enPricing] = replaceOnce(
		changed[SOURCE_URLS.enPricing],
		"<tr><th>PEAK</th><td>$1.2</td><td>$3.96</td></tr>",
		"<tr><th>PEAK</th><td>$1.2</td><td>$3.96</td></tr><tr><th>Surcharge</th><td>$1</td><td>$2</td></tr>"
	);

	const result = await runCheck({ sourceFetcher: fetcherFor(changed), baseline: BASELINE, now: FIXED_NOW });

	assert.equal(result.exitCode, 1);
	assert.match(result.error, /unrecognized or ambiguous priced token-price row/);
});

test("an unknown priced row in the middle of token metrics fails closed", async () => {
	const changed = { ...BASE_SOURCES };
	changed[SOURCE_URLS.enPricing] = replaceOnce(
		changed[SOURCE_URLS.enPricing],
		"<tr><th>PRICING (2)</th><th>1M INPUT TOKENS (CACHE HIT)</th><th>OFF-PEAK</th><td>$0.003</td><td>$0.022</td></tr>",
		"<tr><th>PRICING (2)</th><th>1M INPUT TOKENS (CACHE HIT)</th><th>OFF-PEAK</th><td>$0.003</td><td>$0.022</td></tr><tr><th>Surcharge</th><td>$1</td><td>$2</td></tr>"
	);

	const result = await runCheck({ sourceFetcher: fetcherFor(changed), baseline: BASELINE, now: FIXED_NOW });

	assert.equal(result.exitCode, 1);
	assert.match(result.error, /unrecognized or ambiguous priced token-price row/);
});

test("an ordinary nonpriced footer in the model table remains ignored", async () => {
	const changed = { ...BASE_SOURCES };
	changed[SOURCE_URLS.enPricing] = replaceOnce(
		changed[SOURCE_URLS.enPricing],
		"<tr><th>PEAK</th><td>$1.2</td><td>$3.96</td></tr>",
		"<tr><th>PEAK</th><td>$1.2</td><td>$3.96</td></tr><tr><th>Concurrency Limit (3)</th><td>2500</td><td>500</td></tr>"
	);

	const result = await runCheck({ sourceFetcher: fetcherFor(changed), baseline: BASELINE, now: FIXED_NOW });

	assert.equal(result.exitCode, 0);
	assert.match(result.report[1], /No semantic changes/);
});

test("an additional Browse charge is reported as a semantic upstream change", async () => {
	const changed = { ...BASE_SOURCES };
	changed[SOURCE_URLS.enSearchFetchMarkdown] = replaceOnce(
		changed[SOURCE_URLS.enSearchFetchMarkdown],
		"| Fetch API",
		"| Browse API | Per 1,000 successful requests | $1.25 |\n| Fetch API"
	);

	const result = await runCheck({ sourceFetcher: fetcherFor(changed), baseline: BASELINE, now: FIXED_NOW });

	assert.equal(result.exitCode, 2);
	assert.deepEqual(result.snapshot.searchFetchPricing.unrecognizedCategories.en, [{
		category: "Browse API",
		unit: "per 1,000 successful requests",
		currency: "USD",
		rate: 1.25
	}]);
	assert.ok(result.report.some((line) => line.includes("unrecognized request-charge categories: Browse API")));
	const repeated = await runCheck({ sourceFetcher: fetcherFor(changed), baseline: result.snapshot, now: FIXED_NOW });
	assert.equal(repeated.exitCode, 2, "an unrecognized category remains a review item even if copied into a local baseline");
});

test("an additional charge with an unparseable unit fails closed", async () => {
	const changed = { ...BASE_SOURCES };
	changed[SOURCE_URLS.enSearchFetchMarkdown] = replaceOnce(
		changed[SOURCE_URLS.enSearchFetchMarkdown],
		"| Fetch API",
		"| Browse API | Per request | $1.25 |\n| Fetch API"
	);

	const result = await runCheck({ sourceFetcher: fetcherFor(changed), baseline: BASELINE, now: FIXED_NOW });

	assert.equal(result.exitCode, 1);
	assert.match(result.error, /unrecognized successful-request unit for Browse API/);
});

test("CACHE WRITE rows cannot overwrite or masquerade as OUTPUT prices", async () => {
	const changed = { ...BASE_SOURCES };
	changed[SOURCE_URLS.enPricing] = replaceOnce(
		changed[SOURCE_URLS.enPricing],
		"<tr><th>PEAK</th><td>$1.2</td><td>$3.96</td></tr>",
		"<tr><th>PEAK</th><td>$1.2</td><td>$3.96</td></tr><tr><th>1M CACHE WRITE TOKENS</th><th>OFF-PEAK</th><td>$77</td><td>$88</td></tr><tr><th>PEAK</th><td>$99</td><td>$100</td></tr>"
	);

	const result = await runCheck({ sourceFetcher: fetcherFor(changed), baseline: BASELINE, now: FIXED_NOW });

	assert.equal(result.exitCode, 1);
	assert.match(result.error, /unrecognized token-price metric label/);
});

test("duplicate metric/band rows fail even when the duplicated values match", async () => {
	const changed = { ...BASE_SOURCES };
	const row = "<tr><th>PRICING (2)</th><th>1M INPUT TOKENS (CACHE HIT)</th><th>OFF-PEAK</th><td>$0.003</td><td>$0.022</td></tr>";
	changed[SOURCE_URLS.enPricing] = replaceOnce(changed[SOURCE_URLS.enPricing], row, row + row);

	const result = await runCheck({ sourceFetcher: fetcherFor(changed), baseline: BASELINE, now: FIXED_NOW });

	assert.equal(result.exitCode, 1);
	assert.match(result.error, /duplicate token-price metric\/band row cacheHit:offPeak/);
});

test("duplicate metric/band rows fail when the duplicated values conflict", async () => {
	const changed = { ...BASE_SOURCES };
	const row = "<tr><th>PRICING (2)</th><th>1M INPUT TOKENS (CACHE HIT)</th><th>OFF-PEAK</th><td>$0.003</td><td>$0.022</td></tr>";
	const conflicting = "<tr><th>PRICING (2)</th><th>1M INPUT TOKENS (CACHE HIT)</th><th>OFF-PEAK</th><td>$0.004</td><td>$0.022</td></tr>";
	changed[SOURCE_URLS.enPricing] = replaceOnce(changed[SOURCE_URLS.enPricing], row, row + conflicting);

	const result = await runCheck({ sourceFetcher: fetcherFor(changed), baseline: BASELINE, now: FIXED_NOW });

	assert.equal(result.exitCode, 1);
	assert.match(result.error, /duplicate token-price metric\/band row cacheHit:offPeak/);
});

test("incomplete token-price tuples fail closed", async () => {
	const changed = { ...BASE_SOURCES };
	changed[SOURCE_URLS.enPricing] = replaceOnce(
		changed[SOURCE_URLS.enPricing],
		"<td>$0.003</td><td>$0.022</td>",
		"<td>$0.003</td>"
	);

	const result = await runCheck({ sourceFetcher: fetcherFor(changed), baseline: BASELINE, now: FIXED_NOW });

	assert.equal(result.exitCode, 1);
	assert.match(result.error, /expected 2 model prices for cacheHit offPeak/);
});

test("ambiguous duplicate model tables fail closed", async () => {
	const changed = { ...BASE_SOURCES };
	const modelTable = /<table>[\s\S]*?<\/table>/.exec(changed[SOURCE_URLS.enPricing])?.[0];
	assert.ok(modelTable);
	changed[SOURCE_URLS.enPricing] = replaceOnce(changed[SOURCE_URLS.enPricing], "</main>", modelTable + "</main>");

	const result = await runCheck({ sourceFetcher: fetcherFor(changed), baseline: BASELINE, now: FIXED_NOW });

	assert.equal(result.exitCode, 1);
	assert.match(result.error, /expected exactly one model token-pricing table/);
});

test("invalid English policy dates and times fail instead of normalizing", async () => {
	for (const [before, after, message] of [
		["November 18, 2026", "February 31, 2026", /pricing-policy date is invalid/],
		["November 18, 2026", "February 29, 2026", /pricing-policy date is invalid/],
		["Starting 12:00", "Starting 24:00", /pricing-policy time is invalid/]
	]) {
		const changed = { ...BASE_SOURCES };
		changed[SOURCE_URLS.enSearchFetchMarkdown] = replaceOnce(
			changed[SOURCE_URLS.enSearchFetchMarkdown], before, after
		);
		const result = await runCheck({ sourceFetcher: fetcherFor(changed), baseline: BASELINE, now: FIXED_NOW });
		assert.equal(result.exitCode, 1);
		assert.match(result.error, message);
	}
});

test("invalid Chinese policy dates fail instead of normalizing", async () => {
	const changed = { ...BASE_SOURCES };
	changed[SOURCE_URLS.zhSearchFetchMarkdown] = replaceOnce(
		changed[SOURCE_URLS.zhSearchFetchMarkdown], "2026 年 11 月 18 日", "2026 年 2 月 31 日"
	);
	const result = await runCheck({ sourceFetcher: fetcherFor(changed), baseline: BASELINE, now: FIXED_NOW });
	assert.equal(result.exitCode, 1);
	assert.match(result.error, /pricing-policy date is invalid/);
});

test("a locale that describes a different tool-fee policy fails bilingual agreement", async () => {
	const changed = { ...BASE_SOURCES };
	changed[SOURCE_URLS.zhSearchFetchMarkdown] = replaceOnce(
		changed[SOURCE_URLS.zhSearchFetchMarkdown], "其工具调用本身不再计费", "其工具调用本身计费"
	);
	const result = await runCheck({ sourceFetcher: fetcherFor(changed), baseline: BASELINE, now: FIXED_NOW });
	assert.equal(result.exitCode, 1);
	assert.match(result.error, /unrecognized content in Search\/Fetch pricing block/);
});

test("duplicate policies and unknown source qualifications fail closed", async () => {
	const en = BASE_SOURCES[SOURCE_URLS.enSearchFetchMarkdown];
	const policy = /^Starting 12:00.*$/m.exec(en)?.[0];
	const sectionDivider = "\n\n***\n\n<a id=\"ocr-pricing\"></a>";
	assert.ok(policy);
	const duplicate = { ...BASE_SOURCES };
	duplicate[SOURCE_URLS.enSearchFetchMarkdown] = replaceOnce(en, sectionDivider, "\n\n" + policy + sectionDivider);
	let result = await runCheck({ sourceFetcher: fetcherFor(duplicate), baseline: BASELINE, now: FIXED_NOW });
	assert.equal(result.exitCode, 1);
	assert.match(result.error, /duplicate server-side pricing policy/);

	for (const [url, marker, addition] of [
		[SOURCE_URLS.enSearchFetchMarkdown, "For the billing rules", "Enterprise accounts have a different fee schedule.\n\n"],
		[SOURCE_URLS.zhSearchFetchMarkdown, "计费规则见", "企业套餐适用不同规则。\n\n"]
	]) {
		const changed = { ...BASE_SOURCES };
		changed[url] = replaceOnce(changed[url], marker, addition + marker);
		result = await runCheck({ sourceFetcher: fetcherFor(changed), baseline: BASELINE, now: FIXED_NOW });
		assert.equal(result.exitCode, 1);
		assert.match(result.error, /unrecognized content in Search\/Fetch pricing block/);
	}
});

test("extra supported-unit request fees remain exit 2 even when copied into a candidate baseline", async () => {
	const changed = { ...BASE_SOURCES };
	changed[SOURCE_URLS.enSearchFetchMarkdown] = replaceOnce(
		changed[SOURCE_URLS.enSearchFetchMarkdown],
		"| Fetch API",
		"| Browse API | Per 1,000 successful requests | $1.25 |\n| Fetch API"
	);
	const result = await runCheck({ sourceFetcher: fetcherFor(changed), baseline: BASELINE, now: FIXED_NOW });
	assert.equal(result.exitCode, 2);
	assert.deepEqual(result.snapshot.searchFetchPricing.unrecognizedCategories.en, [{
		category: "Browse API", unit: "per 1,000 successful requests", currency: "USD", rate: 1.25
	}]);
	const repeated = await runCheck({ sourceFetcher: fetcherFor(changed), baseline: result.snapshot, now: FIXED_NOW });
	assert.equal(repeated.exitCode, 2);
});

test("a supported-unit Chinese Search/Fetch section fee is also an exit-2 change", async () => {
	const changed = { ...BASE_SOURCES };
	changed[SOURCE_URLS.zhSearchFetchMarkdown] = replaceOnce(
		changed[SOURCE_URLS.zhSearchFetchMarkdown],
		"| Fetch API",
		"| Browse API | 每 1,000 次成功请求 | 6元 |\n| Fetch API"
	);
	const result = await runCheck({ sourceFetcher: fetcherFor(changed), baseline: BASELINE, now: FIXED_NOW });
	assert.equal(result.exitCode, 2);
	assert.deepEqual(result.snapshot.searchFetchPricing.unrecognizedCategories.zhCN, [{
		category: "Browse API", unit: "per 1,000 successful requests", currency: "CNY", rate: 6
	}]);
});

test("unescaped extra source cells cannot disappear in either compare or snapshot mode", async () => {
	for (const [url, before, after] of [
		[SOURCE_URLS.enSearchFetchMarkdown, "| Search API (text) | Per 1,000 successful requests | $0.75 |", "| Search API (text) | Per 1,000 successful requests | $0.75 | Enterprise rate: $1.25 per 1,000 successful requests |"],
		[SOURCE_URLS.zhSearchFetchMarkdown, "| Search API（文字） | 每 1,000 次成功请求 | 5元 |", "| Search API（文字） | 每 1,000 次成功请求 | 5元 | 企业附加费 10元，每 1,000 次成功请求 |"]
	]) {
		const changed = { ...BASE_SOURCES };
		changed[url] = replaceOnce(changed[url], before, after);
		for (const snapshotOnly of [false, true]) {
			const result = await runCheck({
				sourceFetcher: fetcherFor(changed), baseline: BASELINE, snapshotOnly, now: FIXED_NOW
			});
			assert.equal(result.exitCode, 1);
			assert.match(result.error, /request-pricing source row did not have exactly three columns/);
		}
	}
});

test("GFM escaped pipes remain within their source cell", async () => {
	for (const [url, row] of [
		[SOURCE_URLS.enSearchFetchMarkdown, "| Browse API (optional\\|beta) | Per 1,000 successful requests | $1.25 |"],
		[SOURCE_URLS.zhSearchFetchMarkdown, "| Browse API（企业\\|测试） | 每 1,000 次成功请求 | 6元 |"]
	]) {
		const changed = { ...BASE_SOURCES };
		changed[url] = replaceOnce(changed[url], "| Fetch API", row + "\n| Fetch API");
		const result = await runCheck({ sourceFetcher: fetcherFor(changed), baseline: BASELINE, now: FIXED_NOW });
		assert.equal(result.exitCode, 2);
		assert.equal(result.snapshot.searchFetchPricing.unrecognizedCategories[url === SOURCE_URLS.enSearchFetchMarkdown ? "en" : "zhCN"][0].rate, url === SOURCE_URLS.enSearchFetchMarkdown ? 1.25 : 6);
	}
});

test("malformed units, prices, duplicate rows, and ambiguous section blocks fail closed", async () => {
	const cases = [
		[SOURCE_URLS.enSearchFetchMarkdown, "| Fetch API", "| Browse API | Per request | $1.25 |\n| Fetch API", /unrecognized successful-request unit/],
		[SOURCE_URLS.enSearchFetchMarkdown, "| Search API (text) | Per 1,000 successful requests | $0.75 |", "| Search API (text) | Per 1,000 successful requests | $0.75–$1.25 |", /malformed USD request price/],
		[SOURCE_URLS.zhSearchFetchMarkdown, "| Search API（文字） | 每 1,000 次成功请求 | 5元 |", "| Search API（文字） | 每 1,000 次成功请求 | 5–8元 |", /malformed CNY request price/],
		[SOURCE_URLS.enSearchFetchMarkdown, "| Fetch API", "| Search API (text) | Per 1,000 successful requests | $1.25 |\n| Fetch API", /duplicate request-charge category/],
		[SOURCE_URLS.zhSearchFetchMarkdown, "| Fetch API", "| Search API（文字） | 每 1,000 次成功请求 | 6元 |\n| Fetch API", /duplicate request-charge category/],
		[SOURCE_URLS.enSearchFetchMarkdown, "\n\n***\n\n<a id=\"ocr-pricing\"></a>", "\n\n> Example fee notice\n\n***\n\n<a id=\"ocr-pricing\"></a>", /unsupported blockquote block/],
		[SOURCE_URLS.zhSearchFetchMarkdown, "\n\n***\n\n<a id=\"ocr-pricing\"></a>", "\n\n```markdown\nSearch API | unit | price\n```\n\n***\n\n<a id=\"ocr-pricing\"></a>", /unsupported code block/]
	];
	for (const [url, before, after, message] of cases) {
		const changed = { ...BASE_SOURCES };
		changed[url] = replaceOnce(changed[url], before, after);
		const result = await runCheck({ sourceFetcher: fetcherFor(changed), baseline: BASELINE, now: FIXED_NOW });
		assert.equal(result.exitCode, 1, url + " " + before);
		assert.match(result.error, message);
	}
});

test("Markdown source rejects duplicate pricing headings, OCR boundaries, and raw HTML blocks", async () => {
	for (const [url, before, after, message] of [
		[SOURCE_URLS.enSearchFetchMarkdown, "\n\n***\n\n<a id=\"ocr-pricing\"></a>", "\n## Search & Fetch API Pricing\n\n***\n\n<a id=\"ocr-pricing\"></a>", /duplicate or competing heading/],
		[SOURCE_URLS.zhSearchFetchMarkdown, "\n\n***\n\n<a id=\"ocr-pricing\"></a>", "\n## Search 与 Fetch API 价格\n\n***\n\n<a id=\"ocr-pricing\"></a>", /duplicate or competing heading/],
		[SOURCE_URLS.enSearchFetchMarkdown, "\n\n***\n\n<a id=\"ocr-pricing\"></a>", "\n## Enterprise surcharge\n\n***\n\n<a id=\"ocr-pricing\"></a>", /unsupported heading block/],
		[SOURCE_URLS.zhSearchFetchMarkdown, "\n\n***\n\n<a id=\"ocr-pricing\"></a>", "\n## 企业附加费\n\n***\n\n<a id=\"ocr-pricing\"></a>", /unsupported heading block/],
		[SOURCE_URLS.enSearchFetchMarkdown, "\n## Speech Pricing", "\n## File Parsing & OCR Pricing\n\n## Speech Pricing", /duplicate or competing heading/],
		[SOURCE_URLS.zhSearchFetchMarkdown, "\n## 语音价格", "\n## 文件解析与 OCR 价格\n\n## 语音价格", /duplicate or competing heading/],
		[SOURCE_URLS.enSearchFetchMarkdown, "For the billing rules", "<div>Unreviewed fee note</div>\n\nFor the billing rules", /unsupported html block/]
	]) {
		const changed = { ...BASE_SOURCES };
		changed[url] = replaceOnce(changed[url], before, after);
		const result = await runCheck({ sourceFetcher: fetcherFor(changed), baseline: BASELINE, now: FIXED_NOW });
		assert.equal(result.exitCode, 1);
		assert.match(result.error, message);
	}
});

test("the official anchors bind Search/Fetch to the independently identified OCR table", async () => {
	for (const [url, locale, marker, canonicalTitle] of [
		[SOURCE_URLS.enSearchFetchMarkdown, "en", '<a id="web-tools-pricing"></a>', "File Parsing & OCR Pricing"],
		[SOURCE_URLS.zhSearchFetchMarkdown, "zhCN", '<a id="web-tools-pricing"></a>', "\u6587\u4ef6\u89e3\u6790\u4e0e OCR \u4ef7\u683c"]
	]) {
		const original = BASE_SOURCES[url];
		const searchHeading = locale === "en" ? "## Search & Fetch API Pricing" : "## Search \u4e0e Fetch API \u4ef7\u683c";
		const endMarker = '<a id="ocr-pricing"></a>';
		const endHeading = "## " + canonicalTitle;
		await assertCompareAndSnapshotFail(url, replaceOnce(original, marker, ""), "missing web-tools anchor");
		await assertCompareAndSnapshotFail(
			url,
			replaceOnce(original, marker, marker + "\n\n" + marker),
			"duplicate web-tools anchor"
		);
		await assertCompareAndSnapshotFail(url, replaceOnce(original, endMarker, ""), "missing OCR anchor");
		await assertCompareAndSnapshotFail(
			url,
			replaceOnce(original, endMarker, endMarker + "\n\n" + endMarker),
			"duplicate OCR anchor"
		);
		await assertCompareAndSnapshotFail(
			url,
			replaceOnce(original, marker + "\n\n" + searchHeading, searchHeading + "\n\n" + marker),
			"misplaced web-tools anchor"
		);
		await assertCompareAndSnapshotFail(
			url,
			replaceOnce(original, endMarker + "\n\n" + endHeading, endHeading + "\n\n" + endMarker),
			"misplaced OCR anchor"
		);

		const genericFeeTable = locale === "en"
			? "| Item | Unit | Price |\n| --- | --- | --- |\n| Search API | Per 1,000 successful requests | $1.25 |"
			: "| \u9879\u76ee | \u8ba1\u8d39\u5355\u4f4d | \u4ef7\u683c |\n| --- | --- | --- |\n| Search API | \u6bcf 1,000 \u6b21\u6210\u529f\u8bf7\u6c42 | 10\u5143 |";
		const genericOcr = replaceOcrTable(original, locale, genericFeeTable);
		await assertCompareAndSnapshotFail(url, genericOcr, "generic request-fee table cannot stand in for OCR");
	}
});

test("a competing OCR heading and request-fee table cannot terminate the monitored section", async () => {
	for (const [url, locale, genuineH3, genuineCommentHeading] of [
		[SOURCE_URLS.enSearchFetchMarkdown, "en", "### File Parsing & OCR Pricing", "## File Parsing & O<!-- -->CR Pricing"],
		[SOURCE_URLS.zhSearchFetchMarkdown, "zhCN", "### \u6587\u4ef6\u89e3\u6790\u4e0e OCR \u4ef7\u683c", "## \u6587\u4ef6\u89e3\u6790\u4e0e O<!-- -->CR \u4ef7\u683c"]
	]) {
		const original = BASE_SOURCES[url];
		for (const genuineHeading of [genuineH3, genuineCommentHeading]) {
			const changed = withCompetingOcrBoundary(original, locale, genuineHeading);
			await assertCompareAndSnapshotFail(url, changed, "competing OCR boundary with an Enterprise fee table");
		}
	}
});

test("duplicate OCR headings after its witness table fail without binding the later product heading", async () => {
	for (const [url, locale, duplicateH3, duplicateComment] of [
		[SOURCE_URLS.enSearchFetchMarkdown, "en", "### File Parsing & OCR Pricing", "## File Parsing & O<!-- -->CR Pricing"],
		[SOURCE_URLS.zhSearchFetchMarkdown, "zhCN", "### \u6587\u4ef6\u89e3\u6790\u4e0e OCR \u4ef7\u683c", "## \u6587\u4ef6\u89e3\u6790\u4e0e O<!-- -->CR \u4ef7\u683c"]
	]) {
		for (const duplicate of [duplicateH3, duplicateComment]) {
			const changed = replaceOnce(BASE_SOURCES[url], '\n<a id="speech-pricing"></a>', '\n' + duplicate + '\n\n<a id="speech-pricing"></a>');
			await assertCompareAndSnapshotFail(url, changed, "competing OCR heading after the identified table");
		}
		const current = BASE_SOURCES[url];
		const ocrPrice = locale === "en" ? "$0.225" : "1.5\u5143";
		const revisedPrice = locale === "en" ? "$9.99" : "999\u5143";
		const speechTitle = locale === "en" ? "Speech Pricing" : "\u8bed\u97f3\u4ef7\u683c";
		const revisedSpeechTitle = locale === "en" ? "Speech Services" : "\u8bed\u97f3\u670d\u52a1";
		const deductionTitle = locale === "en" ? "## Deduction Rules" : "## \u6263\u8d39\u89c4\u5219";
		const changedPriceAndTitle = replaceOnce(
			replaceOnce(current, ocrPrice, revisedPrice),
			"## " + speechTitle,
			"## " + revisedSpeechTitle
		);
		const positive = replaceOnce(
			changedPriceAndTitle,
			deductionTitle,
			"[OCR pricing](#ocr-pricing)\n\n" + deductionTitle
		);
		const result = await runCheck({ sourceFetcher: fetcherFor({ ...BASE_SOURCES, [url]: positive }), baseline: BASELINE, now: FIXED_NOW });
		assert.equal(result.exitCode, 0, "unrelated OCR price, later product title, and anchor reference must remain independent");
	}
});

test("protected pricing headings stay unique across later product sections", async () => {
	for (const [url, duplicateSearchH3, duplicateSearchComment, duplicateOcrH3, duplicateOcrComment, deductionTitle] of [
		[
			SOURCE_URLS.enSearchFetchMarkdown,
			"### Search & Fetch API Pricing", "### Search & Fe<!-- -->tch API Pricing",
			"### File Parsing & OCR Pricing", "## File Parsing & O<!-- -->CR Pricing",
			"## Deduction Rules"
		],
		[
			SOURCE_URLS.zhSearchFetchMarkdown,
			"### Search 与 Fetch API 价格", "### Search 与 Fe<!-- -->tch API 价格",
			"### 文件解析与 OCR 价格", "## 文件解析与 O<!-- -->CR 价格",
			"## 扣费规则"
		]
	]) {
		const original = BASE_SOURCES[url];
		for (const duplicate of [duplicateSearchH3, duplicateSearchComment, duplicateOcrH3, duplicateOcrComment]) {
			const changed = replaceOnce(original, deductionTitle, duplicate + "\n\n" + deductionTitle);
			await assertCompareAndSnapshotFail(url, changed, "duplicate protected pricing heading after Speech");
		}
	}
});

test("rendered protected headings count combined Markdown markup and decoded character references", async () => {
	for (const [url, mixedHeading, entityHeading, deductionTitle, feeTable] of [
		[
			SOURCE_URLS.enSearchFetchMarkdown,
			"### File Parsing & O<!-- -->**CR** Pricing",
			"### File Parsing &amp; OCR Pricing",
			"## Deduction Rules",
			"| Item | Unit | Price |\n| --- | --- | --- |\n| Enterprise Lookup | Per 1,000 successful requests | $1.25 |"
		],
		[
			SOURCE_URLS.zhSearchFetchMarkdown,
			"### 文件解析与 O<!-- -->**CR** 价格",
			"### 文件解析与 &#79;CR 价格",
			"## 扣费规则",
			"| 项目 | 计费单位 | 价格 |\n| --- | --- | --- |\n| Enterprise Lookup | 每 1,000 次成功请求 | 10元 |"
		]
	]) {
		const original = BASE_SOURCES[url];
		for (const heading of [mixedHeading, entityHeading]) {
			const changed = replaceOnce(original, deductionTitle, heading + "\n\n" + feeTable + "\n\n" + deductionTitle);
			await assertCompareAndSnapshotFail(url, changed, "rendered duplicate OCR heading with Enterprise fee");
		}
	}
});

test("anchor metadata uses actual parsed IDs, ignores examples, and stays within the top-level source", async () => {
	for (const [url, deductionTitle] of [
		[SOURCE_URLS.enSearchFetchMarkdown, "## Deduction Rules"],
		[SOURCE_URLS.zhSearchFetchMarkdown, "## 扣费规则"]
	]) {
		const original = BASE_SOURCES[url];
		for (const duplicate of ['<a id="ocr-pricing"></a>', "<a id=ocr-pricing></a>"]) {
			await assertCompareAndSnapshotFail(
				url,
				replaceOnce(original, deductionTitle, duplicate + "\n\n" + deductionTitle),
				"actual quoted/unquoted duplicate OCR id"
			);
		}
		for (const unrelated of [
			'`<a id="ocr-pricing"></a>`',
			'<a data-id="ocr-pricing"></a>',
			"[OCR pricing](#ocr-pricing)",
			'<template><a id="ocr-pricing"></a></template>',
			"<h3>Guide links</h3>"
		]) {
			await assertCompareAndSnapshotPass(
				url,
				replaceOnce(original, deductionTitle, unrelated + "\n\n" + deductionTitle),
				"unrelated example, attribute, link, template or heading"
			);
		}
	}
});

test("protected pricing context must stay at the whole rendered document root", async () => {
	for (const [url, heading, intro, searchAnchor] of [
		[
			SOURCE_URLS.enSearchFetchMarkdown,
			"## Search & Fetch API Pricing",
			"The [Search and Fetch APIs]",
			'<a id="web-tools-pricing"></a>'
		],
		[
			SOURCE_URLS.zhSearchFetchMarkdown,
			"## Search 与 Fetch API 价格",
			"[Search 与 Fetch API]",
			'<a id="web-tools-pricing"></a>'
		]
	]) {
		const original = BASE_SOURCES[url];
		const speechAnchor = '<a id="speech-pricing"></a>';
		for (const [start, end, opening, closing, reason] of [
			[
				searchAnchor,
				heading,
				"<div hidden>\n\n",
				"\n\n</div>\n\n",
				"hidden wrapper around the standalone pricing marker"
			],
			[
				heading,
				intro,
				"<div hidden>\n\n",
				"\n\n</div>\n\n",
				"hidden wrapper around the pricing heading"
			],
			[
				searchAnchor,
				speechAnchor,
				"<div hidden>\n\n",
				"\n\n</div>\n\n",
				"hidden wrapper around the full Search/Fetch and OCR interval"
			],
			[
				searchAnchor,
				speechAnchor,
				"<div>\n\n",
				"\n\n</div>\n\n",
				"plain wrapper around the full Search/Fetch and OCR interval"
			]
		]) {
			await assertCompareAndSnapshotFail(
				url,
				wrapSourceRegion(original, start, end, opening, closing),
				reason
			);
		}
	}
});

test("protected titles use one supported rendered interpretation", async () => {
	for (const [url, originalTitle, supportedTitle, hiddenTitle] of [
		[
			SOURCE_URLS.enSearchFetchMarkdown,
			"## Search & Fetch API Pricing",
			"## **Search** &amp; Fetch<!-- harmless comment --> API Pricing",
			"## <span hidden>Search & Fetch API Pricing</span>"
		],
		[
			SOURCE_URLS.zhSearchFetchMarkdown,
			"## Search 与 Fetch API 价格",
			"## [Search](https://api-docs.deepseek.com/zh-cn/guides/search.md) 与 `Fetch` API 价格",
			"## <script>Search 与 Fetch API 价格</script>"
		]
	]) {
		const original = BASE_SOURCES[url];
		await assertCompareAndSnapshotPass(
			url,
			replaceOnce(original, originalTitle, supportedTitle),
			"ordinary native heading formatting and entities"
		);
		await assertCompareAndSnapshotFail(
			url,
			replaceOnce(original, originalTitle, hiddenTitle),
			"protected title reconstructed from hidden or raw script content"
		);
	}
});

test("protected GFM and HTML links share safe rendered semantics and preserve price drift", async () => {
	const locales = [
		{
			url: SOURCE_URLS.enSearchFetchMarkdown,
				currency: "usd",
				rateBefore: "| Search API (text) | Per 1,000 successful requests | $0.75 |",
				rateAfter: "| Search API (text) | Per 1,000 successful requests | $0.85 |",
				rateValue: 0.85,
			headings: [
				["## Search & Fetch API Pricing", "Search & Fetch API Pricing"],
				["## File Parsing & OCR Pricing", "File Parsing & OCR Pricing"]
			]
		},
		{
			url: SOURCE_URLS.zhSearchFetchMarkdown,
				currency: "cny",
				rateBefore: "| Search API（文字） | 每 1,000 次成功请求 | 5元 |",
				rateAfter: "| Search API（文字） | 每 1,000 次成功请求 | 6元 |",
			rateValue: 6,
			headings: [
				["## Search 与 Fetch API 价格", "Search 与 Fetch API 价格"],
				["## 文件解析与 OCR 价格", "文件解析与 OCR 价格"]
			]
		}
	];
	const forms = [
		["GFM", (title, href, linkTitle) => `[${title}](${href}${linkTitle ? ` "${linkTitle}"` : ""})`],
		["HTML", (title, href, linkTitle) => `<a href="${href}"${linkTitle ? ` title="${linkTitle}"` : ""}>${title}</a>`]
	];
	const hrefs = [
		["#speech-pricing", null],
		["../guides/search.md", "pricing guide"],
		["http://api-docs.deepseek.com/guides/search.md", null]
	];
	for (const locale of locales) {
		for (const [heading, visibleTitle] of locale.headings) {
			for (const [formName, renderLink] of forms) {
				for (const [href, linkTitle] of hrefs) {
					const linked = replaceOnce(
						BASE_SOURCES[locale.url], heading,
						"## " + renderLink(visibleTitle, href, linkTitle)
					);
					await assertCompareAndSnapshotPass(locale.url, linked, `${formName} ${href} protected heading link`);
				}

				const fragmentHeading = "## " + renderLink(visibleTitle, "#speech-pricing", null);
				const linked = replaceOnce(BASE_SOURCES[locale.url], heading, fragmentHeading);
				const drifted = replaceOnce(linked, locale.rateBefore, locale.rateAfter);
				const compared = await runCheck({
					sourceFetcher: fetcherFor({ ...BASE_SOURCES, [locale.url]: drifted }),
					baseline: BASELINE, now: FIXED_NOW
				});
				assert.equal(compared.exitCode, 2, `${formName} ${visibleTitle} rate drift`);
				const candidate = await runCheck({
					sourceFetcher: fetcherFor({ ...BASE_SOURCES, [locale.url]: drifted }),
					baseline: BASELINE, snapshotOnly: true, now: FIXED_NOW
				});
				assert.equal(candidate.exitCode, 0, `${formName} ${visibleTitle} snapshot`);
				assert.equal(candidate.snapshot.searchFetchPricing.apis.search[locale.currency], locale.rateValue);
			}
		}
	}
});

test("protected headings accept links after plain text in both source spellings", async () => {
	const locales = [
		{
			url: SOURCE_URLS.enSearchFetchMarkdown,
			currency: "usd",
			rateBefore: "| Search API (text) | Per 1,000 successful requests | $0.75 |",
			rateAfter: "| Search API (text) | Per 1,000 successful requests | $0.85 |",
			rateValue: 0.85,
			headings: [
				["## Search & Fetch API Pricing", "Search ", "& Fetch API Pricing"],
				["## File Parsing & OCR Pricing", "File Parsing ", "& OCR Pricing"]
			]
		},
		{
			url: SOURCE_URLS.zhSearchFetchMarkdown,
			currency: "cny",
			rateBefore: "| Search API（文字） | 每 1,000 次成功请求 | 5元 |",
			rateAfter: "| Search API（文字） | 每 1,000 次成功请求 | 6元 |",
			rateValue: 6,
			headings: [
				["## Search 与 Fetch API 价格", "Search ", "与 Fetch API 价格"],
				["## 文件解析与 OCR 价格", "文件解析", "与 OCR 价格"]
			]
		}
	];
	const forms = [
		["GFM", (prefix, linkedText) => `${prefix}[${linkedText}](#speech-pricing)`],
		["HTML", (prefix, linkedText) => `${prefix}<a href="#speech-pricing">${linkedText}</a>`]
	];
	for (const locale of locales) {
		for (const [heading, prefix, linkedText] of locale.headings) {
			for (const [formName, renderLink] of forms) {
				const source = replaceOnce(
					BASE_SOURCES[locale.url],
					heading,
					"## " + renderLink(prefix, linkedText)
				);
				const sources = { ...BASE_SOURCES, [locale.url]: source };
				const compared = await runCheck({
					sourceFetcher: fetcherFor(sources), baseline: BASELINE, now: FIXED_NOW
				});
				assert.equal(compared.exitCode, 0, `${formName} ${heading} comparison`);
				const candidate = await runCheck({
					sourceFetcher: fetcherFor(sources), baseline: BASELINE, snapshotOnly: true, now: FIXED_NOW
				});
				assert.equal(candidate.exitCode, 0, `${formName} ${heading} snapshot`);
				assert.deepEqual(candidate.snapshot.searchFetchPricing, BASELINE.searchFetchPricing);

				const drifted = replaceOnce(source, locale.rateBefore, locale.rateAfter);
				const changedSources = { ...BASE_SOURCES, [locale.url]: drifted };
				const drift = await runCheck({
					sourceFetcher: fetcherFor(changedSources), baseline: BASELINE, now: FIXED_NOW
				});
				assert.equal(drift.exitCode, 2, `${formName} ${heading} rate drift`);
				const driftCandidate = await runCheck({
					sourceFetcher: fetcherFor(changedSources),
					baseline: BASELINE,
					snapshotOnly: true,
					now: FIXED_NOW
				});
				assert.equal(driftCandidate.exitCode, 0);
				assert.equal(driftCandidate.snapshot.searchFetchPricing.apis.search[locale.currency], locale.rateValue);
			}
		}
	}
});

test("protected headings accept adjacent links and ignore anchor-like comment text", async () => {
	const locales = [
		{
			url: SOURCE_URLS.enSearchFetchMarkdown,
			headings: [
				["## Search & Fetch API Pricing", "Search", " & Fetch API Pricing"],
				["## File Parsing & OCR Pricing", "File Parsing", " & OCR Pricing"]
			]
		},
		{
			url: SOURCE_URLS.zhSearchFetchMarkdown,
			headings: [
				["## Search 与 Fetch API 价格", "Search", " 与 Fetch API 价格"],
				["## 文件解析与 OCR 价格", "文件解析", "与 OCR 价格"]
			]
		}
	];
	const forms = [
		["GFM", (first, second) => `[${first}](#first)[${second}](#second)`],
		["HTML", (first, second) => `<a href="#first">${first}</a><a href="#second">${second.replaceAll("&", "&amp;")}</a>`]
	];
	for (const locale of locales) {
		for (const [heading, first, second] of locale.headings) {
			for (const [formName, renderLinks] of forms) {
				const replacement = "## " + renderLinks(first, second)
					+ '<!-- inert source text: <a href="#comment"><a href="#nested"> -->';
				await assertCompareAndSnapshotPass(
					locale.url,
					replaceOnce(BASE_SOURCES[locale.url], heading, replacement),
					`${formName} adjacent links in ${heading}`
				);
			}
		}
	}
});

test("protected headings reject nested HTML links before parse5 repairs them", async () => {
	for (const [url, headings] of [
		[
			SOURCE_URLS.enSearchFetchMarkdown,
			[
				["## Search & Fetch API Pricing", '## Search <a href="#outer">& Fetch <a href="#inner">API Pricing</a></a>'],
				["## File Parsing & OCR Pricing", '## File Parsing <a href="#outer">& OCR <a href="#inner">Pricing</a></a>']
			]
		],
		[
			SOURCE_URLS.zhSearchFetchMarkdown,
			[
				["## Search 与 Fetch API 价格", '## Search <a href="#outer">与 Fetch <a href="#inner">API 价格</a></a>'],
				["## 文件解析与 OCR 价格", '## 文件解析<a href="#outer">与 OCR <a href="#inner">价格</a></a>']
			]
		]
	]) {
		for (const [heading, nestedHeading] of headings) {
			await assertCompareAndSnapshotFail(
				url,
				replaceOnce(BASE_SOURCES[url], heading, nestedHeading),
				"nested source anchors in a protected title"
			);
		}
	}
});

test("protected heading links reject active schemes and unsupported HTML attributes", async () => {
	for (const [url, headings] of [
		[
			SOURCE_URLS.enSearchFetchMarkdown,
			[
				["## Search & Fetch API Pricing", "Search & Fetch API Pricing"],
				["## File Parsing & OCR Pricing", "File Parsing & OCR Pricing"]
			]
		],
		[
			SOURCE_URLS.zhSearchFetchMarkdown,
			[
				["## Search 与 Fetch API 价格", "Search 与 Fetch API 价格"],
				["## 文件解析与 OCR 价格", "文件解析与 OCR 价格"]
			]
		]
	]) {
		for (const [heading, visibleTitle] of headings) {
			for (const invalid of [
				`[${visibleTitle}](javascript:alert(1))`,
				`<a href="javascript:alert(1)">${visibleTitle}</a>`,
				`<a href="#speech-pricing" onclick="alert(1)">${visibleTitle}</a>`,
				`<a href="#speech-pricing" style="display:none">${visibleTitle}</a>`,
				`<a href="#speech-pricing" hidden>${visibleTitle}</a>`,
				`<a href="#speech-pricing" data-extra="x">${visibleTitle}</a>`,
				`<a href="#speech-pricing" href="javascript:alert(1)">${visibleTitle}</a>`,
				`<a>${visibleTitle}</a>`
			]) {
				await assertCompareAndSnapshotFail(
					url,
					replaceOnce(BASE_SOURCES[url], heading, "## " + invalid),
					"unsafe or unsupported protected heading link"
				);
			}
		}
	}
});

test("the OCR witness must remain one coherent row without mixed charges or discarded source cells", async () => {
	for (const [url, locale] of [[SOURCE_URLS.enSearchFetchMarkdown, "en"], [SOURCE_URLS.zhSearchFetchMarkdown, "zhCN"]]) {
		const original = BASE_SOURCES[url];
		const ocrRowStart = original.indexOf(locale === "en" ? "| [File parsing]" : "| [\u6587\u4ef6\u89e3\u6790]");
		const ocrRowEnd = original.indexOf("\n", ocrRowStart);
		assert.ok(ocrRowStart >= 0 && ocrRowEnd > ocrRowStart);
		const ocrRow = original.slice(ocrRowStart, ocrRowEnd);
		const extraSourceCell = ocrRow.slice(0, ocrRow.lastIndexOf("|"))
			+ (locale === "en" ? " | Enterprise rate $1.25 |" : " | \u4f01\u4e1a\u8d39 10\u5143 |");
		await assertCompareAndSnapshotFail(
			url,
			replaceOnce(original, ocrRow, extraSourceCell),
			"surplus OCR source cell"
		);

		const extraRow = locale === "en"
			? "| Enterprise Search API | Per 1,000 successful requests | $1.25 |"
			: "| Enterprise Search API | \u6bcf 1,000 \u6b21\u6210\u529f\u8bf7\u6c42 | 10\u5143 |";
		const table = locale === "en"
			? "| Item | Unit | Price |\n| --- | --- | --- |\n| [File parsing](https://api-docs.deepseek.com/guides/document_parsing.md), [OCR API](https://api-docs.deepseek.com/guides/ocr.md) | Per 1,000 pages | $0.225 |\n" + extraRow
			: "| \u9879\u76ee | \u8ba1\u8d39\u5355\u4f4d | \u4ef7\u683c |\n| --- | --- | --- |\n| [\u6587\u4ef6\u89e3\u6790](https://api-docs.deepseek.com/zh-cn/guides/document_parsing.md)、[OCR API](https://api-docs.deepseek.com/zh-cn/guides/ocr.md) | \u6bcf 1,000 \u9875 | 1.5\u5143 |\n" + extraRow;
		await assertCompareAndSnapshotFail(url, replaceOcrTable(original, locale, table), "mixed OCR and request-fee rows");

		const mixedLabel = locale === "en"
			? ocrRow.replace("[File parsing]", "[File parsing; Enterprise Search $1.25]")
			: ocrRow.replace("[\u6587\u4ef6\u89e3\u6790]", "[\u6587\u4ef6\u89e3\u6790\uff1b\u4f01\u4e1a Search 10\u5143]");
		await assertCompareAndSnapshotFail(url, replaceOnce(original, ocrRow, mixedLabel), "non-rate fee text in OCR label cell");

		const mixedPrice = ocrRow.replace(locale === "en" ? "$0.225" : "1.5\u5143", locale === "en" ? "$0.225; Enterprise Search $1.25" : "1.5\u5143；企业 Search 10元");
		await assertCompareAndSnapshotFail(url, replaceOnce(original, ocrRow, mixedPrice), "non-rate fee text in OCR price cell");
	}
});

test("snapshot mode fails on unaccounted Markdown content", async () => {
	const changed = { ...BASE_SOURCES };
	changed[SOURCE_URLS.zhSearchFetchMarkdown] = replaceOnce(
		changed[SOURCE_URLS.zhSearchFetchMarkdown], "计费规则见", "未知的免收费限定。\n\n计费规则见"
	);
	const result = await runCheck({ sourceFetcher: fetcherFor(changed), snapshotOnly: true, now: FIXED_NOW });
	assert.equal(result.exitCode, 1);
	assert.match(result.error, /unrecognized content in Search\/Fetch pricing block/);
});

test("baseline comparison accepts JSON input only", async () => {
	const result = await runCheck({
		sourceFetcher: fetcherFor(BASE_SOURCES),
		baselinePath: new URL("en-pricing.html", fixtureRoot),
		now: FIXED_NOW
	});
	assert.equal(result.exitCode, 1);
	assert.match(result.error, /Unexpected token|not valid JSON/);
});

let cliInvocation = 0;
async function runCli(mode, args = []) {
	const originalArgv = process.argv;
	const originalExitCode = process.exitCode;
	const originalFetch = globalThis.fetch;
	const originalCase = process.env.DSH_DOCS_CLI_TEST_CASE;
	const originalLog = console.log;
	const originalError = console.error;
	const output = [];
	const errors = [];
	const invocation = ++cliInvocation;
	try {
		process.env.DSH_DOCS_CLI_TEST_CASE = mode;
		await import(pathToFileURL(cliPreloadPath).href + "?case=" + invocation);
		process.argv = [process.execPath, checkerPath, ...args];
		console.log = (...values) => output.push(values.join(" "));
		console.error = (...values) => errors.push(values.join(" "));
		process.exitCode = undefined;
		await import(pathToFileURL(checkerPath).href + "?cli=" + invocation);
		return { status: process.exitCode ?? 0, stdout: output.join("\n"), stderr: errors.join("\n") };
	} catch (error) {
		return { error, stdout: output.join("\n"), stderr: errors.join("\n") };
	} finally {
		process.argv = originalArgv;
		process.exitCode = originalExitCode;
		globalThis.fetch = originalFetch;
		if (originalCase === undefined) delete process.env.DSH_DOCS_CLI_TEST_CASE;
		else process.env.DSH_DOCS_CLI_TEST_CASE = originalCase;
		console.log = originalLog;
		console.error = originalError;
	}
}

test("in-process CLI entry assigns exit codes 0, 1, and 2 for matching, malformed, and changed offline sources", async () => {
	const testDirectory = await mkdtemp(join(repositoryRoot, ".work", "deepseek-docs-cli-"));
	const fixtureBaselinePath = join(testDirectory, "baseline.json");
	await writeFile(fixtureBaselinePath, JSON.stringify(BASELINE));
	try {
		for (const [mode, expected] of [["match", 0], ["malformed", 1], ["changed", 2]]) {
			const result = await runCli(mode, ["--baseline", fixtureBaselinePath]);
			assert.equal(result.error, undefined, result.error?.message);
			assert.equal(result.status, expected, result.stderr || result.stdout);
		}
	} finally {
		await rm(testDirectory, { recursive: true, force: true });
	}
});

test("in-process CLI snapshot prints a candidate and leaves the approved baseline byte-identical", async () => {
	const baselinePath = new URL("../docs/deepseek-docs-baseline.json", import.meta.url);
	const before = readFileSync(fileURLToPath(baselinePath));
	const result = await runCli("match", ["--snapshot"]);
	const after = readFileSync(fileURLToPath(baselinePath));

	assert.equal(result.error, undefined, result.error?.message);
	assert.equal(result.status, 0, result.stderr || "snapshot CLI failed");
	assert.equal(createHash("sha256").update(after).digest("hex"), createHash("sha256").update(before).digest("hex"));
	const candidate = JSON.parse(result.stdout);
	assert.equal(candidate.searchFetchPricing.serverSideTools.policyEffectiveAt, "2026-11-18T12:00:00+08:00");
});
