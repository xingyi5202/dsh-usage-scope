import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import vm from "node:vm";

const root = fileURLToPath(new URL("../", import.meta.url));
const source = await readFile(new URL("../lib/client.js", import.meta.url), "utf8");
const sourceSha256 = createHash("sha256").update(source).digest("hex");

// Render the actual component with deterministic projection values. Effects
// stay idle: this fixture measures browser layout, not Host/RPC behavior.
function renderFixture(locale, state) {
	let exports;
	const react = {
		Fragment: Symbol("Fragment"),
		useState(initial) { return [typeof initial === "function" ? initial() : initial, () => {}]; },
		useEffect() {}, useLayoutEffect() {},
		useRef(current) { return { current }; },
		createElement(type, props, ...children) { return { type, props: props ?? {}, children }; }
	};
	const instrumented = source.replace("\n\t\tfunction apply(ctx)",
		"\n\t\texports.__layout = { BillingStatus, ZONE_CSS, usageScopesEntries, parseUsageScopes, zh, en };\n\t\tfunction apply(ctx)");
	assert.notEqual(instrumented, source);
	vm.runInNewContext(instrumented, {
		window: { __ModuleLoader__: { load: ({ factory }) => { exports = factory(() => react); } } },
		AbortController, Date, Intl, setTimeout, clearTimeout
	});
	const api = exports.__layout;
	const money = { CNY: 0, USD: 0 };
	const scope = { status: "ready", cumulative: money, today: money, pricingKnown: true, usageKnown: true };
	if (state !== "loading") {
		const unknown = state === "unknown";
		const payload = api.parseUsageScopes({
			date: "2026-12-03", timeZone: "Europe/Paris", generatedAt: 1,
			session: scope,
			tree: { ...scope, status: unknown ? "partial" : "ready", complete: !unknown, hasDescendants: unknown,
				observedPricingKnown: !unknown, observedUsageKnown: true,
				subagentsAggregate: { ...scope, status: unknown ? "unknown" : "ready", pricingKnown: !unknown },
				diagnostics: { external: unknown } },
			local: scope
		});
		api.usageScopesEntries.set("ui01", { sessionId: "ui01", sessionValue: payload, treeValue: payload, localValue: payload,
			sessionRefreshing: false, treeRefreshing: false, localRefreshing: false, sessionError: null, treeError: null, localError: null });
	}
	const dictionary = api[locale];
	const tree = api.BillingStatus({
		sessionId: "ui01",
		t: (key, values = {}) => (dictionary[key] ?? key).replace(/\{(\w+)\}/g, (_match, name) => String(values[name] ?? "")),
		useProjection: (name) => name === "billingLedger"
			? { enabled: true, balanceEnabled: false, currencies: locale === "zh" ? ["CNY", "USD"] : ["USD", "CNY"],
				peakHours: [], publicHolidaySpans: [], cumulative: money, today: money,
				pricingKnown: true, usageKnown: true, reasoningReported: null }
			: { next: null, lastUsed: null }
	});
	const escape = (text) => String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
	const html = (node) => {
		if (node === null || node === undefined || typeof node === "boolean") return "";
		if (typeof node === "string" || typeof node === "number") return escape(node);
		if (Array.isArray(node)) return node.map(html).join("");
		if (node.type === "style") return "";
		if (typeof node.type !== "string") return node.children.map(html).join("");
		const attrs = Object.entries(node.props).filter(([key, value]) => !["key", "ref"].includes(key)
			&& !key.startsWith("on") && value !== null && value !== undefined && value !== false)
			.map(([key, value]) => `${key === "className" ? "class" : key === "tabIndex" ? "tabindex" : key}="${escape(value)}"`).join(" ");
		return `<${node.type} ${attrs}>${node.children.map(html).join("")}</${node.type}>`;
	};
	return { css: api.ZONE_CSS, html: html(tree) };
}

const templates = Object.fromEntries(["zh", "en"].flatMap((locale) =>
	["loading", "zero", "unknown"].map((state) => [`${locale}-${state}`, renderFixture(locale, state).html])));
const candidateCss = renderFixture("zh", "zero").css;
const predecessorCss = candidateCss.replace(/\[data-composer-dock\]:has\(\[data-usage-scope-zone\]\)\{[^}]*\}/,
	"[data-composer-dock]:has([data-usage-scope-zone]){flex-wrap:wrap;row-gap:4px}");

// Layout-only host fixture from exact DSH rc.5 commit below. Native readings
// are representative inline-flex siblings; their actual data production and
// the Desktop/Electron runtime are outside this fixture's qualification.
const upstreamCommit = "9c2670d3bce5275e0d1610272958121af87787bb";
// InputBar.module.css + ConversationRoot.module.css under:
// packages/client/ui-conversation/src/client/skeleton/ at upstreamCommit.
const hostCss = `
.fixture{position:relative;display:flex;flex-direction:column;min-height:0;
--dsh-chat-content-width:var(--dsh-chat-user-width,clamp(680px,calc(var(--dsh-conversation-column-width,0px)*0.64),920px));
--dsh-composer-card-max-width:calc(var(--dsh-chat-content-width) + 32px);--dsh-composer-side-clearance:16px}
.fixture.embedded{overflow:hidden;--dsh-chat-content-width:min(calc(100% - 32px),920px);--dsh-composer-card-max-width:min(calc(100% - 16px),952px);--dsh-composer-side-clearance:8px}
.host-root{display:flex;flex-direction:column;align-items:center;padding:0 var(--dsh-composer-side-clearance) 4px}
.host-card{box-sizing:border-box;display:flex;flex-direction:column;gap:12px;width:100%;max-width:var(--dsh-composer-card-max-width);padding-top:8px;border:0;height:76px;border-radius:20px;background:#f4f6fa}
.host-dock{display:flex;align-items:center;justify-content:center;gap:12px;max-width:100%;padding-top:4px;min-height:22px}
.native{display:inline-flex;align-items:center;flex:none;white-space:nowrap;line-height:20px;font-size:12px}
`;

function browserChecks(data) {
	const style = document.querySelector("#plugin-css");
	const bed = document.querySelector("#testbed");
	const failures = [], observations = [];
	let assertions = 0;
	const check = (condition, name) => { assertions++; if (!condition) failures.push(name); };
	const native = (kind) => kind === "none" ? "" : kind === "stats"
		? '<span class="native" data-native="activity">1s</span><span class="native" data-native="usage">1,234 tokens</span>'
		: kind === "context" ? '<span class="native" data-native="context">32%</span>'
			: '<span class="native" data-native="activity">1s</span><span class="native" data-native="usage">1,234 tokens</span><span class="native" data-native="context">32%</span>';
	const fixture = (width, geometry, locale, state, kind, plugin = true) => {
		const element = document.createElement("div");
		element.className = `fixture ${geometry}`;
		element.style.cssText = `width:${width}px;--dsh-conversation-column-width:${width}px`;
		// Context stays after the plugin in DOM order, as in the actual dock.
		const siblings = native(kind);
		const context = siblings.match(/<span[^>]*data-native="context"[^>]*>.*?<\/span>/)?.[0] ?? "";
		element.innerHTML = `<div class="host-root"><div class="host-card"></div><div class="host-dock" data-composer-dock>${siblings.replace(context, "")}${plugin ? data.templates[`${locale}-${state}`] : ""}${context}</div></div>`;
		bed.replaceChildren(element);
		return element;
	};
	const measure = (element) => {
		const dock = element.querySelector(".host-dock"), zone = element.querySelector("[data-usage-scope-zone]");
		const card = element.querySelector(".host-card"), responsive = element.querySelector(".dsh-us-responsive");
		const pills = element.querySelector(".dsh-us-pills");
		return { card: card.getBoundingClientRect().width, dock: dock.getBoundingClientRect().width,
			zone: zone?.getBoundingClientRect().width ?? null, height: zone?.getBoundingClientRect().height ?? null,
			responsive: responsive?.getBoundingClientRect().width ?? null,
			columns: pills ? getComputedStyle(pills).gridTemplateColumns.split(" ").length : null,
			wrap: getComputedStyle(dock).flexWrap, gap: getComputedStyle(dock).rowGap,
			overflow: dock.scrollWidth - dock.clientWidth };
	};
	style.textContent = data.predecessorCss;
	const old = measure(fixture(640, "main", "zh", "zero", "none"));
	check(old.dock < old.card / 2, "negative control must reproduce the predecessor dock collapse");
	style.textContent = data.candidateCss;
	let cases = 0;
	for (const geometry of ["main", "embedded"]) for (const width of [320, 431, 432, 433, 640, 1024, 1600]) {
		for (const locale of ["zh", "en"]) for (const state of ["loading", "zero", "unknown"]) {
			let widthWithoutNative;
			for (const kind of ["none", "stats", "context", "both"]) {
				const label = `${geometry}/${width}/${locale}/${state}/${kind}`;
				const element = fixture(width, geometry, locale, state, kind), measured = measure(element);
				if (kind === "none") widthWithoutNative = measured.dock;
				check(Math.abs(measured.dock - measured.card) < 1, `${label}: dock follows card width`);
				check(Math.abs(measured.zone - measured.dock) < 1, `${label}: zone fills dock`);
				check(Math.abs(measured.dock - widthWithoutNative) < 1, `${label}: native readings do not determine dock width`);
				check(measured.columns === (measured.responsive >= 400 ? 2 : 1), `${label}: actual container controls columns`);
				check(measured.overflow <= 1, `${label}: no horizontal overflow`);
				const zone = element.querySelector("[data-usage-scope-zone]").getBoundingClientRect();
				const nodes = [...element.querySelectorAll("[data-native]")];
				check(nodes.every((node) => node.getBoundingClientRect().bottom <= zone.top + 1), `${label}: native row stays before plugin`);
				check(nodes.every((node, index) => index === 0 || node.getBoundingClientRect().left >= nodes[index - 1].getBoundingClientRect().right), `${label}: native relative order`);
				if (state === "zero") check(measured.height < 150, `${label}: zero amounts do not become a per-character tower`);
				if (locale === "zh" && state === "zero" && kind === "none") observations.push({ geometry, width, ...measured });
				cases++;
			}
		}
	}
	// Remove/reinsert the plugin with the stylesheet still loaded. The scoped
	// adapter must cease matching and preserve a separate native-only dock.
	style.textContent = "";
	const nativeOnly = measure(fixture(640, "main", "zh", "zero", "both", false));
	style.textContent = data.candidateCss;
	const live = fixture(640, "main", "zh", "zero", "both");
	const mounted = measure(live);
	const savedZone = live.querySelector("[data-usage-scope-zone]");
	savedZone.remove();
	const removed = measure(live);
	check(removed.dock === nativeOnly.dock && removed.wrap === nativeOnly.wrap && removed.gap === nativeOnly.gap, "removal restores native sizing/wrap/gap with stylesheet still loaded");
	live.querySelector(".host-dock").append(savedZone);
	check(measure(live).dock === mounted.dock, "reinsertion restores full width");
	const peer = live.cloneNode(true);
	peer.querySelector("[data-usage-scope-zone]").remove();
	bed.append(peer);
	check(measure(peer).dock === nativeOnly.dock && measure(peer).wrap === nativeOnly.wrap, "plugin-free peer remains unchanged");
	const current = measure(fixture(640, "main", "zh", "zero", "none"));
	const result = { sourceSha256: data.sourceSha256, upstreamCommit: data.upstreamCommit,
		userAgent: navigator.userAgent, cases, assertions, failed: failures.length, failures,
		predecessor: old, candidate: current, observations, lifecycle: { nativeOnly, removed, mounted } };
	document.querySelector("#summary").textContent = `${failures.length ? "FAIL" : "PASS"}: ${cases} layout cases, ${assertions} assertions, ${failures.length} failures`;
	document.querySelector("#results").textContent = JSON.stringify(result);
	bed.replaceChildren();
	for (const [id, css] of [["before", data.predecessorCss], ["after", data.candidateCss]]) {
		const view = fixture(640, "main", "zh", "zero", "none");
		const frame = document.querySelector(`#${id}`);
		frame.srcdoc = `<!doctype html><meta charset="utf-8"><style>body{margin:0;font:12px sans-serif;--dsw-alias-border-l1:#ddd;--dsw-alias-border-l2:#ddd;--dsw-alias-label-primary:#20242b;--dsw-alias-label-secondary:#68717c} ${data.hostCss} ${css}</style>${view.outerHTML}`;
	}
	bed.replaceChildren();
}

const data = { sourceSha256, upstreamCommit, templates, candidateCss, predecessorCss, hostCss };
const browserScript = `(${browserChecks.toString()})(${JSON.stringify(data).replace(/</g, "\\u003c")});`;
new vm.Script(browserScript); // Validate the generated script even without a browser executable.
const fixtureHtml = `<!doctype html><html lang="en"><meta charset="utf-8"><title>DUS UI01 layout regression</title>
<style>body{margin:16px;font:14px sans-serif;color:#20242b;--dsw-alias-border-l1:#ddd;--dsw-alias-border-l2:#ddd;--dsw-alias-label-primary:#20242b;--dsw-alias-label-secondary:#68717c}iframe{display:block;width:660px;height:340px;border:1px solid #ddd;margin-bottom:16px}#testbed{position:absolute;left:-10000px;top:0}pre{white-space:pre-wrap;overflow-wrap:anywhere}${hostCss}</style>
<style id="plugin-css"></style><h1>DUS-UI-01: isolated browser layout check</h1><p id="summary">Running layout checks</p>
<p>Production billing component and CSS, pinned rc.5 parent geometry, synthetic projection values. This is not a running DSH Desktop instance.</p>
<h2>Previous candidate</h2><iframe id="before" title="Previous candidate layout"></iframe><h2>UI01 candidate</h2><iframe id="after" title="UI01 candidate layout"></iframe>
<details><summary>Measured results</summary><pre id="results"></pre></details><div id="testbed"></div>
<script>${browserScript}</script></html>`;

test("DUS-UI-01 browser width, native-order, and lifecycle regression", async (t) => {
	const work = path.join(root, ".work");
	await mkdir(work, { recursive: true });
	const directory = await mkdtemp(path.join(work, "ui01-browser-"));
	const file = path.join(directory, "layout-fixture.html");
	await writeFile(file, fixtureHtml);
	await writeFile(path.join(directory, "fixture-data.json"), JSON.stringify(data, null, 2) + "\n");
	await writeFile(path.join(work, "ui01-latest-fixture.json"), JSON.stringify({ file, directory, sourceSha256 }) + "\n");
	if (process.env.DUS_LAYOUT_FIXTURE_ONLY === "1") {
		t.skip(`Fixture generated for an external browser: ${file}`);
		return;
	}
	const candidates = [process.env.DUS_BROWSER_EXECUTABLE,
		"chromium", "chromium-browser", "google-chrome", "msedge",
		process.env.PROGRAMFILES && path.join(process.env.PROGRAMFILES, "Google/Chrome/Application/chrome.exe"),
		process.env["PROGRAMFILES(X86)"] && path.join(process.env["PROGRAMFILES(X86)"], "Microsoft/Edge/Application/msedge.exe"),
		"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].filter(Boolean);
	const executable = candidates.find((candidate) => spawnSync(candidate,
		["--headless=new", "--disable-background-networking", "--no-first-run", "--no-default-browser-check",
			`--user-data-dir=${path.join(directory, "probe-profile")}`, "--version"], { timeout: 5000 }).status === 0);
	if (!executable) {
		if (process.env.DUS_BROWSER_EXECUTABLE) assert.fail("Configured DUS_BROWSER_EXECUTABLE could not run");
		t.skip(`No Chromium-family executable; set DUS_BROWSER_EXECUTABLE or open ${file} in a browser`);
		return;
	}
	const run = spawnSync(executable, ["--headless=new", "--disable-gpu", "--disable-background-networking",
		"--disable-component-update", "--no-first-run", "--no-default-browser-check", "--disable-extensions",
		...(process.getuid?.() === 0 ? ["--no-sandbox"] : []), `--user-data-dir=${path.join(directory, "profile")}`,
		"--dump-dom", pathToFileURL(file).href], { encoding: "utf8", timeout: 30000, maxBuffer: 8 * 1024 * 1024 });
	await writeFile(path.join(directory, "browser-stderr.txt"), run.stderr ?? "");
	assert.equal(run.status, 0, run.error?.message ?? run.stderr);
	const raw = run.stdout.match(/<pre id="results">([^<]*)<\/pre>/)?.[1];
	assert.ok(raw, "browser completed and emitted measured results");
	const result = JSON.parse(raw.replace(/&quot;/g, '"').replace(/&gt;/g, ">").replace(/&lt;/g, "<").replace(/&amp;/g, "&"));
	await writeFile(path.join(directory, "browser-results.json"), JSON.stringify(result, null, 2) + "\n");
	assert.equal(result.sourceSha256, sourceSha256);
	assert.equal(result.cases, 336);
	assert.equal(result.failed, 0, result.failures.join("\n"));
});
