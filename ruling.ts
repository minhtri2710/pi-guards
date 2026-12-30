/** What the user's permission rules say of a call: deny before ask before allow. */

import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { carriesCredential } from "./calibration.ts";
import type { Call } from "./calls.ts";
import type { FileUse, Run } from "./danger.ts";
import { FOLDS, Files, MAX_PATH, within } from "./paths.ts";
import { ASSIGNMENT, ELSEWHERE, operandsAt } from "./program.ts";
import { ALWAYS_ASK, HIDDEN, NO_BASH_RULE, PERSON_ONLY, SECRET_READ } from "./reasons.ts";
import { type Kind, type PermissionRules, type Rule, ruleOf } from "./rules.ts";
import { KEYWORDS, computed, spelled } from "./shell.ts";

export type Ruling = { kind: "deny" | "ask"; why: string } | { kind: "allow" };

// Patterns.

/** Tells whether a text is "pattern", where "*" stands for any text: each literal part is found once, left to right. */
function matcher(pattern: string): (text: string) => boolean {
  const parts = pattern.split("*"),
    first = parts.shift()!,
    last = parts.pop();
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
/** As "matcher", for a command. A trailing " *" that is the only wildcard covers the command alone too. */
export function commandMatcher(pattern: string): (text: string) => boolean {
  // The reader puts the home folder where a command names it.
  const home = new Files("/").home,
    full = home ? pattern.replace(/(?<=^|[\s=:])(?:~|\$HOME|\$\{HOME\})(?=[\s/]|$)/g, () => home) : pattern;
  const matches = matcher(full),
    alone = full.indexOf("*") === full.length - 1 && full.endsWith(" *") ? full.slice(0, -2) : undefined;
  return (text) => matches(text) || text === alone;
}
const fold = (path: string) => (FOLDS ? path.toLowerCase() : path).split("/").filter(Boolean);
/** As "matcher", by path parts: "*" stays within a part, "**" is any number of parts, none included. */
export function pathMatcher(pattern: string): (path: string) => boolean {
  const runs: ((name: string) => boolean)[][] = [[]];
  for (const part of fold(pattern)) {
    if (part === "**") runs.push([]);
    else runs.at(-1)!.push(matcher(part));
  }
  const first = runs.shift()!,
    last = runs.pop();
  return (path) => {
    if (path.length > MAX_PATH) return false;
    const names = fold(path);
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
/**
 * The absolute patterns a path rule stands for, each as spelled and with the links of its literal part followed. "//x" is
 * absolute, "~/x" in the home folder, "/x" from the project and "x" from the call's folder "here". A "wide" rule, deny or
 * ask, reads the last two from both, covers what a folder it names holds, and a bare name at any depth, as gitignore does.
 */
function absolute(pattern: string, project: string, here: string, wide: boolean): string[] {
  const rooted = pattern.startsWith("/"),
    path = pattern.replace(/^(?:\.\/|\/)+/, "");
  const fixed = pattern.startsWith("//") ? "/" : /^~(?:\/|$)/.test(pattern) ? homedir() : undefined;
  const wholes = (fixed ? [fixed] : wide ? [project, here] : [rooted ? project : here]).flatMap((base) => {
    const whole = resolve(base, fixed && fixed !== "/" ? path.replace(/^~\/*/, "") : path);
    if (!wide) return [whole];
    const anywhere = !fixed && !rooted && /^[^/]+(?:\/(?:\*\*)?)?$/.test(path) ? [`${resolve(base)}/**/${path}`] : [];
    return [whole, ...anywhere].map((item) => item + "/**");
  });
  const files = new Files(project);
  return [...new Set(wholes)].flatMap((whole) => {
    const parts = whole.split("/"),
      glob = parts.findIndex((part) => part.includes("*"));
    const literal = parts.slice(0, glob < 0 ? undefined : glob).join("/") || "/",
      rest = glob < 0 ? [] : parts.slice(glob);
    return [whole, [files.real(literal) ?? literal, ...rest].join("/")];
  });
}

// Commands.

/** Wrappers a rule is read past, xargs without options among them. */
const WRAPPERS = /^(?:timeout|time|nice|nohup|stdbuf|command|builtin|noglob)$/;
const isWrapper = ({ name, from, to }: Run["program"]["via"][number]) =>
  WRAPPERS.test(name) || (name === "xargs" && to === from + 1);
/** Programs that run what is behind them and are no wrapper of the above: only a rule for the whole command clears them. */
const EXECUTES =
  /^(?:sudo|doas|env|xargs|exec|eval|watch|parallel|setsid|ionice|flock|chrt|taskset|script|strace|unbuffer|caffeinate|arch|chroot|trap|(?:ba|z|da|k|fi|a)?sh)$/;
/** What makes find run, delete or write. */
const FIND_ACTION = /^-(?:exec|execdir|ok|okdir|delete|rm|fprint0?|fprintf|fls|files0-from)$/;
/** Variables that do not change what a program does to the machine. */
const SAFE_VARIABLE =
  /^(?:NODE_ENV|CI|TZ|TERM|LANG|LC_\w+|NO_COLOR|FORCE_COLOR|COLUMNS|LINES|RUST_LOG|RUST_BACKTRACE|PYTHONUNBUFFERED|GOOS|GOARCH)$/;

const joined = (words: readonly string[]) => words.map(spelled).join(" ");
const afterKeywords = ({ words, program }: Run) => {
  let at = 0;
  while (at < program.at && KEYWORDS.has(words[at])) at++;
  return at;
};
/** Where the command starts behind its wrappers. */
const strippedAt = ({ program }: Run) => program.via.find((via) => !isWrapper(via))?.from ?? program.at;
/** Every text a deny or ask rule is held against: as written, and behind assignments, wrappers, sudo and git's own options. */
export function heardAs(run: Run): string[] {
  const { words, program, name, args } = run,
    first = program.via[0]?.from ?? program.at;
  const texts = [...new Set([afterKeywords(run), first, strippedAt(run), program.at])].map((at) => joined(words.slice(at)));
  if (name) texts.push(joined([name, ...args]));
  const [verb] = name === "git" ? operandsAt("git", args, 1) : [];
  if (verb) texts.push(joined([name, ...args.slice(verb)]));
  return texts.filter(Boolean);
}
/**
 * Whether an allow rule covers the command: "exactly" when only a rule without a wildcard may. What a variable holds is in
 * no rule, and one set for the command must be harmless or be set in the rule too.
 */
function matchedBy(run: Run, rules: readonly BashRule[], exactly: boolean): boolean {
  const { words, program } = run,
    from = afterKeywords(run),
    at = strippedAt(run);
  if (words.some(computed)) return false;
  const leading = words.slice(from, at).map((word) => ASSIGNMENT.exec(word)?.[1]),
    isSet = leading.some((name) => name !== undefined && !SAFE_VARIABLE.test(name));
  // Words apart: "rm 'a b'" is not the command "rm a b".
  const plain = words.every((word) => !/\s/.test(word)),
    texts = [joined(words.slice(from)), ...(isSet ? [] : [joined(words.slice(at))])];
  if (plain && rules.some((rule) => !rule.pattern.includes("*") && texts.some(rule.matches))) return true;
  if (
    exactly ||
    isSet ||
    !program.name ||
    EXECUTES.test(program.via.find((via) => !isWrapper(via))?.name ?? run.name)
  )
    return false;
  if (run.name === "find" && run.args.some((arg) => FIND_ACTION.test(arg))) return false;
  return rules.some((rule) => rule.pattern.includes("*") && rule.matches(texts[1]));
}
/** Whether the command changes where git pushes to. */
function changesRemote({ name, args }: Run): boolean {
  const [verb, form] = name === "git" ? operandsAt("git", args, 2) : [];
  return form !== undefined && args[verb!] === "remote" && /^(?:add|set-url|rename|remove|rm)$/.test(args[form]);
}
/** The command of the text itself that holds this one. */
const outermost = (run: Run): Run => {
  while (run.from) run = run.from;
  return run;
};
/** Whether the command sets, for those behind it, what may change what they do: a rule names their text alone. */
function changesShell({ words, name, program }: Run): boolean {
  if (/^(?:alias|source|\.|eval|enable|hash)$/.test(name)) return true;
  if (program.at < words.length && !/^(?:export|declare|typeset|readonly|local)$/.test(name)) return false;
  return words.some((word) => {
    const set = ASSIGNMENT.exec(word)?.[1];
    return set !== undefined && !SAFE_VARIABLE.test(set);
  });
}
type BashRule = { pattern: string; matches(text: string): boolean };

/**
 * What the rules say of a call: deny before ask before allow, and undefined when none matches. Deny and ask hold when any
 * command or file of the call matches; allow only when all that asks does.
 */
export const rulingOn = (rules: PermissionRules, call: Call): Ruling | undefined =>
  heldBack(rules, call) ?? (call.reasons.length && allowed(rules, call) ? { kind: "allow" } : undefined);
/** What the deny and ask rules say, whatever is allowed. */
function heldBack(rules: PermissionRules, call: Call): Ruling | undefined {
  const { deny, ask, doubts } = rules,
    runs = call.shell?.flatMap((danger) => danger.runs) ?? [],
    files = call.files ?? runs.flatMap((run) => run.files);
  let said: string[] | undefined;
  const opened = (kind: FileUse["use"]) =>
    new Set(files.flatMap(({ use, named, real }) => (use === kind ? [named, real] : [])).filter((path) => path !== undefined));
  let read: Set<string> | undefined, written: Set<string> | undefined;
  const hits = (rule: Rule) => {
    if (rule.kind === "mcp") return call.tool.startsWith("mcp__") && matcher(rule.pattern)(call.tool);
    if (rule.kind === "bash") return (said ??= runs.flatMap(heardAs)).some(commandMatcher(rule.pattern));
    const matchers = absolute(rule.pattern, rules.project, call.cwd, true).map(pathMatcher),
      paths = rule.kind === "edit" ? (written ??= opened("write")) : (read ??= opened("read"));
    return [...paths].some((path) => matchers.some((matches) => matches(path)));
  };
  const named = (rule: Rule) => `${rule.text} in ${rule.file}`;

  const denied = deny.find(hits);
  if (denied) return { kind: "deny", why: named(denied) };
  const asked = ask.find(hits);
  if (asked) return { kind: "ask", why: `a call your rule ${named(asked)} asks about` };
  if (doubts.length) return { kind: "ask", why: `a call your rules may forbid (${doubts[0]})` };
  const unread = call.shell?.some((danger) => danger.unread || danger.reasons.includes(HIDDEN)) ?? false;
  if (unread && [...deny, ...ask].some((rule) => rule.kind === "bash"))
    return { kind: "ask", why: "a call your deny and ask rules cannot be checked against" };
  return undefined;
}
/** Whether the allow rules clear all that asks. */
function allowed(rules: PermissionRules, call: Call): boolean {
  if (call.reasons.some((reason) => ALWAYS_ASK.has(reason))) return false;
  const files = new Files(call.cwd),
    paths = new Map<Rule, ReturnType<typeof pathMatcher>[]>();
  const clears = ({ use, real, reasons }: FileUse) =>
    real !== undefined &&
    !files.isRules(real) &&
    !reasons.some((reason) => PERSON_ONLY.has(reason) && reason !== SECRET_READ) &&
    rules.allow.some((rule) => {
      if (rule.kind !== (use === "write" ? "edit" : "read")) return false;
      let matchers = paths.get(rule);
      if (!matchers) paths.set(rule, (matchers = absolute(rule.pattern, rules.project, call.cwd, false).map(pathMatcher)));
      return matchers.some((matches) => matches(real));
    });
  if (call.files) return call.files.every(clears);
  if (!call.shell) return false;

  // What the user always allows is this whole text, and no other.
  const saved = rules.saved.some((rule) => call.texts.every((text) => rule.text === `Bash(${text.trim()})`));
  if (saved && !call.reasons.some((reason) => NO_BASH_RULE.has(reason))) return true;
  if (call.shell.some((danger) => danger.unread || danger.runs.some(changesShell))) return false;
  const commands = rules.allow
    .filter((rule) => rule.kind === "bash")
    .map(({ pattern }) => ({ pattern, matches: commandMatcher(pattern) }));
  // Where a command changes to another project, its rule may mean another thing.
  const roots = [files.project, files.real(rules.project)].filter((root) => root !== undefined);
  const here = ({ dir, program }: Run) =>
    dir === undefined
      ? program.via.some(({ name }) => ELSEWHERE.test(name))
      : files.isFolder(dir) && roots.some((root) => within(root, dir));
  // One command may hold many scripts.
  const exactly = new Map<Run, boolean>();
  const named = (run: Run) => {
    let is = exactly.get(run);
    if (is === undefined) exactly.set(run, (is = matchedBy(run, commands, true)));
    return is;
  };
  // A rule names a command as the project stands: not behind one that put something else in a file or remote it may use.
  const runs = call.shell.flatMap((danger) => danger.runs),
    order = new Map(runs.map((run, at) => [run, at]));
  const steers = (run: Run) =>
    run.files.some(
      (file) =>
        file.use === "write" && !file.gone && file.real !== undefined && within(files.project, file.real) && !clears(file),
    ) ||
    (changesRemote(run) && !matchedBy(run, commands, false));
  let steered = Infinity;
  for (const run of runs) if (steers(run)) steered = Math.min(steered, order.get(outermost(run))!);
  const covered = (run: Run) => {
    // A redirect is no part of the command a Bash rule names, and a secret needs a rule of its own.
    const isOwn = (file: FileUse) => file.redirect || file.use === "read",
      own = run.files.filter(isOwn),
      others = run.files.filter((file) => !isOwn(file));
    const harmless = ({ use, redirect, real, reasons }: FileUse) =>
      !reasons.length &&
      (!redirect || (use === "read" ? real !== undefined : /^(?:inside|temp|stream)$/.test(files.place(real))));
    if (!own.every((file) => harmless(file) || clears(file))) return false;
    const reasons = [...run.own, ...others.flatMap((file) => file.reasons)];
    if (reasons.some((reason) => NO_BASH_RULE.has(reason))) return false;
    if (!reasons.length) return true;
    if (others.some((file) => file.real === undefined)) return false;
    // A pattern may name anything in its folder.
    const reached = others.map(({ path, real }) => (/[*?[]/.test(path) ? dirname(real!) : real!));
    if (reached.some((real) => files.holdsRules(real) || files.place(real) === "metadata")) return false;
    if (!here(run) || order.get(outermost(run))! > steered) return false;
    if (run.from === undefined && matchedBy(run, commands, false)) return true;
    // A script in a command is cleared with the exact command that holds it.
    for (let outer = run.from; outer; outer = outer.from) if (named(outer)) return true;
    return false;
  };
  return runs.every(covered);
}

// Rules to offer.

/** A character that does not show, or looks like another. */
const UNSEEN = /[\p{C}\p{Zl}\p{Zp}\p{DI}\u2800]|(?! )\p{Zs}/u;
/** Programs whose first operand says what they do. */
const HAS_VERBS =
  /^(?:git|gh|glab|npm|pnpm|yarn|bun|docker|podman|kubectl|helm|terraform|tofu|cargo|gem|poetry|uv|twine|aws|gcloud|az|fly|flyctl|vercel|netlify|wrangler|firebase|heroku|prisma|supabase|brew|systemctl|launchctl)$/;
/**
 * The kind of allow rule that can settle this call alone, and what to suggest for it: the program with its verb or the one
 * file, else the exact command, whichever clears the call. The text is empty when none was found or the call may carry a
 * credential; undefined when no rule clears it. A rule that clears the call clears the first command and file that ask,
 * so only what these suggest is tried, however many there are.
 */
export function suggestRule(rules: PermissionRules, call: Call): { kind: Kind; content: string } | undefined {
  if (heldBack(rules, call)) return undefined;
  const clears = (kind: Kind, content: string) => {
    const rule = ruleOf(kind, content);
    return typeof rule !== "string" && allowed({ ...rules, allow: [...rules.allow, rule] }, call);
  };
  const runs = call.shell?.flatMap((danger) => danger.runs).filter((run) => run.reasons.size) ?? [],
    files = call.files ?? runs.flatMap((run) => run.files),
    [run] = runs,
    file = files.find((file) => file.reasons.length),
    { home } = new Files(call.cwd);
  const wide =
    run && HAS_VERBS.test(run.name) && /^[a-z][\w:-]*$/.test(run.args[0] ?? "") ? [`${run.name} ${run.args[0]} *`] : [];
  const exact = run ? [joined(run.words.slice(strippedAt(run)))] : [];
  // This one file: a path from the project would name another in every project.
  const real = file?.real,
    paths = real === undefined ? [] : [home && real.startsWith(home + "/") ? "~" + real.slice(home.length) : "/" + real];
  const offers: readonly [Kind, string, readonly string[]][] = [
    ["bash", "*", [...wide, ...(call.shell ? call.texts.slice(0, 1).map((text) => text.trim()) : []), ...exact]],
    ["edit", "//**", paths],
    ["read", "//**", paths],
  ];
  for (const [kind, all, texts] of offers) {
    const found = [...new Set(texts)].find(
      (text) => !UNSEEN.test(text) && (wide.includes(text) || !text.includes("*")) && clears(kind, text),
    );
    if (found === undefined && !clears(kind, all)) continue;
    return { kind, content: found === undefined || carriesCredential(call.command) ? "" : found };
  }
  return undefined;
}
/** The rule that clears exactly this command from now on; undefined when no single rule says just that, or the command may carry a credential. */
export function exactRule(rules: PermissionRules, call: Call): Rule | undefined {
  const [text, ...more] = call.shell ? call.texts : [];
  if (
    text === undefined ||
    more.length ||
    text.includes("*") ||
    call.shell!.some((danger) => danger.runs.some((run) => run.words.some(computed))) ||
    UNSEEN.test(text) ||
    carriesCredential(text)
  )
    return undefined;
  const rule = ruleOf("bash", text);
  return typeof rule !== "string" && rule.pattern === text && rulingOn({ ...rules, saved: [rule] }, call)?.kind === "allow"
    ? rule
    : undefined;
}
