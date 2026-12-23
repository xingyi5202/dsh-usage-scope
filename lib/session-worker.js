/**
 * dsh-usage-scope — one read-only process for stored Session logs.
 *
 * It mounts the Host's own DSH packages over the Session root and opens each
 * log through DSH's public read-only Session data service. DSH locates,
 * decodes, migrates and validates; this file only folds the events that DSH
 * returns. Only that fold, the header fields to compare and the names of the
 * loaded files leave the process. Every failure is reported without details,
 * and the Host then reads that log itself.
 */
import { once } from "node:events";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";
import { mergePricing } from "./pricing.js";
import { aggregateSessionUsage, dateKeyFormatter } from "./session-usage.js";

// The Host may be gone without having ended this process.
process.on("disconnect", () => process.exit());

// The Host verifies every file that is loaded from here on.
const loaded = new Set();
let reported = 0;
registerHooks({
	resolve(specifier, context, next) {
		const target = next(specifier, context);
		if (target.url.startsWith("file:")) loaded.add(fileURLToPath(target.url));
		return target;
	}
});
const report = (message) => {
	const files = [...loaded].slice(reported);
	reported += files.length;
	process.send({ ...message, files });
};

const [{ modules, root, compression, projectedTypes, date, timeZone, peakHours, currencies, overridePricing }] = await once(process, "message");
const { Context } = await import(modules.cordis);
const { SessionStore } = await import(modules.store);
const { PersistedSessionDataService } = await import(modules.data);
const persistencePlugin = await import(modules.persistence);

const ctx = new Context();
for (const [plugin, config] of [[SessionStore], [PersistedSessionDataService], [persistencePlugin, { root, compression }]]) {
	await ctx.plugin(plugin, config).await();
}
const sessions = ctx.get("sessionData");
const persistence = ctx.get("sessionPersistence");
const formatter = dateKeyFormatter(timeZone);
const table = mergePricing(overridePricing);
// The Host interprets events of these types with plugin code that is not
// loaded here, so a log that contains one is left to the Host.
const projected = new Set(projectedTypes);

async function read({ id, path }) {
	const data = await sessions.open(id, { mode: "read" });
	try {
		const { id: found, createdAt, cwd, parentSession, isSeeded, delegationDepth } = data.header;
		// DSH derives this path from the header. It has to be the listed file.
		if (persistence.locate(data.header).path !== path) return null;
		const events = await data.readEvents();
		if (projected.size && events.some((event) => projected.has(event.type))) return null;
		return {
			header: { id: found, createdAt, cwd, parentSession, isSeeded, delegationDepth },
			usage: aggregateSessionUsage({ events, inheritedEventCount: data.inheritedEventCount },
				date, formatter, peakHours, currencies, table)
		};
	} finally { await data.close?.(); }
}

process.on("message", async (job) => report({ id: job.id, result: await read(job).catch(() => null) }));
report({});
