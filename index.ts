import { realpathSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir, loadProjectContextFiles, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { defineSignal, Extension, Harness, SignalToken } from "@earendil-works/pi-durable";
import { Box, replaceControlCharacters, Text } from "@earendil-works/pi-tui";
import { GUARDS_KEY, type GuardsHost, type ParkedCall } from "@minhtri2710/pi-durable-shared/guards-host";
import { plain as shown } from "@minhtri2710/pi-durable-shared/status";
import { cascade, type Cascaded } from "./cascade.ts";
import { adviceOf, APPROVAL_SIGNAL, blockedBy, createApprovalExtension, decide, deniedBy, flagged, sessionKind, watchPending, type ApprovalRequest, type Decision, type Rules } from "./approval.ts";
import { CALIBRATION_FILE, type CalibrationInput, createCalibrationLog } from "./calibration.ts";
import { classifierLabel, createDecider, DEFAULT_THRESHOLD, JEV } from "./decision.ts";
import { createJudge, type RecordUsage, textOf, type Words } from "./judge.ts";
import { agentSection, loadPolicy, type Policy, remotesAtStart, remotesNow, type SeenRemotes } from "./policy.ts";
import { afterQuiet, ANY_ARGUMENTS, askPerson, type Question, QUIET_MS } from "./prompt.ts";
import { CONFIG_FILE, fileRisk, remembering } from "./risk-paths.ts";
import { MCP_REASON } from "./risk-reasons.ts";
import { commandKeys, foldersOf, riskOf } from "./risk.ts";
import { callOf, mcpServerFor, mcpServerNamed, mcpServerOf } from "./calls.ts";
import { type Applied, type Entry, LISTS, type PermissionRules, acceptAllow, addRule, exactRule, loadRules, mcpRules, refuseAllow, removeEntry, ruleOf, type Ruling, rulingOn, saveAllow, savedTrust, sameRules, suggestRule } from "./rules.ts";
import { type Added, type Adding, AddRule, labelOf, type Row, type Rulebook, RulesScreen, settingsScreen, type Stage } from "./screens.ts";
import { DEFAULT_JUDGE, readSetting, type SettingKey, type Settings, settingsFile, writeSetting } from "./settings.ts";

const MESSAGE_TYPE = "guards-pending";
const ALLOW = "Allow once", EXACT_SESSION = "Allow this exact command for this session", DENY_ONCE = "Deny once", DENY_SESSION = "Deny for this session";
const DENY = "Deny", DENY_NOTE = "Deny with a reason", ADD_RULE = "Create a rule…";
// The first option is preselected: a stray Enter never allows. A worker keeps waiting; the main agent's call is blocked.
// A host's Harness outlives a /reload and keeps the approval gate of the instance that created it, so the model
// registry the models run on lives in a process-wide slot, and a gate kept across /reload still asks them.
const REGISTRY = Symbol.for("pi-guards.registry");
// And for the risk rules and the models: a kept gate checks with the code the live instance loaded, not its own.
const RULES = Symbol.for("pi-guards.rules");
// The git remotes as each repository was first seen: a /reload must not make trusted what the agent added since.
const REMOTES = Symbol.for("pi-guards.remotes");
const slot = globalThis as { [REGISTRY]?: ExtensionContext["modelRegistry"]; [RULES]?: Rules; [REMOTES]?: Promise<SeenRemotes> };
/** The tool that asks the user a question; its result holds what the user answered. */
const QUESTION_TOOL = "ask_user_question";
/** The project's instruction files are cut to this for the judge. */
const MAX_PROJECT_RULES = 20_000;
/** One line of a command for a notice or the widget, marked when cut so nobody takes it for the whole command. */
const cut = (command: string) => { const flat = replaceControlCharacters(command).replace(/\s+/g, " "); return flat.length > 120 ? `${flat.slice(0, 119)}…` : flat; };
/** A model's text for the terminal, the judge's reason or advice built from it: one line, no control characters. */
const plain = (text: string) => replaceControlCharacters(text);
const sameFolder = (a: string, b: string) => { try { return realpathSync(a) === realpathSync(b); } catch { return false; } };
/** `text` with every character that does not show, or that moves others, spelled out: a person accepts what stands there. */
const visible = (text: string) => text.replace(/[\p{C}\p{Zl}\p{Zp}\p{DI}\u2800]|(?! )\p{Zs}/gu, (char) => `\\u{${char.codePointAt(0)!.toString(16)}}`);
const count = (rules: readonly unknown[]) => `${rules.length} Allow ${rules.length === 1 ? "rule" : "rules"} of this project`;
/** `turn`, or undefined as soon as `signal` aborts; the abort listener goes with whichever settles first. */
export async function untilAborted<T>(turn: Promise<T | undefined>, signal?: AbortSignal): Promise<T | undefined> {
  if (!signal) return turn;
  let stop = () => {};
  const aborted = new Promise<undefined>((done) => { stop = () => done(undefined); if (signal.aborted) stop(); else signal.addEventListener("abort", stop, { once: true }); });
  try { return await Promise.race([turn, aborted]); } finally { signal.removeEventListener("abort", stop); }
}
type Branch = ReturnType<ExtensionContext["sessionManager"]["getBranch"]>;
/** What the user said on `branch`: typed messages, and the answers given to the agent's questions. */
export const wordsOf = (branch: Branch): Words[] => branch.flatMap((entry): Words[] => {
  if (entry.type !== "message") return [];
  const { message } = entry;
  if (message.role === "user") { const text = textOf(message as never); return text ? [{ from: "user", text }] : []; }
  if (message.role !== "toolResult" || message.toolName !== QUESTION_TOOL || message.isError) return [];
  const { answers, cancelled, globalNote } = (message.details ?? {}) as { answers?: ({ question?: unknown; kind?: unknown; answer?: unknown; selected?: unknown; notes?: unknown } | null)[]; cancelled?: unknown; globalNote?: unknown };
  if (cancelled !== false || !Array.isArray(answers)) return [];
  const texts = (...values: unknown[]) => values.filter((value): value is string => typeof value === "string" && value.trim() !== "");
  return [
    // An answer that is no object says nothing, and hides none of the others.
    ...answers.flatMap((given): Words[] => {
      const { question, kind, answer, selected, notes } = given ?? {};
      const chosen = kind === "option" ? texts(answer) : Array.isArray(selected) ? texts(...selected) : [], typed = texts(kind === "option" ? undefined : answer, notes).join("\n");
      return typeof question === "string" && (chosen.length || typed) ? [{ from: "answer", questionByAgent: question, ...(chosen.length ? { chosenOptionsByAgent: chosen } : {}), ...(typed ? { typedByUser: typed } : {}) }] : [];
    }),
    ...texts(globalNote).map((text): Words => ({ from: "user", text })),
  ];
});
type Pending = { host: string; harness: Harness; token: SignalToken<Decision>; request: ApprovalRequest };

/**
 * Pi extension. The main agent's risky bash calls ask for confirmation, and are blocked without a UI. Pi extensions
 * that run Durable workers (pi-orchestrator, pi-teamwork, pi-swarm, pi-workflow) find the worker guards on globalThis: an approval gate on every
 * worker. Reviews and tests of a worker's work are the host's, not the guards'. A prompt asks about each worker's
 * parked command in any of those harnesses (Esc denies), and a widget lists them until they are answered. Parked calls are followed from each Harness's task graph, not polled.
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
  let ui: ExtensionContext["ui"] | undefined, mode: ExtensionContext["mode"];
  // Who judges a flagged call, read from pi-guards.json at session start and changed by /guards.
  const defaults = (): Settings => ({ judgeModel: DEFAULT_JUDGE, decisionModel: undefined, decisionThreshold: DEFAULT_THRESHOLD, calibrationLog: false });
  let settings: Settings = defaults();
  const log = createCalibrationLog(() => settings.calibrationLog);
  // Calls made outside the session's own turns are not in its messages; record them so the footer and /session count them.
  // A judge can finish after its session is gone (reload, replacement): Pi's appendUsage then throws (stale extension ctx), and the cost is lost, not the verdict.
  const spent = (kind: string): RecordUsage => (call) => { try { pi.appendUsage({ kind, ...call }); } catch {} };
  let policy: Policy | undefined, projectRules = "";
  const policyNow = () => policy ??= loadPolicy(process.cwd());
  const decider = createDecider(() => slot[REGISTRY], () => settings.decisionModel, policyNow, () => settings.decisionThreshold, spent("guard decision"));
  const judge = createJudge(() => slot[REGISTRY], () => settings.judgeModel, async (command, cwd) => {
    const seen = await (slot[REMOTES] ??= Promise.resolve<SeenRemotes>(new Map()));
    return { policy: policyNow(), projectRules, remotes: await remotesNow(foldersOf(command, cwd), seen) };
  }, spent("guard judge"));
  // The judge's failure is told to the user once per session; each failed call still shows it as advice.
  let judgeTold = false;
  // The session switch (/guards off, --guards-off): kept in the session, so a resume keeps it.
  let off = false;
  // The permission rules of the session's project, for its workers too, wherever they run. Kept past a shutdown: a worker running until the next session starts keeps them.
  let permissions: PermissionRules | undefined;
  const ruling: Rules["ruling"] = (tool, args, cwd, reason) => rulingOn(permissions ??= loadRules(process.cwd()), tool, args, cwd, reason);
  type Rule = PermissionRules["allow"][number];
  /** The question shows the command, or the tool's name, in full already. */
  const alwaysText = ({ text, server }: Rule) => !server ? "Always allow this exact command in this project"
    : text.endsWith("*") ? `Always allow all ${visible(server.name)} tools in this project, even those that change data` : "Always allow this tool in this project";
  /** Saves `rule` for `project` and lets it hold at once, for workers too; the call it was chosen for runs either way. */
  const always = async (project: string, rule: Rule, notify: (text: string, level: "info" | "error") => void) => {
    const problem = await changeRules(project, () => saveAllow(project, rule));
    if (problem) notify(`pi-guards: not saved, so this call alone is allowed: ${problem}`, "error");
    else notify(`pi-guards: always allowed in this project: ${rule.text}. /permissions lists these rules.`, "info");
  };
  const STATE = "pi-guards-state";
  const show = (ctx: ExtensionContext) => { if (ctx.hasUI) ctx.ui.setStatus("pi-guards", off ? "guards off" : undefined); };
  pi.registerFlag("guards-off", { description: "Start this session with the guards off", type: "boolean", default: false });
  // What the agent is told of the lists and rules: one text until /permissions changes a rule, so the prompt stays cached.
  let section: string | undefined, describe = () => {};
  const sectionNow = () => off ? undefined : section;
  const readProjectRules = (files: readonly { path: string; content: string }[] | undefined) => {
    const text = (files ?? []).map(({ path, content }) => `# ${path}\n${content}`).join("\n\n");
    projectRules = text.length > MAX_PROJECT_RULES ? `${text.slice(0, MAX_PROJECT_RULES)}\n[the rest is left out]` : text;
  };
  type Shown = Pick<Pending, "host" | "request">;
  const id = ({ host, request }: Shown) => `${host}:${request.taskId}`;
  const pending = () => [...hosts].flatMap(([host, { harness, token, parked }]) => parked.map((request): Pending => ({ host, harness, token, request })));
  // A widget, not a one-off notice: a parked worker stays visible until someone answers it or it is cancelled.
  const refresh = () => {
    const all = pending();
    const listed = new Set(all.map(keyOf));
    for (const key of asked) if (!listed.has(key)) { asked.delete(key); answered.delete(key); }
    for (const key of answered) if (!listed.has(key)) answered.delete(key);
    const paint = (color: "warning" | "dim", text: string) => ui && mode === "tui" ? ui.theme.fg(color, text) : text;
    ui?.setWidget(
      "guards-pending",
      all.length
        ? [
            paint("warning", `Workers waiting for approval: ${all.length}`),
            ...all.map((item) => `  ${id(item)} ${paint("dim", `(${item.request.reason})`)}: ${cut(item.request.command)}`)
          ]
        : undefined);
    for (const item of all) ask(item);
    redraw();
    // A prompt whose call left the list (answered elsewhere, cancelled, its host closed) or whose host now
    // shows it itself closes.
    const live = new Set(all.filter((item) => !watched.has(item.host)).map(keyOf));
    // A call that only woke briefly (a registry publish wakes every gate) parks again under the same key; its cut-off
    // prompt is forgotten so it is asked again then. One answered meanwhile is skipped through `answered`.
    // An answered one stays in `asked` until its call leaves the list, which also drops it from `answered`.
    for (const [key, prompt] of prompting) if (!live.has(key)) { prompt.abort(); if (!answered.has(key)) asked.delete(key); }
    return all;
  };
  // One prompt at a time, for workers and the main agent alike. Each parked call is asked once per instance. A
  // worker's prompt has no time limit and Esc denies it; it also closes when its
  // call is answered elsewhere or leaves the list. Without a UI the main agent is told instead; nobody can answer in this mode.
  // Kept until the call leaves the list: a call is listed as parked only after its gate reports it, and may still
  // be listed for a moment after its answer, so presence in pending() cannot tell when to forget it.
  const asked = new Set<string>(), answered = new Set<string>();
  // Hosts whose own view answers their calls, with one hold token per active watch.
  const watched = new Map<string, Set<symbol>>();
  // The open prompt of each call, closed when the call is answered or leaves the list.
  const prompting = new Map<string, AbortController>();
  const keyOf = (item: Pending) => `${id(item)}:${item.request.key}`;
  // Every answer goes through here, so a prompt still queued for the same call is skipped.
  const answerCall = async (item: Pending, allow: boolean, note?: string) => {
    const key = keyOf(item);
    answered.add(key);
    prompting.get(key)?.abort();
    // An answer that was not delivered is no answer: the call is still parked, so the next refresh asks again.
    try { return await decide(item.harness, item.token, item.request, allow, note); } catch (error) { answered.delete(key); asked.delete(key); throw error; }
  };
  // `shut` only after a shutdown: a host opened before this instance's session_start is still followed, but a caller
  // holding a shut-down instance's host cannot start a watch that nothing would stop.
  let asking: Promise<unknown> = Promise.resolve(), started = false, shut = false, startedAt = 0;
  // Aborted on shutdown: queued prompts are dropped and an open one closes, so a reloaded instance never shows them.
  let life = new AbortController();
  // The questions whose turn has not come, each by whether it is still to be asked.
  const queued = new Set<() => boolean>();
  // Draws an open screen of /guards or /permissions again; `closedAt` is when the last one closed.
  let redraw = () => {}, closedAt = -Infinity;
  const queue = <T>(prompt: (signal: AbortSignal) => Promise<T | undefined>, open: () => boolean) => {
    const { signal } = life;
    queued.add(open);
    redraw();
    const turn = asking.then(() => { queued.delete(open); return signal.aborted ? undefined : prompt(signal); });
    asking = turn.catch(() => {});
    return turn;
  };
  /** A screen in Pi's editor's place, until it is done or `signal` aborts. `quiet`: the keys still coming were typed for the question before it. */
  const openScreen = async <T>(ui: ExtensionContext["ui"], message: string, build: (stage: Stage, done: (value?: T) => void) => ReturnType<typeof settingsScreen>, signal: AbortSignal, quiet = false): Promise<T | undefined> => {
    let close = () => {};
    try {
      return await ui.custom<T | undefined>((tui, theme, keys, done) => {
        close = () => done(undefined);
        signal.addEventListener("abort", close, { once: true });
        if (signal.aborted) close();
        redraw = () => tui.requestRender();
        const waiting = () => { const count = [...queued].filter((open) => open()).length; return count ? `${count === 1 ? "A question is" : `${count} questions are`} waiting for you. Close this screen to answer.` : undefined; };
        const view = build({ theme, keys, rows: () => tui.terminal.rows, redraw: () => redraw(), waiting }, done);
        if (quiet) view.handleInput = afterQuiet(view.handleInput!.bind(view));
        return view;
      }, { blocked: { kind: "question", message } });
    } finally { signal.removeEventListener("abort", close); redraw = () => {}; closedAt = Date.now(); }
  };
  // A screen takes its turn among the questions: one that arrives meanwhile waits until it closes, so no key typed for the screen answers it.
  const showScreen = (ctx: ExtensionContext, message: string, build: (stage: Stage, done: () => void, signal: AbortSignal) => ReturnType<typeof settingsScreen>) =>
    queue((signal) => openScreen<void>(ctx.ui, message, (stage, done) => build(stage, () => done(), signal), signal), () => false);
  const settle = () => Date.now() - closedAt < QUIET_MS;
  type Answer = { choice?: string | undefined; ruled?: Ruling };
  /**
   * Asks about a call in its turn, and opens the steps of a rule from there, until it is answered or the rules settle it: one saved meanwhile, here
   * or for the question before, may. `build` gives the question, told whether a rule asks for it.
   */
  const askCall = async (asker: Pick<ExtensionContext, "ui" | "mode">, call: { tool?: string | undefined; args: unknown; cwd: string | undefined; reason: string | undefined }, build: (asking: boolean) => Question, signal: AbortSignal): Promise<Answer> => {
    const { tool, args, cwd, reason } = call;
    for (let added: Added | undefined; ;) {
      const now = tool && !off ? ruling!(tool, args, cwd, reason) : undefined;
      if (now && now.kind !== "ask") return { ruled: now };
      const question = build(now?.kind === "ask"), about = asker.mode === "tui" && tool && !off && permissions && reason !== undefined ? suggestRule(permissions, tool, args, cwd, reason) : undefined;
      const told = added ? [now ? `Rule saved: ${visible(added.text)}. Your rules ask about this call.` : `Rule saved, but it does not cover this call: ${visible(added.text)}.`] : [];
      const choice = await askPerson(asker, { ...question, advice: [...told, ...question.advice], options: about ? [...question.options.slice(0, -1), ADD_RULE, ...question.options.slice(-1)] : question.options, settle: settle() }, signal);
      if (choice !== ADD_RULE || !about) return { choice };
      added = await openScreen<Added>(asker.ui, "Create a rule", (stage, done) => new AddRule(stage, adding, { action: LISTS.indexOf("allow"), kind: KINDS.findIndex(({ kind }) => kind === about.kind), text: about.content }, done), signal, true);
      if (signal.aborted) return {};
      if (added) asker.ui.notify(`pi-guards: saved under ${LIST[LISTS[added.list]].name}: ${visible(added.text)}. /permissions lists these rules.`, "info");
    }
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
        const content = `${item.host} worker ${id(item)} waits for approval (${item.request.reason}): ${shown(item.request.command)}\nNo one can answer it in this mode. It waits until answered, also across an exit; to answer it, open this\
 session in interactive Pi. Tell the user the command and the reason; do not run it yourself.`;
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
        // Deny is first, so preselected: a stray Enter blocks. Esc (undefined) is Deny, with no note; only the signal (answered elsewhere, left the list, shutdown) answers nothing.
        const { tool, cwd = process.cwd(), command, input, mcp } = item.request, project = permissions?.project, args = input ?? { command };
        // Read again: the request tells the ask rule instead, when one asked.
        const reason = mcp ? MCP_REASON : tool && flagged({ riskOf, fileRisk }, tool, args, cwd)?.reason;
        let lasting: Rule[] = [];
        const { choice, ruled } = await askCall({ ui: prompts, mode }, { tool, args, cwd, reason }, () => {
          const exact = tool && permissions && reason && !mcp ? exactRule(permissions, tool, args, cwd, reason) : undefined;
          lasting = tool && permissions && mcp ? mcpRules(permissions, tool, mcp, MCP_REASON) : exact ? [exact] : [];
          const elsewhere = lasting.length && !sameFolder(cwd, project!) ? [`The worker runs in ${plain(cwd)}. "Always allow" saves the rule for ${plain(project!)}, the project of this session, and its workers.`] : [];
          return {
            title: `${item.host} worker ${item.request.reason === MCP_REASON ? "wants to use an MCP tool" : `wants approval: ${item.request.reason}`}`,
            command: shown(item.request.command),
            advice: [...(item.request.advice ? [plain(item.request.advice)] : []), ...elsewhere],
            options: [DENY, ALLOW, ...lasting.map(alwaysText), DENY_NOTE]
          };
        }, signal);
        if (signal.aborted) return;
        let rawNote: string | undefined;
        if (choice === DENY_NOTE) {
          rawNote = await prompts.input("Reason for the worker:", undefined, { blockedKind: "permission", signal });
          if (signal.aborted) return;
        }
        const note = rawNote?.trim();
        // An answer, expiry or cancel landing after the prompt shows in the result (duplicate, closed, not_found).
        const kept = lasting.find((rule) => choice === alwaysText(rule)), server = kept?.server && mcpServerOf(tool!);
        // The answer was for the server as the question showed it. The gate refuses the call by itself then; the denial holds should the definition change back first.
        const changed = !!kept?.server && (server?.name !== kept.server.name || server.server.fingerprint !== kept.server.fingerprint);
        if (changed) prompts.notify(`pi-guards: not saved, and the call does not run: the MCP server ${kept.server!.name} is not as it was when the question opened.`, "error");
        else if (kept) await always(project!, kept, (text, level) => prompts.notify(text, level));
        const allowed = ruled ? ruled.kind === "allow" : choice === ALLOW || (!!kept && !changed);
        const result = await answerCall(item, allowed, changed ? "The definition of its MCP server changed while the question was open." : note || undefined);
        prompts.notify(`${allowed ? "Allowed" : "Denied"} ${id(item)}: ${result}.`, result === "delivered" ? "info" : "warning");
      } finally {
        if (prompting.get(key) === own) prompting.delete(key);
      }
    }, () => stillParked(item) && !answered.has(key) && !watched.has(item.host)).catch((error) => {
      // A prompt that could not open (a stale ctx after a reload or session replacement, a throwing UI) was never
      // asked: forget it so the next refresh asks again, and say so; the widget alone would hide the failure.
      asked.delete(key);
      prompting.delete(key);
      try { ui?.notify(`pi-guards: could not ask about ${id(item)}: ${plain(error instanceof Error ? error.message : String(error))}. The call stays parked and is asked again.`, "error"); } catch {}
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
      return byHost.get(key) ?? byHost.set(key, [createApprovalExtension(() => slot[RULES] ?? { riskOf, fileRisk, ruling }, prefixes)]).get(key)!;
    },
    opened: (host, harness, signals) => {
      void follow(host, harness, signals)
        .then((attached) => { if (attached && started) refresh(); })
        .catch((error) => {
          if (hosts.get(host)?.harness === harness) {
            hosts.get(host)!.stop();
            hosts.delete(host);
          }
          if (!hosts.has(host)) {
            if (started) refresh();
            for (const subscriber of subscribers) subscriber(host);
          }
          const message = `pi-guards: could not watch ${plain(host)} for approvals: ${plain(error instanceof Error ? error.message : String(error))}.`;
          if (ui) {
            try { ui.notify(message, "error"); } catch { console.error(message); }
          } else {
            console.error(message);
          }
        });
    },
    closed: (host) => {
      const hadWatch = watched.delete(host);
      if (!hosts.has(host)) { if (hadWatch && started) refresh(); return; }
      hosts.get(host)!.stop();
      hosts.delete(host);
      if (started) refresh();
      for (const subscriber of subscribers) subscriber(host);
    },
    // The command as hosts show it: a worker's text reaches their terminal output through here.
    pending: (host) => (hosts.get(host)?.parked ?? []).map((request): ParkedCall => ({ taskId: request.taskId, conversationId: request.conversationId, command: shown(request.command), reason: request.reason })),
    subscribe: (host, listener) => { const subscriber = (changed: string) => { if (changed === host) listener(); }; subscribers.add(subscriber); return () => void subscribers.delete(subscriber); },
    decide: async (host, taskId, allow, note) => {
      const item = pending().find((other) => other.host === host && other.request.taskId === taskId);
      return item ? answerCall(item, allow, note) : "not_found";
    },
    watch: (host) => {
      const token = Symbol();
      let holds = watched.get(host);
      if (!holds) { holds = new Set(); watched.set(host, holds); }
      holds.add(token);
      if (started) refresh();
      let held = true;
      return () => {
        if (!held) return;
        held = false;
        const current = watched.get(host);
        if (!current?.delete(token)) return;
        if (!current.size) watched.delete(host);
        if (started) refresh();
      };
    },
  };
  (globalThis as Record<symbol, unknown>)[GUARDS_KEY] = host;

  const hasChatModel = (registry: ExtensionContext["modelRegistry"], name: string) => {
    const slash = name.indexOf("/");
    if (slash < 1) return false;
    const model = registry.find(name.slice(0, slash), name.slice(slash + 1));
    return !!model && registry.hasConfiguredAuth(model);
  };

  const hasClassifier = (registry: ExtensionContext["modelRegistry"], name: string) => !!registry.findOfType("classifier", name.slice(0, name.indexOf("/")), name.slice(name.indexOf("/") + 1));

  // Restores branch-scoped state (/guards off|on, its status text, and headless notices already on this branch).
  const restoreBranch = (ctx: ExtensionContext, recordFlag: boolean) => {
    const branch = ctx.sessionManager.getBranch();
    const saved = branch.filter((entry) => entry.type === "custom" && entry.customType === STATE).at(-1);
    const wasOff = (saved as { data?: { off?: boolean } } | undefined)?.data?.off === true;
    // A recorded choice wins over the flag, so /guards on survives a /reload or a resume of a session that started with --guards-off.
    off = saved ? wasOff : pi.getFlag("guards-off") === true;
    if (recordFlag && off && !saved) pi.appendEntry(STATE, { off });
    show(ctx);
    told.clear();
    // Notices this branch already holds, from an earlier run or instance, are not sent again.
    for (const entry of branch) if (entry.type === "custom_message" && entry.customType === MESSAGE_TYPE) {
      const details = entry.details as Partial<ApprovalRequest> & { id?: string } | undefined;
      if (details?.id && details.key) told.add(`${details.id}:${details.key}`);
    }
  };

  pi.on("session_start", (event, ctx) => {
    ui = ctx.hasUI ? ctx.ui : undefined;
    mode = ctx.mode;
    started = true;
    shut = false;
    startedAt = Date.now();
    // A start with no shutdown before it must not leave the last life's queued prompts running.
    life.abort();
    life = new AbortController();
    slot[REGISTRY] = ctx.modelRegistry;
    const project = ctx.cwd ?? process.cwd(), tell = (text: string, level: "info" | "warning" | "error" = "warning") => ctx.ui?.notify?.(`pi-guards: ${text}`, level);
    const trusted = ctx.isProjectTrusted?.() ?? false;
    permissions = loadRules(project, undefined, trusted);
    policy = loadPolicy(project);
    for (const problem of [...permissions.problems, ...policy.problems]) tell(`${plain(problem)}.`);
    if (permissions.held) tell(`${count(permissions.offered)} ${permissions.offered.length === 1 ? "holds" : "hold"}, as you accepted.`, "info");
    else if (permissions.offered.length) tell(`${count(permissions.offered)} ${permissions.offered.length === 1 ? "waits" : "wait"}: ${trusted ? "" : "trust the project, then "}review them with /permissions.`);
    const known = trusted && savedTrust(project);
    describe = () => { section = agentSection(policyNow(), permissions!, known); };
    describe();
    // The files a run loads replace these; a worker's call may come before the first run.
    readProjectRules(loadProjectContextFiles({ cwd: project, agentDir: getAgentDir() }));
    if (event.reason !== "reload" || !slot[REMOTES]) slot[REMOTES] = remotesAtStart(project);
    judgeTold = false;
    settings = defaults();
    const setting = <K extends SettingKey>(key: K, otherwise: Settings[K], then: string) => { try { settings[key] = readSetting(key); } catch (error) { settings[key] = otherwise; tell(`${(error as Error).message}; ${then}.`); } };
    setting("judgeModel", "off", "no judge, so you answer flagged calls");
    setting("decisionModel", undefined, "the decision model is off");
    setting("decisionThreshold", settings.decisionThreshold, `the threshold is ${settings.decisionThreshold}`);
    setting("calibrationLog", false, "the decision log is off");
    if (settings.judgeModel !== "off" && !hasChatModel(ctx.modelRegistry, settings.judgeModel)) { judgeTold = true; tell(`the judge ${settings.judgeModel} is not available, so you answer flagged calls. Choose another with /guards judge.`); }
    if (settings.decisionModel && !hasClassifier(ctx.modelRegistry, settings.decisionModel)) tell(`the decision model ${settings.decisionModel} is not available, so the judge gets every flagged call.`);
    slot[RULES] = { riskOf, fileRisk, decider, judge, off: () => off, ruling, section: sectionNow, log };
    // A session switch (/new, /resume, /fork) runs on this instance: its task ids and answers are another session's.
    deniedForSession.clear();
    allowedForSession.clear();
    allowedKeys.clear();
    asked.clear();
    answered.clear();
    restoreBranch(ctx, true);
    refresh();
  });
  pi.on("before_agent_start", (event) => {
    readProjectRules(event.systemPromptOptions.contextFiles);
    const text = sectionNow();
    if (text) event.systemPromptOptions.sections.guards = text; else delete event.systemPromptOptions.sections.guards;
  });
  pi.on("session_tree", (_event, ctx) => {
    restoreBranch(ctx, false);
    if (!ui) {
      asked.clear();
      refresh();
    }
  });
  pi.on("session_shutdown", (event) => {
    started = false;
    shut = true;
    life.abort();
    for (const { stop } of hosts.values()) stop();
    hosts.clear();
    watched.clear();
    ui?.setWidget("guards-pending", undefined);
    ui = undefined;
    // Kept across /reload for the gates the harnesses keep; the next instance sets it again.
    if (event.reason !== "reload") { slot[REGISTRY] = undefined; slot[RULES] = undefined; }
  });
  pi.registerMessageRenderer<ApprovalRequest & { id: string }>(MESSAGE_TYPE, (message, { outputPad }, theme) => {
    const request = message.details;
    if (!request) return undefined;
    const text = `${theme.fg("warning", "●")} ${request.id} waits for approval ${theme.fg("dim", `(${request.reason})`)}\n${shown(request.command)}\n${theme.fg("dim", "Open this session in interactive Pi to answer it.")}`;
    const box = new Box(outputPad, 1, (value) => theme.bg("customMessageBg", value));
    box.addChild(new Text(text, 0, 0));
    return box;
  });

  pi.on("tool_call", async (event, ctx) => {
    const { found, rule } = remembering(() => {
      const found = flagged({ riskOf, fileRisk }, event.toolName, event.input, ctx.cwd);
      return { found, rule: off ? undefined : ruling!(event.toolName, event.input, ctx.cwd, found?.reason) };
    });
    if (rule?.kind === "deny") return { block: true, reason: deniedBy(plain(rule.why)) };
    const asking = rule?.kind === "ask" ? rule : undefined;
    if (!found && !asking) return undefined;
    const { command, judged: text, targets, exact, judgeOnly } = found ?? { command: callOf(event.toolName, event.input, ctx.cwd)!.command, judged: "" };
    const reason = asking ? plain(asking.why) : found!.reason;
    if (deniedForSession.has(command)) return { block: true, reason: `The user denied this exact command for the rest of this session (${reason}). Do not retry it; ask the user how to proceed.` };
    if (rule?.kind === "allow") return undefined;
    const kind = asking ? undefined : sessionKind(event.toolName);
    const keys = kind && !exact ? commandKeys(text) : undefined;
    const keySet = keys?.map((key) => `${kind}\0${reason}\0${key}`);
    if (!asking && (allowedForSession.has(command) || (keySet && keySet.every((key) => allowedKeys.has(key))) || off)) return undefined;
    const allowSession = keys ? `Allow ${keys.join(", ")} for this session${ANY_ARGUMENTS}` : EXACT_SESSION;
    const said: Cascaded = asking || found?.person
      ? {}
      : await cascade(
          { decider, judge },
          { command: text, reason, cwd: ctx.cwd, words: () => wordsOf(ctx.sessionManager.getBranch()), ...(judgeOnly ? { judgeOnly } : {}), ...(targets ? { targets } : {}), ...(ctx.signal ? { signal: ctx.signal } : {}) });
    const { decision, judgement } = said, brief = cut(command);
    const record = (outcome: CalibrationInput["outcome"], by: CalibrationInput["by"]) => log({ source: "main", tool: event.toolName, reason, command, ...said, outcome, by });
    const notify = (text: string, level: "info" | "warning" | "error") => { if (ctx.hasUI) ctx.ui.notify(text, level); };
    if (decision?.allow) { record("allow", "decision model"); notify(`${classifierLabel(decision.model)} allowed ${reason} (${decision.probability.toFixed(2)}): ${brief}`, "info"); return undefined; }
    if (judgement?.failed && !judgeTold) { judgeTold = true; notify(`pi-guards: ${plain(judgement.why)}.`, "error"); }
    if (judgement?.verdict === "allow") { record("allow", "judge"); notify(`Judge allowed ${reason}: ${plain(judgement.why)}: ${brief}`, "info"); return undefined; }
    if (judgement?.verdict === "block") { record("deny", "judge"); notify(`Judge blocked ${reason}: ${plain(judgement.why)}: ${brief}`, "warning"); return { block: true, reason: plain(blockedBy(judgement)) }; }
    if (!ctx.hasUI) { record("deny", "no ui"); return { block: true, reason: `Blocked without a UI to confirm (${reason}).` }; }
    const advice = adviceOf(said).map(plain), project = permissions?.project;
    let exactly: Rule | undefined;
    // Queued behind worker prompts; an aborted turn drops its prompt instead of asking later.
    const turn = queue(async (signal) => {
      if (ctx.signal?.aborted) return undefined;
      return askCall(ctx, { tool: event.toolName, args: event.input, cwd: ctx.cwd, reason: found?.reason }, (asking) => {
        exactly = asking || !permissions ? undefined : exactRule(permissions, event.toolName, event.input, ctx.cwd, reason);
        return {
          title: `Allow ${reason}?`,
          command: shown(command),
          advice,
          options: [DENY_ONCE, ALLOW, ...(kind && !asking ? [allowSession] : []), ...(exactly ? [alwaysText(exactly)] : []), DENY_SESSION]
        };
      }, ctx.signal ? AbortSignal.any([ctx.signal, signal]) : signal);
    }, () => !ctx.signal?.aborted);
    // An aborted turn stops waiting behind another prompt as well, not only once its own turn comes.
    const { choice, ruled } = await untilAborted(turn, ctx.signal) ?? {} as Answer;
    // An aborted turn is no one's answer: the calibration log keeps only what a person chose.
    if (!ctx.signal?.aborted) record(ruled?.kind === "allow" || choice === ALLOW || choice === allowSession || (exactly && choice === alwaysText(exactly)) ? "allow" : "deny", "person");
    if (ruled?.kind === "deny") return { block: true, reason: deniedBy(plain(ruled.why)) };
    if (ruled || choice === ALLOW) return undefined;
    if (choice === allowSession) { if (keySet) keySet.forEach((key) => allowedKeys.add(key)); else allowedForSession.add(command); return undefined; }
    if (exactly && choice === alwaysText(exactly)) { await always(project!, exactly, notify); return undefined; }
    if (choice === DENY_SESSION) {
      deniedForSession.add(command);
      return { block: true, reason: `The user denied this command for the rest of this session (${reason}). Do not retry it; ask the user how to proceed.` };
    }
    return { block: true, reason: `The user did not allow this command now (${reason}). It may be allowed later; ask before retrying it.` };
  });

  pi.registerCommand("guards", {
    description: "Turn the guards off or on for this session, or show or set who judges: [off|on|judge provider/id|default|off|decision on|off|provider/id|threshold 0.1-1|calibration on|off]",
    getArgumentCompletions: (prefix) => {
      const values = ["on", "off", "judge", "judge default", "judge off", "decision on", "decision off", "threshold", "calibration on", "calibration off"];
      const hits = values.filter((value) => value.startsWith(prefix));
      return hits.length ? [...hits, ...values.filter((value) => !value.startsWith(prefix))].map((value) => ({ value, label: value })) : null;
    },
    handler: async (args, ctx) => {
      const word = args.trim();
      const turn = (to: "on" | "off") => {
        off = to === "off";
        pi.appendEntry(STATE, { off });
        show(ctx);
        ctx.ui.notify(
          off
            ? "pi-guards: off for this session. Calls run unasked, workers included; a worker call already waiting still needs its prompt answered. /guards on restores the guards."
            : "pi-guards: on.",
          off ? "warning" : "info");
      };
      if (word === "off" || word === "on") { turn(word); return; }
      const file = settingsFile();
      const read = (): Settings => ({ judgeModel: readSetting("judgeModel", file), decisionModel: readSetting("decisionModel", file), decisionThreshold: readSetting("decisionThreshold", file), calibrationLog: readSetting("calibrationLog", file) });
      let current: Settings;
      try { current = read(); } catch (error) { ctx.ui.notify(`pi-guards: fix ${file} first: ${(error as Error).message}`, "error"); return; }
      const values = () => ({ guards: off ? "off" : "on", judge: current.judgeModel, decision: current.decisionModel ?? "off", threshold: String(current.decisionThreshold), calibration: current.calibrationLog ? "on" : "off", permissions: ruleCount(ctx) });
      const set = async <K extends SettingKey>(key: K, value: Settings[K] | undefined, then: string, level: "info" | "warning" = "info") => {
        try { await writeSetting(key, value, file); settings[key] = readSetting(key, file); } catch (error) { ctx.ui.notify(`pi-guards: ${(error as Error).message}`, "error"); return; }
        ctx.ui.notify(`pi-guards: ${then}`, level);
      };
      const threshold = (value: string | undefined) => { const number = value === undefined || !/^\d*\.?\d+$/.test(value) ? NaN : Number(value); return number > 0 && number <= 1 ? number : undefined; };
      const change = async (which: string | undefined, value: string | undefined) => {
        if (which === "judge" && value) {
          const name = value === "default" ? DEFAULT_JUDGE : value;
          if (name !== "off" && !hasChatModel(ctx.modelRegistry, name)) { ctx.ui.notify(`pi-guards: ${name} is not an available model.`, "error"); return; }
          judgeTold = false;
          await set("judgeModel", value === "default" ? undefined : value, name === "off" ? "no AI judge: you answer risky calls." : `AI judge ${name}.`);
        } else if (which === "decision" && value) {
          const name = value === "on" ? JEV : value === "off" ? undefined : value;
          if (name && (name.indexOf("/") < 1 || !hasClassifier(ctx.modelRegistry, name))) { ctx.ui.notify(`pi-guards: ${name} is not an available classifier.`, "error"); return; }
          await set("decisionModel", name, `fast pre-check ${name ?? "off"}.`);
        } else if (which === "threshold") {
          const number = threshold(value);
          if (number === undefined) { ctx.ui.notify("Usage: /guards threshold <a number above 0 and at most 1>", "warning"); return; }
          await set("decisionThreshold", number, `the fast pre-check lets a call through when at least ${number} sure.`);
        } else if (which === "calibration" && (value === "on" || value === "off")) {
          await set("calibrationLog", value === "on", `decision log ${value}. It records the command, scores and outcome in ${join(getAgentDir(), CALIBRATION_FILE)}, mode 0600.`, value === "on" ? "warning" : "info");
        } else ctx.ui.notify("Usage: /guards [off|on|judge provider/id|default|off|decision on|off|provider/id|threshold 0.1-1|calibration on|off]", "warning");
      };
      if (word) { const [which, value] = word.split(/\s+/); await change(which, value); return; }
      if (ctx.mode !== "tui") {
        const now = values();
        say(ctx, `Guards: ${now.guards}\nAI judge: ${now.judge}\nFast pre-check: ${now.decision}\nPre-check certainty: ${now.threshold}\nDecision log: ${now.calibration}\nPermissions: ${now.permissions}\nSet with /guards on|off, judge provider/id|default|off, decision on|off|provider/id, threshold 0.1-1 or calibration on|off. /permissions lists the rules.`);
        return;
      }
      const names = (models: readonly { provider: string; id: string }[]) => models.map((model) => `${model.provider}/${model.id}`);
      const judges = names(ctx.modelRegistry.getAvailable()), classifiers = names((await ctx.modelRegistry.getAvailableOfType?.("classifier")) ?? []), now = values();
      await showScreen(ctx, "Set up pi-guards", (stage, done, signal) => settingsScreen(stage, [
        { id: "guards", label: "Guards", value: now.guards, kind: "switch", about: "Checks what this session and its workers are about to do. Off lasts for this session only." },
        { id: "judge", label: "AI judge", value: now.judge, kind: "model", models: judges, about: "Reads a risky call, then allows it, blocks it or asks you." },
        { id: "decision", label: "Fast pre-check", value: now.decision, kind: "model", models: classifiers, about: "A fast model that may let a routine call through before the AI judge reads it. It never blocks." },
        { id: "threshold", label: "Pre-check certainty", value: now.threshold, kind: "text", check: (text) => threshold(text.trim()) === undefined ? "Write a number above 0 and at most 1." : undefined, about: "How sure the fast pre-check must be to let a call through: above 0, at most 1. A higher number lets fewer through." },
        { id: "calibration", label: "Decision log", value: now.calibration, kind: "switch", about: `Writes down each risky command a model was asked about, what it said and the outcome, in ${CALIBRATION_FILE} in Pi's agent folder.` },
        { id: "permissions", label: "Permissions", value: `${now.permissions}  ›`, kind: "rules", open: (back) => rulesScreen(ctx, stage, back, signal), now: () => `${ruleCount(ctx)}  ›`, about: "Your own rules for what to block, what to ask you about and what to allow." },
      ], async (id, value) => {
        if (id === "guards") turn(value === "on" ? "on" : "off");
        else if (values()[id as "judge"] !== value) await change(id, value);
        // Read again, as the choice may not have been saved.
        try { current = read(); } catch { /* The failed change said so, and the last values stand. */ }
        return { ...values(), permissions: `${ruleCount(ctx)}  ›` };
      }, done));
    },
  });

  /** A text for a mode without screens; print and JSON modes show no notices. */
  const say = (ctx: ExtensionContext, text: string) => { if (ctx.mode === "print" || ctx.mode === "json") console.log(text); else ctx.ui.notify(text, "info"); };
  // What the screens call the lists of the file.
  const LIST = {
    deny: { name: "Block", choice: "Block it", color: "error", about: "Always blocked, whatever anyone says." },
    ask: { name: "Ask me", choice: "Ask me", color: "warning", about: "You are asked every time." },
    allow: { name: "Allow", choice: "Allow it", color: "success", about: "Runs without asking. The gravest, such as sudo, still ask." },
  } as const;
  const FROM = { user: "all projects", saved: "this project", project: "project file" };
  const WHERE = { user: "in your own file, for all projects", saved: "in your own file, for exactly this command in this project", project: "in the project's own file, which is not changed here" };
  const KIND = { bash: "Command", edit: "Edit", read: "Read", mcp: "MCP" };
  const KINDS = [
    { kind: "bash", label: "Command", hint: "such as git push *", question: "Which command?" },
    { kind: "edit", label: "Edit files", hint: "such as ~/notes/**", question: "Which files?" },
    { kind: "read", label: "Read files", hint: "such as ~/.ssh/**", question: "Which files?" },
    { kind: "mcp", label: "MCP tool", hint: "such as mcp__github__*", question: "Which tool?" },
  ] as const;
  /** What the patterns of a kind mean, as rulingOn reads them in `list`. */
  const patterns = (list: Entry["list"], kind: (typeof KINDS)[number]["kind"]) =>
    kind === "bash" ? 'A * is any text, and " *" at the end also covers the command alone. Without a * it is exactly this command.'
    : kind === "mcp" ? "mcp__server__tool is one tool, and mcp__server__* is every tool of that server."
    : `~/x counts from your home folder, /x from the project, //x from the disk. ${list === "allow" ? "x counts from the folder the call runs in. A folder does not cover what is in it: write x/**." : "x/y counts from the project and from the folder the call runs in, and a single name fits at any depth. A folder covers all that is in it."} * stays within one folder, ** crosses folders.`;
  /** Lets what `save` saved for `project` hold at once; or says why nothing was saved, and nothing changes. */
  const changeRules = async (project: string, save: () => Promise<Applied>): Promise<string | undefined> => {
    try {
      const applied = await save();
      if (permissions?.project === project) { permissions = applied(permissions); describe(); }
      return undefined;
    } catch (error) { return plain((error as Error).message); }
  };
  const keyOfRule = (from: Entry["from"], { text, server }: Rule) => JSON.stringify([from, text, server]);
  /** The rules as the files hold them now. The session keeps those it started with, and what was changed here since. */
  const rulebook = (ctx: ExtensionContext, signal: AbortSignal): Rulebook => {
    const rules = permissions ??= loadRules(ctx.cwd ?? process.cwd());
    const { project } = rules, trusted = ctx.isProjectTrusted?.() ?? false, now = loadRules(project, undefined, trusted), { offered, held } = now;
    const change = async (save: () => Promise<Applied>) => { const problem = await changeRules(project, save); if (problem) ctx.ui.notify(`pi-guards: not saved: ${problem}`, "error"); };
    const ask = (title: string, command: string, advice: string, options: readonly string[]) => askPerson(ctx, { title, command, advice: [advice], options, window: true, cancel: "close" }, signal);
    const own = (rules: PermissionRules) => rules.allow.filter((rule) => rule.file === settingsFile());
    const texts = (rules: PermissionRules["offered"]) => rules.map((rule) => visible(rule.text)).join("\n");
    const row = (list: Entry["list"], entry: Entry): Row => {
      const { from, value, rule } = entry, served = rule?.server && mcpServerNamed(rule.server.name)?.server.fingerprint;
      const known = list === "allow" && rule?.kind === "mcp" && !rule.server ? mcpServerFor(rule.pattern) : undefined;
      const why = served !== undefined && served !== rule!.server!.fingerprint ? "allows nothing now, as the definition of the server changed since you allowed it"
        : known && known.server.project !== undefined ? `allows nothing for the server ${known.name}, which this project defines: add it again here, or from a worker's question` : entry.why, where = rule?.server ? `in your own file, for this project and the server ${visible(rule.server.name)} as it was defined then` : WHERE[from];
      const text = visible(rule ? rule.text : typeof value === "string" ? value : JSON.stringify(value)), waits = list === "allow" && from === "project" && !held;
      return {
        ...(rule ? { key: keyOfRule(from, rule), kind: KIND[rule.kind] } : {}), text: rule && rule.kind !== "mcp" ? text.slice(text.indexOf("(") + 1, -1) : text,
        from: FROM[from] + (!rule ? ", cannot be read" : waits ? ", waiting" : ""), warn: !!why || waits,
        about: `${why ? `${rule ? "This rule " : "Cannot be read: "}${visible(why)}. ` : ""}Saved ${rule && text.length <= 100 ? `as ${text} ` : ""}${where}.`,
        pick: async () => {
          if (from === "project") { await ask(`A rule of this project, under ${LIST[list].name}`, text, `It stands in ${visible(join(project, ".pi", CONFIG_FILE))}, which is not changed here.`, ["Close"]); return; }
          const remove = "Remove";
          if (await ask(`Remove this rule from ${LIST[list].name}?`, text, `Saved ${where}. ${rule ? "It stops counting at once, for workers too." : `It cannot be read: ${visible(why!)}.`}`, ["Keep", remove]) === remove) await change(() => removeEntry(project, entry));
        },
      };
    };
    const accept: Row = {
      text: `Review the ${count(offered)}`, warn: true, about: `They wait${trusted ? " until you accept them" : ", as the project is not trusted"}, and allow nothing until then.`,
      pick: async () => {
        const yes = `Accept ${offered.length === 1 ? "this rule" : `these ${offered.length} rules`}`;
        const choice = await ask(`${count(offered)}: ${trusted ? "waiting for you" : "waiting, as the project is not trusted"}. Calls they cover run without a question and without a model, for as long as the list stays exactly this:`,
          texts(offered), `From ${visible(offered[0].file)}`, ["Close", ...(trusted ? [yes] : [])]);
        // Only these are added: the deny and ask rules stay as the session started with them.
        if (trusted && choice === yes) await change(async () => { await acceptAllow(project, offered); return (rules) => ({ ...rules, offered, held: true, allow: [...own(rules), ...offered] }); });
      },
    };
    const refuse: Row = {
      text: "Take back what you accepted for this project", about: "The Allow rules of the project's own file then wait for you again.",
      pick: async () => {
        const yes = "Take it back";
        if (await ask("Take back the Allow rules you accepted for this project?", texts(rules.held ? rules.offered : offered), "They stop counting at once, for workers too.", ["Keep", yes]) === yes)
          await change(async () => { await refuseAllow(project); return (rules) => ({ ...rules, held: false, allow: own(rules) }); });
      },
    };
    const told = now.problems.filter((problem) => !now.entries.some((entry) => entry.problem && problem.startsWith(entry.problem)));
    return {
      lists: LISTS.map((list) => ({
        ...LIST[list],
        rows: [
          ...(list === "allow" ? [...(offered.length && !held ? [accept] : []), ...(held || rules.held ? [refuse] : [])] : []),
          ...(["user", "saved", "project"] as const).flatMap((from) => now.entries.filter((entry) => entry.list === list && entry.from === from)).map((entry) => row(list, entry)),
        ],
      })),
      notes: [...told.map((problem) => `${visible(problem)}.`), ...(sameRules(now, rules) ? [] : ["The files changed since this session read them. It keeps the rules it has until /reload."])],
    };
  };
  const rulesIn = ({ rows }: Rulebook["lists"][number]) => rows.filter((row) => row.from);
  /** How many rules the lists of /permissions show. */
  const ruleCount = (ctx: ExtensionContext) => { const count = rulebook(ctx, life.signal).lists.flatMap(rulesIn).length; return `${count} ${count === 1 ? "rule" : "rules"}`; };
  /** The rule a text of the add steps makes for the list `action`, and where it holds. An Allow for an MCP server that this project defines is saved for the project, as in the user's list it would allow nothing. */
  const drafted = (action: number, kind: number, text: string): { rule: Rule; where: string } | string => {
    const rule = ruleOf(KINDS[kind].kind, text), list = LISTS[action];
    if (typeof rule === "string" || rule.kind !== "mcp" || list !== "allow") return typeof rule === "string" ? rule : { rule, where: "in all projects" };
    const known = mcpServerFor(rule.pattern);
    if (known && known.server.project !== undefined) return { rule: { ...rule, server: { name: known.name, fingerprint: known.server.fingerprint } }, where: `in this project only, for the server ${known.name} as the project defines it now${permissions?.trusted ? "" : ". It allows nothing until Pi trusts the project"}` };
    return { rule, where: `in all projects, only for a server of your own mcp.json${known ? "" : ". No such server is known now; for one a project defines, a worker's question offers to allow it"}` };
  };
  const adding: Adding = {
    actions: LISTS.map((list) => ({ label: LIST[list].choice, hint: LIST[list].about })),
    kinds: KINDS,
    about: (action, kind) => patterns(LISTS[action], KINDS[kind].kind),
    preview: (action, kind, text) => { const draft = drafted(action, kind, text); return typeof draft === "string" ? ["Saves: nothing yet"] : [`Saves: ${visible(draft.rule.text)}`, `${LIST[LISTS[action]].name}, ${draft.where}`]; },
    save: async (action, kind, text) => {
      const draft = drafted(action, kind, text), project = permissions!.project;
      if (typeof draft === "string") return { refused: `Not saved: ${visible(draft)}.` };
      const { rule } = draft, problem = await changeRules(project, () => rule.server ? saveAllow(project, rule) : addRule(LISTS[action], rule));
      return problem ? { refused: `Not saved: ${problem}.` } : { key: keyOfRule(rule.server ? "saved" : "user", rule), text: rule.text };
    },
  };
  const rulesScreen = (ctx: ExtensionContext, stage: Stage, done: () => void, signal: AbortSignal) => new RulesScreen(stage, () => rulebook(ctx, signal), adding, done);
  pi.registerCommand("permissions", {
    description: "List, add and remove the rules that block, ask about or allow calls",
    handler: async (_args, ctx) => {
      if (ctx.mode !== "tui") {
        const { lists, notes } = rulebook(ctx, life.signal);
        say(ctx, [...lists.flatMap((list) => { const rules = rulesIn(list); return [`${list.name} (${rules.length})`, ...rules.map((row) => `  ${labelOf(row)}  [${row.from}]`)]; }), ...notes, "Open /permissions in interactive Pi to change them."].join("\n"));
        return;
      }
      await showScreen(ctx, "Change the permission rules", (stage, done, signal) => rulesScreen(ctx, stage, done, signal));
    },
  });
}
