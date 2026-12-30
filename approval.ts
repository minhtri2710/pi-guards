import { createHash } from "node:crypto";
import { Type } from "typebox";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import { AgentDoc, defineExtension, defineSignal, hook, ToolTask, type Extension, type Harness, type SignalResult, type SignalToken, type TaskGraph, type TaskId } from "@earendil-works/pi-durable";
import { type Call, fileInput, readCall, runsText } from "./calls.ts";
import { cascade, type Cascaded, type Memory } from "./cascade.ts";
import type { CalibrationInput } from "./calibration.ts";
import { classifierLabel, type Decider, type Verdict } from "./decision.ts";
import { LEFT_OUT, textOf, uncommented, type Judge, type JudgeInput, type Judgement, type Words } from "./judge.ts";
import { JUDGE_ONLY, PERSON_ONLY } from "./reasons.ts";
import type { Ruling } from "./ruling.ts";

/** What flags a command or a file change and who may clear it. A gate reads them at each call, so a reloaded instance's apply. */
export type Rules = {
  readCall: typeof readCall;
  decider?: Decider;
  judge?: Judge;
  off?: () => boolean;
  /** What the user's permission rules say of a call, flagged or not. */
  ruling?: (call: Call) => Ruling | undefined;
  /** What the agent is told of the guards; undefined while they are off. */
  section?: () => string | undefined;
  log?: (input: CalibrationInput, once?: string) => void
};

/** What the models are asked about a flagged call, without the agent's shell comments; undefined when it is not flagged. "person" is set when any of its reasons is one no model may clear. */
export function flaggedBy({ reason, reasons, texts, shell, targets }: Call): { person: boolean; input: Pick<JudgeInput, "command" | "reason" | "targets"> & { judgeOnly: boolean } } | undefined {
  if (reason === undefined) return undefined;
  const command = (shell ? texts.map(uncommented) : texts).join("\n");
  return { person: reasons.some((item) => PERSON_ONLY.has(item)), input: { command, reason, ...(targets.length ? { targets } : {}), judgeOnly: reasons.some((item) => JUDGE_ONLY.has(item)) } };
}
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
  /** The tool and the folder of a shell or file call, to tell whether a rule could allow it, with the paths of a file call. */
  tool?: string; cwd?: string; input?: { path?: string; glob?: string; images?: string[] } };
/** The answer to a parked call. Hosts build their own token from it (see `decide()`). */
export const APPROVAL_SIGNAL = { name: "guards.approval", version: 1, schema: Type.Object({ allow: Type.Boolean(), note: Type.Optional(Type.String()) }) };
export type Decision = { allow: boolean; note?: string };
/** Read and slept on inside the harness, which needs only its name and version. */
export const ApprovalDecision: SignalToken<Decision> = defineSignal(APPROVAL_SIGNAL);
const REQUEST_MEMO = "guards.approval.request.";
const VERDICT_MEMO = "guards.approval.verdict.";
const JUDGEMENT_MEMO = "guards.approval.judgement.";
/** How many of a worker's latest entries are read for what it was asked to do. */
const INTENT_ENTRIES = 200;

/**
 * Parks a worker's risky bash call until a person allows or denies it or the worker is cancelled; it never expires. The call holds no process
 * while it waits and survives a restart; the request lives in the call's own memo, so `watchPending()` finds it
 * after a restart too. What the models say is
 * memoized, so a wake or restart does not ask them again. The worker's prompt says what is stopped.
 */
export function createApprovalExtension(rules: () => Rules = () => ({ readCall }), untrustedPrefixes: readonly string[] = []): Extension {
  return defineExtension({
    name: "guards.approval",
    sections: [{ key: "guards", render: () => rules().section?.() }],
    hooks: [
      hook(ToolTask, {
        beforeTool: async (call, api, context) => {
          const current = rules();
          // The worker's own directory: its workspace, and what the models are told.
          const cwd = (await api.snapshot(AgentDoc, api.conversationId, context))?.cwd;
          // Read again on each wake: files may have changed since.
          const read = current.readCall(call.name, call.arguments, cwd);
          if (!read) return undefined;
          const flagged = flaggedBy(read), ruling = current.off?.() ? undefined : current.ruling?.(read);
          // Before the approval is read: a rule forbids what a person allowed too.
          if (ruling?.kind === "deny") return { block: deniedBy(ruling.why) };
          if (ruling?.kind === "allow" || (!flagged && !ruling)) return undefined;
          // Never cut: a cut key would let an approval cover calls that differ past the cut.
          const { command } = read, reason = ruling?.why ?? read.reason!;
          const key = createHash("sha256").update(command).digest("hex").slice(0, 32);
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
          const said: Cascaded = asked || ruling || flagged?.person
            ? {}
            : await cascade(
                current,
                {
                  ...flagged!.input,
                  words,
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
          if (!asked) await api.memo<ApprovalRequest>(`${REQUEST_MEMO}${key}`, { taskId: api.taskId, conversationId: api.conversationId, key, command, reason, at: api.now(), ...(input || runsText(call.name) ? { tool: call.name, ...(cwd ? { cwd } : {}) } : {}), ...(input ? { input } : {}), ...(advice ? { advice } : {}) }, context);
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
