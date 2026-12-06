import { join } from "node:path";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { defineSignal, Extension, Harness, SignalToken } from "@earendil-works/pi-durable";
import { Box, replaceControlCharacters, Text } from "@earendil-works/pi-tui";
import { GUARDS_KEY, type GuardsHost, type ParkedCall } from "@minhtri2710/pi-durable-shared/guards-host";
import { APPROVAL_SIGNAL, createApprovalExtension, decide, flagged, repeatableForSession, watchPending, type ApprovalRequest, type Decision, type Rules } from "./approval.ts";
import { CONFIG_FILE, createAgentJudge, type RecordUsage, readAgentModel, readCalibrationLog, readDecisionModel, readDecisionThreshold, readJudgeAlwaysAsk, readReviewModel, textOf, writeSetting } from "./agent.ts";
import { CALIBRATION_FILE, type CalibrationInput, createCalibrationLog } from "./calibration.ts";
import { createJevJudge, DEFAULT_THRESHOLD } from "./judge.ts";
import { ALWAYS_ASK, commandKeys, FILE_TARGET_REASONS, fileRisk, riskOf } from "./risk.ts";

const CONFIRM_MS = 5 * 60 * 1000;
const MESSAGE_TYPE = "guards-pending";
const ALLOW = "Allow", EXACT_SESSION = "Allow this exact command for this session", DENY_ONCE = "Deny this time", DENY_SESSION = "Deny for this session";
const DENY = "Deny", DENY_NOTE = "Deny with a reason", LATER = "Later (/guards-approve)";
// The first option is preselected: a stray Enter never allows. A worker keeps waiting; the main agent's call is blocked.
// A host's Harness outlives a /reload and keeps the approval gate of the instance that created it, so the model
// registry Jev runs on lives in a process-wide slot, and a gate kept across /reload still asks it.
const REGISTRY = Symbol.for("pi-guards.registry");
// And for the risk rules and Jev: a kept gate checks with the code the live instance loaded, not its own.
const RULES = Symbol.for("pi-guards.rules");
const slot = globalThis as { [REGISTRY]?: ExtensionContext["modelRegistry"]; [RULES]?: Rules };
/** A worker's command for the terminal: its lines kept, every escape sequence and other control character a space. */
const shown = (command: string) => command.split("\n").map(replaceControlCharacters).join("\n");
/** One line of a command for a notice or the widget, marked when cut so nobody takes it for the whole command. */
const cut = (command: string) => { const flat = replaceControlCharacters(command).replace(/\s+/g, " "); return flat.length > 120 ? `${flat.slice(0, 119)}…` : flat; };
/** A model's text for the terminal, the guard model's reason or advice built from it: one line, no control characters. */
const plain = (text: string) => replaceControlCharacters(text);
type Pending = { host: string; harness: Harness; token: SignalToken<Decision>; request: ApprovalRequest };

/**
 * Pi extension. The main agent's risky bash calls ask for confirmation, and are blocked without a UI. Pi extensions
 * that run Durable workers (pi-teamwork, pi-swarm) find the worker guards on globalThis: an approval gate on every
 * worker. Reviews and tests of a worker's work are the host's, not the guards'. `/guards-approve` and `/guards-deny` answer
 * a worker's parked command in any of those harnesses, by `host:task` id; a prompt asks for each, and a widget lists
 * them until they are answered. Parked calls are followed from each Harness's task graph, not polled.
 */
export default function (pi: ExtensionAPI) {
  // Each open host's Harness, the calls parked in it as its task graph last showed them, and the watch keeping them.
  // `token` answers through the host's own pi-durable copy.
  const hosts = new Map<string, { harness: Harness; token: SignalToken<Decision>; parked: readonly ApprovalRequest[]; stop: () => void }>();
  const subscribers = new Set<(host: string) => void>();
  // Exact commands the user denied for the rest of this session; the main agent is told not to retry them.
  const deniedForSession = new Set<string>();
  // Exact texts the user allowed for the rest of this session, for what commandKeys cannot read.
  const allowedForSession = new Set<string>();
  // Programs (with their subcommand) the user allowed for the rest of this session, whatever their arguments; never an always-ask reason.
  const allowedKeys = new Set<string>();
  let ui: ExtensionContext["ui"] | undefined;
  // Jev judges every flagged command but the always-ask reasons, as an auto mode does; its allow runs the command, its ask goes to the review model, and no verdict from it goes to the guard model.
  // `judgeAlwaysAsk` (pi-guards.json): the always-ask reasons go through Jev and the models as well, not straight to a person.
  let judgeAlwaysAsk = false;
  const judging = () => judgeAlwaysAsk;
  let decisionModel: string | undefined;
  // `decisionThreshold` (pi-guards.json): the `allow` probability Jev needs to run a command unasked. `calibrationLog`: append each judged command to pi-guards-calibration.jsonl.
  let decisionThreshold = DEFAULT_THRESHOLD, calibrationLog = false;
  const log = createCalibrationLog(() => calibrationLog);
  // Calls made outside the session's own turns are not in its messages; record them so the footer and /session count them.
  // A judge can finish after its session is gone (reload, replacement): Pi's appendUsage then throws (stale extension ctx), and the cost is lost, not the verdict.
  const spent = (kind: string): RecordUsage => (call) => { try { pi.appendUsage({ kind, ...call }); } catch {} };
  const judge = createJevJudge(() => slot[REGISTRY], judging, spent("jev"), () => decisionModel, () => decisionThreshold);
  // Then a model that reads what the user asked for: the review model when Jev said ask, the guard model when Jev gave no verdict. Each allows or leaves it to a person; none blocks.
  let agentModel: string | undefined, reviewModel: string | undefined;
  // A model's failure is told to the user once per session, the guard model's and the review model's each; each failed call still shows it as advice.
  let guardTold = false, reviewTold = false;
  // The session switch (/guards off, --guards-off): kept in the session, so a resume keeps it.
  let off = false;
  const STATE = "pi-guards-state";
  const show = (ctx: ExtensionContext) => { if (ctx.hasUI) ctx.ui.setStatus("pi-guards", off ? "guards off" : undefined); };
  pi.registerFlag("guards-off", { description: "Start this session with the guards off", type: "boolean", default: false });
  const agent = createAgentJudge(() => slot[REGISTRY], () => agentModel, "agentModel", judging, spent("guard"));
  const reviewer = createAgentJudge(() => slot[REGISTRY], () => reviewModel, "reviewModel", judging, spent("review"));
  type Shown = Pick<Pending, "host" | "request">;
  const id = ({ host, request }: Shown) => `${host}:${request.taskId}`;
  const describe = (item: Shown) => `${item.host} worker waits for approval (${item.request.reason}${item.request.advice ? `; ${plain(item.request.advice)}` : ""}): ${shown(item.request.command)}\n/guards-approve ${id(item)} or /guards-deny ${id(item)} [reason]`;
  const pending = () => [...hosts].flatMap(([host, { harness, token, parked }]) => parked.map((request): Pending => ({ host, harness, token, request })));
  // A widget, not a one-off notice: a parked worker stays visible until someone answers it or it is cancelled.
  const refresh = () => {
    const all = pending();
    const listed = new Set(all.map(keyOf));
    for (const key of asked) if (!listed.has(key)) { asked.delete(key); answered.delete(key); }
    ui?.setWidget("guards-pending", all.length ? [`Workers waiting for approval: ${all.length}`, ...all.map((item) => `  ${id(item)} (${item.request.reason}): ${cut(item.request.command)}`), "  /guards-approve host:task · /guards-deny [host:task] [reason]"] : undefined);
    for (const item of all) ask(item);
    // A prompt whose call left the list (answered elsewhere, cancelled, its host closed) or whose host now
    // shows it itself closes.
    const live = new Set(all.filter((item) => !watched.has(item.host)).map(keyOf));
    // A call that only woke briefly (a registry publish wakes every gate) parks again under the same key; its cut-off
    // prompt is forgotten so it is asked again then. One answered meanwhile is skipped through `answered`.
    // An answered one stays in `asked` until its call leaves the list, which also drops it from `answered`.
    for (const [key, prompt] of prompting) if (!live.has(key)) { prompt.abort(); if (!answered.has(key)) asked.delete(key); }
    return all;
  };
  // One prompt at a time, for workers and the main agent alike. Each parked call is asked once per instance; Later
  // or a timeout leaves it to the commands. Without a UI the main agent is told instead; nobody can answer in this mode.
  // Kept until the call leaves the list: a call is listed as parked only after its gate reports it, and may still
  // be listed for a moment after its answer, so presence in pending() cannot tell when to forget it.
  const asked = new Set<string>(), answered = new Set<string>();
  // Hosts whose own view answers their calls, with how many holds each has.
  const watched = new Map<string, number>();
  // The open prompt of each call, closed when the call is answered or leaves the list.
  const prompting = new Map<string, AbortController>();
  const keyOf = (item: Pending) => `${id(item)}:${item.request.key}`;
  // Every answer goes through here, so a prompt still queued for the same call is skipped.
  const answerCall = (item: Pending, allow: boolean, note?: string) => {
    answered.add(keyOf(item));
    prompting.get(keyOf(item))?.abort();
    return decide(item.harness, item.token, item.request, allow, note);
  };
  // `shut` only after a shutdown: a host opened before this instance's session_start is still followed, but a caller
  // holding a shut-down instance's host cannot start a watch that nothing would stop.
  let asking: Promise<unknown> = Promise.resolve(), started = false, shut = false, startedAt = 0;
  // Aborted on shutdown: queued prompts are dropped and an open one closes, so a reloaded instance never shows them.
  let life = new AbortController();
  const queue = <T>(prompt: (signal: AbortSignal) => Promise<T | undefined>) => {
    const { signal } = life;
    const turn = asking.then(() => signal.aborted ? undefined : prompt(signal));
    asking = turn.catch(() => {});
    return turn;
  };
  // Still parked here, as the task graph now shows it: a call answered or cancelled meanwhile is not asked.
  const stillParked = (item: Pending) => hosts.get(item.host)?.parked.some((request) => request.taskId === item.request.taskId && request.key === item.request.key) ?? false;
  // Headless notices already in this session, so a reload or reopen does not add the same message again.
  const told = new Set<string>();
  // Without a UI, a call parked while this instance runs starts a turn; one found on a session start does not.
  function ask(item: Pending) {
    const key = keyOf(item);
    if (!started || asked.has(key) || (ui && watched.has(item.host))) return;
    asked.add(key);
    if (!ui) {
      if (told.has(key)) return;
      told.add(key);
      try {
        const content = `${item.host} worker ${id(item)} waits for approval (${item.request.reason}): ${shown(item.request.command)}\nNo one can answer it in this mode. It waits until answered, also across an exit; answering needs this session opened in interactive Pi. Tell the user the command and the reason; do not run it yourself.`;
        pi.sendMessage({ customType: MESSAGE_TYPE, content, display: true, details: { id: id(item), ...item.request } }, { deliverAs: "followUp", triggerTurn: item.request.at >= startedAt });
      } catch { asked.delete(key); told.delete(key); }
      return;
    }
    void queue(async (life) => {
      // The UI of the live session when the turn comes, not of the one that queued it.
      const prompts = ui;
      if (!prompts) { asked.delete(key); return; }
      // A turn skipped for a host's own view is forgotten, so it is asked again once the view closes.
      if (watched.has(item.host)) { asked.delete(key); return; }
      if (answered.has(key)) return;
      // Not parked now, maybe woken for a moment: forgotten, so it is asked when it parks again under the same key.
      if (!stillParked(item)) { asked.delete(key); return; }
      const own = new AbortController(), signal = AbortSignal.any([life, own.signal]);
      prompting.set(key, own);
      try {
        const began = Date.now();
        const choice = await prompts.select(`${item.host} worker asks to run ${item.request.reason}${item.request.advice ? ` (${plain(item.request.advice)})` : ""}\n${shown(item.request.command)}`, [LATER, ALLOW, DENY, DENY_NOTE], { timeout: CONFIRM_MS, blockedKind: "permission", signal });
        if (choice === undefined && !signal.aborted && Date.now() - began >= CONFIRM_MS) prompts.notify(`Timed out waiting for an answer on ${id(item)}; not denied, it stays parked. /guards-approve ${id(item)} or /guards-deny ${id(item)} [reason].`, "warning");
        if (choice !== ALLOW && choice !== DENY && choice !== DENY_NOTE) return;
        // Bounded like the choice, so an abandoned reason cannot hold every later prompt.
        const beganNote = Date.now();
        const rawNote = choice === DENY_NOTE ? await prompts.input("Reason for the worker:", undefined, { timeout: CONFIRM_MS, blockedKind: "permission", signal }) : undefined;
        if (signal.aborted) return;
        if (choice === DENY_NOTE && rawNote === undefined) {
          if (Date.now() - beganNote >= CONFIRM_MS) prompts.notify(`Timed out waiting for a denial reason on ${id(item)}; not denied, it stays parked. /guards-approve ${id(item)} or /guards-deny ${id(item)} [reason].`, "warning");
          return;
        }
        const note = rawNote?.trim();
        // An answer, expiry or cancel landing after the prompt shows in the result (duplicate, closed, not_found).
        const result = await answerCall(item, choice === ALLOW, note || undefined);
        prompts.notify(`${choice === ALLOW ? "Allowed" : "Denied"} ${id(item)}: ${result}.`, result === "delivered" ? "info" : "warning");
      } finally {
        if (prompting.get(key) === own) prompting.delete(key);
      }
    }).catch((error) => {
      // A prompt that could not open (a stale ctx after a reload or session replacement, a throwing UI) was never
      // asked: forget it so the next refresh asks again, and say so; the widget alone would hide the failure.
      asked.delete(key);
      prompting.delete(key);
      try { ui?.notify(`pi-guards: could not ask about ${id(item)}: ${plain(error instanceof Error ? error.message : String(error))}. It stays parked: /guards-approve ${id(item)} or /guards-deny ${id(item)} [reason].`, "error"); } catch {}
    });
  }
  // True when this attached a new watch; reopening the same Harness, as each teamwork command does, changes nothing.
  const follow = async (host: string, harness: Harness, signals: typeof defineSignal) => {
    if (shut || hosts.get(host)?.harness === harness) return false;
    hosts.get(host)?.stop();
    const entry = { harness, token: signals(APPROVAL_SIGNAL) as SignalToken<Decision>, parked: [] as readonly ApprovalRequest[], stop: () => {} };
    hosts.set(host, entry);
    let stop: () => void;
    try {
      stop = await watchPending(harness, (parked) => {
        if (hosts.get(host) !== entry) return;
        entry.parked = parked;
        if (started) refresh();
        for (const subscriber of subscribers) subscriber(host);
      });
    } catch (error) {
      // Released, so the next open of this harness tries again.
      if (hosts.get(host) === entry) hosts.delete(host);
      throw error;
    }
    if (hosts.get(host) === entry && !shut) { entry.stop = stop; return true; }
    stop();
    return false;
  };
  const byHost = new Map<string, Extension[]>();

  const host: GuardsHost = {
    version: 1,
    extensions: (host, options) => {
      const prefixes = options?.untrustedPrefixes ?? [], key = JSON.stringify([host, prefixes]);
      return byHost.get(key) ?? byHost.set(key, [createApprovalExtension(() => slot[RULES] ?? { riskOf, fileRisk }, prefixes)]).get(key)!;
    },
    opened: (host, harness, signals) => { void follow(host, harness, signals).then((attached) => { if (attached && started) refresh(); }).catch(() => {}); },
    closed: (host) => { if (!hosts.has(host)) return; hosts.get(host)!.stop(); hosts.delete(host); if (started) refresh(); for (const subscriber of subscribers) subscriber(host); },
    // The command as hosts show it: a worker's text reaches their terminal output through here.
    pending: (host) => (hosts.get(host)?.parked ?? []).map((request): ParkedCall => ({ taskId: request.taskId, conversationId: request.conversationId, command: shown(request.command), reason: request.reason })),
    subscribe: (host, listener) => { const subscriber = (changed: string) => { if (changed === host) listener(); }; subscribers.add(subscriber); return () => void subscribers.delete(subscriber); },
    decide: async (host, taskId, allow, note) => {
      const item = pending().find((other) => other.host === host && other.request.taskId === taskId);
      return item ? answerCall(item, allow, note) : "not_found";
    },
    watch: (host) => {
      watched.set(host, (watched.get(host) ?? 0) + 1);
      if (started) refresh();
      let held = true;
      return () => {
        if (!held) return;
        held = false;
        const left = (watched.get(host) ?? 1) - 1;
        if (left > 0) watched.set(host, left); else watched.delete(host);
        if (started) refresh();
      };
    },
  };
  (globalThis as Record<symbol, unknown>)[GUARDS_KEY] = host;

  pi.on("session_start", (_event, ctx) => {
    ui = ctx.hasUI ? ctx.ui : undefined;
    started = true;
    shut = false;
    startedAt = Date.now();
    // A start with no shutdown before it must not leave the last life's queued prompts running.
    life.abort();
    life = new AbortController();
    slot[REGISTRY] = ctx.modelRegistry;
    guardTold = reviewTold = false;
    try { agentModel = readAgentModel(); } catch (error) { agentModel = undefined; ctx.ui?.notify?.(`pi-guards: ${(error as Error).message}; the guard model is off.`, "warning"); }
    if (agentModel) {
      const slash = agentModel.indexOf("/");
      if (!ctx.modelRegistry.find(agentModel.slice(0, slash), agentModel.slice(slash + 1))) { guardTold = true; ctx.ui?.notify?.(`pi-guards: guard model ${agentModel} is not available; fix agentModel in pi-guards.json.`, "error"); }
    }
    try { reviewModel = readReviewModel(); } catch (error) { reviewModel = undefined; ctx.ui?.notify?.(`pi-guards: ${(error as Error).message}; the review model is off.`, "warning"); }
    if (reviewModel && !ctx.modelRegistry.find(reviewModel.slice(0, reviewModel.indexOf("/")), reviewModel.slice(reviewModel.indexOf("/") + 1))) { reviewTold = true; ctx.ui?.notify?.(`pi-guards: review model ${reviewModel} is not available; fix reviewModel in pi-guards.json.`, "error"); }
    try { judgeAlwaysAsk = readJudgeAlwaysAsk(); } catch (error) { judgeAlwaysAsk = false; ctx.ui?.notify?.(`pi-guards: ${(error as Error).message}; the always-ask reasons go to a person.`, "warning"); }
    try { decisionThreshold = readDecisionThreshold(); } catch (error) { decisionThreshold = DEFAULT_THRESHOLD; ctx.ui?.notify?.(`pi-guards: ${(error as Error).message}; the threshold is ${DEFAULT_THRESHOLD}.`, "warning"); }
    try { calibrationLog = readCalibrationLog(); } catch (error) { calibrationLog = false; ctx.ui?.notify?.(`pi-guards: ${(error as Error).message}; the calibration log is off.`, "warning"); }
    try { decisionModel = readDecisionModel(); } catch (error) { decisionModel = undefined; ctx.ui?.notify?.(`pi-guards: ${(error as Error).message}; Jev judges.`, "warning"); }
    if (decisionModel && !ctx.modelRegistry.findOfType("classifier", decisionModel.slice(0, decisionModel.indexOf("/")), decisionModel.slice(decisionModel.indexOf("/") + 1))) { ctx.ui?.notify?.(`pi-guards: decision model ${decisionModel} is not an available classifier; no classifier judges, so flagged commands go to the models or a person. Fix decisionModel in pi-guards.json.`, "warning"); }
    slot[RULES] = { riskOf, fileRisk, judge, agent, reviewer, off: () => off, log };
    const saved = ctx.sessionManager.getBranch().filter((entry) => entry.type === "custom" && entry.customType === STATE).at(-1);
    const wasOff = (saved as { data?: { off?: boolean } } | undefined)?.data?.off === true;
    // A recorded choice wins over the flag, so /guards on survives a /reload or a resume of a session that started with --guards-off.
    off = saved ? wasOff : pi.getFlag("guards-off") === true;
    if (off && !saved) pi.appendEntry(STATE, { off });
    show(ctx);
    // A session switch (/new, /resume, /fork) runs on this instance: its task ids and answers are another session's.
    deniedForSession.clear();
    allowedForSession.clear();
    allowedKeys.clear();
    told.clear();
    asked.clear();
    answered.clear();
    // Notices this session already holds, from an earlier run or instance, are not sent again.
    for (const entry of ctx.sessionManager.getEntries()) if (entry.type === "custom_message" && entry.customType === MESSAGE_TYPE) {
      const details = entry.details as Partial<ApprovalRequest> & { id?: string } | undefined;
      if (details?.id && details.key) told.add(`${details.id}:${details.key}`);
    }
    refresh();
  });
  pi.on("session_shutdown", (event) => {
    started = false;
    shut = true;
    life.abort();
    for (const { stop } of hosts.values()) stop();
    hosts.clear();
    ui?.setWidget("guards-pending", undefined);
    ui = undefined;
    // Kept across /reload for the gates the harnesses keep; the next instance sets it again.
    if (event.reason !== "reload") { slot[REGISTRY] = undefined; slot[RULES] = undefined; }
  });
  pi.registerMessageRenderer<ApprovalRequest & { id: string }>(MESSAGE_TYPE, (message, { outputPad }, theme) => {
    const request = message.details;
    if (!request) return undefined;
    const text = `${theme.fg("warning", "●")} ${request.id} waits for approval ${theme.fg("dim", `(${request.reason})`)}\n${shown(request.command)}\n${theme.fg("dim", "Answer in interactive Pi: /guards-approve or /guards-deny")}`;
    const box = new Box(outputPad, 1, (value) => theme.bg("customMessageBg", value));
    box.addChild(new Text(text, 0, 0));
    return box;
  });

  pi.on("tool_call", async (event, ctx) => {
    const found = flagged({ riskOf, fileRisk }, event.toolName, event.input, ctx.cwd);
    if (!found) return undefined;
    const { command, judged: text, reason } = found;
    if (deniedForSession.has(command)) return { block: true, reason: `The user denied this exact command for the rest of this session (${reason}). Do not retry it; ask the user how to proceed.` };
    const keys = repeatableForSession(event.toolName) && !ALWAYS_ASK.has(reason) && !FILE_TARGET_REASONS.has(reason) ? commandKeys(text) : undefined;
    const keySet = keys?.map((key) => `${reason}\0${key}`);
    if (allowedForSession.has(command) || (keySet && keySet.every((key) => allowedKeys.has(key))) || off) return undefined;
    const allowSession = keys ? `Allow ${keys.join(", ")} for this session, whatever the arguments` : EXACT_SESSION;
    // A judge that throws leaves the command to the prompt below, never lets it run.
    const verdict = await judge({ command: text, reason, cwd: ctx.cwd, ...(ctx.signal ? { signal: ctx.signal } : {}) }).catch(() => undefined);
    const brief = cut(command);
    const classifierLabel = decisionModel || "Jev";
    const record = (outcome: CalibrationInput["outcome"], by: CalibrationInput["by"], second?: Awaited<ReturnType<typeof agent>>) => log({ source: "main", tool: event.toolName, reason, command, jev: verdict, decisionModel, second: second && { ...second, by: verdict ? "reviewModel" : "agentModel" }, outcome, by });
    if (verdict?.allow) { record("allow", "jev"); if (ctx.hasUI) ctx.ui.notify(`${classifierLabel} allowed ${reason} (${verdict.probability.toFixed(2)}): ${brief}`, "info"); return undefined; }
    const intent = () => ctx.sessionManager.getBranch().flatMap((entry) => entry.type === "message" && entry.message.role === "user" ? [textOf(entry.message as never)] : []).filter(Boolean);
    const speaker = verdict ? "Review model" : "Guard model";
    const second = await (verdict ? reviewer : agent)({ command: text, reason, cwd: ctx.cwd, intent, ...(ctx.signal ? { signal: ctx.signal } : {}) }).catch(() => undefined);
    if (second?.failed && ctx.hasUI && !(verdict ? reviewTold : guardTold)) { if (verdict) reviewTold = true; else guardTold = true; ctx.ui.notify(`pi-guards: ${plain(second.why)}.`, "error"); }
    if (second?.verdict === "allow") { record("allow", verdict ? "review model" : "guard model", second); if (ctx.hasUI) ctx.ui.notify(`${speaker} allowed ${reason}: ${plain(second.why)}: ${brief}`, "info"); return undefined; }
    if (!ctx.hasUI) { record("deny", "no ui", second); return { block: true, reason: `Blocked without a UI to confirm (${reason}).` }; }
    const advice = (verdict ? `\n${classifierLabel} says ask (allow ${verdict.probability.toFixed(2)})` : "") + (second ? `\n${speaker}: ${plain(second.why)}` : "");
    // Queued behind worker prompts; an aborted turn drops its prompt instead of asking later.
    let waited = 0;
    const turn = queue(async (signal) => { if (ctx.signal?.aborted) return undefined; const began = Date.now(); const picked = await ctx.ui.select(`Allow ${reason}?${advice}\n${shown(command)}`, [DENY_ONCE, ALLOW, ...(repeatableForSession(event.toolName) ? [allowSession] : []), DENY_SESSION], { timeout: CONFIRM_MS, blockedKind: "permission", signal: ctx.signal ? AbortSignal.any([ctx.signal, signal]) : signal }); waited = Date.now() - began; return picked; });
    // An aborted turn stops waiting behind another prompt as well, not only once its own turn comes.
    const choice = await (ctx.signal ? Promise.race([turn, new Promise<undefined>((done) => { if (ctx.signal!.aborted) done(undefined); else ctx.signal!.addEventListener("abort", () => done(undefined), { once: true }); })]) : turn);
    const timedOut = choice === undefined && waited >= CONFIRM_MS;
    record(choice === ALLOW || choice === allowSession ? "allow" : timedOut ? "timeout" : "deny", "person", second);
    if (choice === ALLOW) return undefined;
    if (choice === allowSession) { if (keySet) keySet.forEach((key) => allowedKeys.add(key)); else allowedForSession.add(command); return undefined; }
    if (choice === DENY_SESSION) {
      deniedForSession.add(command);
      return { block: true, reason: `The user denied this command for the rest of this session (${reason}). Do not retry it; ask the user how to proceed.` };
    }
    // ui.select reports expiry and Esc alike as undefined, so only the wait tells them apart.
    if (timedOut) return { block: true, reason: `Nobody answered within ${CONFIRM_MS / 60000} minutes, so this command (${reason}) did not run. This is a timeout, not a denial by the user; ask the user before retrying it.` };
    return { block: true, reason: `The user did not allow this command now (${reason}). It may be allowed later; ask before retrying it.` };
  });

  const answer = (allow: boolean) => async (args: string, ctx: ExtensionContext) => {
    const all = pending();
    const [first = "", ...rest] = args.trim().split(/\s+/);
    const named = all.find((item) => id(item) === first);
    // Allowing always names the call, so it never allows one parked after the list the user read. A deny may leave the
    // only call's id out, with or without a reason not shaped like one; a wrong id never takes it.
    const chosen = named ?? (!allow && all.length === 1 && !/^[^\s:]+:\d+$/.test(first) ? all[0] : undefined);
    if (!chosen) {
      ctx.ui.notify(all.length ? all.map(describe).join("\n") : "No pending approvals.", all.length ? "warning" : "info");
      return;
    }
    const note = (named ? rest : [first, ...rest]).join(" ").trim();
    const result = await answerCall(chosen, allow, allow ? undefined : note || undefined);
    ctx.ui.notify(`${allow ? "Allowed" : "Denied"} ${id(chosen)}: ${result}.`, result === "delivered" ? "info" : "warning");
  };
  pi.registerCommand("guards", {
    description: "Turn the guards off or on for this session, or show or set the guard and review models and whether they judge the always-ask reasons: [off|on|agent|review provider/id|off|decision provider/id|default|always-ask person|models|threshold 0.1-1|calibration on|off]",
    handler: async (args, ctx) => {
      const word = args.trim();
      if (word === "off" || word === "on") {
        off = word === "off";
        pi.appendEntry(STATE, { off });
        show(ctx);
        ctx.ui.notify(off ? "pi-guards: off for this session. Calls run unasked, workers included; a worker call already waiting still needs /guards-approve or /guards-deny. /guards on restores the guards." : "pi-guards: on.", off ? "warning" : "info");
        return;
      }
      const file = join(getAgentDir(), CONFIG_FILE);
      let current: { agent?: string; review?: string; decision?: string; alwaysAsk: boolean; threshold: number; calibration: boolean };
      try { current = { agent: readAgentModel(file), review: readReviewModel(file), decision: readDecisionModel(file), alwaysAsk: readJudgeAlwaysAsk(file), threshold: readDecisionThreshold(file), calibration: readCalibrationLog(file) }; } catch (error) { ctx.ui.notify(`pi-guards: fix ${file} first: ${(error as Error).message}`, "error"); return; }
      const summary = `Guard model (judges a flagged command when Jev gave no verdict): ${current.agent ?? "off"}\nReview model (rechecks a command Jev said ask about): ${current.review ?? "off"}\nDecision model (the classifier that judges first): ${current.decision ?? "default, typesafe/jev-latest"}\nAlways-ask reasons (privilege escalation, system commands, downloads run as code) answered by: ${current.alwaysAsk ? "Jev and the models (a person answers what they do not allow)" : "a person"}\nJev runs a command unasked at an allow probability of at least: ${current.threshold}\nCalibration log (${CALIBRATION_FILE} in the agent directory): ${current.calibration ? "on" : "off"}\nSaved to ${file}. Set with /guards agent|review provider/id|off, /guards decision provider/id|default, /guards always-ask person|models, /guards threshold 0.1-1 and /guards calibration on|off. /guards off|on switches every guard for this session.`;
      const [first, second] = args.trim().split(/\s+/);
      let which: string | undefined = first, value: string | undefined = second;
      if (!which) {
        if (ctx.mode !== "tui") { ctx.ui.notify(summary, "info"); return; }
        const pick = await ctx.ui.select(summary, ["Guard model", "Review model", "Decision model", "Always-ask reasons", "Decision threshold", "Calibration log"]);
        if (!pick) return;
        if (pick === "Decision threshold") {
          which = "threshold";
          value = await ctx.ui.input("Allow probability Jev needs to run a command unasked (above 0, at most 1):", String(current.threshold));
          if (!value) return;
        } else if (pick === "Calibration log") {
          const choice = await ctx.ui.select("Log each judged command to the calibration file?", current.calibration ? ["on", "off"] : ["off", "on"]);
          if (!choice) return;
          which = "calibration"; value = choice;
        } else if (pick === "Always-ask reasons") {
          const choice = await ctx.ui.select("Who answers the always-ask reasons?", current.alwaysAsk ? ["models", "person"] : ["person", "models"]);
          if (!choice) return;
          which = "always-ask"; value = choice;
        } else if (pick === "Decision model") {
          which = "decision";
          const available = await ctx.modelRegistry.getAvailableOfType?.("classifier");
          const classifiers = available?.map((model) => `${model.provider}/${model.id}`).filter((name) => name !== current.decision) ?? [];
          value = await ctx.ui.select(`${pick}:`, [...(current.decision ? [current.decision] : []), "default", ...classifiers]);
          if (!value) return;
        } else {
          which = pick === "Guard model" ? "agent" : "review";
          const now = which === "agent" ? current.agent : current.review;
          const models = ctx.modelRegistry.getAvailable().map((model) => `${model.provider}/${model.id}`).filter((name) => name !== now);
          value = await ctx.ui.select(`${pick}:`, [...(now ? [now] : []), "off", ...models]);
          if (!value) return;
        }
      }
      if (which === "decision") {
        const slash = (value ?? "").indexOf("/");
        if (!value || (value !== "default" && (slash < 1 || !ctx.modelRegistry.findOfType("classifier", value.slice(0, slash), value.slice(slash + 1))))) { ctx.ui.notify(value ? `pi-guards: ${value} is not an available classifier.` : "Usage: /guards decision provider/id|default", value ? "error" : "warning"); return; }
        try { writeSetting("decisionModel", value === "default" ? undefined : value, file); } catch (error) { ctx.ui.notify(`pi-guards: ${(error as Error).message}`, "error"); return; }
        decisionModel = value === "default" ? undefined : value;
        ctx.ui.notify(`pi-guards: decision model ${value === "default" ? "default (typesafe/jev-latest)" : value}.`, "info");
        return;
      }
      if (which === "threshold") {
        const number = value === undefined || !/^\d*\.?\d+$/.test(value) ? NaN : Number(value);
        if (!(number > 0 && number <= 1)) { ctx.ui.notify("Usage: /guards threshold <a number above 0 and at most 1>", "warning"); return; }
        try { writeSetting("decisionThreshold", number, file); } catch (error) { ctx.ui.notify(`pi-guards: ${(error as Error).message}`, "error"); return; }
        decisionThreshold = number;
        ctx.ui.notify(`pi-guards: Jev runs a command unasked at an allow probability of ${number} or more.`, "info");
        return;
      }
      if (which === "calibration") {
        if (value !== "on" && value !== "off") { ctx.ui.notify("Usage: /guards calibration on|off", "warning"); return; }
        try { writeSetting("calibrationLog", value === "on", file); } catch (error) { ctx.ui.notify(`pi-guards: ${(error as Error).message}`, "error"); return; }
        calibrationLog = value === "on";
        ctx.ui.notify(`pi-guards: calibration log ${value}. It records the command, scores and outcome in ${join(getAgentDir(), CALIBRATION_FILE)}, mode 0600.`, calibrationLog ? "warning" : "info");
        return;
      }
      if (which === "always-ask") {
        if (value !== "person" && value !== "models") { ctx.ui.notify("Usage: /guards always-ask person|models", "warning"); return; }
        try { writeSetting("judgeAlwaysAsk", value === "models", file); } catch (error) { ctx.ui.notify(`pi-guards: ${(error as Error).message}`, "error"); return; }
        judgeAlwaysAsk = value === "models";
        ctx.ui.notify(`pi-guards: always-ask reasons: ${judgeAlwaysAsk ? "Jev and the models judge them; a person answers what they do not allow" : "a person answers them"}.`, judgeAlwaysAsk ? "warning" : "info");
        return;
      }
      if ((which !== "agent" && which !== "review") || !value) { ctx.ui.notify("Usage: /guards [off|on|agent|review provider/id|off|decision provider/id|default|always-ask person|models|threshold 0.1-1|calibration on|off]", "warning"); return; }
      const slash = value.indexOf("/");
      if (value !== "off" && (slash < 1 || !ctx.modelRegistry.find(value.slice(0, slash), value.slice(slash + 1)))) { ctx.ui.notify(`pi-guards: ${value} is not an available model.`, "error"); return; }
      try { writeSetting(which === "agent" ? "agentModel" : "reviewModel", value === "off" ? undefined : value, file); } catch (error) { ctx.ui.notify(`pi-guards: ${(error as Error).message}`, "error"); return; }
      // Both models are read once at session start; the running session follows the file.
      if (which === "agent") agentModel = value === "off" ? undefined : value; else reviewModel = value === "off" ? undefined : value;
      if (which === "agent") guardTold = false; else reviewTold = false;
      ctx.ui.notify(`pi-guards: ${which === "agent" ? "guard" : "review"} model ${value === "off" ? "off" : value}.`, "info");
    },
  });
  pi.registerCommand("guards-approve", { description: "Allow a worker's parked command: host:task", handler: answer(true) });
  pi.registerCommand("guards-deny", { description: "Deny a worker's parked command, telling it why: [host:task] [reason]", handler: answer(false) });
}
