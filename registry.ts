import type { defineSignal, Extension, Harness, SignalResult } from "@earendil-works/pi-durable";

/**
 * The contract between pi-guards and the Pi extensions that run Durable workers, kept on globalThis so neither
 * package imports the other. A host reads it when it opens its Harness and installs `extensions(name)` there, selecting
 * them in each worker's `extensions`. It calls
 * `opened(name, harness, defineSignal)` with its own pi-durable's `defineSignal`, which the guards answer through, and
 * `closed(name)`, so the guards can list and answer parked approvals; `name` prefixes task ids, as in `teamwork:12`.
 * `pending(name)` lists a host's parked calls, so it can show which worker waits on what, `subscribe(name, listener)`
 * tells it when that list changes, and `decide(name, taskId, ...)` answers one, as `/guards-approve` and `/guards-deny` do. Aborting a worker's
 * conversation ends its parked call, so a host's cancel needs no answer. The guards are safety only: reviews and tests of
 * a worker's work belong to the host.
 */
export type GuardsHost = {
  readonly version: 1;
  /**
   * The guards for one host's Harness; the names are the same for every host. `untrustedPrefixes` are prefixes of
   * user-role messages in a worker's conversation that the host writes itself (gate feedback, peer posts): they are not
   * the human's intent, so the models that judge a call never read them as such. The same host and prefixes give the same guards.
   */
  extensions(host: string, options?: { untrustedPrefixes?: readonly string[] }): readonly Extension[];
  opened(host: string, harness: Harness, signals: typeof defineSignal): void;
  closed(host: string): void;
  /** The host's parked calls as last seen in its task graph. */
  pending(host: string): readonly ParkedCall[];
  /** Calls `listener` after each change of `pending(host)`; returns the unsubscribe. */
  subscribe(host: string, listener: () => void): () => void;
  decide(host: string, taskId: number, allow: boolean, note?: string): Promise<SignalResult>;
  /**
   * Held while the host shows and answers its own parked calls, as an open pane: the guards open no prompt for them and
   * close an open one, since a prompt would take the keyboard from the pane. Releasing asks for the calls still parked.
   */
  watch(host: string): () => void;
};
export type ParkedCall = { readonly taskId: number; readonly conversationId: number; readonly command: string; readonly reason: string };

export const GUARDS_KEY = Symbol.for("pi-guards.host");

export function publishGuards(host: GuardsHost) {
  (globalThis as Record<symbol, unknown>)[GUARDS_KEY] = host;
}
