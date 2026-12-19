#!/usr/bin/env node

import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { marked } from "marked";
import { Tokenizer, parseFragment, serializeOuter } from "parse5";

export const ROOTS = {
	zhCN: "https://api-docs.deepseek.com/zh-cn/",
	en: "https://api-docs.deepseek.com/"
};

export const SOURCE_URLS = {
	enRoot: ROOTS.en,
	enUpdates: new URL("/updates/", ROOTS.en).href,
	enPricing: new URL("/quick_start/pricing/", ROOTS.en).href,
	zhPricing: new URL("/zh-cn/quick_start/pricing/", ROOTS.en).href,
	enSearchFetchMarkdown: new URL("/quick_start/pricing.md", ROOTS.en).href,
	zhSearchFetchMarkdown: new URL("/zh-cn/quick_start/pricing.md", ROOTS.en).href
};

const BASELINE_URL = new URL("../docs/deepseek-docs-baseline.json", import.meta.url);
const SCHEMA_VERSION = 3;
const MODEL_IDS = ["deepseek-flash", "deepseek-v4-pro"];
const MARKDOWN_PRICING_URLS = new Set([SOURCE_URLS.enSearchFetchMarkdown, SOURCE_URLS.zhSearchFetchMarkdown]);
const SOURCE_TEXT = {
	input: "\u8f93\u5165",
	cacheHit: "\u7f13\u5b58\u547d\u4e2d",
	cacheMiss: "\u7f13\u5b58\u672a\u547d\u4e2d",
	output: "\u8f93\u51fa",
	million: "\u767e\u4e07",
	offPeak: "\u7a7a\u95f2\u65f6\u6bb5",
	peak: "\u9ad8\u5cf0\u65f6\u6bb5",
	model: "\u6a21\u578b",
	version: "\u7248\u672c",
	cnyYuan: "\u5143"
};
const SEARCH_FETCH_MARKDOWN_TEXT = {
	enHeading: "Search & Fetch API Pricing",
	zhHeading: "Search \u4e0e Fetch API \u4ef7\u683c",
	enOcrHeading: "File Parsing & OCR Pricing",
	zhOcrHeading: "\u6587\u4ef6\u89e3\u6790\u4e0e OCR \u4ef7\u683c",
	enIntro: "The Search and Fetch APIs are billed per use.",
	zhIntro: "Search \u4e0e Fetch API \u6309\u6b21\u8ba1\u8d39\u3002",
	enGuide: "For the billing rules, see Search & Fetch.",
	zhGuide: "\u8ba1\u8d39\u89c4\u5219\u89c1 \u7f51\u9875\u641c\u7d22\u4e0e\u6293\u53d6\u3002",
	enHeader: ["Item", "Unit", "Price"],
	zhHeader: ["\u9879\u76ee", "\u8ba1\u8d39\u5355\u4f4d", "\u4ef7\u683c"]
};
const SEARCH_FETCH_MARKDOWN_LINKS = {
	enGuide: "https://api-docs.deepseek.com/guides/search.md",
	zhGuide: "https://api-docs.deepseek.com/zh-cn/guides/search.md",
	enDocumentParsing: "https://api-docs.deepseek.com/guides/document_parsing.md",
	zhDocumentParsing: "https://api-docs.deepseek.com/zh-cn/guides/document_parsing.md",
	enOcr: "https://api-docs.deepseek.com/guides/ocr.md",
	zhOcr: "https://api-docs.deepseek.com/zh-cn/guides/ocr.md",
	enWebTools: "https://api-docs.deepseek.com/guides/web_tools.md",
	zhWebTools: "https://api-docs.deepseek.com/zh-cn/guides/web_tools.md",
	enAnthropic: "https://api-docs.deepseek.com/guides/anthropic_api.md#server-tool-usage",
	zhAnthropic: "https://api-docs.deepseek.com/zh-cn/guides/anthropic_api.md#server-tool-usage",
	enResponses: "https://api-docs.deepseek.com/guides/responses_api.md#tools",
	zhResponses: "https://api-docs.deepseek.com/zh-cn/guides/responses_api.md#tools"
};

export async function fetchSource(url) {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), 20_000);
	try {
		const response = await fetch(url, {
			headers: { "user-agent": "dsh-usage-scope-upstream-check" },
			signal: controller.signal
		});
		if (!response.ok) throw new Error(url + ": " + response.status + " " + response.statusText);
		if (MARKDOWN_PRICING_URLS.has(url)) {
			const contentType = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
			if (contentType !== "text/markdown") {
				throw new Error(url + ": expected text/markdown, received " + (contentType || "no content type"));
			}
		}
		return await response.text();
	} finally {
		clearTimeout(timer);
	}
}

function decodeHtml(value) {
	return value
		.replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(Number.parseInt(hex, 16)))
		.replace(/&#([0-9]+);/g, (_, decimal) => String.fromCodePoint(Number.parseInt(decimal, 10)))
		.replace(/&nbsp;/gi, " ")
		.replace(/&amp;/gi, "&")
		.replace(/&lt;/gi, "<")
		.replace(/&gt;/gi, ">")
		.replace(/&quot;/gi, "\"")
		.replace(/&#39;/gi, "'");
}

function plainText(html) {
	return decodeHtml(html
		.replace(/<(script|style|svg)\b[^>]*>[\s\S]*?<\/\1>/gi, " ")
		.replace(/<[^>]+>/g, " "))
		.replace(/[\u200b\u200c\u200d\ufeff]/g, "")
		.replace(/\s+/g, " ")
		.trim();
}

function requiredMain(html, sourceName) {
	const main = /<main\b[^>]*>([\s\S]*?)<\/main>/i.exec(html)?.[1];
	if (!main) throw new Error(sourceName + ": required <main> content was not found");
	return main;
}

function sidebarFromSource(html, sourceName) {
	const entries = [];
	const seen = new Set();
	for (const match of html.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi)) {
		const attributes = match[1];
		const classes = /class=["']([^"']*)["']/i.exec(attributes)?.[1] ?? "";
		if (!classes.split(/\s+/).includes("menu__link")) continue;
		const href = /href=["']([^"']+)["']/i.exec(attributes)?.[1];
		const title = plainText(match[2]);
		if (!href || !title) continue;
		const key = href + "\u0000" + title;
		if (seen.has(key)) continue;
		seen.add(key);
		entries.push({ href, title });
	}
	if (!entries.length) throw new Error(sourceName + ": no sidebar entries matched the supported menu__link structure");
	return entries;
}

function newsFromSidebar(sidebar) {
	const newsLinks = sidebar.filter((item) => item.href.startsWith("/news/"));
	if (!newsLinks.length) throw new Error("News sidebar did not contain a News entry");
	const undated = newsLinks.find((item) => !/\d{4}\/\d{2}\/\d{2}/.test(item.title));
	if (undated) throw new Error("News sidebar entry did not contain a supported YYYY/MM/DD date: " + undated.href);
	return newsLinks.map((item) => ({ path: item.href.replace(/\/$/, ""), titleEn: item.title }));
}

function firstNewsPath(html) {
	const href = /href=["'](\/(?:zh-cn\/)?news\/[^"'#?]+)["']/i.exec(html)?.[1];
	if (!href) throw new Error("Could not find a News link in the English home page source");
	return href.replace(/^\/zh-cn/, "").replace(/\/$/, "");
}

function localizedNewsUrl(path, locale) {
	return new URL((locale === "zhCN" ? "/zh-cn" : "") + path + "/", ROOTS[locale]).href;
}

function headingsFromSource(html, sourceName) {
	const main = requiredMain(html, sourceName);
	return [...main.matchAll(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi)]
		.map((match) => ({ level: Number(match[1]), title: plainText(match[2]) }))
		.filter((item) => item.title);
}

function updatesFromSource(html) {
	const sourceUrl = SOURCE_URLS.enUpdates;
	const main = requiredMain(html, sourceUrl);
	const headings = headingsFromSource(html, sourceUrl);
	if (!headings.some((item) => item.level === 1 && item.title === "Change Log")) {
		throw new Error(sourceUrl + ": expected the Change Log heading");
	}
	const datedHeadings = headings
		.filter((item) => item.level === 2)
		.map((item) => /^Date:\s*(\d{4}-\d{2}-\d{2})$/.exec(item.title)?.[1])
		.filter(Boolean);
	const paragraphDate = [...main.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/gi)]
		.map((match) => plainText(match[1]))
		.find((title) => /^Date:\s*\d{4}-\d{2}-\d{2}(?:\s|$)/.test(title));
	if (!datedHeadings.length || paragraphDate) {
		throw new Error(sourceUrl + ": a dated update marker was outside the supported level-two heading structure");
	}

	const entries = [];
	let currentDate = null;
	let titleCountForDate = 0;
	for (const heading of headings) {
		const date = heading.level === 2 ? /^Date:\s*(\d{4}-\d{2}-\d{2})$/.exec(heading.title) : null;
		if (date) {
			if (currentDate && titleCountForDate === 0) {
				throw new Error(sourceUrl + ": dated section " + currentDate + " has no level-three entry heading");
			}
			currentDate = date[1];
			titleCountForDate = 0;
			continue;
		}
		if (/^Date:/i.test(heading.title)) {
			throw new Error(sourceUrl + ": unrecognized dated heading " + heading.title);
		}
		if (currentDate && heading.level === 3) {
			entries.push({ date: currentDate, title: heading.title });
			titleCountForDate++;
		}
	}
	if (!currentDate || titleCountForDate === 0 || !entries.length) {
		throw new Error(sourceUrl + ": no dated update entries matched the supported Date/level-three-heading structure");
	}
	return { sourceUrl, entries };
}

function tableRowsFromSource(html, sourceName) {
	const main = requiredMain(html, sourceName);
	const tables = [];
	for (const tableMatch of main.matchAll(/<table\b[^>]*>([\s\S]*?)<\/table>/gi)) {
		const rows = [];
		for (const rowMatch of tableMatch[1].matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)) {
			const cells = [...rowMatch[1].matchAll(/<(?:th|td)\b[^>]*>([\s\S]*?)<\/(?:th|td)>/gi)]
				.map((cell) => plainText(cell[1]));
			if (cells.length) rows.push(cells);
		}
		if (rows.length) tables.push(rows);
	}
	const rows = tables.flat();
	if (!rows.length) throw new Error(sourceName + ": no table rows matched the supported table structure");
	return { main, rows, tables };
}

function normalizeModelId(value) {
	return value.replace(/\s*\(\d+\)\s*$/, "").trim().toLowerCase();
}

function metricForLabel(label, locale) {
	const key = label.toLowerCase().replace(/\s+/g, "").replace(/[()\uff08\uff09]/g, "");
	if (locale === "en") {
		if (key === "1minputtokenscachehit") return "cacheHit";
		if (key === "1minputtokenscachemiss") return "cacheMiss";
		if (key === "1moutputtokens") return "output";
		return null;
	}
	if (key === SOURCE_TEXT.million + "tokens" + SOURCE_TEXT.input + SOURCE_TEXT.cacheHit) return "cacheHit";
	if (key === SOURCE_TEXT.million + "tokens" + SOURCE_TEXT.input + SOURCE_TEXT.cacheMiss) return "cacheMiss";
	if (key === SOURCE_TEXT.million + "tokens" + SOURCE_TEXT.output) return "output";
	return null;
}

function bandForCell(value, locale) {
	const key = value.toLowerCase().replace(/\s+/g, "");
	if (locale === "en") {
		if (key.includes("off-peak")) return "offPeak";
		if (key === "peak") return "peak";
		return null;
	}
	if (key.includes(SOURCE_TEXT.offPeak)) return "offPeak";
	if (key.includes(SOURCE_TEXT.peak)) return "peak";
	return null;
}

function moneyValue(value, currency, sourceName) {
	if (currency === "USD" && !value.includes("$")) {
		throw new Error(sourceName + ": expected a USD marker in " + JSON.stringify(value));
	}
	if (currency === "CNY" && !/(?:\u00a5|\uffe5|\u5143)/.test(value)) {
		throw new Error(sourceName + ": expected a CNY marker in " + JSON.stringify(value));
	}
	const number = Number(/-?\d+(?:\.\d+)?/.exec(value.replace(/,/g, ""))?.[0]);
	if (!Number.isFinite(number) || number < 0) {
		throw new Error(sourceName + ": could not parse a non-negative price from " + JSON.stringify(value));
	}
	return number;
}

function hasMonetaryPrice(value) {
	return /(?:[$\u20ac\u00a3\u00a5\uffe5]|\u5143|\b(?:USD|CNY|RMB)\b)/i.test(value) && /\d/.test(value);
}

function parseModelTokenPrices(html, locale, currency, sourceName) {
	const { tables } = tableRowsFromSource(html, sourceName);
	const modelLabel = locale === "en" ? "model" : SOURCE_TEXT.model;
	const versionLabel = locale === "en" ? "model version" : SOURCE_TEXT.model + SOURCE_TEXT.version;
	const normalizeLabel = (value) => value.toLowerCase().replace(/\s+/g, "").replace(/[()\uff08\uff09]/g, "");
	const modelHeader = modelLabel.replace(/\s+/g, "");
	const candidateTables = tables.filter((rows) => rows.some((row) => normalizeLabel(row[0] ?? "") === modelHeader));
	if (candidateTables.length !== 1) {
		throw new Error(sourceName + ": expected exactly one model token-pricing table");
	}
	const rows = candidateTables[0];
	const modelRows = rows.filter((row) => normalizeLabel(row[0] ?? "") === modelHeader);
	if (modelRows.length !== 1) throw new Error(sourceName + ": model header row was ambiguous");
	const modelRow = modelRows[0];

	const modelIds = modelRow.slice(1).map(normalizeModelId);
	const indices = Object.fromEntries(MODEL_IDS.map((modelId) => [modelId, modelIds.indexOf(modelId)]));
	for (const modelId of MODEL_IDS) {
		if (indices[modelId] < 0) throw new Error(sourceName + ": model column " + modelId + " was not found");
	}
	if (new Set(modelIds).size !== modelIds.length) throw new Error(sourceName + ": model columns were duplicated");

	const versionRows = rows.filter((row) => normalizeLabel(row[0] ?? "") === versionLabel.replace(/\s+/g, ""));
	if (versionRows.length !== 1) throw new Error(sourceName + ": model version row was missing or ambiguous");
	const versionRow = versionRows[0];
	const versions = Object.fromEntries(MODEL_IDS.map((modelId) => {
		const value = versionRow[indices[modelId] + 1];
		if (!value) throw new Error(sourceName + ": model version is missing for " + modelId);
		return [modelId, value];
	}));

	const values = Object.fromEntries(MODEL_IDS.map((modelId) => [
		modelId,
		{ cacheHit: {}, cacheMiss: {}, output: {} }
	]));
	let currentMetric = null;
	const seenMetricBands = new Set();
	const tokenMetricMarker = (label) => locale === "en"
		? /(?:input|output|token|cache|\b1m\b)/i.test(label)
		: [SOURCE_TEXT.input, SOURCE_TEXT.output, SOURCE_TEXT.cacheHit.slice(0, 2)].some((part) => label.includes(part))
			|| /tokens?|\u767e\u4e07/i.test(label);
	const pricingHeader = (label) => locale === "en"
		? /^pricing(?:\s*\(\d+\))?$/i.test(label.trim())
		: /^\u4ef7\u683c(?:\s*[\uff08(]\d+[\uff09)])?$/.test(label.trim());
	let pricingStarted = false;
	for (const row of rows) {
		if (row === modelRow || row === versionRow) continue;
		if (row.some(pricingHeader)) pricingStarted = true;
		const bandCells = row.map((cell, index) => ({ band: bandForCell(cell, locale), index }))
			.filter((item) => item.band !== null);
		const metricCells = row.map((cell, index) => ({ metric: metricForLabel(cell, locale), index, label: cell }))
			.filter((item) => item.metric !== null);
		const hasUnknownMetricLabel = pricingStarted
			&& row.some((cell) => tokenMetricMarker(cell) && !metricForLabel(cell, locale));
		if (hasUnknownMetricLabel) {
			throw new Error(sourceName + ": unrecognized token-price metric label " + JSON.stringify(row));
		}
		if (bandCells.length > 1) throw new Error(sourceName + ": ambiguous token-price period row " + JSON.stringify(row));
		if (!bandCells.length) {
			if (row.some(hasMonetaryPrice)) {
				throw new Error(sourceName + ": unrecognized or ambiguous priced token-price row " + JSON.stringify(row));
			}
			if (metricCells.length > 1) throw new Error(sourceName + ": ambiguous token-price metric row " + JSON.stringify(row));
			if (metricCells.length === 1) {
				if (!pricingStarted) throw new Error(sourceName + ": token-price metric appeared before the pricing section " + JSON.stringify(row));
				currentMetric = metricCells[0].metric;
				continue;
			}
			const labels = row.map((cell) => cell.trim()).filter(Boolean);
			if (!pricingStarted || !labels.length || (labels.length === 1 && pricingHeader(labels[0]))) continue;
			if (seenMetricBands.size === 6) {
				currentMetric = null;
				continue;
			}
			throw new Error(sourceName + ": unrecognized token-price table row " + JSON.stringify(row));
		}
		if (!pricingStarted) {
			throw new Error(sourceName + ": token-price period row appeared before the pricing section " + JSON.stringify(row));
		}
		const band = bandCells[0].band;
		const bandIndex = bandCells[0].index;
		const metricBeforeBand = metricCells.filter((item) => item.index < bandIndex);
		if (metricBeforeBand.length > 1) {
			throw new Error(sourceName + ": ambiguous token-price metric row " + JSON.stringify(row));
		}
		if (metricCells.some((item) => item.index > bandIndex)) {
			throw new Error(sourceName + ": token-price metric appears after its period " + JSON.stringify(row));
		}
		if (metricBeforeBand.length === 1) {
			currentMetric = metricBeforeBand[0].metric;
		} else {
			const labelsBeforeBand = row.slice(0, bandIndex).map((cell) => cell.trim()).filter(Boolean);
			if (bandIndex !== 0 || labelsBeforeBand.length !== 0 || !currentMetric) {
				throw new Error(sourceName + ": token-price row has no explicit metric or valid continuation " + JSON.stringify(row));
			}
		}
		const metricBand = currentMetric + ":" + band;
		if (seenMetricBands.has(metricBand)) {
			throw new Error(sourceName + ": duplicate token-price metric/band row " + metricBand);
		}
		seenMetricBands.add(metricBand);
		const prices = row.slice(bandIndex + 1);
		if (prices.length !== modelIds.length) {
			throw new Error(sourceName + ": expected " + modelIds.length + " model prices for " + currentMetric + " " + band);
		}
		for (const modelId of MODEL_IDS) {
			values[modelId][currentMetric][band] = moneyValue(prices[indices[modelId]], currency, sourceName);
		}
	}

	for (const modelId of MODEL_IDS) {
		for (const metric of ["cacheHit", "cacheMiss", "output"]) {
			for (const band of ["offPeak", "peak"]) {
				if (values[modelId][metric][band] === undefined) {
					throw new Error(sourceName + ": missing " + modelId + " " + metric + " " + band + " price");
				}
			}
		}
	}
	return Object.fromEntries(MODEL_IDS.map((modelId) => [
		modelId,
		{ modelVersion: versions[modelId], ...values[modelId] }
	]));
}

function normalizeMarkdownText(value) {
	return value.replace(/[\u200b\u200c\u200d\ufeff]/g, "").replace(/\s+/gu, " ").trim();
}

function markdownInline(tokens, sourceName, allowedLinks = new Set()) {
	const links = [];
	const read = (items) => {
		if (!Array.isArray(items)) throw new Error(sourceName + ": malformed inline Markdown tokens");
		return items.map((item) => {
			switch (item.type) {
				case "text":
				case "escape":
				case "codespan":
					return item.text ?? "";
				case "strong":
				case "em":
					return read(item.tokens);
				case "link": {
					if (!allowedLinks.has(item.href)) {
						throw new Error(sourceName + ": unsupported link in Search/Fetch pricing block");
					}
					const label = read(item.tokens);
					links.push({ href: item.href, label });
					return label;
				}
				default:
					throw new Error(sourceName + ": unsupported inline Markdown token " + item.type);
			}
		}).join("");
	};
	return { text: normalizeMarkdownText(read(tokens)), links };
}

function requestMoneyValue(value, currency, sourceName) {
	const text = normalizeMarkdownText(value);
	const groupedNumber = "(?:\\d{1,3}(?:,\\d{3})+|\\d+)(?:\\.\\d+)?";
	const pattern = currency === "USD"
		? new RegExp("^\\$\\s*(" + groupedNumber + ")$")
		: new RegExp("^(" + groupedNumber + ")\\s*" + SOURCE_TEXT.cnyYuan + "$");
	const match = pattern.exec(text);
	if (!match) throw new Error(sourceName + ": malformed " + currency + " request price " + JSON.stringify(text));
	const amount = Number(match[1].replace(/,/g, ""));
	if (!Number.isFinite(amount) || amount < 0) throw new Error(sourceName + ": request price was not a non-negative amount");
	return amount;
}

function requestCategoryKey(value, locale) {
	const normalized = normalizeMarkdownText(value).toLowerCase()
		.replace(/\uff08/g, "(").replace(/\uff09/g, ")");
	const search = locale === "en" ? /^search api(?:\s*\(text\))?$/i : /^search api(?:\s*\(\u6587\u5b57\))?$/i;
	if (search.test(normalized)) return "search";
	if (/^fetch api$/i.test(normalized)) return "fetch";
	return null;
}

function markdownPipeCellCount(line) {
	const pipes = [];
	for (let index = 0; index < line.length; index++) {
		if (line[index] !== "|") continue;
		let backslashes = 0;
		for (let previous = index - 1; previous >= 0 && line[previous] === "\\"; previous--) backslashes++;
		if (backslashes % 2 === 0) pipes.push(index);
	}
	if (!pipes.length) return 1;
	const first = line.search(/\S/);
	let last = line.length - 1;
	while (last >= 0 && /\s/.test(line[last])) last--;
	const leading = pipes[0] === first ? 1 : 0;
	const trailing = pipes.at(-1) === last ? 1 : 0;
	return pipes.length + 1 - leading - trailing;
}

function validateMarkdownTableSourceShape(token, sourceName, tableName) {
	const lines = token.raw.replace(/\r\n?/g, "\n").split("\n");
	if (lines.at(-1) === "") lines.pop();
	if (lines.length !== (token.rows?.length ?? 0) + 2) {
		throw new Error(sourceName + ": " + tableName + " source rows were ambiguous");
	}
	for (const row of [lines[0], lines[1], ...lines.slice(2)]) {
		if (markdownPipeCellCount(row) !== 3) {
			throw new Error(sourceName + ": " + tableName + " source row did not have exactly three columns");
		}
	}
}

function validateRequestTableSourceShape(token, sourceName) {
	validateMarkdownTableSourceShape(token, sourceName, "request-pricing");
}

function nextMarkdownContentIndex(tokens, startIndex) {
	for (let index = startIndex; index < tokens.length; index++) {
		if (tokens[index].type !== "space") return index;
	}
	return -1;
}

function walkParsedNodes(root, visit) {
	const seen = new WeakSet();
	const walk = (node) => {
		if (!node || typeof node !== "object" || seen.has(node)) return;
		seen.add(node);
		visit(node);
		for (const child of node.childNodes ?? []) walk(child);
	};
	walk(root);
}

function parsedTextContent(node) {
	if (node.nodeName === "#text") return node.value ?? "";
	if (node.nodeName === "#comment") return "";
	if (node.tagName === "br") return " ";
	return (node.childNodes ?? []).map(parsedTextContent).join("");
}

function isSupportedProtectedHeadingMarkup(node, publicDocumentUrl) {
	const allowed = {
		a: new Set(["href", "title"]),
		code: new Set(),
		em: new Set(),
		strong: new Set()
	};
	const visit = (current, insideLink = false) => {
		if (current.nodeName === "#text" || current.nodeName === "#comment") return true;
		if (!current.tagName || !Object.hasOwn(allowed, current.tagName)) return false;
		const attributes = allowed[current.tagName];
		if ((current.attrs ?? []).some((attribute) => !attributes.has(attribute.name))) return false;
		const isLink = current.tagName === "a";
		if (isLink) {
			const hrefs = (current.attrs ?? []).filter((attribute) => attribute.name === "href");
			const href = hrefs[0]?.value;
			if (insideLink || hrefs.length !== 1 || typeof href !== "string" || !href.trim()) return false;
			try {
				const resolved = new URL(href, publicDocumentUrl);
				if (resolved.protocol !== "http:" && resolved.protocol !== "https:") return false;
			} catch {
				return false;
			}
		}
		return (current.childNodes ?? []).every((child) => visit(child, insideLink || isLink));
	};
	return /^h[1-6]$/.test(node.tagName ?? "")
		&& (node.attrs ?? []).length === 0
		&& (node.childNodes ?? []).every((child) => visit(child, false));
}

function hasNestedAnchorStartTag(html) {
	let openAnchors = 0;
	let nestedAnchor = false;
	const ignoreToken = () => {};
	const tokenizer = new Tokenizer({}, {
		onComment: ignoreToken,
		onDoctype: ignoreToken,
		onStartTag(token) {
			if (token.tagName !== "a") return;
			if (openAnchors > 0) nestedAnchor = true;
			openAnchors++;
		},
		onEndTag(token) {
			if (token.tagName === "a" && openAnchors > 0) openAnchors--;
		},
		onEof: ignoreToken,
		onCharacter: ignoreToken,
		onNullCharacter: ignoreToken,
		onWhitespaceCharacter: ignoreToken
	});
	tokenizer.write(html, true);
	return nestedAnchor;
}

function parseRenderedTokens(tokens, sourceName, collectParseErrors = false, inspectBeforeTreeConstruction = null) {
	try {
		const html = marked.Parser.parse(tokens, { gfm: true });
		inspectBeforeTreeConstruction?.(html);
		if (!collectParseErrors) return parseFragment(html);
		const parseErrors = [];
		const fragment = parseFragment(html, { onParseError: (error) => parseErrors.push(error.code) });
		return { fragment, parseErrors: [...new Set(parseErrors)] };
	} catch (error) {
		throw new Error(sourceName + ": unable to parse Marked's rendered chapter metadata: " + error.message);
	}
}

function markdownHeadingTokens(tokens) {
	const headings = [];
	const visited = new WeakSet();
	const visit = (token, topIndex, topLevel) => {
		if (!token || typeof token !== "object" || visited.has(token)) return;
		visited.add(token);
		if (token.type === "heading") headings.push({ token, topIndex, topLevel });
		if (Array.isArray(token.tokens)) {
			for (const child of token.tokens) visit(child, topIndex, false);
		}
		if (Array.isArray(token.items)) {
			for (const item of token.items) visit(item, topIndex, false);
		}
	};
	for (let index = 0; index < tokens.length; index++) visit(tokens[index], index, true);
	return headings;
}

function renderedProtectedHeadings(tokens, renderedDocument, protectedTitles, sourceName) {
	const titleSet = new Set(protectedTitles);
	const documentMatches = new Map(protectedTitles.map((title) => [title, []]));
	walkParsedNodes(renderedDocument, (node) => {
		if (!/^h[1-6]$/.test(node.tagName ?? "")) return;
		const text = normalizeMarkdownText(parsedTextContent(node));
		if (titleSet.has(text)) {
			if (!isSupportedProtectedHeadingMarkup(node, sourceName)) {
				throw new Error(sourceName + ": protected heading uses unsupported hidden, interactive, or non-native markup");
			}
			documentMatches.get(text).push({ depth: Number(node.tagName.slice(1)), node });
		}
	});
	const sourceMatches = new Map(protectedTitles.map((title) => [title, []]));
	for (const entry of markdownHeadingTokens(tokens)) {
		let nestedAnchor = false;
		const parsed = parseRenderedTokens([entry.token], sourceName, true, (html) => {
			nestedAnchor = hasNestedAnchorStartTag(html);
		});
		walkParsedNodes(parsed.fragment, (node) => {
			if (!/^h[1-6]$/.test(node.tagName ?? "")) return;
			const text = normalizeMarkdownText(parsedTextContent(node));
			if (titleSet.has(text)) {
				if (nestedAnchor) {
					throw new Error(sourceName + ": protected heading source contained nested hyperlinks");
				}
				if (parsed.parseErrors.length) {
					throw new Error(sourceName + ": protected heading has ambiguous rendered source syntax: " + parsed.parseErrors.join(", "));
				}
				if (!isSupportedProtectedHeadingMarkup(node, sourceName)) {
					throw new Error(sourceName + ": protected heading source uses unsupported hidden, interactive, or non-native markup");
				}
				sourceMatches.get(text).push({
					topIndex: entry.topIndex,
					topLevel: entry.topLevel,
					depth: Number(node.tagName.slice(1))
				});
			}
		});
	}
	return new Map(protectedTitles.map((title) => {
		const rendered = documentMatches.get(title);
		const source = sourceMatches.get(title);
		if (rendered.length !== source.length) {
			throw new Error(sourceName + ": rendered " + title + " heading did not bind to its GFM source-token positions");
		}
		if (rendered.length > 1) throw new Error(sourceName + ": duplicate or competing heading " + title);
		if (rendered.length === 1 && rendered[0].node.parentNode !== renderedDocument) {
			throw new Error(sourceName + ": rendered " + title + " heading was not a top-level document sibling");
		}
		return [title, rendered.length === 1 ? { ...source[0], renderedNode: rendered[0].node, renderedDepth: rendered[0].depth } : null];
	}));
}

function elementsWithId(root, ids) {
	const idSet = ids instanceof Set ? ids : new Set(ids);
	const matches = new Map([...idSet].map((id) => [id, []]));
	walkParsedNodes(root, (node) => {
		if (!node.tagName) return;
		for (const attribute of node.attrs ?? []) {
			if (attribute.name === "id" && matches.has(attribute.value)) matches.get(attribute.value).push(node);
		}
	});
	return matches;
}

function meaningfulChildren(node) {
	return (node.childNodes ?? []).filter((child) => {
		if (child.nodeName === "#comment") return false;
		if (child.nodeName === "#text") return Boolean((child.value ?? "").trim());
		return true;
	});
}

function isStandaloneAnchorFragment(fragment, id) {
	const roots = meaningfulChildren(fragment);
	if (roots.length !== 1) return false;
	const root = roots[0];
	let anchor = root;
	if (root.tagName === "p") {
		if ((root.attrs ?? []).length !== 0) return false;
		const children = meaningfulChildren(root);
		if (children.length !== 1) return false;
		anchor = children[0];
	}
	if (anchor.tagName !== "a") return false;
	const attrs = anchor.attrs ?? [];
	const idAttrs = attrs.filter((attribute) => attribute.name === "id");
	if (idAttrs.length !== 1 || idAttrs[0].value !== id || attrs.length !== 1) return false;
	return meaningfulChildren(anchor).length === 0;
}

function standaloneAnchorParagraph(anchor, id, renderedDocument) {
	if (anchor?.tagName !== "a") return null;
	const attrs = anchor.attrs ?? [];
	const idAttrs = attrs.filter((attribute) => attribute.name === "id");
	if (idAttrs.length !== 1 || idAttrs[0].value !== id || attrs.length !== 1) return null;
	if (meaningfulChildren(anchor).length !== 0) return null;
	const paragraph = anchor.parentNode;
	if (paragraph?.tagName !== "p" || paragraph.parentNode !== renderedDocument) return null;
	if ((paragraph.attrs ?? []).length !== 0) return null;
	const children = meaningfulChildren(paragraph);
	return children.length === 1 && children[0] === anchor ? paragraph : null;
}

function renderedAnchorIndexes(tokens, renderedDocument, sourceName) {
	const ids = ["web-tools-pricing", "ocr-pricing"];
	const documentMatches = elementsWithId(renderedDocument, ids);
	const sourceMatches = new Map(ids.map((id) => [id, []]));
	for (let index = 0; index < tokens.length; index++) {
		const token = tokens[index];
		const fragment = parseRenderedTokens([token], sourceName);
		const tokenMatches = elementsWithId(fragment, ids);
		for (const id of ids) {
			for (const node of tokenMatches.get(id)) sourceMatches.get(id).push({ index, token, fragment, node });
		}
	}
	const indexes = new Map();
	for (const id of ids) {
		const rendered = documentMatches.get(id);
		const sourced = sourceMatches.get(id);
		if (rendered.length !== sourced.length) {
			throw new Error(sourceName + ": " + id + " rendered id attributes did not bind to GFM source-token positions");
		}
		if (rendered.length !== 1 || sourced.length !== 1) {
			throw new Error(sourceName + ": expected exactly one rendered " + id + " anchor declaration");
		}
		const source = sourced[0];
		if (rendered[0].tagName !== "a" || source.node.tagName !== "a"
			|| source.token.type !== "paragraph" || !isStandaloneAnchorFragment(source.fragment, id)) {
			throw new Error(sourceName + ": " + id + " id was not a standalone GFM anchor declaration");
		}
		const paragraph = standaloneAnchorParagraph(rendered[0], id, renderedDocument);
		if (!paragraph) {
			throw new Error(sourceName + ": " + id + " rendered anchor was not empty in an attribute-free top-level paragraph");
		}
		indexes.set(id, { index: source.index, renderedNode: rendered[0], paragraph });
	}
	return indexes;
}

function protectedHeadingIndex(headings, expected, label, renderedDocument, sourceName) {
	const heading = headings.get(expected);
	if (!heading) throw new Error(sourceName + ": expected exactly one rendered " + label + " heading");
	if (!heading.topLevel || heading.depth !== 2 || heading.renderedDepth !== 2
		|| heading.renderedNode.tagName !== "h2" || heading.renderedNode.parentNode !== renderedDocument) {
		throw new Error(sourceName + ": " + label + " heading was not a top-level level-two heading in the rendered document");
	}
	return heading;
}

function validateRenderedChapterInterval(tokens, renderedDocument, searchAnchor, ocrAnchor, searchHeading, ocrHeading, ocrTableIndex, sourceName) {
	const siblings = meaningfulChildren(renderedDocument);
	const searchMarker = searchAnchor.paragraph;
	const ocrMarker = ocrAnchor.paragraph;
	const searchHeadingNode = searchHeading.renderedNode;
	const ocrHeadingNode = ocrHeading.renderedNode;
	const searchMarkerIndex = siblings.indexOf(searchMarker);
	const searchHeadingNodeIndex = siblings.indexOf(searchHeadingNode);
	const ocrMarkerIndex = siblings.indexOf(ocrMarker);
	const ocrHeadingNodeIndex = siblings.indexOf(ocrHeadingNode);
	if ([searchMarkerIndex, searchHeadingNodeIndex, ocrMarkerIndex, ocrHeadingNodeIndex].some((index) => index < 0)
		|| !(searchMarkerIndex < searchHeadingNodeIndex && searchHeadingNodeIndex < ocrMarkerIndex
			&& ocrMarkerIndex < ocrHeadingNodeIndex)) {
		throw new Error(sourceName + ": protected anchors and headings were not ordered top-level document siblings");
	}
	if (siblings[searchMarkerIndex + 1] !== searchHeadingNode || siblings[ocrMarkerIndex + 1] !== ocrHeadingNode) {
		throw new Error(sourceName + ": rendered protected anchor was not adjacent to its top-level heading");
	}
	const actualOcrTable = siblings[ocrHeadingNodeIndex + 1];
	if (actualOcrTable?.tagName !== "table") {
		throw new Error(sourceName + ": rendered OCR heading was not immediately followed by its top-level witness table");
	}
	const actualNodes = siblings.slice(searchMarkerIndex, ocrHeadingNodeIndex + 2);
	const expectedFragment = parseRenderedTokens(tokens.slice(searchAnchor.index, ocrTableIndex + 1), sourceName);
	const expectedNodes = meaningfulChildren(expectedFragment);
	if (actualNodes.length !== expectedNodes.length
		|| actualNodes.some((node, index) => serializeOuter(node) !== serializeOuter(expectedNodes[index]))) {
		throw new Error(sourceName + ": rendered protected pricing interval did not match its native GFM source-token interval");
	}
}

function validateOcrPricingTable(token, locale, sourceName) {
	if (token?.type !== "table") throw new Error(sourceName + ": OCR heading was not followed by its pricing table");
	validateMarkdownTableSourceShape(token, sourceName, "OCR pricing");
	const text = locale === "en" ? ["Item", "Unit", "Price"] : ["\u9879\u76ee", "\u8ba1\u8d39\u5355\u4f4d", "\u4ef7\u683c"];
	const header = (token.header ?? []).map((cell) => markdownInline(cell.tokens, sourceName).text);
	if (header.length !== 3 || header.some((cell, index) => cell !== text[index])) {
		throw new Error(sourceName + ": OCR pricing table header was not identifiable");
	}
	const guides = locale === "en"
		? [SEARCH_FETCH_MARKDOWN_LINKS.enDocumentParsing, SEARCH_FETCH_MARKDOWN_LINKS.enOcr]
		: [SEARCH_FETCH_MARKDOWN_LINKS.zhDocumentParsing, SEARCH_FETCH_MARKDOWN_LINKS.zhOcr];
	const allowedGuides = new Set(guides);
	const pageUnit = locale === "en" ? /^per\s+1,000\s+pages$/i : /^\u6bcf\s*1,000\s*\u9875$/;
	const rows = token.rows ?? [];
	if (rows.length !== 1 || !Array.isArray(rows[0]) || rows[0].length !== 3) {
		throw new Error(sourceName + ": OCR witness table had mixed or unsupported fee rows");
	}
	const row = rows[0];
	const item = markdownInline(row[0].tokens, sourceName, allowedGuides);
	const expectedItem = locale === "en" ? "File parsing, OCR API" : "\u6587\u4ef6\u89e3\u6790\u3001OCR API";
	const unit = markdownInline(row[1].tokens, sourceName).text;
	if (item.text !== expectedItem || item.links.map((link) => link.href).join("\n") !== guides.join("\n") || !pageUnit.test(unit)) {
		throw new Error(sourceName + ": OCR pricing table did not identify its document-parsing and OCR page-rate row");
	}
	const amount = markdownInline(row[2].tokens, sourceName).text;
	requestMoneyValue(amount, locale === "en" ? "USD" : "CNY", sourceName);
}

function parseRequestTable(token, locale, currency, sourceName) {
	validateRequestTableSourceShape(token, sourceName);
	const header = (token.header ?? []).map((cell) => markdownInline(cell.tokens, sourceName).text);
	const expectedHeader = locale === "en" ? SEARCH_FETCH_MARKDOWN_TEXT.enHeader : SEARCH_FETCH_MARKDOWN_TEXT.zhHeader;
	if (header.length !== 3 || header.some((value, index) => value !== expectedHeader[index])) {
		throw new Error(sourceName + ": request-pricing table header was missing or ambiguous");
	}
	const rates = {};
	const additionalCategories = [];
	const seen = new Set();
	for (const row of token.rows ?? []) {
		if (!Array.isArray(row) || row.length !== 3) {
			throw new Error(sourceName + ": request-pricing row had an unexpected shape");
		}
		const values = row.map((cell) => markdownInline(cell.tokens, sourceName).text);
		const category = values[0];
		if (!category) throw new Error(sourceName + ": request-pricing row had an empty category");
		const api = requestCategoryKey(category, locale);
		const key = api ?? category.toLowerCase();
		if (seen.has(key)) throw new Error(sourceName + ": duplicate request-charge category " + category);
		seen.add(key);
		const unit = values[1];
		const validUnit = locale === "en"
			? /^per\s+1,000\s+successful requests$/i.test(unit)
			: /^\u6bcf\s*1,000\s*\u6b21\u6210\u529f\u8bf7\u6c42$/.test(unit);
		if (!validUnit) throw new Error(sourceName + ": unrecognized successful-request unit for " + category);
		const rate = requestMoneyValue(values[2], currency, sourceName);
		if (api) rates[api] = rate;
		else additionalCategories.push({ category, unit: "per 1,000 successful requests", currency, rate });
	}
	for (const api of ["search", "fetch"]) {
		if (rates[api] === undefined) throw new Error(sourceName + ": expected exactly one " + api + " request-price row");
	}
	return { rates, additionalCategories };
}

function billingTimestamp(yearText, monthText, dayText, hourText, minuteText, sourceName) {
	const year = Number(yearText);
	const month = Number(monthText);
	const day = Number(dayText);
	const hour = Number(hourText);
	const minute = Number(minuteText);
	const parsed = new Date(0);
	parsed.setUTCHours(0, 0, 0, 0);
	parsed.setUTCFullYear(year, month - 1, day);
	if (!Number.isInteger(year) || year < 1 || year > 9999
		|| !Number.isInteger(month) || month < 1 || month > 12
		|| !Number.isInteger(day) || day < 1 || day > 31
		|| parsed.getUTCFullYear() !== year || parsed.getUTCMonth() !== month - 1 || parsed.getUTCDate() !== day) {
		throw new Error(sourceName + ": pricing-policy date is invalid");
	}
	if (!Number.isInteger(hour) || hour < 0 || hour > 23 || !Number.isInteger(minute) || minute < 0 || minute > 59) {
		throw new Error(sourceName + ": pricing-policy time is invalid");
	}
	return String(year).padStart(4, "0") + "-" + String(month).padStart(2, "0") + "-" + String(day).padStart(2, "0")
		+ "T" + String(hour).padStart(2, "0") + ":" + String(minute).padStart(2, "0") + ":00+08:00";
}

function parseServerSidePolicy(text, links, locale, sourceName) {
	if (locale === "en") {
		const pattern = /^Starting\s+(\d{2}):(\d{2})\s+on\s+([A-Za-z]+)\s+(\d{1,2}),\s*(\d{4})\s+\(Beijing Time,\s*UTC\+8\),\s+the server-side search and web fetch tool calls triggered when calling the model are no longer billed;\s+the results they return are appended to the model context and billed as model token usage\.(?:\s+(Server-side search is triggered when you use the web tools, the web_search tool in the Anthropic API or the web_search tool in the Responses API)\.)?$/i;
		const match = pattern.exec(text);
		if (!match) return null;
		const monthNames = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
		const month = monthNames.indexOf(match[3].toLowerCase()) + 1;
		if (!month) throw new Error(sourceName + ": pricing-policy month is invalid");
		const expectedLinks = links.length
			? [SEARCH_FETCH_MARKDOWN_LINKS.enWebTools, SEARCH_FETCH_MARKDOWN_LINKS.enAnthropic, SEARCH_FETCH_MARKDOWN_LINKS.enResponses]
			: [];
		if (links.map((link) => link.href).join("\n") !== expectedLinks.join("\n")) {
			throw new Error(sourceName + ": server-side policy links were missing or ambiguous");
		}
		return billingTimestamp(match[5], month, match[4], match[1], match[2], sourceName);
	}
	const pattern = /^\u81ea\u5317\u4eac\u65f6\u95f4\s*(\d{4})\s*\u5e74\s*(\d{1,2})\s*\u6708\s*(\d{1,2})\s*\u65e5\s*(\d{2}):(\d{2})\s*\u8d77\uff0c\u8c03\u7528\u6a21\u578b\u65f6\u89e6\u53d1\u7684\u670d\u52a1\u7aef\u641c\u7d22\u3001\u7f51\u9875\u6293\u53d6\uff0c\u5176\u5de5\u5177\u8c03\u7528\u672c\u8eab\u4e0d\u518d\u8ba1\u8d39\uff1b\u5de5\u5177\u8fd4\u56de\u7684\u7ed3\u679c\u4f1a\u62fc\u63a5\u5230\u6a21\u578b\u4e0a\u4e0b\u6587\u4e2d\u53c2\u4e0e\u63a8\u7406\uff0c\u6309\u6a21\u578b Token \u7528\u91cf\u8ba1\u8d39\u3002(?:\u4f7f\u7528\u4ee5\u4e0b\u63a5\u53e3\u65f6\u4f1a\u89e6\u53d1\u670d\u52a1\u7aef\u641c\u7d22\uff1a\u8054\u7f51\u5de5\u5177\u3001Anthropic API \u7684 web_search \u5de5\u5177\u3001Responses API \u7684 web_search \u5de5\u5177\u3002)?$/;
	const match = pattern.exec(text);
	if (!match) return null;
	const expectedLinks = links.length
		? [SEARCH_FETCH_MARKDOWN_LINKS.zhWebTools, SEARCH_FETCH_MARKDOWN_LINKS.zhAnthropic, SEARCH_FETCH_MARKDOWN_LINKS.zhResponses]
		: [];
	if (links.map((link) => link.href).join("\n") !== expectedLinks.join("\n")) {
		throw new Error(sourceName + ": server-side policy links were missing or ambiguous");
	}
	return billingTimestamp(match[1], match[2], match[3], match[4], match[5], sourceName);
}

function parseSearchFetchMarkdown(markdown, locale, currency, sourceName) {
	if (typeof markdown !== "string" || !markdown.trim()) throw new Error(sourceName + ": Markdown pricing source was empty");
	if (/^\s*(?:<!doctype\s+html|<html\b|<head\b|<body\b)/i.test(markdown)) {
		throw new Error(sourceName + ": HTML response is not an approved Markdown pricing source");
	}
	const tokens = marked.lexer(markdown, { gfm: true });
	const targetHeading = locale === "en" ? SEARCH_FETCH_MARKDOWN_TEXT.enHeading : SEARCH_FETCH_MARKDOWN_TEXT.zhHeading;
	const ocrHeadingText = locale === "en" ? SEARCH_FETCH_MARKDOWN_TEXT.enOcrHeading : SEARCH_FETCH_MARKDOWN_TEXT.zhOcrHeading;
	const renderedDocument = parseRenderedTokens(tokens, sourceName);
	const headings = renderedProtectedHeadings(tokens, renderedDocument, [targetHeading, ocrHeadingText], sourceName);
	const anchors = renderedAnchorIndexes(tokens, renderedDocument, sourceName);
	const searchAnchor = anchors.get("web-tools-pricing");
	const ocrAnchor = anchors.get("ocr-pricing");
	if (ocrAnchor.index <= searchAnchor.index) throw new Error(sourceName + ": Search/Fetch and OCR source anchors were out of order");
	const searchHeading = protectedHeadingIndex(headings, targetHeading, "Search/Fetch pricing", renderedDocument, sourceName);
	const ocrHeading = protectedHeadingIndex(headings, ocrHeadingText, "OCR pricing", renderedDocument, sourceName);
	if (nextMarkdownContentIndex(tokens, searchAnchor.index + 1) !== searchHeading.topIndex) {
		throw new Error(sourceName + ": web-tools-pricing anchor was not immediately followed by its GFM heading");
	}
	if (nextMarkdownContentIndex(tokens, ocrAnchor.index + 1) !== ocrHeading.topIndex) {
		throw new Error(sourceName + ": ocr-pricing anchor was not immediately followed by its GFM heading");
	}
	if (searchHeading.topIndex >= ocrAnchor.index) throw new Error(sourceName + ": OCR anchor preceded the Search/Fetch heading");
	const ocrTableIndex = nextMarkdownContentIndex(tokens, ocrHeading.topIndex + 1);
	validateOcrPricingTable(tokens[ocrTableIndex], locale, sourceName);
	validateRenderedChapterInterval(
		tokens, renderedDocument, searchAnchor, ocrAnchor, searchHeading, ocrHeading, ocrTableIndex, sourceName
	);

	const section = tokens.slice(searchHeading.topIndex + 1, ocrAnchor.index);
	const localeLinks = locale === "en"
		? [SEARCH_FETCH_MARKDOWN_LINKS.enGuide, SEARCH_FETCH_MARKDOWN_LINKS.enWebTools, SEARCH_FETCH_MARKDOWN_LINKS.enAnthropic, SEARCH_FETCH_MARKDOWN_LINKS.enResponses]
		: [SEARCH_FETCH_MARKDOWN_LINKS.zhGuide, SEARCH_FETCH_MARKDOWN_LINKS.zhWebTools, SEARCH_FETCH_MARKDOWN_LINKS.zhAnthropic, SEARCH_FETCH_MARKDOWN_LINKS.zhResponses];
	const allowedLinks = new Set(localeLinks);
	let table = null;
	let tableIndex = -1;
	let introIndex = -1;
	let guideIndex = -1;
	let policyIndex = -1;
	let policyTimestamp = null;
	let horizontalRuleIndex = -1;
	for (let index = 0; index < section.length; index++) {
		const token = section[index];
		if (token.type === "space") continue;
		if (token.type === "table") {
			if (table) throw new Error(sourceName + ": duplicate table in Search/Fetch pricing block");
			table = parseRequestTable(token, locale, currency, sourceName);
			tableIndex = index;
			continue;
		}
		if (token.type === "hr") {
			if (horizontalRuleIndex >= 0) throw new Error(sourceName + ": duplicate divider in Search/Fetch pricing block");
			horizontalRuleIndex = index;
			continue;
		}
		if (token.type === "paragraph") {
			const content = markdownInline(token.tokens, sourceName, allowedLinks);
			const enIntro = locale === "en" && content.text === SEARCH_FETCH_MARKDOWN_TEXT.enIntro
				&& content.links.map((link) => link.href).join("\n") === SEARCH_FETCH_MARKDOWN_LINKS.enGuide;
			const zhIntro = locale === "zhCN" && content.text === SEARCH_FETCH_MARKDOWN_TEXT.zhIntro
				&& content.links.map((link) => link.href).join("\n") === SEARCH_FETCH_MARKDOWN_LINKS.zhGuide;
			if (enIntro || zhIntro) {
				if (introIndex >= 0) throw new Error(sourceName + ": duplicate neutral pricing introduction");
				introIndex = index;
				continue;
			}
			const enGuide = locale === "en" && content.text === SEARCH_FETCH_MARKDOWN_TEXT.enGuide
				&& content.links.map((link) => link.href).join("\n") === SEARCH_FETCH_MARKDOWN_LINKS.enGuide;
			const zhGuide = locale === "zhCN" && content.text === SEARCH_FETCH_MARKDOWN_TEXT.zhGuide
				&& content.links.map((link) => link.href).join("\n") === SEARCH_FETCH_MARKDOWN_LINKS.zhGuide;
			if (enGuide || zhGuide) {
				if (guideIndex >= 0) throw new Error(sourceName + ": duplicate neutral billing-guide reference");
				guideIndex = index;
				continue;
			}
			const timestamp = parseServerSidePolicy(content.text, content.links, locale, sourceName);
			if (timestamp) {
				if (policyIndex >= 0) throw new Error(sourceName + ": duplicate server-side pricing policy");
				policyIndex = index;
				policyTimestamp = timestamp;
				continue;
			}
			throw new Error(sourceName + ": unrecognized content in Search/Fetch pricing block");
		}
		throw new Error(sourceName + ": unsupported " + token.type + " block in Search/Fetch pricing section");
	}
	if (!table) throw new Error(sourceName + ": Search/Fetch request-pricing table was missing");
	if (policyIndex < 0) throw new Error(sourceName + ": server-side pricing policy was missing or unrecognized");
	if (introIndex >= tableIndex) throw new Error(sourceName + ": neutral pricing introduction was misplaced");
	if (guideIndex >= 0 && !(tableIndex < guideIndex && guideIndex < policyIndex)) {
		throw new Error(sourceName + ": neutral billing-guide reference was misplaced");
	}
	if (tableIndex >= policyIndex) throw new Error(sourceName + ": request-pricing table and policy were out of order");
	if (horizontalRuleIndex >= 0 && horizontalRuleIndex < policyIndex) {
		throw new Error(sourceName + ": pricing divider was misplaced");
	}
	return { ...table, policyTimestamp };
}

function tokenPricingFromSources(enHtml, zhHtml) {
	const en = parseModelTokenPrices(enHtml, "en", "USD", SOURCE_URLS.enPricing);
	const zhCN = parseModelTokenPrices(zhHtml, "zhCN", "CNY", SOURCE_URLS.zhPricing);
	const models = {};
	for (const modelId of MODEL_IDS) {
		if (en[modelId].modelVersion !== zhCN[modelId].modelVersion) {
			throw new Error("English and Chinese pricing pages disagree on the model version for " + modelId);
		}
		models[modelId] = {
			modelVersion: en[modelId].modelVersion,
			cny: zhCN[modelId],
			usd: en[modelId]
		};
		delete models[modelId].cny.modelVersion;
		delete models[modelId].usd.modelVersion;
	}
	return {
		unit: "per 1M tokens",
		models,
		sources: { en: SOURCE_URLS.enPricing, zhCN: SOURCE_URLS.zhPricing }
	};
}

function searchFetchPricingFromSources(enMarkdown, zhMarkdown) {
	const usd = parseSearchFetchMarkdown(enMarkdown, "en", "USD", SOURCE_URLS.enSearchFetchMarkdown);
	const cny = parseSearchFetchMarkdown(zhMarkdown, "zhCN", "CNY", SOURCE_URLS.zhSearchFetchMarkdown);
	if (usd.policyTimestamp !== cny.policyTimestamp) {
		throw new Error("English and Chinese pricing Markdown disagree on the server-side policy time");
	}
	return {
		unit: "per 1,000 successful requests",
		apis: {
			search: { cny: cny.rates.search, usd: usd.rates.search },
			fetch: { cny: cny.rates.fetch, usd: usd.rates.fetch }
		},
		serverSideTools: {
			policyDirection: "per-tool-charge-ends",
			policyEffectiveAt: usd.policyTimestamp
		},
		...(usd.additionalCategories.length || cny.additionalCategories.length
			? { unrecognizedCategories: { en: usd.additionalCategories, zhCN: cny.additionalCategories } }
			: {}),
		sources: {
			enPricingMarkdown: SOURCE_URLS.enSearchFetchMarkdown,
			zhPricingMarkdown: SOURCE_URLS.zhSearchFetchMarkdown
		}
	};
}

function unionSidebars(...sidebars) {
	const result = [];
	const seen = new Set();
	for (const sidebar of sidebars) {
		for (const item of sidebar) {
			const key = item.href + "\u0000" + item.title;
			if (seen.has(key)) continue;
			seen.add(key);
			result.push(item);
		}
	}
	return result;
}

export async function currentSnapshot(sourceFetcher = fetchSource, now = () => new Date()) {
	const enRoot = await sourceFetcher(SOURCE_URLS.enRoot);
	const enNewsPath = firstNewsPath(enRoot);
	const enNewsUrl = localizedNewsUrl(enNewsPath, "en");
	const [enPricing, zhPricing, enMarkdown, zhMarkdown, enUpdates, enNews] = await Promise.all([
		sourceFetcher(SOURCE_URLS.enPricing),
		sourceFetcher(SOURCE_URLS.zhPricing),
		sourceFetcher(SOURCE_URLS.enSearchFetchMarkdown),
		sourceFetcher(SOURCE_URLS.zhSearchFetchMarkdown),
		sourceFetcher(SOURCE_URLS.enUpdates),
		sourceFetcher(enNewsUrl)
	]);

	const docsSidebar = sidebarFromSource(enPricing, SOURCE_URLS.enPricing);
	const newsSidebar = sidebarFromSource(enNews, enNewsUrl);
	if (!docsSidebar.some((item) => item.href.replace(/\/$/, "") === "/quick_start/pricing")) {
		throw new Error(SOURCE_URLS.enPricing + ": the pricing navigation entry was not found");
	}
	const updates = updatesFromSource(enUpdates);
	return {
		schemaVersion: SCHEMA_VERSION,
		checkedAt: now().toISOString(),
		roots: ROOTS,
		queryLocale: "en",
		newsSeeds: {
			zhCN: localizedNewsUrl(enNewsPath, "zhCN"),
			en: enNewsUrl
		},
		sources: {
			newsDirectory: { en: enNewsUrl, zhCN: localizedNewsUrl(enNewsPath, "zhCN") },
			updates: updates.sourceUrl,
			tokenPricing: { en: SOURCE_URLS.enPricing, zhCN: SOURCE_URLS.zhPricing },
			searchFetchPricing: {
				enPricingMarkdown: SOURCE_URLS.enSearchFetchMarkdown,
				zhPricingMarkdown: SOURCE_URLS.zhSearchFetchMarkdown
			}
		},
		news: newsFromSidebar(newsSidebar),
		updates: updates.entries,
		tokenPricing: tokenPricingFromSources(enPricing, zhPricing),
		searchFetchPricing: searchFetchPricingFromSources(enMarkdown, zhMarkdown),
		sidebar: unionSidebars(docsSidebar, newsSidebar)
	};
}

function stableJson(value) {
	return JSON.stringify(value);
}

function compareNews(current, baseline) {
	const oldByPath = new Map((baseline ?? []).map((item) => [item.path, item]));
	const newByPath = new Map(current.map((item) => [item.path, item]));
	const added = current.filter((item) => !oldByPath.has(item.path));
	const removed = (baseline ?? []).filter((item) => !newByPath.has(item.path));
	const renamed = current.filter((item) => oldByPath.has(item.path)
		&& oldByPath.get(item.path).titleEn !== item.titleEn);
	return { added, removed, renamed };
}

function compareUpdates(current, baseline) {
	const key = (item) => item.date + "\u0000" + item.title;
	const before = new Set((baseline ?? []).map(key));
	const after = new Set(current.map(key));
	return {
		added: current.filter((item) => !before.has(key(item))),
		removed: (baseline ?? []).filter((item) => !after.has(key(item)))
	};
}

function compareSidebar(current, baseline) {
	const key = (item) => item.href + "\u0000" + item.title;
	const before = new Set((baseline ?? []).map(key));
	const after = new Set(current.map(key));
	const changes = [];
	for (const item of current) {
		if (!before.has(key(item))) changes.push({ kind: "added", ...item });
	}
	for (const item of baseline ?? []) {
		if (!after.has(key(item))) changes.push({ kind: "removed", ...item });
	}
	if ((baseline ?? []).map(key).join("\n") !== current.map(key).join("\n")) {
		changes.push({ kind: "reordered", href: "", title: "Sidebar order changed" });
	}
	return changes;
}

export function compare(current, baseline) {
	const migrationRequired = baseline.schemaVersion !== SCHEMA_VERSION
		|| !Array.isArray(baseline.updates)
		|| !baseline.tokenPricing
		|| !baseline.searchFetchPricing
		|| !baseline.sources;
	const news = compareNews(current.news, baseline.news);
	const updates = compareUpdates(current.updates, baseline.updates);
	const sidebarChanges = compareSidebar(current.sidebar, baseline.sidebar);
	const changedFacts = [];
	const unrecognizedRequestCharges = Object.values(current.searchFetchPricing?.unrecognizedCategories ?? {})
		.flat()
		.map((item) => item.category);

	if (!baseline.sources) changedFacts.push("source URLs");
	else if (stableJson(current.sources) !== stableJson(baseline.sources)) changedFacts.push("official source references");
	if (!Array.isArray(baseline.updates) || stableJson(current.updates) !== stableJson(baseline.updates)) {
		if (!migrationRequired || Array.isArray(baseline.updates)) changedFacts.push("dated updates");
	}
	if (!baseline.tokenPricing) {
		if (!migrationRequired) changedFacts.push("model token pricing");
	} else {
		const separateVersions = (pricing) => {
			const versions = {};
			const models = {};
			for (const [id, model] of Object.entries(pricing.models ?? {})) {
				const { modelVersion, ...rates } = model;
				versions[id] = modelVersion;
				models[id] = rates;
			}
			return { versions, pricing: { ...pricing, models } };
		};
		const actual = separateVersions(current.tokenPricing);
		const previous = separateVersions(baseline.tokenPricing);
		if (stableJson(actual.versions) !== stableJson(previous.versions)) changedFacts.push("model version");
		if (stableJson(actual.pricing) !== stableJson(previous.pricing)) changedFacts.push("model token pricing");
	}
	if (!baseline.searchFetchPricing || stableJson(current.searchFetchPricing) !== stableJson(baseline.searchFetchPricing)) {
		if (!migrationRequired || baseline.searchFetchPricing) changedFacts.push("Search/Fetch pricing or server-side policy");
	}
	if (unrecognizedRequestCharges.length) {
		changedFacts.push("unrecognized request-charge categories: " + [...new Set(unrecognizedRequestCharges)].join(", "));
	}
	if (stableJson(current.newsSeeds) !== stableJson(baseline.newsSeeds)) changedFacts.push("newest News discovery URL");

	return {
		migrationRequired,
		news,
		updates,
		changedFacts,
		sidebarChanges,
		hasChanges: migrationRequired
			|| news.added.length > 0
			|| news.removed.length > 0
			|| news.renamed.length > 0
			|| updates.added.length > 0
			|| updates.removed.length > 0
			|| changedFacts.length > 0
			|| unrecognizedRequestCharges.length > 0
			|| sidebarChanges.length > 0
	};
}

export function formatReport(result, baseline) {
	const lines = ["[deepseek-docs] baseline=" + (baseline.checkedAt ?? "unknown") + " schema=" + (baseline.schemaVersion ?? "legacy")];
	if (!result.hasChanges) {
		lines.push("[deepseek-docs] No semantic changes in official News, dated updates, model token prices, Search/Fetch pricing, server-side policy, or navigation.");
		return lines;
	}
	if (result.migrationRequired) lines.push("[deepseek-docs] Baseline schema migration required; review and approve the v3 candidate snapshot.");
	for (const item of result.news.added) lines.push("[deepseek-docs] Added news " + item.path + "  " + item.titleEn);
	for (const item of result.news.removed) lines.push("[deepseek-docs] Removed news " + item.path + "  " + item.titleEn);
	for (const item of result.news.renamed) lines.push("[deepseek-docs] Changed news title " + item.path + "  " + item.titleEn);
	for (const item of result.updates.added) lines.push("[deepseek-docs] Added update " + item.date + "  " + item.title);
	for (const item of result.updates.removed) lines.push("[deepseek-docs] Removed update " + item.date + "  " + item.title);
	for (const fact of result.changedFacts) lines.push("[deepseek-docs] Changed " + fact);
	for (const item of result.sidebarChanges) {
		lines.push("[deepseek-docs] Sidebar " + item.kind + "  " + item.href + "  " + item.title);
	}
	lines.push("[deepseek-docs] Review official source pages and approve a candidate snapshot before updating the baseline.");
	return lines;
}

export async function runCheck({
	sourceFetcher = fetchSource,
	baseline,
	baselinePath = BASELINE_URL,
	snapshotOnly = false,
	now = () => new Date()
} = {}) {
	try {
		const snapshot = await currentSnapshot(sourceFetcher, now);
		if (snapshotOnly) return { exitCode: 0, snapshot };
		const approvedBaseline = baseline
			?? JSON.parse(await readFile(baselinePath, "utf8"));
		const differences = compare(snapshot, approvedBaseline);
		return {
			exitCode: differences.hasChanges ? 2 : 0,
			snapshot,
			baseline: approvedBaseline,
			differences,
			report: formatReport(differences, approvedBaseline)
		};
	} catch (error) {
		return {
			exitCode: 1,
			error: error instanceof Error ? error.message : String(error)
		};
	}
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : "";
if (invokedPath === fileURLToPath(import.meta.url)) {
	const baselineIndex = process.argv.indexOf("--baseline");
	const baselinePath = baselineIndex < 0 ? BASELINE_URL : process.argv[baselineIndex + 1];
	const result = baselineIndex >= 0 && (!baselinePath || baselinePath.startsWith("--"))
		? { exitCode: 1, error: "--baseline requires a JSON file path" }
		: await runCheck({
			snapshotOnly: process.argv.includes("--snapshot"),
			baselinePath
		});
	if (result.exitCode === 1) {
		console.error("[deepseek-docs] Check failed: " + result.error);
	} else if (process.argv.includes("--snapshot")) {
		console.log(JSON.stringify(result.snapshot, null, 2));
	} else {
		for (const line of result.report) console.log(line);
	}
	process.exitCode = result.exitCode;
}
