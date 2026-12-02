import assert from "node:assert/strict";
import test from "node:test";
import { GUARDS_KEY } from "./registry.ts";

// BB's pi provider runs each session as a child with BB_PI_BRIDGE_CHANNEL set.
test("under BB the guards stay off: no hook, command or guards host", async () => {
  process.env.BB_PI_BRIDGE_CHANNEL = "/tmp/bb-pi-x/channel.sock";
  const { default: guards } = await import("./index.ts");
  const calls: string[] = [];
  const record = (name: string) => () => void calls.push(name);
  guards({ on: record("on"), registerCommand: record("registerCommand"), registerMessageRenderer: record("registerMessageRenderer") } as any);
  assert.deepEqual(calls, []);
  assert.equal((globalThis as Record<symbol, unknown>)[GUARDS_KEY], undefined);
});
