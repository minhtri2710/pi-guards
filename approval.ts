import { createHash } from "node:crypto";
import { Type } from "typebox";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import { AgentDoc, defineExtension, defineSignal, hook, ToolTask, type Extension, type Harness, type SignalResult, type SignalToken, type TaskGraph, type TaskId } from "@earendil-works/pi-durable";
import { CHECK_TOOLS, READ_TOOLS, SHELL_TOOLS, TEST_COMMAND_TOOLS, callOf, fileInput, isMcpTool, mcpServerOf } from "./calls.ts";
import { cascade, type Cascaded, type Memory } from "./cascade.ts";
import type { CalibrationInput } from "./calibration.ts";
import { classifierLabel, type Decider, type Verdict } from "./decision.ts";
import { LEFT_OUT, textOf, uncommented, type Judge, type Judgement, type Words } from "./judge.ts";
import { JUDGE_ONLY, MCP_REASON, PERSON_ONLY, needsExactText, strongest } from "./risk-reasons.ts";
import { fileReasons, fileRisk, FILE_TOOLS, remembering, type Target } from "./risk-paths.ts";
import { deletionTargets, reasonsOf, riskOf } from "./risk.ts";
import type { Ruling } from "./rules.ts";

/** What flags a command or a file change and who may clear it. A gate reads them at each call, so a reloaded instance's apply. */
export type Rules = {
  riskOf(command: string, cwd?: string): string | undefined;
  fileRisk(tool: string, path: string, cwd?: string): string | undefined;
  decider?: Decider;
  judge?: Judge;
  off?: () => boolean;
  /** What the user's permission rules say of a call, flagged for `reason` or not. */
  ruling?: (tool: string, args: unknown, cwd: string | undefined, reason?: string) => Ruling | undefined;
  /** What the agent is told of the guards; undefined while they are off. */
  section?: () => string | undefined;
  log?: (input: CalibrationInput, once?: string) => void
};

/**
 * What a call does, as a person reads it and as the models do (`judged`, without the agent's shell comments), and why
 * it is flagged; undefined when it is not. `targets` is what the guard resolved for each path a shell or test command deletes; absent when it deletes none.
 * `exact` is set when any reason the call has, not only the strongest, is person-only or names a file: no program key may cover it.
 * `person` is set when any reason is one no model may clear, `judgeOnly` when any is one the decision model may not.
 */
export function flagged(rules: Pick<Rules, "riskOf" | "fileRisk">, tool: string, args: unknown, cwd?: string): { command: string; judged: string; reason: string; targets?: readonly Target[]; exact?: true; person?: true; judgeOnly?: true } | undefined {
  const call = callOf(tool, args, cwd);
  if (!call || call.mcp) return undefined;
  const { command, shell } = call;
  if (shell) {
    const judge = <T>(read: (text: string, dir?: string) => T[]) => shell.texts.flatMap((text) => shell.dirs.flatMap((dir) => read(text, dir)));
    const reason = strongest(judge((text, dir) => { const found = rules.riskOf(text, dir); return found ? [found] : []; }));
    if (!reason) return undefined;
    const targets = shell.texts.flatMap((text) => deletionTargets(text, shell.dirs[0]));
    return { command, judged: shell.texts.map(uncommented).join("\n"), reason, ...(targets.length ? { targets } : {}), ...marks(judge(reasonsOf)) };
  }
  const hits = (call.edit === undefined ? call.reads ?? [] : [call.edit]).flatMap((path) => { const reason = rules.fileRisk(tool, path, cwd); return reason ? [{ path, reason }] : []; });
  if (!hits.length) return undefined;
  const reasons = hits.map((hit) => hit.reason), text = tool === "generate_image" ? `${tool} ${hits.map((hit) => hit.path).join(" ")}` : command;
  return { command: text, judged: text, reason: strongest(reasons)!, ...marks(hits.flatMap((hit) => fileReasons(tool, hit.path, cwd))) };
}
const marks = (reasons: readonly string[]) => ({ ...(needsExactText(reasons) ? { exact: true as const } : {}), ...(reasons.some((reason) => PERSON_ONLY.has(reason)) ? { person: true as const } : {}), ...(reasons.some((reason) => JUDGE_ONLY.has(reason)) ? { judgeOnly: true as const } : {}) });
/**
 * The kind of command a tool runs, when its approval may repeat for the session: only a shell or test command is its whole
 * text (a file tool's key holds the path, not what is written). A session allowance holds for its own kind only.
 */
export const sessionKind = (tool: string): "shell" | "testCommand" | undefined => SHELL_TOOLS.has(tool) ? "shell" : TEST_COMMAND_TOOLS.has(tool) ? "testCommand" : undefined;
const isGuardedTool = (tool: string) => isMcpTool(tool) || SHELL_TOOLS.has(tool) || FILE_TOOLS.has(tool) || READ_TOOLS.has(tool) || TEST_COMMAND_TOOLS.has(tool) || CHECK_TOOLS.has(tool) || tool === "generate_image";
/** What the agent is told of a call a deny rule matches. */
export const deniedBy = (why: string) => `The user's rule ${why} forbids this call. Do not retry it or do the same another way; ask the user how to proceed.`;
/** What the agent is told of a call the judge blocks. */
export const blockedBy = ({ entry, why }: Judgement) => `Blocked by the hard_deny entry "${entry}" (${why}). It does not run, also when the user asks for it. Do not retry it or do the same another way; tell the user.`;
/** What the models said of a call, for the person who is asked. */
export const adviceOf = ({ decision, judgement }: Cascaded) => [
  ...(decision ? [`${classifierLabel(decision.model)} did not clear it (routine ${decision.probability.toFixed(2)}, clear of the lists ${decision.clear.toFixed(2)})`] : []),
  ...(judgement ? [`Judge: ${judgement.why}`] : []),
];
export type ApprovalRequest = { taskId: number; conversationId: number; key: string; command: string; reason: string; at: number; advice?: string;
  /** The tool and the folder of a shell, file or MCP call, to tell whether a rule could allow it, with the paths of a file call and the server of an MCP call as it was defined then. */
  tool?: string; cwd?: string; input?: { path?: string; glob?: string; images?: string[] }; mcp?: { server: string; fingerprint: string } };
/** The answer to a parked call. Hosts build their own token from it (see `decide()`). */
export const APPROVAL_SIGNAL = { name: "guards.approval", version: 1, schema: Type.Object({ allow: Type.Boolean(), note: Type.Optional(Type.String()) }) };
export type Decision = { allow: boolean; note?: string };
/** Read and slept on inside the harness, which needs only its name and version. */
export const ApprovalDecision: SignalToken<Decision> = defineSignal(APPROVAL_SIGNAL);
const REQUEST_MEMO = "guards.approval.request.";
const VERDICT_MEMO = "guards.approval.verdict.";
const JUDGEMENT_MEMO = "guards.approval.judgement.";
/** The key an MCP call first asked with. */
const MCP_KEY_MEMO = "guards.approval.mcp-key";
/** How many of a worker's latest entries are read for what it was asked to do. */
const INTENT_ENTRIES = 200;

/**
 * Parks a worker's risky bash call until a person allows or denies it or the worker is cancelled; it never expires. The call holds no process
 * while it waits and survives a restart; the request lives in the call's own memo, so `watchPending()` finds it
 * after a restart too. What the models say is
 * memoized, so a wake or restart does not ask them again. The worker's prompt says what is stopped.
 */
export function createApprovalExtension(rules: () => Rules = () => ({ riskOf, fileRisk }), untrustedPrefixes: readonly string[] = []): Extension {
  return defineExtension({
    name: "guards.approval",
    sections: [{ key: "guards", render: () => rules().section?.() }],
    hooks: [
      hook(ToolTask, {
        beforeTool: async (call, api, context) => {
          if (!isGuardedTool(call.name)) return undefined;
          const current = rules();
          // The worker's own directory: its workspace, and what the models are told.
          const cwd = (await api.snapshot(AgentDoc, api.conversationId, context))?.cwd;
          const mcp = isMcpTool(call.name), server = mcp ? mcpServerOf(call.name) : undefined;
          // The read-only mark is the server's word, so only one of the user's own mcp.json is believed.
          const trusted = server?.server.project === undefined && server?.readOnly.includes(call.name);
          // Every call but a trusted read-only one, whatever its arguments: nothing here can read what an MCP tool will do, so only a person answers it, and sees the arguments; no model is asked.
          // Never cut: the approval key is made from the command, so a cut one would let an approval cover calls differing past the cut.
          const { found, ruling } = remembering(() => {
            const found: ReturnType<typeof flagged> = mcp
              ? trusted ? undefined : { command: callOf(call.name, call.arguments)!.command, judged: call.name, reason: MCP_REASON, person: true }
              : flagged(current, call.name, call.arguments, cwd);
            return { found, ruling: current.off?.() ? undefined : current.ruling?.(call.name, call.arguments, cwd, found?.reason) };
          });
          // Before the approval is read: a rule forbids what a person allowed too.
          if (ruling?.kind === "deny") return { block: deniedBy(ruling.why) };
          if (ruling?.kind === "allow" || (!found && !ruling)) return undefined;
          // No question and no answer holds for a server nobody can name.
          if (mcp && !server) return current.off?.() ? undefined : { block: `The MCP server of ${call.name} is not connected, so the call did not run. Call it again once the server is connected.` };
          const { command, judged: text, targets } = found ?? { command: callOf(call.name, call.arguments, cwd)!.command, judged: "" };
          const reason = ruling?.why ?? found!.reason;
          // An answer about an MCP call holds for the server as it was defined then, not for another under its name.
          const key = createHash("sha256").update(server ? `${server.server.fingerprint}\n${command}` : command).digest("hex").slice(0, 32);
          // A host answers by task, so a task that asked again could get an answer meant for its first question: it ends instead, and a repeated call is a new task.
          if (server && await api.memo<string>(MCP_KEY_MEMO, key, context) !== key)
            return current.off?.() ? undefined : { block: `The definition of the MCP server of ${call.name} changed while this call waited for a person, so the call did not run. Call it again to ask about the server as it is now.` };
          const once = `${api.conversationId}:${key}`;
          // What judged the call before a person did, read back from its memos once the person has answered.
          const logOutcome = async (outcome: CalibrationInput["outcome"]) => {
            if (!current.log) return;
            const decision = await api.memo<Verdict>(`${VERDICT_MEMO}${key}`, context), judgement = await api.memo<Judgement>(`${JUDGEMENT_MEMO}${key}`, context);
            current.log({ source: "worker", tool: call.name, reason, command, decision, judgement, outcome, by: "person" }, `${once}:${outcome}`);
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
          const memory: Memory = { decision: slot<Verdict>(VERDICT_MEMO), judgement: slot<Judgement>(JUDGEMENT_MEMO) };
          // What the worker was asked to do, read when a model needs it.
          const words = async (): Promise<Words[]> => {
            const { items } = await api.entries({ order: "descending" }, INTENT_ENTRIES, undefined, context);
            const tasks = items.flatMap((entry) => (entry.model ?? []).filter((message) => message.role === "user").map(textOf)).filter((text) => text && !untrustedPrefixes.some((prefix) => text.startsWith(prefix))).reverse().map((text): Words => ({ from: "task", text }));
            return items.length < INTENT_ENTRIES ? tasks : [LEFT_OUT, ...tasks];
          };
          const said: Cascaded = asked || ruling || found?.person
            ? {}
            : await cascade(
                current,
                {
                  command: text,
                  reason,
                  words,
                  ...(found?.judgeOnly ? { judgeOnly: true } : {}),
                  ...(targets ? { targets } : {}),
                  ...(cwd ? { cwd } : {}),
                  ...(context.abortSignal ? { signal: context.abortSignal } : {})
                },
                memory);
          const verdict = said.decision?.allow ? "allow" : said.judgement?.verdict;
          if (verdict === "allow" || verdict === "block") {
            const outcome = verdict === "allow" ? "allow" : "deny";
            current.log?.({ source: "worker", tool: call.name, reason, command, ...said, outcome, by: said.judgement ? "judge" : "decision model" }, `${once}:${outcome}`);
            return verdict === "allow" ? undefined : { block: blockedBy(said.judgement!) };
          }
          const advice = adviceOf(said).join("; ") || undefined, input = fileInput(call.name, call.arguments);
          if (!asked) await api.memo<ApprovalRequest>(`${REQUEST_MEMO}${key}`, { taskId: api.taskId, conversationId: api.conversationId, key, command, reason, at: api.now(), ...(server || input || sessionKind(call.name) ? { tool: call.name, ...(cwd ? { cwd } : {}) } : {}), ...(input ? { input } : {}), ...(server ? { mcp: { server: server.name, fingerprint: server.server.fingerprint } } : {}), ...(advice ? { advice } : {}) }, context);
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
