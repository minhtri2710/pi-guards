import { defineEntry, type ConversationId, type defineSignal, type Extension, type Harness, type SignalResult, type Tx, type YieldDecision } from "@earendil-works/pi-durable";

/**
 * The contract between pi-guards and the Pi extensions that run Durable workers, kept on globalThis so neither
 * package imports the other. A host reads it when it opens its Harness, installs `extensions(name)` there, selects them
 * in each worker's `extensions`, and passes `init(config)` to `createConversation()`. It calls
 * `opened(name, harness, defineSignal)` with its own pi-durable's `defineSignal`, which the guards answer through, and
 * `closed(name)`, so the guards can list and answer parked approvals; `name` prefixes task ids, as in `teamwork:12`.
 * `pending(name)` lists a host's parked calls, so it can show which worker waits on what, `subscribe(name, listener)`
 * tells it when that list changes, and `decide(name, taskId, ...)` answers one, as `/guards-approve` and `/guards-deny` do. Aborting a worker's
 * conversation ends its parked call, so a host's cancel needs no answer.
 */
export type GuardsHost = {
  readonly version: 1;
  /** The guards for one host's Harness; the names are the same for every host. */
  extensions(host: string): readonly Extension[];
  init(config: { review?: boolean; testCommand?: string }): ((tx: any, conversationId: any) => Promise<void>) | undefined;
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

/** Starts every user message the guards send a worker back with: agent-controlled text, never the user's intent. */
export const GUARD_PREFIX = "[pi-guards] ";
/**
 * A display-only entry (no model message) after an answer that stood without passing: tests still failing after the
 * last fix, a reviewer that failed or gave no verdict, or the review limit. A host reads it to tell such an answer from
 * a pass; the task's result carries the same `note`.
 */
export const GuardNote = defineEntry<{ text: string }>("guards.note");
export async function noteOn(tx: Tx, conversationId: ConversationId, text: string): Promise<YieldDecision & { note: string }> {
  await tx.appendEntry(GuardNote, conversationId, { data: { text } });
  return { note: text };
}

export function publishGuards(host: GuardsHost) {
  (globalThis as Record<symbol, unknown>)[GUARDS_KEY] = host;
}
