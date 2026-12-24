import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const read = (path) => readFile(new URL(path, import.meta.url), "utf8");
const [packageJson, host, client, bundle] = await Promise.all([
	read("../package.json").then(JSON.parse),
	read("../lib/index.js"),
	read("../lib/client.js"),
	read("../cordis.patch.yml")
]);

test("package, Host, client, and bundle use the 0.12.0 identity", () => {
	assert.equal(packageJson.name, "dsh-usage-scope");
	assert.equal(packageJson.version, "0.12.0");
	assert.match(host, /export const name = "usage-scope"/);
	assert.match(client, /id: "dsh-usage-scope"/);
	assert.match(client, /const NS = "usage-scope"/);
	assert.match(client, /usageScope\.detail\.title/);
	assert.match(client, /id: "usage-scope-billing"/);
	assert.match(client, /data-usage-scope-zone/);
	assert.match(client, /dsh-us-pills/);
	assert.match(bundle, /id: usage-scope/);
	assert.match(bundle, /name: 'dsh-usage-scope'/);
	assert.doesNotMatch(`${host}\n${client}\n${bundle}`, /dsh-stats-decimal|stats-decimal|statsDecimal|dsh-sd-/);
});

test("all Host and client RPC pairs use the same new namespace", () => {
	for (const endpoint of ["getBalance", "getSessionDailyCost", "getUsageScopes", "getPriceHistory"]) {
		assert.ok(host.includes(`path: "/api/usage-scope/${endpoint}"`), `Host path ${endpoint}`);
		assert.ok(host.includes(`method !== "usage-scope/${endpoint}"`), `Host method ${endpoint}`);
		assert.ok(client.includes(`"usage-scope/${endpoint}"`), `client method ${endpoint}`);
	}
	assert.doesNotMatch(`${host}\n${client}`, /\/api\/stats-decimal|stats-decimal\/(getBalance|getSessionDailyCost|getUsageScopes|getPriceHistory)/);
});

test("public configuration and billing projection identities remain stable", () => {
	for (const key of ["enableCost", "cnyEnabled", "usdEnabled", "peakHours", "overridePricing", "balance", "localCache", "readWorkers"]) {
		assert.ok(host.includes(key), `configuration field ${key}`);
	}
	assert.match(host, /key: "billingLedger"/);
	assert.match(host, /stateVersion: 10/);
	assert.match(client, /useProjection\("billingLedger"\)/);
});
