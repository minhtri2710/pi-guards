import assert from "node:assert/strict";
import test from "node:test";
import { GUARDS_KEY, WORKER_MCP_KEY, type GuardsHost } from "@minhtri2710/pi-durable-shared/guards-host";

// The contract's types and keys live in pi-durable-shared, which every host imports too; this pins what pi-guards publishes under them.
test("the published guards host exposes exactly the version-1 contract", async () => {
  const { default: guards } = await import("./index.ts");
  guards({ on: () => {}, registerCommand: () => {}, registerMessageRenderer: () => {}, registerFlag: () => {}, getFlag: () => undefined, appendEntry: () => {} } as any);
  const host = (globalThis as Record<symbol, GuardsHost | undefined>)[GUARDS_KEY]!;
  assert.equal(host.version, 1);
  assert.deepEqual(Object.keys(host).sort(), ["closed", "decide", "extensions", "opened", "pending", "subscribe", "version", "watch"]);
  // A host declares the prefixes of the automated user messages it writes; the same declaration shares one extension.
  const prefixes = { untrustedPrefixes: ["[gate] "] };
  assert.equal(host.extensions("contract", prefixes), host.extensions("contract", { untrustedPrefixes: ["[gate] "] }));
  assert.notEqual(host.extensions("contract", prefixes), host.extensions("contract"));
});

test("the shared keys are the names other Pi extensions and an older loaded copy find the state under", () => {
  assert.equal(GUARDS_KEY, Symbol.for("pi-guards.host"));
  assert.equal(WORKER_MCP_KEY, Symbol.for("pi-worker-mcp"));
});
