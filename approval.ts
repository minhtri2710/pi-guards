import { createHash } from "node:crypto";
import { Type } from "typebox";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { AgentDoc, defineExtension, defineSignal, hook, ToolTask, type Extension, type Harness, type SignalResult, type SignalToken, type TaskGraph, type TaskId } from "@earendil-works/pi-durable";
import { textOf, uncommented, type AgentJudge, type AgentVerdict } from "./agent.ts";
import type { CalibrationInput } from "./calibration.ts";
import type { Judge, Verdict } from "./judge.ts";
import { ALWAYS_ASK, fileRisk, FILE_TOOLS, HARD_REASONS, MCP_REASON, riskOf } from "./risk.ts";

/** What flags a command or a file change and who may clear it. A gate reads them at each call, so a reloaded instance's apply. */
export type Rules = { riskOf(command: string, cwd?: string): string | undefined; fileRisk(tool: string, path: string, cwd?: string): string | undefined; judge?: Judge; agent?: AgentJudge; reviewer?: AgentJudge; off?: () => boolean; log?: (input: CalibrationInput, once?: string) => void };

/**
 * What a call does, as a person reads it and as the models do (`judged`, without the agent's shell comments), and why
 * it is flagged; undefined when it is not.
 */
export function flagged(rules: Pick<Rules, "riskOf" | "fileRisk">, tool: string, args: unknown, cwd?: string): { command: string; judged: string; reason: string } | undefined {
  const input = (args ?? {}) as { command?: unknown; path?: unknown; testCommand?: unknown; images?: unknown };
  if (SHELL_TOOLS.has(tool)) {
    const command = String(input.command ?? "");
    const reason = rules.riskOf(command, cwd);
    return reason ? { command, judged: uncommented(command), reason } : undefined;
  }
  if (FILE_TOOLS.has(tool)) {
    const path = String(input.path ?? "");
    const command = `${tool} ${path}`;
    const reason = rules.fileRisk(tool, path, cwd);
    return reason ? { command, judged: command, reason } : undefined;
  }
  if (TEST_COMMAND_TOOLS.has(tool) && typeof input.testCommand === "string" && input.testCommand.trim()) {
    const testCmd = input.testCommand.trim();
    const reason = rules.riskOf(testCmd, cwd);
    return reason ? { command: `${tool} testCommand: ${testCmd}`, judged: uncommented(testCmd), reason } : undefined;
  }
  if (tool === "generate_image" && Array.isArray(input.images)) {
    const hits: { img: string; reason: string }[] = [];
    for (const img of input.images) {
      if (typeof img !== "string") continue;
      const reason = rules.fileRisk("generate_image", img, cwd);
      if (reason) hits.push({ img, reason });
    }
    if (hits.length) {
      const chosen = hits.find((hit) => ALWAYS_ASK.has(hit.reason)) ?? hits.find((hit) => HARD_REASONS.has(hit.reason)) ?? hits[0]!;
      const command = `generate_image ${hits.map((hit) => hit.img).join(" ")}`;
      return { command, judged: command, reason: chosen.reason };
    }
  }
  return undefined;
}
/** Tools that run their `command` in a shell: Pi's own and pi-background's. */
// shortcut: PowerShell text is read by the bash rules, which know its programs (git, rm) but not its syntax; give it a reader of its own once Windows is supported.
const SHELL_TOOLS: ReadonlySet<string> = new Set(["bash", "powershell", "pi-background"]);
/** Tools whose `testCommand` parameter runs directly in a worker's shell after edits. */
const TEST_COMMAND_TOOLS: ReadonlySet<string> = new Set(["teamwork_workflow"]);
/** Only a shell or test command is its whole text, so only its approval may repeat: a file tool's key holds the path, not what is written. */
export const repeatableForSession = (tool: string) => SHELL_TOOLS.has(tool) || TEST_COMMAND_TOOLS.has(tool);
/** Pi names a server's tool `mcp__<server>__<tool>`; workers reach them only through pi-swarm and pi-teamwork's own connections. */
const isMcpTool = (tool: string) => tool.startsWith("mcp__");
/** A worker MCP tool its server marks `readOnlyHint`, as pi-swarm and pi-teamwork's connections publish them (mcp-tools.ts). */
const isReadOnlyMcp = (tool: string) => ((globalThis as Record<symbol, { readOnly?: ReadonlySet<string> } | undefined>)[Symbol.for("pi-worker-mcp")]?.readOnly?.has(tool)) === true;
const isGuardedTool = (tool: string) => isMcpTool(tool) || SHELL_TOOLS.has(tool) || FILE_TOOLS.has(tool) || TEST_COMMAND_TOOLS.has(tool) || tool === "generate_image";
export type ApprovalRequest = { taskId: number; conversationId: number; key: string; command: string; reason: string; until: number; advice?: string };
/** The answer to a parked call. Hosts build their own token from it (see `decide()`). */
export const APPROVAL_SIGNAL = { name: "guards.approval", version: 1, schema: Type.Object({ allow: Type.Boolean(), note: Type.Optional(Type.String()) }) };
export type Decision = { allow: boolean; note?: string };
/** Read and slept on inside the harness, which needs only its name and version. */
export const ApprovalDecision: SignalToken<Decision> = defineSignal(APPROVAL_SIGNAL);
const REQUEST_MEMO = "guards.approval.request.";
const VERDICT_MEMO = "guards.approval.verdict.";
const AGENT_MEMO = "guards.approval.agent.";
/** How many of a worker's latest entries are read for what it was asked to do. */
const INTENT_ENTRIES = 200;
export const WAIT_MS = 60 * 60 * 1000;

/**
 * Parks a worker's risky bash call until a person allows or denies it, or an hour passes. The call holds no process
 * while it waits and survives a restart; the request lives in the call's own memo, so `watchPending()` finds it
 * after a restart too. A `judge` that finds the command
 * routine lets it run without a person; its verdict is memoized, so a wake or restart does not ask again.
 */
export function createApprovalExtension(rules: () => Rules = () => ({ riskOf, fileRisk }), untrustedPrefixes: readonly string[] = []): Extension {
  return defineExtension({
    name: "guards.approval",
    hooks: [
      hook(ToolTask, {
        beforeTool: async (call, api, context) => {
          if (!isGuardedTool(call.name) || isReadOnlyMcp(call.name)) return undefined;
          const current = rules();
          const { judge, agent, reviewer } = current;
          // The worker's own directory: the packages a runner such as npx finds installed, its workspace, and what Jev is told.
          const cwd = (await api.snapshot(AgentDoc, api.conversationId, context))?.cwd;
          // Every call but a read-only one, whatever its arguments: nothing here can read what an MCP tool will do, so Jev and the models that judge it see the tool name only; the person sees the arguments.
          // Never cut: the command is the approval key, so a cut one would let an approval cover calls differing past the cut.
          const found = isMcpTool(call.name) ? { command: `${call.name} ${JSON.stringify(call.arguments)}`, judged: call.name, reason: MCP_REASON } : flagged(current, call.name, call.arguments, cwd);
          if (!found) return undefined;
          const { command, judged: text, reason } = found;
          const key = createHash("sha256").update(command).digest("hex").slice(0, 32);
          const once = `${api.conversationId}:${key}`;
          // What judged the call before a person did, read back from its memos once the person has answered.
          const logOutcome = async (outcome: CalibrationInput["outcome"]) => {
            if (!current.log) return;
            const jev = await api.memo<Verdict>(`${VERDICT_MEMO}${key}`, context), second = await api.memo<AgentVerdict>(`${AGENT_MEMO}${key}`, context);
            current.log({ source: "worker", tool: call.name, reason, command, jev, second: second && { ...second, by: jev ? "reviewModel" : "agentModel" }, outcome, by: "person" }, `${once}:${outcome}`);
          };
          const decision = await api.readSignal(ApprovalDecision, key, context);
          if (decision?.kind === "value") { await logOutcome(decision.value.allow ? "allow" : "deny"); return decision.value.allow ? undefined : { block: `A person denied this command${decision.value.note ? `: ${decision.value.note}` : "."} Do not run it again unchanged.` }; }
          if (decision?.kind === "expired") { await logOutcome("timeout"); return { block: "No approval within an hour." }; }
          // The session switched the guards off: an unanswered call runs, as it does without pi-guards; a person's answer above still stands.
          if (current.off?.()) return undefined;
          const asked = await api.memo<ApprovalRequest>(`${REQUEST_MEMO}${key}`, context);
          let verdict = asked ? undefined : await api.memo<Verdict>(`${VERDICT_MEMO}${key}`, context);
          if (!asked && !verdict && judge) {
            // A cancelled worker stops waiting on Jev; a verdict cut off this way is not memoized.
            const judged = await judge({ command: text, reason, ...(cwd ? { cwd } : {}), ...(context.abortSignal ? { signal: context.abortSignal } : {}) }).catch(() => undefined);
            if (judged) verdict = await api.memo(`${VERDICT_MEMO}${key}`, judged, context);
          }
          if (verdict?.allow) { current.log?.({ source: "worker", tool: call.name, reason, command, jev: verdict, outcome: "allow", by: "jev" }, `${once}:allow`); return undefined; }
          // A model reads what the worker was asked to do; its verdict is memoized like Jev's. Jev's ask goes to the review model; with no Jev verdict the
          // guard model judges. Neither blocks: what it does not allow goes to a person.
          const model = verdict ? reviewer : agent;
          let second = asked ? undefined : await api.memo<AgentVerdict>(`${AGENT_MEMO}${key}`, context);
          if (!asked && !second && model) {
            const intent = async () => (await api.entries({ order: "descending" }, INTENT_ENTRIES, undefined, context)).items
              .flatMap((entry) => (entry.model ?? []).filter((message) => message.role === "user").map(textOf)).filter((text) => text && !untrustedPrefixes.some((prefix) => text.startsWith(prefix))).reverse();
            const judged = await model({ command: text, reason, intent, ...(cwd ? { cwd } : {}), ...(context.abortSignal ? { signal: context.abortSignal } : {}) }).catch(() => undefined);
            if (judged) second = await api.memo(`${AGENT_MEMO}${key}`, judged, context);
          }
          if (second?.verdict === "allow") { current.log?.({ source: "worker", tool: call.name, reason, command, jev: verdict, second: { ...second, by: verdict ? "reviewModel" : "agentModel" }, outcome: "allow", by: verdict ? "review model" : "guard model" }, `${once}:allow`); return undefined; }
          const advice = [verdict ? `Jev says ask (allow ${verdict.probability.toFixed(2)})` : "", second ? `${verdict ? "review model" : "guard model"}: ${second.why}` : ""].filter(Boolean).join("; ") || undefined;
          const request = asked ?? await api.memo<ApprovalRequest>(`${REQUEST_MEMO}${key}`, { taskId: api.taskId, conversationId: api.conversationId, key, command, reason, until: api.now() + WAIT_MS, ...(advice ? { advice } : {}) }, context);
          return { sleep: { signals: [ApprovalDecision.key(key)], until: request.until } };
        },
      }),
    ],
  });
}

/**
 * Follows the calls parked on an approval, oldest first, from the Harness's task graph: `listener` gets the full list
 * after each commit that changes which tool tasks sleep on an approval, never inline. A request is read from its task's
 * memo once and reused while the call stays parked. The returned function stops the watch.
 */
export async function watchPending(harness: Harness, listener: (pending: readonly ApprovalRequest[]) => void): Promise<() => void> {
  const watch = await harness.watchTaskGraph(BACKGROUND_CONTEXT);
  const known = new Map<string, ApprovalRequest>();
  let last = "", stopped = false;
  const update = async (graph: TaskGraph) => {
    const parked = Object.values(graph.tasks).flatMap((node) => node.kind === ToolTask.definition.name && node.state.status === "sleeping"
      ? (node.state.signals ?? []).filter((wait) => wait.signal === ApprovalDecision.name).map((wait) => ({ id: node.id, key: wait.key }))
      : []);
    const signature = parked.map((wait) => `${wait.id}:${wait.key}`).sort().join(",");
    if (signature === last) return;
    const live = new Set(parked.map((wait) => `${wait.id}:${wait.key}`));
    for (const key of known.keys()) if (!live.has(key)) known.delete(key);
    for (const wait of parked) {
      const key = `${wait.id}:${wait.key}`;
      if (known.has(key)) continue;
      const request = (await harness.getTask(wait.id, BACKGROUND_CONTEXT))?.memos?.[`${REQUEST_MEMO}${wait.key}`];
      if (request) known.set(key, request as ApprovalRequest);
    }
    // Recorded only after every memo read, so a failed read is retried on the next graph instead of being skipped.
    last = signature;
    if (!stopped) listener([...known.values()].sort((a, b) => a.taskId - b.taskId));
  };
  // Every read, the first included, runs in one chain, so a slow read cannot land after a newer graph's.
  let chain = update(watch.value).catch(() => {});
  watch.start(async (call) => { if (call.kind === "value") await (chain = chain.then(() => update(call.value)).catch(() => {})); });
  await chain;
  return () => { stopped = true; void watch.stop().catch(() => {}); };
}

/**
 * Delivers an answer. `token` must come from the `defineSignal()` of the pi-durable copy that runs `harness`: delivery
 * validates through that copy's private registry of tokens, and each Pi package installs its own copy.
 */
export function decide(harness: Harness, token: SignalToken<Decision>, request: Pick<ApprovalRequest, "taskId" | "key">, allow: boolean, note?: string): Promise<SignalResult> {
  return harness.signal(request.taskId as TaskId, token, request.key, note ? { allow, note } : { allow }, BACKGROUND_CONTEXT);
}
