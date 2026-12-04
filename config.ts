import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import { defineDoc, LiveDoc, ToolResultEntry, type ConversationId, type HookApi, type Tx } from "@earendil-works/pi-durable";
import { bashWritesFiles } from "./risk.ts";

export type GuardConfig = { review?: boolean; testCommand?: string };
/** Per-conversation guard choices, written when the host creates the worker. */
export const Guards = defineDoc<GuardConfig & Record<string, JsonValue>>({ kind: "guards.config", version: 1, scope: "conversation", history: "latest", fork: "current", initial: () => ({}), checkpointWhen: () => false });
/**
 * Fix runs the tests asked for in a row, and the run they count in (its `LiveRun.first`, which a continuation keeps): a
 * run whose continuation was dropped, for a queued input, leaves a count that no later run reads.
 */
export const Fixes = defineDoc<{ fixes: number; run?: number } & Record<string, JsonValue>>({ kind: "guards.tests.fixes", version: 1, scope: "conversation", history: "latest", fork: "initial", initial: () => ({ fixes: 0 }), checkpointWhen: () => false });
const EDIT_TOOLS = new Set(["edit", "write"]);

/** The conversation's running run, as its first entry; a count kept for another run reads as 0. */
export async function runOf(api: Pick<HookApi, "snapshot" | "conversationId">, context: Context) {
  return (await api.snapshot(LiveDoc, api.conversationId, context))?.run?.first;
}
// A run without a recorded first entry still counts against the one before it, so the limits always bound a loop.
export const countIn = (state: { run?: number } | undefined, count: number | undefined, run: number | undefined) => state && state.run === run ? count ?? 0 : 0;

/** `init` for `createConversation()`: stores the worker's guard choices in its creating commit. */
export function guardInit(config: GuardConfig) {
  return async (tx: Tx, conversationId: ConversationId) => {
    const doc = await tx.doc(Guards, conversationId);
    // Both fields are set, so a fork given only one does not keep the other from its parent.
    if (config.review) doc.review = true; else delete doc.review;
    if (config.testCommand?.trim()) doc.testCommand = config.testCommand.trim(); else delete doc.testCommand;
  };
}

/** True when the tests decide this answer: a test command, and an edit this run or a fix the tests asked for. */
export async function testsCheck(api: HookApi, context: Context) {
  if (!(await api.snapshot(Guards, api.conversationId, context))?.testCommand) return false;
  const fixes = await api.snapshot(Fixes, api.conversationId, context);
  if (countIn(fixes, fixes?.fixes, await runOf(api, context)) > 0) return true;
  return editedThisRun(api, context);
}

/** A script's bash row keeps its arguments as JSON cut at 200 characters: a cut one cannot be read, so it counts as writing. */
function nestedBashWrites(args: unknown) {
  try { return bashWritesFiles(String((JSON.parse(String(args)) as { command?: unknown }).command ?? "")); } catch { return true; }
}

/** True when the running run, from its first entry, holds a successful edit, write, or file-writing bash call: for `onYield`, before its answer. */
export async function editedThisRun(api: HookApi, context: Context) {
  const first = await runOf(api, context);
  // A run records its first entry at its first tool-calling answer; without one it called no tool.
  if (first === undefined) return false;
  const bashCommands = new Map<string, string>();
  const resultBashIds = new Set<string>();
  let cursor;
  do {
    const page = await api.entries({ minEntryId: first, order: "ascending" }, 500, cursor, context);
    for (const entry of page.items) {
      const message = entry.model?.[0];
      if (ToolResultEntry.is(entry) && message?.role === "toolResult" && message.toolName === "codemode") {
        // A script's nested calls leave no entries of their own, only rows in its result's details; a row that succeeded counts even when the script then failed.
        const rows = (message.details as { calls?: { name?: unknown; args?: unknown; status?: unknown }[] } | undefined)?.calls;
        if (rows?.some((row) => row.status === "ok" && (EDIT_TOOLS.has(String(row.name)) || (row.name === "bash" && nestedBashWrites(row.args))))) return true;
      } else if (ToolResultEntry.is(entry) && message?.role === "toolResult") {
        // A failed bash call may still have written files; a failed edit or write did not.
        if (!message.isError && EDIT_TOOLS.has(message.toolName)) return true;
        if (message.toolName === "bash" && typeof message.toolCallId === "string") {
          const cmd = bashCommands.get(message.toolCallId);
          if (cmd !== undefined) { if (bashWritesFiles(cmd)) return true; }
          else resultBashIds.add(message.toolCallId);
        }
      } else if (message?.role === "assistant" && Array.isArray(message.content)) {
        for (const part of message.content) {
          if (part.type === "toolCall" && part.name === "bash" && typeof part.id === "string") {
            const cmd = String((part.arguments as { command?: unknown } | undefined)?.command ?? "");
            if (resultBashIds.has(part.id)) { if (bashWritesFiles(cmd)) return true; }
            else bashCommands.set(part.id, cmd);
          }
        }
      }
    }
    cursor = page.next;
  } while (cursor);
  return false;
}
