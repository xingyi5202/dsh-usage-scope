import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import vm from "node:vm";
import { mergePricing, priceHistory } from "../lib/pricing.js";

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

function findBrowser(directory) {
	const candidates = [process.env.DUS_BROWSER_EXECUTABLE,
		"chromium", "chromium-browser", "google-chrome", "msedge",
		process.env.PROGRAMFILES && path.join(process.env.PROGRAMFILES, "Google/Chrome/Application/chrome.exe"),
		process.env["PROGRAMFILES(X86)"] && path.join(process.env["PROGRAMFILES(X86)"], "Microsoft/Edge/Application/msedge.exe"),
		"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].filter(Boolean);
	return candidates.find((candidate) => spawnSync(candidate,
		["--headless=new", "--disable-background-networking", "--no-first-run", "--no-default-browser-check",
			`--user-data-dir=${path.join(directory, "probe-profile")}`, "--version"], { timeout: 5000 }).status === 0);
}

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
	const executable = findBrowser(directory);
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

// ---- price history view ----
// The popup, the view and their effects and handlers run unmodified against a
// minimal hooks runtime that patches the DOM. It is not React: it covers only
// what lib/client.js uses.
function miniReact(document) {
	const Fragment = Symbol("Fragment"), Portal = Symbol("Portal");
	let hooks = null, cursor = 0, scheduled = false, root = null;
	const queues = { layout: [], passive: [] };
	const commit = () => {
		scheduled = false;
		root.node = update(root.node, root.vnode, false);
		sync(root.container, domNodes([root.node]));
		for (const run of [...queues.layout.splice(0), ...queues.passive.splice(0)]) run();
	};
	const schedule = () => {
		if (!scheduled) queueMicrotask(commit);
		scheduled = true;
	};
	const effect = (queue) => (run, deps) => {
		const slot = hooks[cursor++] ??= {};
		if (deps && slot.deps && deps.length === slot.deps.length && deps.every((value, i) => Object.is(value, slot.deps[i]))) return;
		slot.deps = deps;
		queues[queue].push(() => { slot.cleanup?.(); slot.cleanup = run(); });
	};
	const react = {
		Fragment,
		createElement: (type, props, ...children) => ({ type, key: props?.key ?? null, props: props ?? {}, children }),
		useState(initial) {
			const slot = hooks[cursor++] ??= { value: typeof initial === "function" ? initial() : initial };
			slot.set ??= (next) => {
				const value = typeof next === "function" ? next(slot.value) : next;
				if (Object.is(value, slot.value)) return;
				slot.value = value;
				schedule();
			};
			return [slot.value, slot.set];
		},
		useRef(initial) { return hooks[cursor++] ??= { current: initial }; },
		useEffect: effect("passive"),
		useLayoutEffect: effect("layout")
	};
	const reactDom = { createPortal: (child, container) => ({ type: Portal, key: null, props: {}, children: [child], container }) };
	const unmount = (node) => {
		if (!node) return;
		node.children.forEach(unmount);
		node.hooks.forEach((slot) => slot?.cleanup?.());
		node.dom?.remove();
	};
	const domNodes = (nodes) => nodes.flatMap((node) => !node || node.type === Portal ? [] : node.dom ? [node.dom] : domNodes(node.children));
	const sync = (parent, children) => children.forEach((child, i) => {
		if (parent.childNodes[i] !== child) parent.insertBefore(child, parent.childNodes[i] ?? null);
	});
	const list = (old, vnodes, svg) => {
		const id = (value, i) => value?.key === null || value?.key === undefined ? `i${i}` : `k${value.key}`;
		const previous = new Map(old.map((node, i) => [id(node, i), node]));
		const next = vnodes.map((vnode, i) => {
			const node = previous.get(id(vnode, i));
			previous.delete(id(vnode, i));
			return update(node, vnode, svg);
		});
		previous.forEach(unmount);
		return next;
	};
	const setProps = (dom, props, before) => {
		for (const name of new Set([...Object.keys(before), ...Object.keys(props)])) {
			const value = props[name];
			if (["key", "ref", "children", "value"].includes(name)) continue;
			if (name.startsWith("on")) {
				const event = name === "onChange" ? (dom.tagName === "SELECT" ? "change" : "input") : name.slice(2).toLowerCase();
				dom[`on${event}`] = value ?? null;
			} else if (name === "style") {
				dom.removeAttribute("style");
				for (const [key, entry] of Object.entries(value ?? {})) {
					dom.style[key] = typeof entry === "number" && !["opacity", "zIndex", "fontWeight", "lineHeight"].includes(key) ? `${entry}px` : entry;
				}
			} else {
				const attribute = name === "className" ? "class" : name;
				if (value === null || value === undefined || value === false) dom.removeAttribute(attribute);
				else dom.setAttribute(attribute, String(value));
			}
		}
	};
	const update = (old, vnode, svg) => {
		if (vnode === null || vnode === undefined || typeof vnode === "boolean") {
			unmount(old);
			return null;
		}
		if (Array.isArray(vnode)) vnode = { type: Fragment, key: null, props: {}, children: vnode };
		else if (typeof vnode !== "object") vnode = { type: "#text", key: null, text: String(vnode) };
		if (old && (old.type !== vnode.type || old.key !== vnode.key)) {
			unmount(old);
			old = null;
		}
		const node = old ?? { type: vnode.type, key: vnode.key, children: [], hooks: [], props: {}, dom: null };
		if (vnode.type === "#text") {
			node.dom ??= document.createTextNode("");
			if (node.dom.nodeValue !== vnode.text) node.dom.nodeValue = vnode.text;
		} else if (typeof vnode.type === "function") {
			hooks = node.hooks;
			cursor = 0;
			const output = vnode.type({ ...vnode.props, children: vnode.children });
			node.children = list(node.children, [output], svg);
		} else if (typeof vnode.type === "symbol") {
			node.children = list(node.children, vnode.children, svg);
			if (vnode.type === Portal) {
				for (const child of domNodes(node.children)) if (child.parentNode !== vnode.container) vnode.container.append(child);
			}
		} else {
			const inSvg = svg || vnode.type === "svg";
			node.dom ??= inSvg ? document.createElementNS("http://www.w3.org/2000/svg", vnode.type) : document.createElement(vnode.type);
			node.children = list(node.children, vnode.children, inSvg);
			setProps(node.dom, vnode.props, node.props);
			node.props = vnode.props;
			sync(node.dom, domNodes(node.children));
			if (vnode.props.value !== undefined) node.dom.value = vnode.props.value;
			if (vnode.props.ref) vnode.props.ref.current = node.dom;
		}
		return node;
	};
	const render = (vnode, container) => {
		root = { vnode, container, node: null };
		commit();
	};
	return { react, reactDom, render };
}

/** Opens the popup, switches to the price history and measures it. */
async function historyChecks(data, scenario, runtime, api) {
	const failures = [], observations = [];
	let assertions = 0;
	const check = (condition, name) => { assertions++; if (!condition) failures.push(name); };
	const settle = async () => { for (let i = 0; i < 6; i++) await new Promise((resolve) => setTimeout(resolve, 0)); };
	const locale = scenario.lang;
	const dictionary = api[locale];
	const money = { CNY: 0, USD: 0 };
	const scope = { status: "ready", cumulative: money, today: money, pricingKnown: true, usageKnown: true };
	const payload = api.parseUsageScopes({ date: "2026-12-24", timeZone: "Europe/Paris", generatedAt: 1, session: scope,
		tree: { ...scope, complete: true, hasDescendants: false, observedPricingKnown: true, observedUsageKnown: true,
			subagentsAggregate: scope, diagnostics: {} }, local: scope });
	const entry = { sessionId: "ui01", listeners: new Set() };
	for (const part of ["session", "tree", "local"]) {
		Object.assign(entry, { [`${part}Revision`]: 0, [`${part}Value`]: payload, [`${part}Refreshing`]: false,
			[`${part}Error`]: null, [`${part}Release`]: null });
	}
	api.usageScopesEntries.set("ui01", entry);
	let historyCalls = 0;
	api.bindUsageScopesRpc(() => new Promise(() => {}));
	api.bindPriceHistoryRpc(async () => {
		historyCalls += 1;
		if (scenario.route === "missing") throw new Error("transport failure: HTTP 404");
		return { ok: true, value: data.history };
	});
	runtime.render(runtime.react.createElement(api.BillingStatus, {
		sessionId: "ui01",
		t: (key, values = {}) => (dictionary[key] ?? key).replace(/\{(\w+)\}/g, (_match, name) => String(values[name] ?? "")),
		useProjection: (name) => name === "billingLedger"
			? { enabled: true, balanceEnabled: false, currencies: ["CNY", "USD"], peakHours: [], publicHolidaySpans: [],
				cumulative: money, today: money, pricingKnown: true, usageKnown: true, reasoningReported: null }
			: { next: null, lastUsed: { model: scenario.sessionModel ?? "deepseek-v4-pro" } }
	}), document.querySelector("#root"));
	const panel = () => document.querySelector(".dsh-us-detail");
	const one = (selector) => panel()?.querySelector(selector);
	const all = (selector) => [...panel().querySelectorAll(selector)];
	const rect = (element) => element.getBoundingClientRect();
	const lines = (element) => {
		const range = document.createRange();
		range.selectNodeContents(element);
		return new Set([...range.getClientRects()].map((line) => Math.round(line.top))).size;
	};
	const choose = async (filter, value) => {
		const select = one(`select[data-filter="${filter}"]`);
		select.value = value;
		select.dispatchEvent(new Event("change"));
		await settle();
	};
	const layout = (label) => {
		const box = panel(), bounds = rect(box);
		check(bounds.left >= 0 && bounds.right <= innerWidth + 0.5, `${label}: popup inside the viewport`);
		check(box.scrollWidth <= box.clientWidth, `${label}: no horizontal overflow in the popup`);
		const outside = all("*").filter((element) => !element.closest("svg,.dsh-us-sr") && rect(element).width > 0
			&& (rect(element).right > bounds.right - 1 || rect(element).left < bounds.left));
		check(outside.length === 0, `${label}: nothing outside the popup: ${outside.map((element) => element.className || element.tagName)}`);
		const clipped = all("div,span,h2,p,li,th,td,caption,button,a").filter((element) => !element.closest(".dsh-us-sr")
			&& element.clientWidth > 0 && element.scrollWidth > element.clientWidth + 1);
		check(clipped.length === 0, `${label}: no clipped text: ${clipped.map((element) => `${element.className || element.tagName}=${element.textContent.slice(0, 30)}`)}`);
	};

	const trigger = document.querySelector("[data-usage-scope-zone]");
	trigger.click();
	await settle();
	// The popup stays hidden until it is positioned, on an animation frame.
	for (let i = 0; i < 200 && panel() && getComputedStyle(panel()).visibility !== "visible"; i++) {
		await new Promise((resolve) => setTimeout(resolve, 16));
	}
	check(Boolean(panel()) && getComputedStyle(panel()).visibility === "visible", "the popup is shown");
	if (scenario.placement) {
		// A trigger at the foot of a low window, so that the popup reaches as high as it may.
		const minTop = (scenario.titlebar ?? 0) + 12;
		const measure = async (label) => {
			await settle();
			// The popup is positioned again on an animation frame.
			await new Promise((resolve) => setTimeout(resolve, 64));
			const box = rect(panel());
			check(Math.abs(box.top - minTop) < 0.5, `${label}: popup starts at ${minTop}px, not ${box.top}px`);
			check(box.bottom <= rect(trigger).top - 7.5, `${label}: popup ends above the trigger`);
			for (const control of all("button,select,input,a")) {
				control.scrollIntoView({ block: "nearest" });
				const area = rect(control);
				check(area.top >= minTop && area.bottom <= rect(panel()).bottom + 0.5,
					`${label}: ${control.textContent || control.tagName} is below the title bar and inside the popup`);
			}
			panel().scrollTop = 0;
		};
		await measure("usage");
		one('[data-action="history"]').click();
		await settle();
		await measure("price history");
		return { failures, observations, assertions };
	}
	check(historyCalls === 0, "opening the popup requests no price history");
	if (scenario.stop === "usage") return { failures, observations, assertions };
	const usageWidth = rect(panel()).width;
	one('[data-action="history"]').click();
	await settle();
	check(document.activeElement === one('[data-action="back"]'), "focus is on Back after switching");
	check(historyCalls === 1, "one request after switching");
	if (scenario.route === "missing") {
		check(Boolean(one('[role="alert"]')) && Boolean(one(".dsh-us-retry")), "a missing route shows a retry");
		layout("missing route");
		if (scenario.stop) return { failures, observations, assertions };
		one(".dsh-us-retry").click();
		await settle();
		check(historyCalls === 2 && document.activeElement === panel(), "retry asks again and keeps focus in the popup");
		one('[data-action="back"]').click();
		await settle();
		check(Boolean(one(".dsh-us-detail-grid")), "usage works after a failed history request");
		return { failures, observations, assertions };
	}
	check(Math.abs(rect(panel()).width - usageWidth) < 0.5, "both views have the popup width");
	const models = scenario.model ? [scenario.model] : ["deepseek-flash", "deepseek-v4-pro", "my-model", "cny-only"];
	for (const model of models) {
		for (const currency of scenario.currency ? [scenario.currency] : ["CNY", "USD"]) {
			const label = `${locale}/${scenario.theme}/${innerWidth}/${model}/${currency}`;
			await choose("model", model);
			await choose("currency", currency);
			const history = data.history.models.find((entry) => entry.id === model);
			layout(label);
			const charts = all(".dsh-us-chart-plot").map(rect);
			check(charts.length === 3 && charts.every((chart) => chart.width >= 180 && chart.height >= 55), `${label}: three readable charts`);
			check(charts.every((chart) => Math.abs(chart.left - charts[0].left) < 0.5 && Math.abs(chart.width - charts[0].width) < 0.5),
				`${label}: common time axis`);
			check(charts.every((chart, i) => i === 0 || chart.top >= charts[i - 1].bottom), `${label}: charts do not overlap`);
			const axisLabels = all(".dsh-us-chart-max");
			check(axisLabels.every((element) => lines(element) === (element.textContent ? 1 : 0) && rect(element).left >= rect(element.parentElement).left - 0.5),
				`${label}: price axis labels fit`);
			const ticks = all(".dsh-us-time-tick,.dsh-us-time-all").map(rect);
			check(ticks.length > 0 && ticks.length <= 3 && ticks.every((tick, i) => (i === 0 || tick.left >= ticks[i - 1].right + 4)
				&& tick.left >= charts[0].left - 0.5 && tick.right <= charts[0].right + 0.5), `${label}: time labels fit and do not overlap`);
			const peak = getComputedStyle(one(".dsh-us-line-peak")), valley = getComputedStyle(one(".dsh-us-line-valley"));
			check(peak.strokeDasharray === "none" && valley.strokeDasharray !== "none"
				&& parseFloat(peak.strokeWidth) >= 3 * parseFloat(valley.strokeWidth) && peak.stroke !== "none",
				`${label}: peak and off-peak differ without colour`);
			check(all(".dsh-us-history-table tbody").length === history.periods.length, `${label}: one table group per period`);
			const numbers = all(".dsh-us-history-table td,.dsh-us-selection-value");
			check(numbers.every((element) => lines(element) === 1), `${label}: prices are not broken over lines`);
			const missing = history.periods.reduce((total, period) => total + Object.values(period.prices[currency])
				.filter((price) => price === null).length * 3, 0);
			check(all(".dsh-us-history-table td").filter((cell) => cell.textContent === dictionary["usageScope.history.unknown"]).length === missing,
				`${label}: unknown exactly where the data has no price`);
			const unpriced = history.periods.every((period) => Object.values(period.prices[currency]).every((price) => price === null));
			check(all(".dsh-us-chart-empty").length === (unpriced ? 3 : 0), `${label}: a chart without any price says so`);
			check(all("[data-notice]").length === history.notices.length, `${label}: notes of this model only`);
			check(all(".dsh-us-link").length === (history.custom ? 0 : history.periods.length + history.notices.length), `${label}: links`);
			const heights = [];
			const slider = one('input[type="range"]');
			for (let index = 0; slider && index < history.periods.length; index++) {
				slider.value = String(index);
				slider.dispatchEvent(new Event("input"));
				await settle();
				heights.push(rect(one(".dsh-us-selection")).height);
				check(one(".dsh-us-chart-selected").getAttribute("x") !== null, `${label}: selected period is marked`);
			}
			check(heights.every((height) => Math.abs(height - heights[0]) < 0.5), `${label}: reading a period does not move the content: ${heights}`);
			if (slider) {
				const plot = one(".dsh-us-chart-plot"), area = rect(plot);
				// A period of one day is at most about two pixels wide; the slider reaches each one.
				plot.dispatchEvent(new PointerEvent("pointermove", { clientX: area.left, bubbles: true }));
				await settle();
				check(one('input[type="range"]').value === "0", `${label}: pointer reads the first period`);
				plot.dispatchEvent(new PointerEvent("pointerdown", { clientX: area.right - 1, bubbles: true }));
				await settle();
				check(one('input[type="range"]').value === String(history.periods.length - 1) && Boolean(panel()),
					`${label}: pointer reads the latest period and keeps the popup open`);
			}
			observations.push({ label, popup: rect(panel()).width, plot: charts[0].width, contentHeight: panel().scrollHeight });
		}
	}
	if (scenario.stop) return { failures, observations, assertions };
	one('[data-action="back"]').click();
	await settle();
	check(document.activeElement === one('[data-action="history"]') && Boolean(one(".dsh-us-detail-grid")), "Back returns to usage and to the entry button");
	layout("usage after Back");
	document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
	await settle();
	check(!panel() && document.activeElement === trigger, "Escape closes and returns focus to the trigger");
	return { failures, observations, assertions };
}

// DSH design tokens, resolved from design-platform.css of DSH 0.3.0-rc.4.
const themes = {
	light: { bg: "rgb(255,255,255)", "bg-overlay": "rgb(233,236,242)", "bg-layer-2": "rgb(255,255,255)", "border-l1": "rgba(0,0,0,.04)",
		"border-l2": "rgba(0,0,0,.1)", "brand-primary": "rgb(15,17,21)", "label-primary": "rgb(15,17,21)", "label-secondary": "rgb(97,102,107)",
		"state-warn-primary": "rgb(245,158,11)", "state-error-primary": "rgb(236,19,19)" },
	dark: { bg: "rgb(21,21,23)", "bg-overlay": "rgb(97,102,107)", "bg-layer-2": "rgb(44,44,46)", "border-l1": "rgba(255,255,255,.06)",
		"border-l2": "rgba(255,255,255,.12)", "brand-primary": "rgb(249,250,251)", "label-primary": "rgb(249,250,251)",
		"label-secondary": "rgb(207,211,214)", "state-warn-primary": "rgb(245,158,11)", "state-error-primary": "rgb(242,90,90)" }
};
const themeCss = Object.entries(themes).map(([name, tokens]) =>
	`body[data-theme="${name}"]{color-scheme:${name};background:${tokens.bg};color:${tokens["label-primary"]};${Object.entries(tokens)
		.map(([key, value]) => key === "bg" ? "" : `--dsw-alias-${key}:${value}`).filter(Boolean).join(";")}}`).join("\n");
const historyData = {
	sourceSha256,
	history: priceHistory(mergePricing({ "cny-only": {
		cny: { peak: { cacheHit: 1, cacheMiss: 2, output: 3 }, valley: { cacheHit: 1, cacheMiss: 2, output: 3 } }
	}, "my-model": {
		cny: { peak: { cacheHit: 0.04, cacheMiss: 2, output: 8 }, valley: { cacheHit: 0.02, cacheMiss: 1 } },
		usd: { peak: { cacheHit: 0.006, cacheMiss: 0.3, output: 1.2 }, valley: { cacheHit: 0.003, cacheMiss: 0.15, output: 0.6 } }
	} }), ["CNY", "USD"])
};
const inline = (text) => text.replace(/<\/script/gi, "<\\/script");
// One document per scenario. Without an injected scenario it reads the query
// string, so that the same file can be opened for screenshots.
const historyPageTemplate = `<!doctype html><meta charset="utf-8"><title>Price history layout check</title>
<style>body{margin:0;min-height:100vh;font:14px system-ui,"Segoe UI",sans-serif}#root{width:min(100%,720px);margin:0 auto;padding-top:8px}
${themeCss}</style><body><div id="root" data-composer-dock></div>
<script>${inline(`
(async () => {
	const scenario = __SCENARIO__ ?? Object.fromEntries(new URLSearchParams(location.search));
	scenario.lang ??= "en";
	scenario.theme ??= "light";
	document.body.dataset.theme = scenario.theme;
	if (scenario.placement) document.querySelector("#root").style.cssText = "position:fixed;left:0;right:0;bottom:0";
	if (scenario.titlebar) {
		// What the DSH Desktop preload puts on the root element on Windows.
		document.documentElement.dataset.windowsTitlebar = "";
		document.documentElement.style.setProperty("--dsh-windows-titlebar-height", scenario.titlebar + "px");
	}
	const runtime = (${miniReact.toString()})(document);
	let api;
	window.__ModuleLoader__ = { load: ({ factory }) => { api = factory((name) => name === "react" ? runtime.react : runtime.reactDom).__history; } };
	const code = document.querySelector("#client").textContent;
	new Function(code)();
	let result;
	try {
		result = await (${historyChecks.toString()})(${JSON.stringify(historyData)}, scenario, runtime, api);
	} catch (error) {
		result = { failures: ["exception: " + error.stack], observations: [], assertions: 0 };
	}
	window.__result = result;
	if (window.parent !== window) window.parent.postMessage(result, "*");
})();
`)}</script></body>`;
const historyClient = source.replace("\n\t\tfunction apply(ctx)",
	"\n\t\texports.__history = { BillingStatus, usageScopesEntries, parseUsageScopes, zh, en, bindUsageScopesRpc(fn) { callGetUsageScopes = fn; }, bindPriceHistoryRpc(fn) { callGetPriceHistory = fn; } };\n\t\tfunction apply(ctx)");
// The client source is carried as inert text and evaluated by the page script.
const historyPage = historyPageTemplate.replace("<script>", () => `<script type="text/plain" id="client">${inline(historyClient)}</script><script>`);
new vm.Script(historyPage.slice(historyPage.lastIndexOf("<script>") + 8, historyPage.lastIndexOf("</script>")).replace("__SCENARIO__", "null"));

const historyScenarios = [1024, 344].flatMap((width) => ["light", "dark"].flatMap((theme) => ["zh", "en"].map((lang) => ({ width, theme, lang }))))
	.concat([{ width: 344, theme: "light", lang: "en", route: "missing" }, { width: 1024, theme: "dark", lang: "zh", route: "missing" }])
	// Placement under the Windows Desktop title bar and without one. The window is low enough
	// for both views, without token rows here, to reach as high as they may.
	.concat([0, 40].map((titlebar) => ({ width: 520, height: 440, theme: "light", lang: "zh", placement: true, titlebar })));

test("price history renders in a real browser at both popup widths, themes and languages", async (t) => {
	assert.notEqual(historyClient, source);
	const work = path.join(root, ".work");
	await mkdir(work, { recursive: true });
	const directory = await mkdtemp(path.join(work, "price-history-browser-"));
	// Opened directly, the page takes its scenario from the query string.
	await writeFile(path.join(directory, "history-page.html"), historyPage.replace("__SCENARIO__", "null"));
	const runner = `const page = ${JSON.stringify(historyPage).replace(/</g, "\\u003c")};
const scenarios = ${JSON.stringify(historyScenarios)};
const results = [];
const next = (index) => {
	if (index === scenarios.length) {
		document.querySelector("#results").textContent = JSON.stringify(results);
		return;
	}
	const frame = document.createElement("iframe");
	frame.style.cssText = "width:" + scenarios[index].width + "px;height:" + (scenarios[index].height || 900) + "px;border:0";
	addEventListener("message", (event) => {
		results.push({ scenario: scenarios[index], ...event.data });
		frame.remove();
		next(index + 1);
	}, { once: true });
	frame.srcdoc = page.replace("__SCENARIO__", () => JSON.stringify(scenarios[index]));
	document.body.append(frame);
};
next(0);`;
	const file = path.join(directory, "history-fixture.html");
	await writeFile(file, `<!doctype html><meta charset="utf-8"><body><pre id="results"></pre><script>${runner}</script></body>`);
	const executable = findBrowser(directory);
	if (!executable) {
		if (process.env.DUS_BROWSER_EXECUTABLE) assert.fail("Configured DUS_BROWSER_EXECUTABLE could not run");
		t.skip(`No Chromium-family executable; set DUS_BROWSER_EXECUTABLE or open ${file} in a browser`);
		return;
	}
	const run = spawnSync(executable, ["--headless=new", "--disable-gpu", "--disable-background-networking",
		"--disable-component-update", "--no-first-run", "--no-default-browser-check", "--disable-extensions",
		...(process.getuid?.() === 0 ? ["--no-sandbox"] : []), `--user-data-dir=${path.join(directory, "profile")}`,
		"--window-size=1280,1000", "--virtual-time-budget=20000", "--dump-dom", pathToFileURL(file).href],
	{ encoding: "utf8", timeout: 60000, maxBuffer: 32 * 1024 * 1024 });
	await writeFile(path.join(directory, "browser-stderr.txt"), run.stderr ?? "");
	assert.equal(run.status, 0, run.error?.message ?? run.stderr);
	const raw = run.stdout.match(/<pre id="results">([^<]*)<\/pre>/)?.[1];
	assert.ok(raw, "browser completed every scenario");
	const results = JSON.parse(raw.replace(/&quot;/g, '"').replace(/&gt;/g, ">").replace(/&lt;/g, "<").replace(/&amp;/g, "&"));
	await writeFile(path.join(directory, "history-results.json"), JSON.stringify(results, null, 2) + "\n");
	assert.deepEqual(results.flatMap((result) => result.failures.map((failure) => `${JSON.stringify(result.scenario)} ${failure}`)), []);
	assert.equal(results.length, historyScenarios.length);
	// Four models in two currencies in each of the eight width/theme/language scenarios.
	assert.equal(results.reduce((total, result) => total + result.observations.length, 0), 64);
	assert.deepEqual([...new Set(results.flatMap((result) => result.observations.map((entry) => entry.popup)))].sort(), [320, 600]);
});
