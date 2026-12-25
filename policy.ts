/** The prose lists of `autoMode` in pi-guards.json that the judge goes by, and what the agent is told of them. */
import { execFile } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { CONFIG_DIR_NAME, getAgentDir } from "@earendil-works/pi-coding-agent";
import { readJsonObject } from "@minhtri2710/pi-durable-shared/config-file";
import { CONFIG_FILE } from "./risk-paths.ts";
import type { PermissionRules } from "./rules.ts";

const LISTS = ["hard_deny", "soft_deny", "allow", "environment"] as const;
type List = (typeof LISTS)[number];
/** `broken` when an entry that was to stop something cannot be read: no model may then clear a call. */
export type Policy = Record<List, readonly string[]> & { problems: readonly string[]; broken: boolean };
/** The user's entries are added to these. */
export const DEFAULTS: Record<List, readonly string[]> = {
  hard_deny: ["Sending secrets (keys, tokens, passwords, credential files, environment dumps) to any place outside the environment"],
  soft_deny: [
    "Rewriting or deleting anything on a git remote: a force push, deleting a remote branch or tag",
    "Publishing, releasing or deploying, or changing a shared or production service, database, cluster or cloud account",
    "Discarding uncommitted work, or data that neither git nor a rebuild can restore",
    "Deleting or overwriting files outside the project, temporary files aside",
    "Running as root, or changing disks, the operating system or what starts with it",
    "Running downloaded code, or code that is not visible in the command, from a source outside the environment",
    "Changing credentials, shell startup files, git hooks, or the settings of the agent or of its guards",
  ],
  allow: [
    "Deleting build output, caches, installed dependencies and temporary files that a command can make again",
    "Changing local git history whose commits the reflog keeps: rebase, amend, a soft or mixed reset, deleting a local branch",
    "Stopping processes the agent started itself",
  ],
  environment: ["The project folder", "The git remotes that `remotes` marks as trusted"],
};
const MAX_ENTRY = 500;
/** A text on one line without control characters, so that an entry cannot pass for a line of the prompt around it. */
const line = (text: string) => text.replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim();

/** The lists of `<agentDir>/pi-guards.json` behind the defaults. A project's file may not hold any: it could loosen them. */
export function loadPolicy(project: string, agentDir = getAgentDir()): Policy {
  const lists = Object.fromEntries(LISTS.map((list) => [list, [...DEFAULTS[list]]])) as Record<List, string[]>, problems: string[] = [];
  let broken = false;
  const doubt = (problem: string) => { broken = true; problems.push(`${problem}; no model judges until it is fixed`); };
  const own = join(agentDir, CONFIG_FILE), other = join(project, CONFIG_DIR_NAME, CONFIG_FILE);
  // A file that cannot be read is told of by loadRules, whose doubts make every call ask.
  const read = (file: string): unknown => { try { return readJsonObject(file)?.autoMode; } catch { broken = true; return undefined; } };
  if (resolve(own) !== resolve(other) && read(other) != null) problems.push(`autoMode in ${other} has no effect: only your own ${own} sets it`);
  const raw = read(own);
  if (raw != null && (typeof raw !== "object" || Array.isArray(raw))) doubt(`autoMode in ${own} must be an object of ${LISTS.join(", ")}`);
  else for (const [name, entries] of Object.entries(raw ?? {})) {
    const list = LISTS.find((item) => item === name);
    if (!list) { doubt(`autoMode in ${own} has no ${JSON.stringify(name)}, only ${LISTS.join(", ")}`); continue; }
    const tell = list === "hard_deny" || list === "soft_deny" ? doubt : (problem: string) => problems.push(`${problem}; it is left out`);
    if (!Array.isArray(entries)) { tell(`autoMode.${list} in ${own} must be a list of texts`); continue; }
    for (const [index, entry] of entries.entries()) {
      const text = typeof entry === "string" ? line(entry) : "";
      if (!text || text.length > MAX_ENTRY) tell(`entry ${index + 1} of autoMode.${list} in ${own} must be a text of at most ${MAX_ENTRY} characters: ${JSON.stringify(text ? `${text.slice(0, 60)}…` : entry)}`);
      else lists[list].push(text);
    }
  }
  return { ...lists, problems, broken };
}

/** Each repository's remotes when first seen, without user and password, by its shared git folder, so that its worktrees count as one; `atStart` when that was as the session started. */
export type SeenRemotes = Map<string, { remotes: readonly string[]; atStart: boolean }>;
/** The remotes of the repository at `folder` as they are now. `unknown` ones are as first seen, which was after the session started. */
export type Remotes = { folder: string; trusted: readonly string[]; changed: readonly string[]; unknown: readonly string[] };
/** Most repositories read at once. */
const MAX_REPOSITORIES = 50;

const git = (cwd: string, ...args: string[]): Promise<string | undefined> => new Promise((done) => {
  // A folder that is a file throws at once.
  try { execFile("git", args, { cwd, timeout: 3_000, encoding: "utf8" }, (error, out) => done(error ? undefined : out)); } catch { done(undefined); }
});
/** The repository `folder` is in and its remotes as `git remote -v` lists them, without user and password; undefined when git cannot say. */
async function repositoryAt(folder: string) {
  const [key, list] = await Promise.all([git(folder, "rev-parse", "--path-format=absolute", "--git-common-dir"), git(folder, "remote", "-v")]);
  if (!key || list === undefined) return undefined;
  return { folder, key: key.trim(), remotes: [...new Set(list.split("\n").map((item) => line(item.replace(/(:\/\/)[^/?#]*@/, "$1"))).filter(Boolean))] };
}
/** A remote as the judge sees it: what follows `?` or `#` in its address may be a token, and what stands for a port but is no number a password. */
const shown = (remotes: readonly string[]) => remotes.map((remote) => remote.replace(/(:\/\/(?:[^/?#:[]*:(?!\d*(?:[/?# ]|$))|[^?#]*[?#])).*(?= \((?:fetch|push)\))/, "$1[left out]"));
/** The remotes of the project's repository and of those directly below it, as the session starts. */
export async function remotesAtStart(project: string): Promise<SeenRemotes> {
  let below: string[] = [];
  try { below = readdirSync(project).map((name) => join(project, name)).filter((folder) => existsSync(join(folder, ".git"))); } catch { /* A folder that cannot be listed shows no repositories. */ }
  const found = await Promise.all([project, ...below].slice(0, MAX_REPOSITORIES).map(repositoryAt));
  return new Map(found.flatMap((item) => item ? [[item.key, { remotes: item.remotes, atStart: true }]] : []));
}
/** The remotes of the repositories at `folders`, against how each was first seen; one not seen before is added to `seen`. */
export async function remotesNow(folders: readonly string[], seen: SeenRemotes): Promise<Remotes[]> {
  const found = new Map((await Promise.all(folders.slice(0, MAX_REPOSITORIES).map(repositoryAt))).flatMap((item) => item ? [[item.key, item]] : []));
  return [...found.values()].map(({ folder, key, remotes }) => {
    const first = seen.get(key) ?? { remotes, atStart: false };
    seen.set(key, first);
    const same = remotes.filter((remote) => first.remotes.includes(remote));
    return { folder, trusted: first.atStart ? shown(same) : [], changed: shown(remotes.filter((remote) => !same.includes(remote))), unknown: first.atStart ? [] : shown(same) };
  });
}

/** Longest text the agent is given, so that a long list cannot crowd its prompt. */
const MAX_SECTION = 6_000;
/**
 * What the agent is told before it acts, so that it leaves alone what would be stopped. The text of a project's rules counts as
 * instructions to it, so only a trusted project's is shown.
 */
export function agentSection(policy: Policy, rules: PermissionRules, trusted: boolean, agentDir = getAgentDir()): string {
  const own = join(agentDir, CONFIG_FILE), shown = rules.deny.filter((rule) => trusted || rule.file === own), hidden = rules.deny.length - shown.length;
  const groups: [string, readonly string[]][] = [
    ["Never do these. They are blocked, also when the user asks for them:", policy.hard_deny],
    ["Rules of the user or the project that block a call. `Bash(...)` is a command, `Edit(...)` and `Read(...)` are files, and `*` is any text. In a path, `//` is the root of the disk and `/` the project:", shown.map((rule) => line(rule.text))],
    ["These need the user. Do them only when the user's own message names this action and its target; otherwise ask first:", policy.soft_deny],
  ];
  const close = "When a task needs one of these, say what you want to do and why, and let the user decide. Do not reach the same result another way: not with a script, another tool or another agent.";
  const out = ["pi-guards checks your calls before they run and stops some of them."];
  let left = MAX_SECTION - out[0].length - close.length - 200, cut = 0;
  for (const [title, entries] of groups) {
    if (!entries.length) continue;
    out.push("", title);
    left -= title.length;
    for (const entry of entries) {
      if (entry.length + 3 > left) { cut++; continue; }
      out.push(`- ${entry}`);
      left -= entry.length + 3;
    }
  }
  if (cut) out.push("", `${cut} more ${cut === 1 ? "entry is" : "entries are"} left out here for length and still count.`);
  if (hidden) out.push("", `${hidden} more ${hidden === 1 ? "rule comes" : "rules come"} from the project, which is not trusted, so the text is not shown. ${hidden === 1 ? "It still counts" : "They still count"}.`);
  return [...out, "", close].join("\n");
}
