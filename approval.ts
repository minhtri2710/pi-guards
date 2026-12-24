import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { Type } from "typebox";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import { AgentDoc, defineExtension, defineSignal, hook, ToolTask, type Extension, type Harness, type SignalResult, type SignalToken, type TaskGraph, type TaskId } from "@earendil-works/pi-durable";
import { textOf, uncommented, type AgentJudge, type AgentVerdict } from "./agent.ts";
import { WORKER_MCP_KEY } from "@minhtri2710/pi-durable-shared/guards-host";
import { cascade, speakerOf, type Cascaded, type Memory } from "./cascade.ts";
import type { CalibrationInput } from "./calibration.ts";
import { classifierLabel, type Judge, type Verdict } from "./judge.ts";
import { MCP_REASON, needsExactText, strongest } from "./risk-reasons.ts";
import { fileRisk, FILE_TOOLS, type Target } from "./risk-paths.ts";
import { deletionTargets, reasonsOf, riskOf } from "./risk.ts";

/** What flags a command or a file change and who may clear it. A gate reads them at each call, so a reloaded instance's apply. */
export type Rules = {
  riskOf(command: string, cwd?: string): string | undefined;
  fileRisk(tool: string, path: string, cwd?: string): string | undefined;
  judge?: Judge;
  agent?: AgentJudge;
  reviewer?: AgentJudge;
  off?: () => boolean;
  log?: (input: CalibrationInput, once?: string) => void
};

/**
 * What a call does, as a person reads it and as the models do (`judged`, without the agent's shell comments), and why
 * it is flagged; undefined when it is not. `targets` is what the guard resolved for each path a shell or test command deletes; absent when it deletes none.
 * `exact` is set when any reason the call has, not only the strongest, is person-only or names a file: no program key may cover it.
 */
export function flagged(rules: Pick<Rules, "riskOf" | "fileRisk">, tool: string, args: unknown, cwd?: string): { command: string; judged: string; reason: string; targets?: readonly Target[]; exact?: true } | undefined {
  const input = (args ?? {}) as { command?: unknown; path?: unknown; testCommand?: unknown; images?: unknown; action?: unknown; checks?: unknown; repo?: unknown };
  if (SHELL_TOOLS.has(tool)) {
    const command = String(input.command ?? "");
    const reason = rules.riskOf(command, cwd);
    return reason ? { command, judged: uncommented(command), reason, ...targetsOf(command, cwd), ...exactOf(command, cwd) } : undefined;
  }
  if (FILE_TOOLS.has(tool)) {
    const path = String(input.path ?? "");
    const command = `${tool} ${path}`;
    const reason = rules.fileRisk(tool, path, cwd);
    return reason ? { command, judged: command, reason, ...(needsExactText([reason]) ? { exact: true as const } : {}) } : undefined;
  }
  if (TEST_COMMAND_TOOLS.has(tool) && typeof input.testCommand === "string" && input.testCommand.trim()) {
    const testCmd = input.testCommand.trim();
    const reason = rules.riskOf(testCmd, cwd);
    return reason ? { command: `${tool} testCommand: ${testCmd}`, judged: uncommented(testCmd), reason, ...targetsOf(testCmd, cwd), ...exactOf(testCmd, cwd) } : undefined;
  }
  if (CHECK_TOOLS.has(tool) && input.action === "verify" && Array.isArray(input.checks)) {
    const checks = input.checks.filter((check): check is string => typeof check === "string" && check.trim() !== "").map((check) => check.trim());
    const repo = typeof input.repo === "string" && input.repo.trim() ? input.repo.trim() : undefined;
    // The checks run in a fresh checkout, which does not exist yet, and pi-swarm may pick another
    // repository than the caller's when none is named. So each is judged twice and flagged if either finds a risk: where
    // it most likely runs (the named repository, else the caller's directory), and in a directory that does not exist,
    // where no temp directory makes a deletion look routine. No directory would not do: the
    // rules then read the process's own, the caller's again.
    const dirs = [...new Set([repo ? resolve(cwd ?? NO_DIRECTORY, repo) : cwd ?? NO_DIRECTORY, NO_DIRECTORY])];
    const found = checks.flatMap((check) => dirs.flatMap((dir) => { const reason = rules.riskOf(check, dir); return reason ? [reason] : []; }));
    if (!found.length) return undefined;
    // Every check, risky or not, and the repository are in the key, serialized so that no other list reads the same: an approval covers this exact list, run in this order, there.
    const command = `${tool} verify${repo ? ` in ${JSON.stringify(repo)}` : ""} checks: ${JSON.stringify(checks)}`;
    const targets = checks.flatMap((check) => deletionTargets(check, dirs[0]));
    return {
      command,
      judged: checks.map(uncommented).join("\n"),
      reason: strongest(found)!,
      ...(targets.length ? { targets } : {}),
      ...(needsExactText(checks.flatMap((check) => dirs.flatMap((dir) => reasonsOf(check, dir)))) ? { exact: true as const } : {})
    };
  }
  if (tool === "generate_image" && Array.isArray(input.images)) {
    const hits: { img: string; reason: string }[] = [];
    for (const img of input.images) {
      if (typeof img !== "string") continue;
      const reason = rules.fileRisk("generate_image", img, cwd);
      if (reason) hits.push({ img, reason });
    }
    if (hits.length) {
      const reason = strongest(hits.map((hit) => hit.reason))!;
      const command = `generate_image ${hits.map((hit) => hit.img).join(" ")}`;
      return { command, judged: command, reason, ...(needsExactText(hits.map((hit) => hit.reason)) ? { exact: true as const } : {}) };
    }
  }
  return undefined;
}
const exactOf = (command: string, cwd?: string) => needsExactText(reasonsOf(command, cwd)) ? { exact: true as const } : {};
const targetsOf = (command: string, cwd?: string) => { const targets = deletionTargets(command, cwd); return targets.length ? { targets } : {}; };
/** Tools that run their `command` in a shell: Pi's own and pi-background's. */
// shortcut: PowerShell text is read by the bash rules, which know its programs (git, rm) but not its syntax; give it a reader of its own once Windows is supported.
const SHELL_TOOLS: ReadonlySet<string> = new Set(["bash", "powershell", "pi-background"]);
/** Tools whose `testCommand` parameter runs directly in a worker's shell after edits. */
const TEST_COMMAND_TOOLS: ReadonlySet<string> = new Set(["teamwork_workflow"]);
/** A directory no check runs in or near: it is not a temp directory. */
const NO_DIRECTORY = "/nonexistent-pi-guards-check-directory";
/** Tools whose `verify` action runs its `checks` in a shell: pi-swarm's board and manager tool, in a clean checkout of the commit. */
const CHECK_TOOLS: ReadonlySet<string> = new Set(["swarm"]);
/**
 * The kind of command a tool runs, when its approval may repeat for the session: only a shell or test command is its whole
 * text (a file tool's key holds the path, not what is written). A session allowance holds for its own kind only.
 */
export const sessionKind = (tool: string): "shell" | "testCommand" | undefined => SHELL_TOOLS.has(tool) ? "shell" : TEST_COMMAND_TOOLS.has(tool) ? "testCommand" : undefined;
/** Pi names a server's tool `mcp__<server>__<tool>`; workers reach them only through durable workers' (pi-orchestrator, pi-teamwork, pi-swarm, pi-workflow) own connections. */
const isMcpTool = (tool: string) => tool.startsWith("mcp__");
/** What pi-durable-shared keeps of each server a worker is connected to; `project` is set when a project's .pi/mcp.json defines or replaces it. */
type WorkerMcpServers = { entries?: ReadonlyMap<string, { server: { project?: string }; readOnly: readonly string[] }> };
/**
 * A worker MCP tool marked `readOnlyHint` by a server of the user's own mcp.json. The mark is the server's word, so a
 * project's server, or one whose origin is not recorded, is not believed.
 */
const isReadOnlyMcp = (tool: string) => [...(globalThis as Record<symbol, WorkerMcpServers | undefined>)[WORKER_MCP_KEY]?.entries?.values() ?? []]
  .some(({ server, readOnly }) => server.project === undefined && readOnly.includes(tool));
const isGuardedTool = (tool: string) => isMcpTool(tool) || SHELL_TOOLS.has(tool) || FILE_TOOLS.has(tool) || TEST_COMMAND_TOOLS.has(tool) || CHECK_TOOLS.has(tool) || tool === "generate_image";
export type ApprovalRequest = { taskId: number; conversationId: number; key: string; command: string; reason: string; at: number; advice?: string };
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

/**
 * Parks a worker's risky bash call until a person allows or denies it or the worker is cancelled; it never expires. The call holds no process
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
          // The worker's own directory: its workspace, and what Jev is told.
          const cwd = (await api.snapshot(AgentDoc, api.conversationId, context))?.cwd;
          // Every call but a trusted read-only one, whatever its arguments: nothing here can read what an MCP tool will do, so only a person answers it, and sees the arguments; no model is asked.
          // Never cut: the command is the approval key, so a cut one would let an approval cover calls differing past the cut.
          const found: ReturnType<typeof flagged> = isMcpTool(call.name) ? { command: `${call.name} ${JSON.stringify(call.arguments)}`, judged: call.name, reason: MCP_REASON } : flagged(current, call.name, call.arguments, cwd);
          if (!found) return undefined;
          const { command, judged: text, reason, targets } = found;
          const key = createHash("sha256").update(command).digest("hex").slice(0, 32);
          const once = `${api.conversationId}:${key}`;
          // What judged the call before a person did, read back from its memos once the person has answered.
          const logOutcome = async (outcome: CalibrationInput["outcome"]) => {
            if (!current.log) return;
            const jev = await api.memo<Verdict>(`${VERDICT_MEMO}${key}`, context), second = await api.memo<AgentVerdict>(`${AGENT_MEMO}${key}`, context);
            current.log({ source: "worker", tool: call.name, reason, command, jev, second: second && { ...second, by: jev ? "reviewModel" : "agentModel" }, outcome, by: "person" }, `${once}:${outcome}`);
          };
          const decision = await api.readSignal(ApprovalDecision, key, context);
          if (decision?.kind === "value") {
            await logOutcome(decision.value.allow ? "allow" : "deny");
            return decision.value.allow
              ? undefined
              : { block: `A person denied this command${decision.value.note ? `: ${decision.value.note}` : "."} Do not run it again unchanged.` };
          }
          // The session switched the guards off: an unanswered call runs, as it does without pi-guards; a person's answer above still stands.
          if (current.off?.()) return undefined;
          const asked = await api.memo<ApprovalRequest>(`${REQUEST_MEMO}${key}`, context);
          // Read back from the call's memos so a wake or restart does not ask a judge again; an already parked call is not judged again.
          const slot = <T extends JsonValue>(memo: string) => ({ read: () => api.memo<T>(memo + key, context), write: (value: T) => api.memo<T>(memo + key, value, context) });
          const memory: Memory = { jev: slot<Verdict>(VERDICT_MEMO), model: slot<AgentVerdict>(AGENT_MEMO) };
          // What the worker was asked to do, read when a model needs it.
          const intent = async () => (await api.entries({ order: "descending" }, INTENT_ENTRIES, undefined, context)).items
            .flatMap((entry) => (entry.model ?? []).filter((message) => message.role === "user").map(textOf)).filter((text) => text && !untrustedPrefixes.some((prefix) => text.startsWith(prefix))).reverse();
          const { verdict, second } = asked || reason === MCP_REASON
            ? {} as Cascaded
            : await cascade(
                { judge, agent, reviewer },
                {
                  command: text,
                  reason,
                  intent,
                  ...(targets ? { targets } : {}),
                  ...(cwd ? { cwd } : {}),
                  ...(context.abortSignal ? { signal: context.abortSignal } : {})
                },
                memory);
          if (verdict?.allow) { current.log?.({ source: "worker", tool: call.name, reason, command, jev: verdict, outcome: "allow", by: "jev" }, `${once}:allow`); return undefined; }
          if (second?.verdict === "allow") {
            current.log?.(
              {
                source: "worker",
                tool: call.name,
                reason,
                command,
                jev: verdict,
                second: { ...second, by: verdict ? "reviewModel" : "agentModel" },
                outcome: "allow",
                by: speakerOf(verdict)
              },
              `${once}:allow`
            ); return undefined;
          }
          const advice = [verdict ? `${classifierLabel(verdict.model)} says ask (allow ${verdict.probability.toFixed(2)})` : "", second ? `${speakerOf(verdict)}: ${second.why}` : ""].filter(Boolean).join("; ") || undefined;
          if (!asked) await api.memo<ApprovalRequest>(`${REQUEST_MEMO}${key}`, { taskId: api.taskId, conversationId: api.conversationId, key, command, reason, at: api.now(), ...(advice ? { advice } : {}) }, context);
          return { sleep: { signals: [ApprovalDecision.key(key)] } };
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
