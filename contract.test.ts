import assert from "node:assert/strict";
import test from "node:test";
import { GUARDS_KEY, type GuardsHost } from "./registry.ts";

// Hosts (pi-teamwork, pi-swarm) re-declare this contract because the packages install standalone; the exact key set
// is pinned here, and the consumers' guards-contract tests link their copies against it.
test("the published guards host exposes exactly the version-1 contract", async () => {
  const { default: guards } = await import("./index.ts");
  guards({ on: () => {}, registerCommand: () => {}, registerMessageRenderer: () => {}, registerFlag: () => {}, getFlag: () => undefined, appendEntry: () => {} } as any);
  const host = (globalThis as Record<symbol, GuardsHost | undefined>)[GUARDS_KEY]!;
  assert.deepEqual(Object.keys(host).sort(), ["closed", "decide", "extensions", "opened", "pending", "subscribe", "version", "watch"]);
  // A host declares the prefixes of the automated user messages it writes; the same declaration shares one extension.
  const prefixes = { untrustedPrefixes: ["[gate] "] };
  assert.equal(host.extensions("contract", prefixes), host.extensions("contract", { untrustedPrefixes: ["[gate] "] }));
  assert.notEqual(host.extensions("contract", prefixes), host.extensions("contract"));
});
