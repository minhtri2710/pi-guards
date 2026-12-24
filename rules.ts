/** The user's permission rules: `permissions` in pi-guards.json, read once per session and asked by both gates before anything else judges a call. */
import { join, resolve } from "node:path";
import { CONFIG_DIR_NAME, getAgentDir } from "@earendil-works/pi-coding-agent";
import { readJsonObject } from "@minhtri2710/pi-durable-shared/config-file";
import { WORKER_MCP_KEY } from "@minhtri2710/pi-durable-shared/guards-host";
import { readPaths, writtenPath } from "@minhtri2710/pi-durable-shared/tool-paths";
import { callOf } from "./calls.ts";
import { codeRunner, readFiles, runnerTails, writtenBy } from "./risk-programs.ts";
import { CONFIG_FILE, FILE_CHANGERS, FOLDS, type Run, isRulesFile, places, real, sensitive, writeRisks } from "./risk-paths.ts";
import { ALWAYS_ASK, HIDDEN_IN_EXPANSION, HOME_CONFIG, METADATA_REASON, SENSITIVE_READ, TEXT_INTO_SHELL, TOO_COMPLEX, VARIABLE_RUNS_CODE } from "./risk-reasons.ts";
import { ASSIGNMENT, LITERAL, OUTPUT, baseName, computed, peel, start, stdinFrom, unredirected } from "./risk-shell.ts";
import { GIT_VALUED } from "./risk-programs.ts";
import { runsOf } from "./risk.ts";

type Kind = "bash" | "edit" | "read" | "mcp";
type Rule = { kind: Kind; pattern: string; text: string; file: string };
/** `problems` are told to the user. `doubts` are the deny and ask entries nobody can read: what they were to catch is unknown, so every call asks. */
export type PermissionRules = { project: string; deny: readonly Rule[]; ask: readonly Rule[]; allow: readonly Rule[]; problems: readonly string[]; doubts: readonly string[] };
export type Ruling = { kind: "deny" | "ask"; why: string } | { kind: "allow" };

const LISTS = ["deny", "ask", "allow"] as const;

/** One rule, or why it cannot be read. */
function parse(value: unknown, file: string): Rule | string {
  if (typeof value !== "string") return "it is not text";
  const text = value.trim();
  if (/^mcp__[^\s()]+$/.test(text)) return { kind: "mcp", pattern: text, text, file };
  const match = /^(bash|edit|read)\(([\s\S]*)\)$/.exec(text), pattern = match?.[2].trim().replace(/\s+/g, " ");
  if (!match || !pattern) return "a rule is bash(git push *), edit(~/notes/**), read(~/.ssh/**), mcp__server__tool or mcp__server__*";
  const kind = match[1] as Kind;
  if (kind === "bash" && /[;&|<>`'"\\]|\$\(/.test(pattern)) return "a bash rule names one command, without quotes, pipes or redirects";
  if (kind === "bash" && pattern.endsWith(":*")) return `write bash(${pattern.slice(0, -2)} *)`;
  if (kind !== "bash" && /^~[^/]|[$]/.test(pattern)) return "a path is absolute, starts with ~/ or is relative to the project";
  return { kind, pattern, text, file };
}

/**
 * The rules of `<agentDir>/pi-guards.json`, and the deny and ask rules of `project`'s `.pi/pi-guards.json`. A project
 * may only make the guards stricter, so its file counts whether or not the project is trusted, and its allow does not.
 */
export function loadRules(project: string, agentDir = getAgentDir()): PermissionRules {
  const lists = { deny: [] as Rule[], ask: [] as Rule[], allow: [] as Rule[] }, problems: string[] = [], doubts: string[] = [];
  const doubt = (problem: string) => { problems.push(`${problem}; every call asks until it is fixed`); doubts.push(problem); };
  const load = (file: string, own: boolean) => {
    let raw: unknown;
    try { raw = readJsonObject(file)?.permissions; } catch (error) { doubt(error instanceof Error ? error.message : String(error)); return; }
    if (raw === undefined || raw === null) return;
    if (typeof raw !== "object" || Array.isArray(raw)) { doubt(`permissions in ${file} must be an object of deny, ask and allow`); return; }
    for (const [name, entries] of Object.entries(raw)) {
      const list = LISTS.find((item) => item === name);
      if (!list) { doubt(`permissions in ${file} has no ${JSON.stringify(name)}, only deny, ask and allow`); continue; }
      if (list === "allow" && !own) { problems.push(`allow in ${file} has no effect: a project may only deny and ask`); continue; }
      const tell = list === "allow" ? (problem: string) => problems.push(`${problem}; it allows nothing`) : doubt;
      if (!Array.isArray(entries)) { tell(`permissions.${list} in ${file} must be a list of rules`); continue; }
      for (const entry of entries) {
        const rule = parse(entry, file);
        if (typeof rule === "string") tell(`${list} rule ${JSON.stringify(entry)} in ${file} cannot be read: ${rule}`);
        else lists[list].push(rule);
      }
    }
  };
  load(join(agentDir, CONFIG_FILE), true);
  // Pi run in the home directory may name one file twice; the user's own reading of it stands.
  const file = join(project, CONFIG_DIR_NAME, CONFIG_FILE);
  if (resolve(file) !== resolve(agentDir, CONFIG_FILE)) load(file, false);
  return { project, ...lists, problems, doubts };
}

/** Whether `text` is `pattern`, where `*` stands for any text. Linear in both, so no pattern of a project can stall Pi. */
export function wild(pattern: string, text: string): boolean {
  let p = 0, t = 0, star = -1, mark = 0;
  while (t < text.length) {
    if (pattern[p] === "*") { star = p++; mark = t; }
    else if (p < pattern.length && pattern[p] === text[t]) { p++; t++; }
    else if (star >= 0) { p = star + 1; t = ++mark; }
    else return false;
  }
  while (pattern[p] === "*") p++;
  return p === pattern.length;
}
/** As `wild`, by path parts: `*` stays within a part, `**` is any number of parts, none included. */
function wildPath(pattern: string, path: string): boolean {
  const fold = (value: string) => (FOLDS ? value.toLowerCase() : value).split("/").filter(Boolean);
  const parts = fold(pattern), names = fold(path);
  let reached = new Set([0]);
  const skip = (from: Set<number>) => { for (const at of from) if (parts[at] === "**") from.add(at + 1); return from; };
  reached = skip(reached);
  for (const name of names) {
    const next = new Set<number>();
    for (const at of reached) { if (parts[at] === "**") next.add(at); else if (at < parts.length && wild(parts[at], name)) next.add(at + 1); }
    reached = skip(next);
  }
  return reached.has(parts.length);
}
/** The absolute patterns a path rule stands for: a relative one in the session's project and in the call's directory, each as spelled and with the links of its literal part followed. */
function absolute(pattern: string, bases: readonly string[]): string[] {
  return bases.flatMap((base) => {
    const whole = writtenPath(pattern, base), parts = whole.split("/"), glob = parts.findIndex((part) => part.includes("*"));
    const literal = parts.slice(0, glob < 0 ? undefined : glob).join("/") || "/", rest = glob < 0 ? [] : parts.slice(glob);
    let followed = literal;
    try { followed = real(literal); } catch { /* A path that cannot be followed is matched as spelled. */ }
    return [whole, [followed, ...rest].join("/")];
  });
}

/** The command `words` runs, without assignments, keywords and redirects. */
const plainWords = (words: readonly string[]) => unredirected(words.slice(start(words))).map((word) => word.replaceAll(LITERAL, ""));
/** A pattern that ends in ` *` covers the command without arguments too. */
const matchesText = (pattern: string, text: string) => wild(pattern, text) || (pattern.endsWith(" *") && wild(pattern.slice(0, -2), text));
/** Every way to read `words` as a program and its arguments: under its plain name, and without the options before its subcommand. */
function readings(words: readonly string[]): string[] {
  const [program, ...args] = plainWords(words);
  if (program === undefined) return [];
  const name = baseName(program), found = [[program, ...args], [name, ...args]];
  if (name === "git") {
    let at = 0;
    while (args[at]?.startsWith("-")) at += GIT_VALUED.has(args[at]) ? 2 : 1;
    found.push([name, ...args.slice(at)]);
  } else {
    // Which options take a value is not known here, so the word after one is read both ways.
    for (let at = 1; at < args.length && (args[at - 1].startsWith("-") || args[at - 2]?.startsWith("-")); at++) found.push([name, ...args.slice(at)]);
  }
  return found.map((item) => item.join(" "));
}

/** Reasons no bash rule clears: a person's alone, text that cannot be fully read, and changes to config that steers later runs, the rules files among them. */
const NEVER: ReadonlySet<string> = new Set([...ALWAYS_ASK, TOO_COMPLEX, HIDDEN_IN_EXPANSION, VARIABLE_RUNS_CODE, TEXT_INTO_SHELL, HOME_CONFIG, METADATA_REASON]);

/** Whether an allow rule covers `run`, a flagged command: read whole, as written, and writing nowhere else. */
function covered(run: Run, rules: readonly Rule[], readable: (path: string, run: Run) => boolean): boolean {
  const peeled = peel(run.words);
  if (!peeled || peeled.hidden || peeled.xargs || peeled.scripts.length || peeled.writes.length || peeled.chdir.length) return false;
  if (codeRunner(run.words)) return false;
  const words = plainWords(peeled.words);
  // A read rule for each sensitive file covers a command that is flagged for nothing else.
  if (run.reasons.every((reason) => reason === SENSITIVE_READ) && readFiles([...peeled.words, ...redirected(run.words)]).filter((path) => sensitive(path, run.cwd)).every((path) => readable(path, run))) return true;
  if (!words.length || words.some(computed) || runnerTails(baseName(words[0]), words.slice(1)).length) return false;
  const redirects = run.words.flatMap((word, index) => { const output = OUTPUT.exec(word); return output ? [output[1] || (run.words[index + 1] ?? "")] : []; });
  if (redirects.some((target) => writeRisks(target, run.cwd).length > 0)) return false;
  const text = words.join(" ");
  return rules.some((rule) => rule.kind === "bash" && matchesText(rule.pattern, text));
}

/** The input redirects of `words`, which peeling its wrappers drops. */
const redirected = (words: readonly string[]) => { const input = stdinFrom(words); return input === undefined ? [] : [`<${input}`]; };

/** The files `words` visibly changes. */
const changed = (words: readonly string[]) => {
  const { files, dirs } = writtenBy(words), [program = "", ...args] = plainWords(words);
  return [...files, ...dirs, ...(FILE_CHANGERS.test(baseName(program)) ? args.filter((arg) => !arg.startsWith("-")) : [])];
};

type McpServers = { entries?: ReadonlyMap<string, { server: { project?: string }; extension?: { tools?: readonly { name: string }[] } }> };
/** Whether a server of the user's own mcp.json gave workers `tool`; false when its origin is not recorded. */
const isUserMcp = (tool: string) => [...(globalThis as Record<symbol, McpServers | undefined>)[WORKER_MCP_KEY]?.entries?.values() ?? []]
  .some(({ server, extension }) => server.project === undefined && extension?.tools?.some(({ name }) => name === tool));

/**
 * What the rules say of a call, flagged (for `reason`) or not: deny before ask before allow, and undefined when none
 * matches. Deny and ask hold when any command or file of the call matches; allow only when all that is flagged does.
 */
export function rulingOn(rules: PermissionRules, tool: string, args: unknown, cwd: string | undefined, reason?: string): Ruling | undefined {
  const call = callOf(tool, args, cwd);
  if (!call) return undefined;
  const { deny, ask, allow, doubts } = rules;
  if (!deny.length && !ask.length && !allow.length && !doubts.length) return undefined;
  const here = resolve(cwd ?? process.cwd()), bases = [...new Set([rules.project, here])];
  const walks = call.shell ? call.shell.texts.flatMap((text) => call.shell!.dirs.map((dir) => runsOf(text, dir))) : [];
  const runs = walks.flatMap((walk) => walk.runs);
  let unread = walks.some((walk) => walk.reasons.some((item) => item === TOO_COMPLEX || item === HIDDEN_IN_EXPANSION));
  /** Each file as spelled, and where it leads: both count against a call, only the second for it. */
  type File = { spelled: readonly string[]; leads: readonly string[] };
  const opened = (list: () => readonly string[]): File[] => {
    try { return list().map((path) => ({ spelled: [path], leads: [real(path)] })); } catch { unread = true; return []; }
  };
  const shellFiles = (named: (words: readonly string[]) => readonly string[]) => runs.flatMap((run) => named(run.words).map((path): File => places(path, run.cwd)));
  const edits = call.edit === undefined ? shellFiles(changed) : opened(() => tool === "write" ? [writtenPath(call.edit!, here)] : readPaths(call.edit!, here));
  const reads = call.reads ? opened(() => call.reads!.flatMap((path) => readPaths(path, here))) : shellFiles(readFiles);
  const said = call.shell ? runs.flatMap((run) => readings(run.words)) : [];
  const names = (rule: Rule, path: string) => absolute(rule.pattern, bases).some((pattern) => wildPath(pattern, path));
  const hits = (rule: Rule) => rule.kind === "mcp" ? call.mcp === true && wild(rule.pattern, tool)
    : rule.kind === "bash" ? said.some((text) => matchesText(rule.pattern, text))
    : (rule.kind === "edit" ? edits : reads).some(({ spelled, leads }) => [...spelled, ...leads].some((path) => names(rule, path)));
  const named = (rule: Rule) => `${rule.text} in ${rule.file}`;

  const denied = deny.find(hits);
  if (denied) return { kind: "deny", why: named(denied) };
  const asked = ask.find(hits);
  if (asked) return { kind: "ask", why: `a call your rule ${named(asked)} asks about` };
  if (doubts.length) return { kind: "ask", why: `a call your rules may forbid (${doubts[0]})` };
  if (unread && [...deny, ...ask].some((rule) => rule.kind !== "mcp")) return { kind: "ask", why: "a call your deny and ask rules cannot be checked against" };

  if (reason !== undefined && ALWAYS_ASK.has(reason)) return undefined;
  const allows = (kind: Kind, { leads }: File) => leads.length > 0 && leads.every((path) => allow.some((rule) => rule.kind === kind && names(rule, path)));
  const allowed = call.mcp ? isUserMcp(tool) && allow.some(hits)
    : call.edit !== undefined ? !unread && edits.every((file) => allows("edit", file) && !file.leads.some(isRulesFile))
    : call.reads ? !unread && reads.length > 0 && reads.every((file) => allows("read", file))
    : reason !== undefined && walks.every((walk) => walk.closed && !walk.reasons.some((item) => NEVER.has(item)) && walk.runs.every((run) => !run.reasons.length || covered(run, allow, (path) => allows("read", places(path, run.cwd)))));
  return allowed ? { kind: "allow" } : undefined;
}
