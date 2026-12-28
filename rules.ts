/** The user's permission rules: `permissions` in pi-guards.json, read once per session and asked by both gates before anything else judges a call. */
import { existsSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { CONFIG_DIR_NAME, getAgentDir, ProjectTrustStore } from "@earendil-works/pi-coding-agent";
import { readJsonObject } from "@minhtri2710/pi-durable-shared/config-file";
import { readPaths, writtenPath } from "@minhtri2710/pi-durable-shared/tool-paths";
import { carriesCredential } from "./calibration.ts";
import { callOf, everyTool, mcpServerOf } from "./calls.ts";
import { GIT_VALUED, codeRunner, downloadFiles, gitCall, gitKeeps, gitWrites, readFiles, runnerTails, writtenBy } from "./risk-programs.ts";
import { CONFIG_FILE, FILE_CHANGERS, type Cwd, type Run, changesRules, grantingFiles, isRulesFile, moved, normalized, places, real, remembering, rulesFiles, sensitive, withinFolded, writeRisks, writesInside } from "./risk-paths.ts";
import { ALWAYS_ASK, GRANTS, HIDDEN_IN_EXPANSION, HOME_CONFIG, INLINE_CODE, MANY_FOLDERS, METADATA_REASON, SENSITIVE_READ, TEXT_INTO_SHELL, TOO_COMPLEX, UNREAD_INDEX, VARIABLE_RUNS_CODE } from "./risk-reasons.ts";
import { ASSIGNMENT, FOLDS, LITERAL, XARGS_INPUT, baseName, computed, foldCase, peel, programName, start, stdinFrom, subscripted, unredirected } from "./risk-shell.ts";
import { commandKeys, runsOf } from "./risk.ts";
import { settingsFile, updateConfig } from "./settings.ts";

export type Kind = "bash" | "edit" | "read" | "mcp";
/** `server` is set for an MCP rule of `projectAllow`: it holds for that server, as it was defined then, only. */
export type Rule = { kind: Kind; pattern: string; text: string; file: string; server?: { name: string; fingerprint: string } };
/** One entry as a file holds it, `value`, of the user's file, of `projectAllow` there, or of the project's own file. `rule` is absent when it cannot be read; `why` says that, or what else is wrong with it, and `problem` is how the user was told. */
export type Entry = { list: List; from: "user" | "saved" | "project"; value: unknown; rule?: Rule; why?: string; problem?: string };
/** `problems` are told to the user. `doubts` are the deny and ask entries nobody can read: what they were to catch is unknown, so every call asks.
 * `offered` are the allow rules of the project's own file, which are in `allow` only when `held`, and
 * `saved` what the user always allows in this project: a command clears a call whose whole text it is, and no other, and an MCP rule the tools of its server. `trusted` is whether Pi trusts the project. `entries` is what the files held when they were read. */
export type PermissionRules = { project: string; trusted: boolean; offered: readonly Rule[]; held: boolean; saved: readonly Rule[]; deny: readonly Rule[]; ask: readonly Rule[]; allow: readonly Rule[]; problems: readonly string[]; doubts: readonly string[]; entries: readonly Entry[] };
export type Ruling = { kind: "deny" | "ask"; why: string } | { kind: "allow" };

export const LISTS = ["deny", "ask", "allow"] as const;
export type List = (typeof LISTS)[number];
/** Longest pattern read, so that none can stall Pi. */
const MAX_PATTERN = 500;

const KINDS: Readonly<Record<string, Kind>> = { Bash: "bash", Edit: "edit", Read: "read" };
/** Claude Code's tools that a rule here names by another. */
const RENAMED: ReadonlyMap<string, string> = new Map([["bash", "Bash"], ["powershell", "Bash"], ["edit", "Edit"], ["write", "Edit"], ["notebookedit", "Edit"], ["multiedit", "Edit"], ["read", "Read"], ["glob", "Read"], ["grep", "Read"]]);
/** What to write for `text`, which is no rule. */
function instead(text: string): string {
  const [, name = "", given] = /^(\w+)(?:\(([\s\S]*)\))?$/.exec(text) ?? [], tool = RENAMED.get(name.toLowerCase());
  if (tool && !given?.trim()) return `write ${tool}(${tool === "Bash" ? "*" : "//**"})`;
  // A path in lower-case `read(/etc/x)` was absolute.
  if (tool) return `write ${tool}(${/^(?:edit|read)$/.test(name) && /^\/(?!\/)/.test(given!) ? "/" : ""}${given})`;
  if (/^mcp__[^\s()]+$/.test(text)) return `write ${text}__*`;
  return "a rule is Bash(git push *), Edit(~/notes/**), Read(~/.ssh/**), mcp__server__tool or mcp__server__*";
}
/** One rule, or why it cannot be read. */
export function parse(value: unknown, file: string): Rule | string {
  if (typeof value !== "string") return "it is not text";
  const text = value.trim();
  if (text.length > MAX_PATTERN) return `it is longer than ${MAX_PATTERN} characters`;
  if (/^mcp__[^\s()]+?__[^\s()]+$/.test(text)) return { kind: "mcp", pattern: text, text, file };
  const match = /^(Bash|Edit|Read)\(([\s\S]*)\)$/.exec(text), kind = KINDS[match?.[1] ?? ""], given = match?.[2].trim().replace(/\s+/g, " ");
  const pattern = kind === "bash" ? given?.replace(/(?<=.):\*$/, " *") : given;
  if (!pattern) return instead(text);
  if (/^\w+ ?:/.test(pattern)) return "a rule names a command or a path, not a parameter";
  if (kind === "bash" && /[;&|<>`'"\\]|\$\(/.test(pattern)) return "a Bash rule names one command, without quotes, pipes or redirects";
  if (kind !== "bash" && /^~[^/]|^!|[$?[\\]/.test(pattern)) return "a path is //absolute, ~/in/home, /from/the/project or from/the/current/folder, with * and ** as its only patterns";
  return { kind, pattern, text, file };
}
/** The rule of `kind` for `content`, which a person typed without the tool's name around it, or why there is none. */
export function ruleOf(kind: Kind, content: string): Rule | string {
  const text = content.trim(), name = Object.keys(KINDS).find((item) => KINDS[item] === kind);
  // Not left to `parse`, which would name the rule for everything.
  if (!text) return "nothing is typed yet";
  if (!name) return text.startsWith("mcp__") ? parse(text, settingsFile()) : "an MCP tool is mcp__server__tool, or mcp__server__* for every tool of a server";
  if (text.startsWith("mcp__")) return "this is an MCP tool: go back and choose MCP tool";
  const [, given = "", inside] = /^(\w+)\s*\(([\s\S]*?)\)?$/.exec(text) ?? [], tool = RENAMED.get(given.toLowerCase());
  if (tool === name) return `write only the part inside the brackets, without ${given}(...)${inside.trim() ? `: ${inside.trim()}` : ""}`;
  // A path may hold brackets, as `copy(1)` does; the first word of a command does not.
  if (tool) return "this is a whole rule of another kind: go back, choose its kind, and write only the part inside the brackets";
  if (given && kind === "bash") return "a command here has no brackets, and only these four kinds of rule exist";
  return parse(`${name}(${text})`, settingsFile());
}
/** One entry of `projectAllow`: a rule's text, or an MCP rule with its server. */
function parseSaved(value: unknown, file: string): Rule | string {
  const { rule: text, server: name, fingerprint } = isTable(value) ? value : { rule: value }, rule = parse(text, file);
  if (typeof rule === "string" || (rule.kind !== "mcp" && !isTable(value))) return rule;
  return rule.kind === "mcp" && typeof name === "string" && typeof fingerprint === "string" && rule.pattern.startsWith(everyTool(name).slice(0, -1)) ? { ...rule, server: { name, fingerprint } }
    : "a rule for an MCP server holds a rule of that server, its name as server, and its fingerprint";
}
const sameRule = (a: Rule, b: Rule) => a.text === b.text && a.server?.name === b.server?.name && a.server?.fingerprint === b.server?.fingerprint;
/** What to tell of the path rule `pattern` when it was probably meant from the root of the disk: its first name is there and not in `project`. */
const missesRoot = ({ kind, pattern }: Rule, project: string) => {
  const name = kind === "edit" || kind === "read" ? /^\/([^/*]+)(?:\/|$)/.exec(pattern)?.[1] : undefined;
  return name && existsSync(`/${name}`) && !existsSync(join(project, name)) ? `counts from the project, which has no ${name}; for the ${name} of the disk write /${pattern}` : undefined;
};

const textsOf = (rules: readonly Rule[]) => rules.map((rule) => rule.text);
/** The key of the user's file that holds, for each real project folder, the allow rules of that project the user accepted. */
const ACCEPTED = "acceptedAllow";
/** The key of the user's file that holds, for each real project folder, what the user always allows there: exact commands, and MCP rules with their server. */
const SAVED = "projectAllow";
const isTable = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
/** Saves what `change` makes of the list that `key` of the user's file holds for exactly the folder `project`; undefined takes the folder out. */
async function saveFor(key: string, project: string, change: (now: unknown) => readonly unknown[] | undefined): Promise<void> {
  const folder = realpathSync(resolve(project)), file = settingsFile();
  await updateConfig(file, (raw) => {
    const table = raw[key] ?? {};
    if (!isTable(table)) throw new Error(`${key} in ${file} must be an object of folders`);
    const { [folder]: now, ...others } = table, next = change(now);
    raw[key] = next ? { ...table, [folder]: next } : others;
  });
}
/** Saves that the user accepted exactly the rules `offered` of `project`. */
export const acceptAllow = (project: string, offered: readonly Rule[]) => saveFor(ACCEPTED, project, () => textsOf(offered));
/** Takes that back, whatever rules it was for. */
export const refuseAllow = (project: string) => saveFor(ACCEPTED, project, () => undefined);
/** Saves that the user always allows what `rule` says in `project`. */
export async function saveAllow(project: string, rule: Rule): Promise<Applied> {
  await saveFor(SAVED, project, (now = []) => {
    if (!Array.isArray(now)) throw new Error(`${SAVED} in ${rule.file} must hold a list of rules for each folder`);
    return now.some((entry) => says(entry, rule)) ? now : [...now, rule.server ? { rule: rule.text, server: rule.server.name, fingerprint: rule.server.fingerprint } : rule.text];
  });
  return (rules) => rules.saved.some((item) => sameRule(item, rule)) ? rules : { ...rules, saved: [...rules.saved, rule] };
}
const says = (entry: unknown, rule: Rule) => { const read = parseSaved(entry, rule.file); return typeof read !== "string" && sameRule(read, rule); };
const editList = (list: List, change: (now: readonly unknown[]) => readonly unknown[]) => updateConfig(settingsFile(), (raw) => {
  const table = raw.permissions ?? {}, now = isTable(table) ? table[list] ?? [] : undefined;
  if (!isTable(table)) throw new Error(`permissions in ${settingsFile()} must be an object of deny, ask and allow`);
  if (!Array.isArray(now)) throw new Error(`permissions.${list} in ${settingsFile()} must be a list of rules`);
  raw.permissions = { ...table, [list]: change(now) };
});
/** What a saved change makes of the rules a session holds: only that, as the rest stays as the session started with it, whatever the files say now. */
export type Applied = (rules: PermissionRules) => PermissionRules;
/** Saves `rule` in `list` of the user's file. */
export async function addRule(list: List, rule: Rule): Promise<Applied> {
  await editList(list, (now) => now.some((entry) => says(entry, rule)) ? now : [...now, rule.text]);
  return (rules) => rules[list].some((item) => item.file === rule.file && item.text === rule.text) ? rules : { ...rules, [list]: [...rules[list], rule] };
}
/** Takes `entry` of `project` out of the user's file, each time it is there. */
export async function removeEntry(project: string, { list, from, value, rule, problem }: Entry): Promise<Applied> {
  const left = (now: readonly unknown[]) => now.filter((entry) => !(rule ? says(entry, rule) : JSON.stringify(entry) === JSON.stringify(value)));
  if (from === "saved") {
    await saveFor(SAVED, project, (now = []) => {
      if (!Array.isArray(now)) throw new Error(`${SAVED} in ${settingsFile()} must hold a list of rules for each folder`);
      const rest = left(now);
      return rest.length ? rest : undefined;
    });
    return (rules) => rule ? { ...rules, saved: rules.saved.filter((item) => !sameRule(item, rule)) } : rules;
  }
  if (from === "project") throw new Error("the project's own file is not changed here");
  await editList(list, left);
  return (rules) => rule ? { ...rules, [list]: rules[list].filter((item) => item.file !== rule.file || item.text !== rule.text) } : { ...rules, doubts: rules.doubts.filter((item) => item !== problem) };
}
/** Whether `a` and `b` rule the same way. */
export const sameRules = (a: PermissionRules, b: PermissionRules) => {
  const [one, other] = [a, b].map(({ deny, ask, allow, saved, doubts }) => JSON.stringify([...[deny, ask, allow, saved].map((rules) => rules.map(({ file, text, server }) => JSON.stringify([file, text, server]))), doubts].map((texts) => [...new Set(texts)].sort())));
  return one === other;
};
/** A character that does not show, or looks like another. */
const UNSEEN = /[\p{C}\p{Zl}\p{Zp}\p{DI}\u2800]|(?! )\p{Zs}/u;
/** The rules that clear the MCP call `tool` of `server` from now on: that tool, and every tool of the server. None when they would not, as under an ask rule, for another definition or without the project's trust. */
export const mcpRules = (rules: PermissionRules, tool: string, { server: name, fingerprint }: { server: string; fingerprint: string }, reason: string): Rule[] => [tool, everyTool(name)].flatMap((text) => {
  const rule = parseSaved({ rule: text, server: name, fingerprint }, settingsFile());
  return typeof rule !== "string" && rulingOn({ ...rules, saved: [rule] }, tool, {}, undefined, reason)?.kind === "allow" ? [rule] : [];
});
/**
 * The kind of allow rule that can settle this call alone, and what to suggest for it: the program with its subcommand or
 * the one file, else the exact command, whichever clears the call, as `rulingOn` says. Empty when one does but the call may carry a credential, undefined when none does.
 */
export const suggestRule = (...call: Parameters<typeof suggested>) => remembering(() => suggested(...call));
function suggested(rules: PermissionRules, tool: string, args: unknown, cwd: string | undefined, reason: string): { kind: Kind; content: string } | undefined {
  const clears = (kind: Kind, content: string) => { const rule = ruleOf(kind, content); return typeof rule !== "string" && rulingOn({ ...rules, allow: [...rules.allow, rule] }, tool, args, cwd, reason)?.kind === "allow"; };
  const call = callOf(tool, args, cwd);
  // Told first: with such a reason no rule is worth trying.
  if (!call || call.shell?.texts.some((text) => call.shell!.dirs.some((dir) => runsOf(text, dir).reasons.some((item) => NEVER.has(item))))) return undefined;
  const kind = ([["bash", "*"], ["edit", "//**"], ["read", "//**"]] as const).find(([kind, all]) => clears(kind, all))?.[0];
  if (!kind) return undefined;
  const here = resolve(cwd ?? process.cwd()), texts = call.shell?.texts ?? [], runs = texts.flatMap((text) => runsOf(text, cwd).runs).filter((run) => run.reasons.length);
  const exact: string[] = [], wide: string[] = [];
  if (kind === "bash") {
    if (texts.length === 1) exact.push(texts[0].trim());
    for (const run of runs) {
      const words = plainWords(peel(run.words)?.words ?? []), [key, more] = commandKeys(words.slice(0, 3).join(" ")) ?? [];
      // A program alone, such as `rm`, would be too wide.
      if (key?.includes(" ") && !more) wide.push(`${key} *`);
      // What a runner such as npx starts is what a rule is held against.
      if (words.every((word) => word && !/\s/.test(word))) exact.push(words.join(" "));
    }
  } else {
    const paths = call.edit !== undefined ? (tool === "write" ? [writtenPath(call.edit, here)] : readPaths(call.edit, here)) : call.reads ? call.reads.flatMap((path) => readPaths(path, here))
      : runs.flatMap((run) => (kind === "edit" ? changed(run.words) : readFiles(peel(run.words)?.words ?? [])).flatMap((path) => places(path, run.cwd).leads));
    const home = real(homedir());
    // This one file: a path from the project would name another in every project.
    for (const path of paths) { const leads = real(path); exact.push(leads.startsWith(`${home}/`) ? `~${leads.slice(home.length)}` : `/${leads}`); }
  }
  const content = [...wide, ...exact.filter((text) => !text.includes("*"))].find((text) => !UNSEEN.test(text) && clears(kind, text));
  return content === undefined ? undefined : { kind, content: carriesCredential(call.command) ? "" : content };
}
/** The rule that clears exactly this command from now on; undefined when no single rule says just that, or the command may carry a credential. */
export function exactRule(rules: PermissionRules, tool: string, args: unknown, cwd: string | undefined, reason: string): Rule | undefined {
  const texts = callOf(tool, args, cwd)?.shell?.texts;
  if (texts?.length !== 1 || texts[0].includes("*") || UNSEEN.test(texts[0]) || carriesCredential(texts[0])) return undefined;
  const rule = parse(`Bash(${texts[0]})`, settingsFile());
  return typeof rule !== "string" && rule.pattern === texts[0] && rulingOn({ ...rules, saved: [rule] }, tool, args, cwd, reason)?.kind === "allow" ? rule : undefined;
}

/**
 * The rules of `<agentDir>/pi-guards.json` and of `project`'s `.pi/pi-guards.json`. A project's deny and ask only make the
 * guards stricter, so they always count. Its allow counts when Pi trusts the project and the user accepted exactly these rules
 * for exactly this folder: a pull may change them, and Pi can save its trust without asking.
 */
export function loadRules(project: string, agentDir = getAgentDir(), trusted = false): PermissionRules {
  const lists = { deny: [] as Rule[], ask: [] as Rule[], allow: [] as Rule[] }, offered: Rule[] = [], saved: Rule[] = [], problems: string[] = [], doubts: string[] = [], found: Entry[] = [];
  let accepted: unknown, always: unknown;
  const doubt = (problem: string) => { problems.push(`${problem}; every call asks until it is fixed`); doubts.push(problem); };
  const load = (file: string, own: boolean) => {
    let raw: unknown;
    try { const content = readJsonObject(file); raw = content?.permissions; if (own) { accepted = content?.[ACCEPTED] ?? undefined; always = content?.[SAVED] ?? undefined; } } catch (error) { doubt(error instanceof Error ? error.message : String(error)); return; }
    if (raw === undefined || raw === null) return;
    if (typeof raw !== "object" || Array.isArray(raw)) { doubt(`permissions in ${file} must be an object of deny, ask and allow`); return; }
    for (const [name, entries] of Object.entries(raw)) {
      const list = LISTS.find((item) => item === name);
      if (!list) { doubt(`permissions in ${file} has no ${JSON.stringify(name)}, only deny, ask and allow`); continue; }
      const tell = list === "allow" ? (problem: string) => problems.push(`${problem}; it allows nothing`) : doubt;
      if (!Array.isArray(entries)) { tell(`permissions.${list} in ${file} must be a list of rules`); continue; }
      for (const entry of entries) {
        const rule = parse(entry, file);
        const from = own ? "user" as const : "project" as const;
        if (typeof rule === "string") {
          const problem = `${list} rule ${JSON.stringify(entry)} in ${file} cannot be read: ${rule}`;
          tell(problem);
          found.push({ list, from, value: entry, why: rule, problem });
        } else {
          (list === "allow" && !own ? offered : lists[list]).push(rule);
          const why = missesRoot(rule, project);
          const problem = why && `${list} rule ${JSON.stringify(rule.text)} in ${file} ${why}`;
          if (problem) problems.push(problem);
          found.push({ list, from, value: entry, rule, ...(why ? { why, problem } : {}) });
        }
      }
    }
  };
  const isAccepted = () => {
    let texts: unknown;
    try { const folder = realpathSync(resolve(project)); texts = isTable(accepted) && Object.hasOwn(accepted, folder) ? accepted[folder] : undefined; } catch { return false; }
    if ((accepted !== undefined && !isTable(accepted)) || (texts !== undefined && !(Array.isArray(texts) && texts.every((text) => typeof text === "string")))) problems.push(`${ACCEPTED} in ${join(agentDir, CONFIG_FILE)} must hold a list of rules for each folder; it accepts nothing`);
    return JSON.stringify(texts) === JSON.stringify(textsOf(offered));
  };
  const loadSaved = () => {
    const file = join(agentDir, CONFIG_FILE), wrong = `${SAVED} in ${file} must hold a list of rules for each folder; it allows nothing`;
    if (always === undefined) return;
    if (!isTable(always)) { problems.push(wrong); return; }
    let folder: string;
    try { folder = realpathSync(resolve(project)); } catch { return; }
    const entries = Object.hasOwn(always, folder) ? always[folder] : [];
    if (!Array.isArray(entries)) { problems.push(wrong); return; }
    for (const entry of entries) {
      const rule = parseSaved(entry, file), problem = `${SAVED} rule ${JSON.stringify(entry)} in ${file} cannot be read: ${rule}`;
      if (typeof rule === "string") problems.push(`${problem}; it allows nothing`);
      else saved.push(rule);
      found.push({ list: "allow", from: "saved", value: entry, ...(typeof rule === "string" ? { why: rule, problem } : { rule }) });
    }
  };
  load(join(agentDir, CONFIG_FILE), true);
  // Pi run in the home directory may name one file twice; the user's own reading of it stands.
  const file = join(project, CONFIG_DIR_NAME, CONFIG_FILE);
  if (resolve(file) !== resolve(agentDir, CONFIG_FILE)) load(file, false);
  rulesFiles.user = grantingFiles(agentDir);
  rulesFiles.project = [file];
  const held = trusted && offered.length > 0 && isAccepted();
  if (held) lists.allow.push(...offered);
  loadSaved();
  return { project, trusted, offered, held, saved, ...lists, problems, doubts, entries: found };
}

/**
 * Whether the user saved trust for exactly the folder `project`. Pi also reports a project as trusted when it holds nothing Pi
 * asks about, and a rules file is no such thing; a trusted parent says nothing of a repository put in it later.
 */
export function savedTrust(project: string, agentDir = getAgentDir()): boolean {
  try { const entry = new ProjectTrustStore(agentDir).getEntry(project); return entry?.decision === true && entry.path === realpathSync(resolve(project)); } catch { return false; }
}

/** Tells whether a text is `pattern`, where `*` stands for any text: each literal part is found once, left to right. */
function matcher(pattern: string): (text: string) => boolean {
  const parts = pattern.split("*"), first = parts.shift()!, last = parts.pop();
  if (last === undefined) return (text) => text === pattern;
  return (text) => {
    const end = text.length - last.length;
    if (end < first.length || !text.startsWith(first) || !text.endsWith(last)) return false;
    let at = first.length;
    for (const part of parts) {
      const found = text.indexOf(part, at);
      if (found < 0) return false;
      at = found + part.length;
    }
    return at <= end;
  };
}
export const wild = (pattern: string, text: string) => matcher(pattern)(text);
const fold = (path: string) => (FOLDS ? path.toLowerCase() : path).split("/").filter(Boolean);
/** The parts of `path`; none a pattern fits when it is longer than any system opens. */
const partsOf = (path: string) => path.length > 4_096 ? undefined : fold(path);
/** As `matcher`, by path parts: `*` stays within a part, `**` is any number of parts, none included. */
function pathMatcher(pattern: string): (names: readonly string[] | undefined) => boolean {
  const runs: ((name: string) => boolean)[][] = [[]];
  for (const part of fold(pattern)) {
    if (part === "**") runs.push([]);
    else runs.at(-1)!.push(matcher(part));
  }
  const first = runs.shift()!, last = runs.pop();
  return (names) => {
    if (!names) return false;
    const fits = (run: typeof first, at: number) => run.every((matches, index) => matches(names[at + index]));
    if (last === undefined) return names.length === first.length && fits(first, 0);
    const end = names.length - last.length;
    if (end < first.length || !fits(first, 0) || !fits(last, end)) return false;
    let at = first.length;
    for (const run of runs) {
      while (at + run.length <= end && !fits(run, at)) at++;
      at += run.length;
      if (at > end) return false;
    }
    return true;
  };
}
export const wildPath = (pattern: string, path: string) => pathMatcher(pattern)(partsOf(path));
/**
 * The absolute patterns a path rule stands for, each as spelled and with the links of its literal part followed. `//x` is
 * absolute, `~/x` in the home folder, `/x` from the project and `x` from the call's directory `here`. A `wide` rule, deny or
 * ask, reads the last two from both, covers what a folder it names holds, and a bare name or `name/**` at any depth, as gitignore does.
 */
function absolute(pattern: string, project: string, here: string, wide: boolean): string[] {
  const rooted = pattern.startsWith("/"), path = pattern.replace(/^(?:\.\/|\/)+/, "");
  const fixed = pattern.startsWith("//") ? "/" : /^~(?:\/|$)/.test(pattern) ? homedir() : undefined;
  const wholes = (fixed ? [fixed] : wide ? [project, here] : [rooted ? project : here]).flatMap((base) => {
    const whole = resolve(base, fixed && fixed !== "/" ? path.replace(/^~\/*/, "") : path);
    if (!wide) return [whole];
    return [whole, ...(!fixed && !rooted && /^[^/]+(?:\/(?:\*\*)?)?$/.test(path) ? [`${resolve(base)}/**/${path}`] : [])].map((item) => `${item}/**`);
  });
  return [...new Set(wholes)].flatMap((whole) => {
    const parts = whole.split("/"), glob = parts.findIndex((part) => part.includes("*"));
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
/** Most options read past to find a command's subcommand. */
const MAX_OPTIONS = 50;
/** Every way to read `words` as a program and its arguments: under its plain name, that name in lower case where case does not matter, without the options before its subcommand, and without the operands the walk adds for xargs. Undefined when there are too many. */
function readings(words: readonly string[]): string[] | undefined {
  const [program, ...given] = plainWords(words);
  if (program === undefined) return [];
  const name = baseName(program), known = programName(program), found: string[][] = [];
  for (const args of given.at(-1) === XARGS_INPUT && given.at(-2) === XARGS_INPUT ? [given, given.slice(0, -2)] : [given]) {
    found.push([program, ...args], [name, ...args]);
    if (known === "git") {
      let at = 0;
      while (args[at]?.startsWith("-")) at += GIT_VALUED.has(args[at]) ? 2 : 1;
      found.push([name, ...args.slice(at)]);
    } else {
      // Which options take a value is not known here, so the word after one is read both ways.
      for (let at = 1; at < args.length && (args[at - 1].startsWith("-") || args[at - 2]?.startsWith("-")); at++) {
        if (at > MAX_OPTIONS) return undefined;
        found.push([name, ...args.slice(at)]);
      }
    }
  }
  const spelled = foldCase(program) === program ? found : [...found, ...found.map(([first, ...rest]) => [foldCase(first), ...rest])];
  return spelled.map((item) => item.join(" "));
}

/** Reasons no bash rule clears: a person's alone, text that cannot be fully read, code the command does not show, and changes to config that steers later runs, the rules files among them. */
const NEVER: ReadonlySet<string> = new Set([...ALWAYS_ASK, TOO_COMPLEX, MANY_FOLDERS, UNREAD_INDEX, HIDDEN_IN_EXPANSION, VARIABLE_RUNS_CODE, TEXT_INTO_SHELL, HOME_CONFIG, INLINE_CODE, METADATA_REASON, GRANTS]);

/** What an allow may let through: a sensitive file read, a path written, and the directories a command may run in. */
type Reach = { reads(path: string, run: Run): boolean; writes(path: string, run: Run): boolean; inside(cwd: Cwd): boolean };
/** A redirect to an open stream, which names no file. */
const DUPLICATE = /^\d*>&(?:\d+-?|-)$/;
/**
 * Every builtin of bash and zsh, and the reserved words that set a variable or declare. Only these change the shell a
 * later command runs in, and the set is closed: one that is not known to be inert may change what an allowed command does.
 */
const BUILTINS: ReadonlySet<string> = new Set(`. : [ alias autoload bg bind bindkey break builtin bye caller cd chdir command compadd compcall compctl compgen complete compopt comptry compset continue
  declare dirs disable disown echo echotc echoti emulate enable eval exec exit export false fc fg float functions getln getopts hash help history integer jobs kill let limit local logout mapfile nocorrect noglob popd print printf private
  pushd pushln pwd r read readarray readonly rehash return sched set setopt shift shopt source suspend test times trap true ttyctl type typeset ulimit umask unalias unfunction unhash unlimit unset unsetopt vared wait whence where which
  zcompile zformat zle zmodload zparseopts zpty zregexparse zselect zsocket zstyle ztcp for foreach select repeat function (( -`.split(/\s+/));
const INERT: ReadonlySet<string> = new Set([":", "break", "builtin", "command", "continue", "echo", "exec", "exit", "false", "pwd", "return", "true", "type", "which"]);
/** `set` with nothing but the options that stop or trace a script. */
const SET_INERT = /^(?:[-+](?:[euvx]+|[euvx]*o (?:pipefail|errexit|nounset|xtrace))(?: |$))+$/;
/** Whether the command `name` leaves the shell as it is, a `cd` within reach aside; what `command` and the like run is a command of its own. */
function inert(name: string, args: readonly string[], run: Run, reach: Reach): boolean {
  if (/^\[{1,2}$|^test$/.test(name)) {
    // A number test evaluates its operands, and `-v` an index: `[[ PATH=1 -eq 1 ]]` assigns.
    return !args.some((arg) => /^-[vR]$/.test(arg)) && !(args.some((arg) => /^-(?:eq|ne|lt|le|gt|ge)$/.test(arg)) && args.some((arg) => !/^[=!]?=$/.test(arg) && /=|\+\+|--|\[./.test(arg)));
  }
  if (!BUILTINS.has(name) || INERT.has(name)) return true;
  if (name === "cd" || name === "pushd") {
    const [target, ...more] = args[0] === "--" ? args.slice(1) : args;
    return target !== undefined && !more.length && !/^[-+]/.test(target) && reach.inside(moved(run.cwd, target));
  }
  if (name === "printf") return args[0] === "--" || !args[0]?.startsWith("-");
  if (name === "set") return SET_INERT.test(args.join(" "));
  return name === "wait" && !args.some((arg) => arg.startsWith("-"));
}
/** The parameter expansions that only read. Any other (`${x:=1}`, `${a[i=1]}`, `${x@P}`) and arithmetic may set a variable or run its value. */
const READING = /\$\{#?\w+(?::?[-+?][^=[\]@$`{}]*|:\d+(?::\d+)?|(?:##?|%%?|\/\/?)[^=[\]@$`{}]*)?\}/g;
const onlyReads = (text: string) => !/\$(?:\{|\(\(|\[)/.test(text.replaceAll("\\\n", "").replace(READING, ""));
/** Whether a command beside or under an allowed one does nothing the rule does not show: it writes only where `reach` lets it and leaves the shell as it is. */
function plain(run: Run, reach: Reach): boolean {
  const { words } = run, peeled = peel(words);
  // A prefix such as `time` runs what follows in this shell, an assignment too: peeling puts those in front. One not read whole may hide any.
  const bare = peeled?.words ?? words, assigns = peeled ? bare.slice(0, start(bare)) : words;
  // `{name}>file` sets `name`, wherever it stands.
  if (subscripted(words) || subscripted(bare) || assigns.some((word) => ASSIGNMENT.test(word)) || words.slice(0, start(words)).some((word) => ASSIGNMENT.test(word) || word === "function" || word === "coproc") || words.some((word) => /^\{\w+\}$/.test(word))) return false;
  const [program = "", ...args] = plainWords(words);
  // A builtin in another case is a program or nothing, but clears no more than the builtin would.
  return inert(foldCase(baseName(program)), args, run, reach)
    && [...changed(words.filter((word) => !DUPLICATE.test(word))), ...(peeled?.writes ?? []).map(({ target }) => target)].every((path) => reach.writes(path, run))
    && !whole(words).some((path) => changesRules(path, run.cwd));
}
/** Whether an allow rule covers `run`, a flagged command read whole, as written. A sensitive file it reads needs a read rule of its own. */
function covered(run: Run, rules: readonly Rule[], reach: Reach): boolean {
  if (!reach.inside(run.cwd)) return false;
  const peeled = peel(run.words);
  if (!peeled || peeled.hidden || peeled.xargs || peeled.scripts.length || peeled.writes.length || peeled.chdir.length) return false;
  if (codeRunner(run.words)) return false;
  if (run.reasons.includes(SENSITIVE_READ)) {
    // Peeling drops the wrapper's input redirect.
    const input = stdinFrom(run.words), secrets = readFiles([...peeled.words, ...(input === undefined ? [] : [`<${input}`])]).filter((path) => sensitive(path, run.cwd));
    if (!secrets.length || !secrets.every((path) => reach.reads(path, run))) return false;
    if (run.reasons.every((reason) => reason === SENSITIVE_READ)) return true;
  }
  const words = plainWords(peeled.words);
  if (!words.length || run.words.some(computed) || runnerTails(programName(words[0]), words.slice(1)).count) return false;
  const text = words.join(" ");
  return rules.some((rule) => rule.kind === "bash" && matchesText(rule.pattern, text));
}

/** The files and folders `words` changes with all they hold: what git, rm, mv and the like name. */
const whole = (words: readonly string[]) => {
  const [program = "", ...args] = plainWords(words), name = programName(program);
  return name === "git" ? gitWrites(args) : FILE_CHANGERS.test(name) ? args.filter((arg) => !arg.startsWith("-")) : [];
};
/** The files `words` visibly changes. */
const changed = (words: readonly string[]) => { const { files, dirs } = writtenBy(words); return [...files, ...dirs, ...whole(words)]; };

/** The files that decide what a program does, by their names: a change to one is a change to what an allow rule for it lets run. */
const STEERING: readonly (readonly [RegExp, RegExp])[] = [
  [/^g?make$/, /^(?:gnu)?makefile$|\.mk$/i],
  [/^(?:npm|npx|pnpm|pnpx|yarn|bun|bunx|vercel|netlify|fly|flyctl|firebase|wrangler)$/, /^(?:package\.json|\.npmrc|\.npmignore|\.yarnrc(?:\.yml)?|pnpm-workspace\.yaml|\.pnpmfile\.c?js|bunfig\.toml|vercel\.json|netlify\.toml|fly\.toml|firebase\.json|\.firebaserc|wrangler\.(?:toml|jsonc?))$/i],
  [/^git$/, /^\.git(?:config|attributes|modules)$/i],
  [/^(?:docker|podman)$/, /^(?:.*\.)?(?:docker|container)file(?:\..*)?$|^\.dockerignore$|^(?:docker-|podman-)?compose.*\.ya?ml$|^docker-bake\./i],
  [/^(?:terraform|tofu)$/, /\.(?:tf|tofu|tfvars)(?:\.json)?$|^\.?terraform(?:rc|\.rc)$|^\.terraform\.lock\.hcl$/i],
  [/^(?:kubectl|helm)$/, /^(?:kustomization|chart|values.*)\.ya?ml$|^kubeconfig$/i],
  [/^cargo$/, /^(?:cargo|config)\.toml$|^build\.rs$/i],
  [/^(?:twine|uv|poetry|pdm|hatch|flit)$/, /^(?:pyproject|uv|poetry|pdm|hatch)\.toml$|^\.pypirc$|^setup\.(?:py|cfg)$|^manifest\.in$/i],
  [/^(?:gem|rake|rails)$/, /^(?:rake|gem)file$|\.(?:gemspec|rake)$|^database\.yml$/i],
  [/^pulumi$/, /^pulumi(?:\..*)?\.ya?ml$/i],
  [/^prisma$/, /\.prisma$/i],
  [/^gcloud$/, /^app\.ya?ml$/i],
];
/** Whether another command of the call changes what `run`, which an allow rule covers, does: a file that steers its program, one it names, the script it is, or, for a push, any git command not known to leave alone what it follows. */
function steered(run: Run, runs: readonly Run[]): boolean {
  if (run.reasons.every((reason) => reason === SENSITIVE_READ)) return false;
  const nameOf = (path: string) => baseName(FOLDS ? path.toLowerCase() : path), words = plainWords(peel(run.words)?.words ?? run.words), program = programName(words[0] ?? "");
  const own = new Set(changed(run.words).map(nameOf)), files = STEERING.filter(([programs]) => programs.test(program)).map(([, file]) => file);
  // `-f x`, `--file=x`, `-fx` and `@x` name a file as the bare word does.
  const named = new Set(words.flatMap((word, index) => index ? [word, word.slice(word.indexOf("=") + 1), word.replace(/^(?:-[a-zA-Z]|@)/, "")] : word.includes("/") ? [word] : []).map(nameOf).filter((name) => name && !own.has(name)));
  const gitArgs = (item: Run) => { const [name = "", ...args] = plainWords(item.words); return programName(name) === "git" ? args : []; };
  const pushes = program === "git" && gitCall(words.slice(1)).sub === "push";
  // A wrapper's command is listed again without the wrapper: the push itself is no other command.
  const unsettles = (item: Run) => { const plain = plainWords(item.words); return programName(plain[0] ?? "") === "git" && plain.join("\0") !== words.join("\0") && !gitKeeps(plain.slice(1)); };
  return runs.some((other) => other !== run && ((pushes && unsettles(other)) || [...changed(other.words), ...downloadFiles(other.words)].some((path) => named.has(nameOf(path)) || /^\.env(?:\.|$)/.test(nameOf(path)) || files.some((file) => file.test(baseName(path))))
    || gitWrites(gitArgs(other)).some((path) => places(path, other.cwd).spelled.some((folder) => run.cwd.some((dir) => dir && withinFolded(folder, dir))))));
}

/**
 * What the rules say of a call, flagged (for `reason`) or not: deny before ask before allow, and undefined when none
 * matches. Deny and ask hold when any command or file of the call matches; allow only when all that is flagged does.
 */
export const rulingOn = (...call: Parameters<typeof ruled>) => remembering(() => ruled(...call));
function ruled(rules: PermissionRules, tool: string, args: unknown, cwd: string | undefined, reason?: string): Ruling | undefined {
  const call = callOf(tool, args, cwd);
  if (!call) return undefined;
  const { deny, ask, doubts } = rules, texts = call.shell?.texts ?? [];
  const allow = [...rules.allow, ...rules.saved.filter((rule) => texts.length > 0 && texts.every((text) => rule.text === `Bash(${text.trim()})`))], saved = call.mcp ? rules.saved.filter((rule) => rule.server) : [];
  if (!deny.length && !ask.length && !allow.length && !saved.length && !doubts.length) return undefined;
  const here = resolve(cwd ?? process.cwd()), bases = [...new Set([rules.project, here])];
  const walks = call.shell ? call.shell.texts.flatMap((text) => call.shell!.dirs.map((dir) => runsOf(text, dir))) : [];
  const runs = walks.flatMap((walk) => walk.runs);
  let unread = walks.some((walk) => !walk.closed || walk.reasons.some((item) => item === TOO_COMPLEX || item === MANY_FOLDERS || item === UNREAD_INDEX || item === HIDDEN_IN_EXPANSION));
  /** Each file as spelled, and where it leads: both count against a call, only the second for it. */
  type File = { spelled: readonly string[]; leads: readonly string[] };
  const opened = (list: () => readonly string[]): File[] => {
    try { return list().map((path) => ({ spelled: [path], leads: [real(path)] })); } catch { unread = true; return []; }
  };
  const shellFiles = (named: (words: readonly string[]) => readonly string[]) => runs.flatMap((run) => named(run.words).map((path): File => places(path, run.cwd)));
  const edits = call.edit === undefined ? shellFiles(changed) : opened(() => tool === "write" ? [writtenPath(call.edit!, here)] : readPaths(call.edit!, here));
  const reads = call.reads ? opened(() => call.reads!.flatMap((path) => readPaths(path, here))) : shellFiles(readFiles);
  const said = runs.flatMap((run) => { const texts = readings(run.words); unread ||= !texts || subscripted(run.words); return texts ?? []; });
  // Each pattern is followed and each path split once, however many of the other there are.
  const patterns = new Map<Rule, ReturnType<typeof pathMatcher>[]>(), split = new Map<string, readonly string[] | undefined>();
  const names = (rule: Rule, path: string, wide: boolean) => {
    let matchers = patterns.get(rule);
    if (!matchers) patterns.set(rule, matchers = [...new Set(absolute(rule.pattern, rules.project, here, wide))].map(pathMatcher));
    if (!split.has(path)) split.set(path, partsOf(path));
    const parts = split.get(path);
    return matchers.some((matches) => matches(parts));
  };
  // A rule's program folds as the call's does: `Bash(Rscript *)` speaks of `rscript` too.
  const spoken = (pattern: string, text: string) => matchesText(pattern, text) || (FOLDS && matchesText(pattern.replace(/^[^\s*]+/, foldCase), text));
  const hits = (rule: Rule) => rule.kind === "mcp" ? call.mcp === true && wild(rule.pattern, tool)
    : rule.kind === "bash" ? said.some((text) => spoken(rule.pattern, text))
    : (rule.kind === "edit" ? edits : reads).some(({ spelled, leads }) => [...new Set([...spelled, ...leads])].some((path) => names(rule, path, true)));
  const named = (rule: Rule) => `${rule.text} in ${rule.file}`;

  const denied = deny.find(hits);
  if (denied) return { kind: "deny", why: named(denied) };
  const asked = ask.find(hits);
  if (asked) return { kind: "ask", why: `a call your rule ${named(asked)} asks about` };
  if (doubts.length) return { kind: "ask", why: `a call your rules may forbid (${doubts[0]})` };
  if (unread && [...deny, ...ask].some((rule) => rule.kind !== "mcp")) return { kind: "ask", why: "a call your deny and ask rules cannot be checked against" };

  if (reason !== undefined && ALWAYS_ASK.has(reason)) return undefined;
  const allows = (kind: Kind, { leads }: File) => leads.length > 0 && leads.every((path) => allow.some((rule) => rule.kind === kind && names(rule, path, false)));
  const roots = bases.flatMap((base) => { try { return [real(base)]; } catch { return []; } });
  const reach: Reach = {
    inside: (dirs) => dirs.length > 0 && dirs.every((dir) => { try { const path = real(dir); return dir !== "" && statSync(path).isDirectory() && roots.some((root) => withinFolded(root, path)); } catch { return false; } }),
    reads: (path, run) => allows("read", places(path, run.cwd)),
    writes: (path, run) => /^\/dev\/(?:null|stdout|stderr|tty)$/.test(normalized(path)) || (writesInside(path, run.cwd) && !writeRisks(path, run.cwd).length) || allows("edit", places(path, run.cwd)),
  };
  const server = call.mcp && mcpServerOf(tool);
  const allowed = call.mcp ? !!server && ((server.server.project === undefined && allow.some(hits))
      || ((server.server.project === undefined || rules.trusted) && saved.some((rule) => rule.server!.name === server.name && rule.server!.fingerprint === server.server.fingerprint && hits(rule))))
    : call.edit !== undefined ? !unread && edits.every((file) => allows("edit", file) && ![...file.spelled, ...file.leads].some(isRulesFile))
    : call.reads ? !unread && reads.length > 0 && reads.every((file) => allows("read", file))
    : reason !== undefined && call.shell!.texts.every(onlyReads) && walks.every((walk) => walk.closed && !walk.substituted && !walk.defines && !walk.reasons.some((item) => NEVER.has(item)) && walk.runs.every((run) => plain(run, reach) && (!run.reasons.length || (covered(run, allow, reach) && !steered(run, walk.runs)))));
  return allowed ? { kind: "allow" } : undefined;
}
