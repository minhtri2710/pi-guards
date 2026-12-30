/** The user's permission rules: `permissions` in pi-guards.json, read once per session and asked by both gates before anything else judges a call. */
import { existsSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { CONFIG_DIR_NAME, getAgentDir, ProjectTrustStore } from "@earendil-works/pi-coding-agent";
import { readJsonObject } from "@minhtri2710/pi-durable-shared/config-file";
import { CONFIG_FILE, grantingFiles, rulesFiles } from "./paths.ts";
import { settingsFile, updateConfig } from "./settings.ts";

export type Kind = "bash" | "edit" | "read" | "mcp";
export type Rule = { kind: Kind; pattern: string; text: string; file: string };
/** One entry as a file holds it, `value`, of the user's file, of `projectAllow` there, or of the project's own file. `rule` is absent when it cannot be read; `why` says that, or what else is wrong with it, and `problem` is how the user was told. */
export type Entry = {
  list: List;
  from: "user" | "saved" | "project";
  value: unknown;
  rule?: Rule;
  why?: string;
  problem?: string;
};
/** `problems` are told to the user. `doubts` are the deny and ask entries nobody can read: what they were to catch is unknown, so every call asks.
 * `offered` are the allow rules of the project's own file, which are in `allow` only when `held`, and
 * `saved` what the user always allows in this project: each clears a call whose whole text it is, and no other. `trusted` is whether Pi trusts the project. `entries` is what the files held when they were read. */
export type PermissionRules = {
  project: string;
  trusted: boolean;
  offered: readonly Rule[];
  held: boolean;
  saved: readonly Rule[];
  deny: readonly Rule[];
  ask: readonly Rule[];
  allow: readonly Rule[];
  problems: readonly string[];
  doubts: readonly string[];
  entries: readonly Entry[];
};

export const LISTS = ["deny", "ask", "allow"] as const;
type List = (typeof LISTS)[number];
/** Longest pattern read, so that none can stall Pi. */
const MAX_PATTERN = 500;

const KINDS: Readonly<Record<string, Kind>> = { Bash: "bash", Edit: "edit", Read: "read" };
/** Claude Code's tools that a rule here names by another. */
const RENAMED: ReadonlyMap<string, string> = new Map([
  ["bash", "Bash"],
  ["powershell", "Bash"],
  ["edit", "Edit"],
  ["write", "Edit"],
  ["notebookedit", "Edit"],
  ["multiedit", "Edit"],
  ["read", "Read"],
  ["glob", "Read"],
  ["grep", "Read"],
]);
/** What to write for `text`, which is no rule. */
function instead(text: string): string {
  const [, name = "", given] = /^(\w+)(?:\(([\s\S]*)\))?$/.exec(text) ?? [],
    tool = RENAMED.get(name.toLowerCase());
  if (tool && !given?.trim()) return `write ${tool}(${tool === "Bash" ? "*" : "//**"})`;
  // A path in lower-case `read(/etc/x)` was absolute.
  if (tool) return `write ${tool}(${/^(?:edit|read)$/.test(name) && /^\/(?!\/)/.test(given!) ? "/" : ""}${given})`;
  if (/^mcp__[^\s()]+$/.test(text)) return `write ${text}__*`;
  return "a rule is Bash(git push *), Edit(~/notes/**), Read(~/.ssh/**), mcp__server__tool or mcp__server__*";
}
/** One rule, or why it cannot be read. */
function parse(value: unknown, file: string): Rule | string {
  if (typeof value !== "string") return "it is not text";
  const text = value.trim();
  if (text.length > MAX_PATTERN) return `it is longer than ${MAX_PATTERN} characters`;
  if (/^mcp__[^\s()]+?__[^\s()]+$/.test(text)) return { kind: "mcp", pattern: text, text, file };
  const match = /^(Bash|Edit|Read)\(([\s\S]*)\)$/.exec(text),
    kind = KINDS[match?.[1] ?? ""],
    given = match?.[2].trim().replace(/\s+/g, " ");
  const pattern = kind === "bash" ? given?.replace(/(?<=.):\*$/, " *") : given;
  if (!pattern) return instead(text);
  if (/^\w+ ?:/.test(pattern)) return "a rule names a command or a path, not a parameter";
  if (kind === "bash" && /[;&|<>`'"\\]|\$\(/.test(pattern))
    return "a Bash rule names one command, without quotes, pipes or redirects";
  if (kind !== "bash" && /^~[^/]|^!|[$?[\\]/.test(pattern))
    return "a path is //absolute, ~/in/home, /from/the/project or from/the/current/folder, with * and ** as its only patterns";
  return { kind, pattern, text, file };
}
/** The rule of `kind` for `content`, which a person typed without the tool's name around it, or why there is none. */
export function ruleOf(kind: Kind, content: string): Rule | string {
  const text = content.trim(),
    name = Object.keys(KINDS).find((item) => KINDS[item] === kind);
  // Not left to `parse`, which would name the rule for everything.
  if (!text) return "nothing is typed yet";
  if (!name)
    return text.startsWith("mcp__")
      ? parse(text, settingsFile())
      : "an MCP tool is mcp__server__tool, or mcp__server__* for every tool of a server";
  if (text.startsWith("mcp__")) return "this is an MCP tool: go back and choose MCP tool";
  const [, given = "", inside] = /^(\w+)\s*\(([\s\S]*?)\)?$/.exec(text) ?? [],
    tool = RENAMED.get(given.toLowerCase());
  if (tool === name)
    return `write only the part inside the brackets, without ${given}(...)${inside.trim() ? `: ${inside.trim()}` : ""}`;
  // A path may hold brackets, as `copy(1)` does; the first word of a command does not.
  if (tool) return "this is a whole rule of another kind: go back, choose its kind, and write only the part inside the brackets";
  if (given && kind === "bash") return "a command here has no brackets, and only these four kinds of rule exist";
  return parse(`${name}(${text})`, settingsFile());
}
const sameRule = (a: Rule, b: Rule) => a.text === b.text;
/** What to tell of the path rule `pattern` when it was probably meant from the root of the disk: its first name is there and not in `project`. */
const missesRoot = ({ kind, pattern }: Rule, project: string) => {
  const name = kind === "edit" || kind === "read" ? /^\/([^/*]+)(?:\/|$)/.exec(pattern)?.[1] : undefined;
  return name && existsSync(`/${name}`) && !existsSync(join(project, name))
    ? `counts from the project, which has no ${name}; for the ${name} of the disk write /${pattern}`
    : undefined;
};

const textsOf = (rules: readonly Rule[]) => rules.map((rule) => rule.text);
/** The key of the user's file that holds, for each real project folder, the allow rules of that project the user accepted. */
const ACCEPTED = "acceptedAllow";
/** The key of the user's file that holds, for each real project folder, what the user always allows there. */
const SAVED = "projectAllow";
const isTable = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
/** Saves what `change` makes of the list that `key` of the user's file holds for exactly the folder `project`; undefined takes the folder out. */
async function saveFor(key: string, project: string, change: (now: unknown) => readonly unknown[] | undefined): Promise<void> {
  const folder = realpathSync(resolve(project)),
    file = settingsFile();
  await updateConfig(file, (raw) => {
    const table = raw[key] ?? {};
    if (!isTable(table)) throw new Error(`${key} in ${file} must be an object of folders`);
    const { [folder]: now, ...others } = table,
      next = change(now);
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
    return now.some((entry) => says(entry, rule)) ? now : [...now, rule.text];
  });
  return (rules) => (rules.saved.some((item) => sameRule(item, rule)) ? rules : { ...rules, saved: [...rules.saved, rule] });
}
const says = (entry: unknown, rule: Rule) => {
  const read = parse(entry, rule.file);
  return typeof read !== "string" && sameRule(read, rule);
};
const editList = (list: List, change: (now: readonly unknown[]) => readonly unknown[]) =>
  updateConfig(settingsFile(), (raw) => {
    const table = raw.permissions ?? {},
      now = isTable(table) ? (table[list] ?? []) : undefined;
    if (!isTable(table)) throw new Error(`permissions in ${settingsFile()} must be an object of deny, ask and allow`);
    if (!Array.isArray(now)) throw new Error(`permissions.${list} in ${settingsFile()} must be a list of rules`);
    raw.permissions = { ...table, [list]: change(now) };
  });
/** What a saved change makes of the rules a session holds: only that, as the rest stays as the session started with it, whatever the files say now. */
export type Applied = (rules: PermissionRules) => PermissionRules;
/** Saves `rule` in `list` of the user's file. */
export async function addRule(list: List, rule: Rule): Promise<Applied> {
  await editList(list, (now) => (now.some((entry) => says(entry, rule)) ? now : [...now, rule.text]));
  return (rules) =>
    rules[list].some((item) => item.file === rule.file && item.text === rule.text)
      ? rules
      : { ...rules, [list]: [...rules[list], rule] };
}
/** Takes `entry` of `project` out of the user's file, each time it is there. */
export async function removeEntry(project: string, { list, from, value, rule, problem }: Entry): Promise<Applied> {
  const left = (now: readonly unknown[]) =>
    now.filter((entry) => !(rule ? says(entry, rule) : JSON.stringify(entry) === JSON.stringify(value)));
  if (from === "saved") {
    await saveFor(SAVED, project, (now = []) => {
      if (!Array.isArray(now)) throw new Error(`${SAVED} in ${settingsFile()} must hold a list of rules for each folder`);
      const rest = left(now);
      return rest.length ? rest : undefined;
    });
    return (rules) => (rule ? { ...rules, saved: rules.saved.filter((item) => !sameRule(item, rule)) } : rules);
  }
  if (from === "project") throw new Error("the project's own file is not changed here");
  await editList(list, left);
  return (rules) =>
    rule
      ? { ...rules, [list]: rules[list].filter((item) => item.file !== rule.file || item.text !== rule.text) }
      : { ...rules, doubts: rules.doubts.filter((item) => item !== problem) };
}
/** Whether `a` and `b` rule the same way. */
export const sameRules = (a: PermissionRules, b: PermissionRules) => {
  const [one, other] = [a, b].map(({ deny, ask, allow, saved, doubts }) =>
    JSON.stringify(
      [...[deny, ask, allow, saved].map((rules) => rules.map(({ file, text }) => JSON.stringify([file, text]))), doubts].map(
        (texts) => [...new Set(texts)].sort(),
      ),
    ),
  );
  return one === other;
};
/**
 * The rules of `<agentDir>/pi-guards.json` and of `project`'s `.pi/pi-guards.json`. A project's deny and ask only make the
 * guards stricter, so they always count. Its allow counts when Pi trusts the project and the user accepted exactly these rules
 * for exactly this folder: a pull may change them, and Pi can save its trust without asking.
 */
export function loadRules(project: string, agentDir = getAgentDir(), trusted = false): PermissionRules {
  const lists = { deny: [] as Rule[], ask: [] as Rule[], allow: [] as Rule[] },
    offered: Rule[] = [],
    saved: Rule[] = [],
    problems: string[] = [],
    doubts: string[] = [],
    found: Entry[] = [];
  let accepted: unknown, always: unknown;
  const doubt = (problem: string) => {
    problems.push(`${problem}; every call asks until it is fixed`);
    doubts.push(problem);
  };
  const load = (file: string, own: boolean) => {
    let raw: unknown;
    try {
      const content = readJsonObject(file);
      raw = content?.permissions;
      if (own) {
        accepted = content?.[ACCEPTED] ?? undefined;
        always = content?.[SAVED] ?? undefined;
      }
    } catch (error) {
      doubt(error instanceof Error ? error.message : String(error));
      return;
    }
    if (raw === undefined || raw === null) return;
    if (typeof raw !== "object" || Array.isArray(raw)) {
      doubt(`permissions in ${file} must be an object of deny, ask and allow`);
      return;
    }
    for (const [name, entries] of Object.entries(raw)) {
      const list = LISTS.find((item) => item === name);
      if (!list) {
        doubt(`permissions in ${file} has no ${JSON.stringify(name)}, only deny, ask and allow`);
        continue;
      }
      const tell = list === "allow" ? (problem: string) => problems.push(`${problem}; it allows nothing`) : doubt;
      if (!Array.isArray(entries)) {
        tell(`permissions.${list} in ${file} must be a list of rules`);
        continue;
      }
      for (const entry of entries) {
        const rule = parse(entry, file);
        const from = own ? ("user" as const) : ("project" as const);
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
    try {
      const folder = realpathSync(resolve(project));
      texts = isTable(accepted) && Object.hasOwn(accepted, folder) ? accepted[folder] : undefined;
    } catch {
      return false;
    }
    if (
      (accepted !== undefined && !isTable(accepted)) ||
      (texts !== undefined && !(Array.isArray(texts) && texts.every((text) => typeof text === "string")))
    )
      problems.push(
        `${ACCEPTED} in ${join(agentDir, CONFIG_FILE)} must hold a list of rules for each folder; it accepts nothing`,
      );
    return JSON.stringify(texts) === JSON.stringify(textsOf(offered));
  };
  const loadSaved = () => {
    const file = join(agentDir, CONFIG_FILE),
      wrong = `${SAVED} in ${file} must hold a list of rules for each folder; it allows nothing`;
    if (always === undefined) return;
    if (!isTable(always)) {
      problems.push(wrong);
      return;
    }
    let folder: string;
    try {
      folder = realpathSync(resolve(project));
    } catch {
      return;
    }
    const entries = Object.hasOwn(always, folder) ? always[folder] : [];
    if (!Array.isArray(entries)) {
      problems.push(wrong);
      return;
    }
    for (const entry of entries) {
      const rule = parse(entry, file),
        problem = `${SAVED} rule ${JSON.stringify(entry)} in ${file} cannot be read: ${rule}`;
      if (typeof rule === "string") problems.push(`${problem}; it allows nothing`);
      else saved.push(rule);
      found.push({
        list: "allow",
        from: "saved",
        value: entry,
        ...(typeof rule === "string" ? { why: rule, problem } : { rule }),
      });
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
  try {
    const entry = new ProjectTrustStore(agentDir).getEntry(project);
    return entry?.decision === true && entry.path === realpathSync(resolve(project));
  } catch {
    return false;
  }
}
