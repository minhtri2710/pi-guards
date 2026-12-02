import assert from "node:assert/strict";
import test from "node:test";
import { GUARDS_KEY } from "./registry.ts";

// BB's pi provider starts each session with PI_BB_TOOLS_FILE set. Its own extension loads first and deletes
// BB_PI_BRIDGE_CHANNEL once it has read it, so that one is gone by the time the guards load.
test("under BB the guards stay off: no hook, command or guards host", async () => {
  process.env.PI_BB_TOOLS_FILE = "/tmp/bb-pi-x/pi-tools.json";
  delete process.env.BB_PI_BRIDGE_CHANNEL;
  const { default: guards } = await import("./index.ts");
  const calls: string[] = [];
  const record = (name: string) => () => void calls.push(name);
  guards({ on: record("on"), registerCommand: record("registerCommand"), registerMessageRenderer: record("registerMessageRenderer"), registerFlag: record("registerFlag") } as any);
  assert.deepEqual(calls, []);
  assert.equal((globalThis as Record<symbol, unknown>)[GUARDS_KEY], undefined);
});
