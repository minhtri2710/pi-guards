/** Where a command writes or deletes: workspace, temp, home, system and metadata paths, and the per-check state riskOf keeps. */
import { existsSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, posix, resolve, sep } from "node:path";
import { CONFIG_DIR_NAME, getAgentDir } from "@earendil-works/pi-coding-agent";
import { processState } from "@minhtri2710/pi-durable-shared/process-state";
import { readPaths, writtenPath } from "@minhtri2710/pi-durable-shared/tool-paths";
import { DISK_SYSTEM, EDIT_HIDDEN, EDIT_OUTSIDE, GRANTS, HOME_CONFIG, IMAGE_OUTSIDE, METADATA_REASON, OUTSIDE, SENSITIVE_READ, SYSTEM_FILE, TOO_COMPLEX, strongest } from "./risk-reasons.ts";
import { FOLDS, XARGS_INPUT, computed, unseen } from "./risk-shell.ts";

/**
 * The directories a command may run in: one normally, more after a `cd` whose scope (a subshell) the text does not
 * show, and "" for one computed from an expansion.
 */
export type Cwd = readonly string[];
/** A word the shell replaces by a path the text does not show: `~+`, `~-`, `~1`, `~user`, zsh's `~name` and `=program`. Quoted, it is a name like any other. */
const elsewhere = (word: string) => /^(?:~[^/]|=.)/.test(word);
/** `cwd` moved to `target`, as `cd` and `env -C` do. */
export const moved = (cwd: Cwd, target: string): Cwd => computed(target) ? [""] : [...(elsewhere(target) ? [""] : []), ...cwd.map((dir) => dir && resolve(dir, target.replace(/^~(?=\/|$)/, process.env.HOME ?? "~")))];
/**
 * A write to a disk device, with a relative target resolved where the command runs. In an unknown directory a relative
 * target counts when it is named like a disk.
 * shortcut: the disk names are a list (sd*, nvme*, disk*, ...); a device of another name in an unknown directory passes.
 */
export const writesDevice = (written: string, cwd: Cwd) => {
  const target = normalized(written);
  if (target.includes(XARGS_INPUT) || DEVICE.test(target)) return true;
  const resolved = /^\//.test(target) ? [target] : cwd.map((dir) => dir ? resolve(dir, target) : "");
  const targets = [...resolved.filter(Boolean), ...linked(written, cwd)];
  if (targets.some((path) => DEVICE.test(path))) return true;
  return !/^(?:\/|~|\$)/.test(target) && cwd.some((dir) => !dir && /(?:^|\/)(?:r?disk\d|sd[a-z]|hd[a-z]|nvme\d|vd[a-z]|xvd[a-z]|mmcblk\d|md\d|dm-\d|loop\d|k?mem$)/.test(target));
};
/** Where `written` leads through the symlinks on its way, in each directory the command may run in: a write goes through a link, so it is checked as its target. A path that cannot be resolved adds none (writesOutside asks for it). */
const linked = (written: string, cwd: Cwd) => cwd.flatMap((dir) => { const path = opened(dir, written); try { return path ? [real(path)] : []; } catch { return []; } });
/** A write to a home config file, with a relative target resolved where the command runs; an unknown directory may be home. */
// A target xargs reads from its input may be any file.
export const writesHome = (written: string, cwd: Cwd) => {
  const target = normalized(written);
  if (target.includes(XARGS_INPUT)) return true;
  // A path counts through the symlinks it follows: a link in the workspace to ~/.zshrc is not the workspace's own.
  const own = (path: string) => { try { return path.startsWith("/") && ownWorkspace(real(path), check.workspace); } catch { return false; } };
  if (homeConfig(target) && !own(expanded(written))) return true;
  const named = /^\//.test(target) ? [target] : cwd.map((dir) => dir ? resolve(dir, target) : "");
  const paths = [...named.filter(Boolean), ...linked(written, cwd)];
  if (paths.some((path) => homeConfig(path) && !own(path))) return true;
  return !/^(?:\/|~|\$)/.test(target) && cwd.some((dir) => !dir && /^\.[^./]/.test(target));
};
/** `target` with `~` and `$HOME` expanded, its `..` kept as written. */
const expanded = (target: string) => {
  const home = process.env.HOME?.replace(/\/*$/, "");
  return home ? target.replace(/^(?:~|\$HOME|\$\{HOME\})(?=\/|$)/, home) : target;
};
/**
 * `target` as it is spelled: `~` and `$HOME` expanded and `.`, `..` and doubled slashes folded, so
 * `~/x/../.zshrc` is `~/.zshrc` and `//dev/sda` is `/dev/sda`.
 * A `..` after a symlink leaves the directory the link leads to, which folding cannot see: `opened` keeps it for `real`.
 */
export const normalized = (target: string) => target && posix.normalize(expanded(target));
/** The absolute path a program run in `dir` hands the system for `target`, its `..` unfolded for `real`; "" when `dir` is unknown and the path relative. */
const opened = (dir: string, target: string) => { const path = expanded(target); return path.startsWith("/") ? path : dir && path ? `${dir}/${path}` : ""; };
/**
 * The always-ask reasons fileRisk gives the file a command writes at `written`, besides devices and home config: VCS
 * metadata and Pi's project config, home startup items, and system directories.
 */
export const writesProtected = (written: string, cwd: Cwd) => fact(["protected", check.workspace, written, ...cwd].join("\0"), () => protectedBy(written, cwd));
function protectedBy(written: string, cwd: Cwd): readonly string[] {
  const target = normalized(written);
  // A target xargs reads from its input may be any file; its home and device risks already say so.
  if (target.includes(XARGS_INPUT)) return [];
  const named = /^\//.test(target) ? [target] : cwd.map((dir) => dir ? resolve(dir, target) : target);
  const paths = [...named, ...linked(written, cwd)];
  const reasons: string[] = paths.some(changesGrants) || (cwd.includes("") && sameFile(target, CONFIG_FILE)) ? [GRANTS] : [];
  // Only the part the command names: a project that lives under a dot directory is not metadata itself.
  // A relative target after `cd .git` is named by the directory it resolves to; the workspace itself is no metadata.
  if (namesMetadata(target) || mayNameRules(target, cwd) || paths.some((path) => isRulesFile(path) || namesMetadata(within(check.workspace, path) ? path.slice(check.workspace.length) : path))) reasons.push(METADATA_REASON);
  if (paths.some((path) => homeRoots().some((home) => withinFolded(join(home, "Library"), path) && STARTUP_ITEM.test(path.slice(home.length + 1).split("/")[1] ?? "")))) reasons.push(SYSTEM_FILE);
  // Wherever the command runs: running in /etc makes no system file the task's own.
  else if (paths.some((path) => SYSTEM_DIR.test(path))) reasons.push(SYSTEM_FILE);
  return reasons;
}
/** Every always-ask reason a write of `target` gives. */
export const writeRisks = (target: string, cwd: Cwd): readonly string[] => fact(["write", check.workspace, target, ...cwd].join("\0"), () => [
  ...(writesDevice(target, cwd) ? [DISK_SYSTEM] : []),
  ...(writesHome(target, cwd) ? [HOME_CONFIG] : []),
  ...writesProtected(target, cwd),
  ...(writesOutside(target, cwd) ? [OUTSIDE] : [])
]);
/**
 * A change to an existing file outside the workspace, the temp directories and any VCS repository: what the `edit` and
 * `write` tools ask about, so the same change through `>`, `rm` or `mv` asks too. A relative target in an unknown
 * directory passes, as does a computed one, which its own checks cover.
 */
export const writesOutside = (written: string, cwd: Cwd) => {
  const target = normalized(written);
  if (!target || computed(target)) return false;
  const temp = [real("/tmp"), ...(process.env.TMPDIR ? [real(process.env.TMPDIR)] : [])];
  return cwd.some((dir) => {
    if (!dir && !target.startsWith("/")) return false;
    // A path that cannot be resolved (a link loop, no permission) is not known to be inside the workspace.
    let file: string;
    try { file = real(opened(dir, written)); } catch { return true; }
    return !file.startsWith("/dev/") && existsSync(file) && !within(check.workspace, file) && !temp.some((root) => root !== sep && within(root, file)) && !inRepo(file);
  });
};
/** Whether a write to `written` surely stays in the workspace or a temp directory, a new file included; false when any of it is computed or unknown. */
export const writesInside = (written: string, cwd: Cwd) => {
  const { leads } = places(written, cwd), roots = [check.workspace, ...realRoots("/tmp", process.env.TMPDIR)].filter((root) => root && root !== sep);
  return leads.length > 0 && leads.every((path) => roots.some((root) => withinFolded(root, path)));
};
/** True when `written` is an existing file or directory in any directory the command may run in; an unknown one holds none. */
export const present = (written: string, cwd: Cwd) => cwd.some((dir) => { const path = opened(dir, written); return path !== "" && existsSync(path); });
/** True when `written` is an existing directory in every directory the command may run in. */
export const isDirectory = (written: string, cwd: Cwd) => cwd.length > 0 && cwd.every((dir) => { const path = opened(dir, written); try { return path !== "" && statSync(path).isDirectory(); } catch { return false; } });
/**
 * A path in the workspace is not home config, however hidden its parent: the rule has two exceptions, a workspace that
 * contains home (home itself) and one that is a first-level hidden home directory (`~/.ssh`, `~/.config`).
 */
const ownWorkspace = (path: string, ws: string) => {
  if (!ws || !withinFolded(ws, path)) return false;
  if (!process.env.HOME) return true;
  try {
    const home = real(process.env.HOME);
    return !withinFolded(ws, home) && !(withinFolded(home, ws) && /^\.[^/]*$/.test(ws.slice(home.length + 1)));
  } catch {
    return false;
  }
};
/**
 * HOME as written and with its symlinks resolved (/var is /private/var on macOS): a path that followed a link is
 * spelled the resolved way, so both spellings are home.
 */
export const homeRoots = () => {
  const home = process.env.HOME?.replace(/\/*$/, "");
  if (!home) return [];
  try { const resolved = real(home); return resolved === home ? [home] : [home, resolved]; } catch { return [home]; }
};
/** A hidden entry of the home directory: shell startup files, ssh keys, git and tool config read by later programs. */
const homeConfig = (target: string) => {
  // ~/.cache holds only what its programs can fetch or build again.
  if (/^(?:~[\w.-]*|\$HOME|\$\{HOME\})\/\.(?!cache\/)/.test(target)) return true;
  const candidate = FOLDS ? target.toLowerCase() : target;
  return homeRoots().some((home) => {
    const root = FOLDS ? home.toLowerCase() : home;
    return candidate.startsWith(`${root}/.`) && !candidate.startsWith(`${root}/.cache/`);
  });
};
/** A device a write can destroy: a disk, not a stream such as /dev/null or a terminal. */
const DEVICE = /^\/dev\/(?!null$|zero$|u?random$|std(?:in|out|err)$|tty\w*$|fd\/)/;
/** Simple commands checked per riskOf() call; nested shells and wrappers each check every tail, so this bounds the work. */
export const BUDGET = 2_000;
/** Folders a later command may run in, kept per text: each `cd` to a new relative one doubles them, so this is six. Past it the call asks. */
export const MAX_FOLDERS = 64;
/** Characters of commands and scripts read once BUDGET is spent, before the rest is left unread. The call asks by then; reading on finds what a deny rule forbids. */
export const REST = 300_000_000;
/** One command the walk reached, behind wrappers and in nested scripts too, where it may run and why it was flagged. */
export type Run = { words: readonly string[]; cwd: Cwd; reasons: readonly string[] };
/** The command being checked, set by riskOf: `workspace` is where it starts, whatever `cd` it runs, `budget` the simple commands left to check, `closed` whether every script in it has a clear end, `substituted` and `defines` whether any runs a substitution or defines a function, `late` what was found once the budget was spent, `rest` how much text may still be read then, and `seen` the runners and fetches in it, whose tails repeat over its nested texts. A /reload loads this file again, so a gate kept across it must see the same cell. */
export const check = processState("pi-guards.risk-check", () => ({ workspace: "", facts: undefined as Map<string, unknown> | undefined, budget: BUDGET, targets: [] as Target[], runs: [] as Run[], closed: true, substituted: false, defines: false, late: new Map<string, string[]>(), rest: 0, seen: unseen() }));
/** Runs `read` with each path looked up in the file system once: a check asks the same of a path many times, and changes nothing itself. */
export function remembering<T>(read: () => T): T {
  if (check.facts) return read();
  check.facts = new Map();
  try { return read(); } finally { check.facts = undefined; }
}
export function fact<T>(key: string, read: () => T): T {
  const { facts } = check;
  if (!facts) return read();
  if (!facts.has(key)) facts.set(key, read());
  return facts.get(key) as T;
}

/**
 * One path a deletion command (rm, find -delete, rsync --delete) removes, as the guard itself resolves it, for the models that judge the command.
 * `path` is the real path (a glob's literal directory); `link` says a symlink below the top directory leads elsewhere; `why` says what could not be resolved.
 */
export type Target = { arg: string; path?: string; area: "workspace" | "temp" | "home" | "outside" | "unknown"; exists?: boolean; link?: true; why?: string };
/** Most targets kept per command. */
const MAX_TARGETS = 20;

/**
 * True for a direct child of the temp directory, named literally: removing it removes that entry, a symlink included,
 * so nothing outside the temp directory is reached, whatever another command links meanwhile. `$TMPDIR` never counts:
 * the same text may point it anywhere first, through quotes or a computed name.
 */
export function insideTemp(target: string) {
  const temp = process.env.TMPDIR?.replace(/\/*$/, "/");
  const roots = ["/tmp/", "/private/tmp/", ...(temp && temp !== "/" ? [temp] : [])];
  const root = roots.find((prefix) => target.startsWith(prefix));
  const rest = root === undefined ? "" : target.slice(root.length);
  return rest !== "" && rest !== "." && rest !== ".." && !rest.includes("/") && !rest.includes("~") && !computed(rest);
}

/**
 * True when every directory the command may run in resolves `target`, a literal path that does not start with `..`, to a place inside the
 * workspace that holds no VCS metadata. The workspace itself counts only with `root`. Links are followed, so one that leads
 * out of the workspace is outside.
 */
export function inWorkspace(target: string, cwd: Cwd, root = false) {
  const path = normalized(target);
  if (!path || computed(path) || /^[^/]*:/.test(path) || path.split("/").includes("..") || cwd.length === 0) return false;
  return cwd.every((dir) => {
    if (!dir) return false;
    let file: string;
    try { file = real(opened(dir, target)); } catch { return false; }
    if (!ownWorkspace(file, check.workspace)) return false;
    return file === check.workspace ? root : !namesMetadata(file.slice(check.workspace.length + 1));
  });
}

const realRoots = (...paths: (string | undefined)[]) => paths.flatMap((path) => { try { return path ? [real(path)] : []; } catch { return []; } });
function areaOf(path: string): Target["area"] {
  if (withinFolded(check.workspace, path)) return "workspace";
  if (realRoots("/tmp", process.env.TMPDIR).some((root) => root !== sep && withinFolded(root, path))) return "temp";
  const home = process.env.HOME?.replace(/\/*$/, "");
  if (home && [home, ...realRoots(home)].some((root) => withinFolded(root, path))) return "home";
  return "outside";
}
/** `path` with its top directory resolved (/tmp is /private/tmp on macOS), so only a link below it counts as one. */
const settled = (path: string) => { const [, top = "", ...rest] = path.split("/"); return join(real("/" + top), ...rest); };
const sameFile = (a: string, b: string) => FOLDS ? a.toLowerCase() === b.toLowerCase() : a === b;

/** True when `word`'s first computed component is only wildcards (`*`, `.*`, `?*`, `[a-z]*`) and `path`, its literal directory, is a temp root. */
function wholeTempGlob(word: string, literal: string, path: string) {
  const first = (literal === "." && !word.startsWith("./") ? word : word.slice(literal === "/" ? 1 : literal.length + 1)).split("/")[0];
  return /^\.?(?:[*?]|\[[^\]]*\])+$/.test(first) && realRoots("/tmp", process.env.TMPDIR).some((root) => sameFile(root, path));
}

/**
 * Where `written` may be, in each directory the command may run in: `spelled` holds every place known to be possible, its
 * links followed too, and counts against a call; `leads` is where it surely is, all an allow may go by, and empty when that cannot be told.
 */
export function places(written: string, cwd: Cwd): { spelled: string[]; leads: string[] } {
  const target = normalized(written), whole = target.startsWith("/");
  const leads = linked(written, cwd), named = (path: string) => cwd.flatMap((dir) => dir && path ? [resolve(dir, path)] : []);
  // `~+` is the directory itself, and `~-` or `~1` may be.
  const inside = /^~[^/]/.test(written) ? written.replace(/^[^/]*\/*/, "./") : "";
  const spelled = [...new Set([...(whole ? [target] : named(target)), ...leads, ...named(inside), ...(inside ? linked(inside, cwd) : [])])];
  return { spelled, leads: !computed(target) && !elsewhere(written) && leads.length === cwd.length ? leads : [] };
}
const SECRET_FILE = /(?:^|\/)(?:\.env(?:\.(?!example$|sample$|template$)[^/]+)?|\.netrc|\.npmrc|\.pypirc|\.git-credentials|id_(?:rsa|dsa|ecdsa|ed25519)(?:_sk)?|[^/]+\.(?:pem|key|p12|pfx)|(?:(?:mcp-)?auth|credentials|application_default_credentials|service[-_]?account)\.json|\.aws\/(?:credentials|config)|\.kube\/config|\.docker\/config\.json|proc\/\d+\/environ)$/i;
const SECRET_DIRECTORY = /(?:^|\/)(?:\.ssh|\.aws|\.gnupg|\.kube|\.docker|\.config\/(?:gcloud|gh))(?:\/|$)/i;
/** The first brace list of `file` that stands in no other: where it opens, its own commas and its end. */
function braceList(file: string): number[] | undefined {
  const open: number[][] = [];
  let found: number[] | undefined;
  for (let at = 0; at < file.length; at++) {
    if (file[at] === "{") open.push([at]);
    else if (file[at] === ",") open.at(-1)?.push(at);
    else if (file[at] === "}") {
      const list = open.pop();
      if (list && list.length > 1) found = [...list, at];
      if (found && !open.length) break;
    }
  }
  return found;
}
/** `file`, and the names the shell makes of its brace lists, `.{env,x}`; undefined when they are more than 64. */
function spellings(file: string): string[] | undefined {
  const names = [file];
  for (let at = 0; at < names.length;) {
    const name = names[at], list = braceList(name);
    if (!list) { at++; continue; }
    // Each name here makes one finished name or more.
    if (names.length + list.length - 2 > 64) return undefined;
    names.splice(at, 1, ...list.slice(1).map((end, item) => name.slice(0, list[0]) + name.slice(list[item] + 1, end) + name.slice(list.at(-1)! + 1)));
  }
  return [file, ...names];
}
/** Whether `file` is named like one that holds keys, tokens or passwords. */
export const secretFile = (written: string) => spellings(written)?.some((file) => namesSecret(file) || (/[*?[]/.test(file) && file.toLowerCase().split("/").some((part) => /[*?[]/.test(part) && maySecret(part)))) ?? true;
/** The same, by the name as it is spelled alone. */
export const namesSecret = (file: string) => SECRET_FILE.test(file) || SECRET_DIRECTORY.test(file) || /^\/proc\/self\/environ$/.test(file);
const HIDDEN_SECRETS = [".env", ".env.local", ".env.production", ".netrc", ".npmrc", ".pypirc", ".git-credentials", ".ssh", ".aws", ".gnupg", ".kube", ".docker"];
const KEY_FILES = ["id_rsa", "id_dsa", "id_ecdsa", "id_ed25519"], SECRET_JSON = ["auth.json", "mcp-auth.json", "credentials.json", "application_default_credentials.json", "service-account.json", "service_account.json"];
/** A glob's parts: a bracket expression, or one character. */
const GLOB_PART = /\[[!^]?\]?(?:\[:\w+:\]|[^\]])*\]|[\s\S]/g;
/**
 * Whether the glob `part`, one component of a path, is written so as to name a secret file: it fits one, and spells some of the name. `*`,
 * `*.json` and `[a-z]*` may reach one too, but are how any files are named.
 */
function maySecret(part: string): boolean {
  // Behind the last `]` no bracket expression ends, and looking for one from each `[` is slow.
  const end = part.lastIndexOf("]") + 1, tokens: readonly string[] = [...(part.slice(0, end).match(GLOB_PART) ?? []), ...part.slice(end)], wild = (token: string) => token === "*" || token === "?" || token.length > 1;
  const lead = tokens.findIndex(wild), dot = tokens.lastIndexOf("."), tail = tokens.slice(dot + 1), spelled = tokens.filter((token) => !wild(token)).length;
  const fits = (names: readonly string[], from = tokens) => names.some((name) => globFits(from, name));
  return part === "*.env" || (tokens[0] !== "*" && (lead > 0 || tokens.some((token) => /\w/.test(token) && !wild(token))) && fits(HIDDEN_SECRETS))
    || (lead >= 0 && (lead > 1 || spelled > 3) && fits(KEY_FILES)) || (lead > 1 && dot > 0 && fits(SECRET_JSON))
    || (dot > 0 && tail.some(wild) && (tail.filter((token) => !wild(token)).length > 1 || (tail.length > 2 && tail.every((token) => token !== "*" && token !== "?") && tail.some((token) => !wild(token)))) && fits(["pem", "key", "p12", "pfx"], tail));
}
/** Whether the glob made of `tokens` fits all of `name`, in time that grows with both. */
function globFits(tokens: readonly string[], name: string): boolean {
  let ends = new Set([0]);
  for (const token of tokens) {
    const next = new Set<number>();
    if (token === "*") { const first = Math.min(...ends); for (let at = first; at <= name.length; at++) next.add(at); }
    else for (const at of ends) if (at < name.length && partFits(token, name[at])) next.add(at + 1);
    if (!next.size) return false;
    ends = next;
  }
  return ends.has(name.length);
}
function partFits(token: string, char: string): boolean {
  if (token === "?" || token === char) return true;
  if (token.length < 2) return false;
  const negated = /^\[[!^]/.test(token), body = token.slice(negated ? 2 : 1, -1);
  if (body.includes("[:")) return true;
  let found = false;
  for (let at = 0; at < body.length; at++) {
    if (body[at + 1] === "-" && at + 2 < body.length) { found ||= body[at] <= char && char <= body[at + 2]; at += 2; }
    else found ||= body[at] === char;
  }
  return found !== negated;
}
const PUBLIC_KEY = /\.pub$|(?:^|[/._-])pub(?:lic)?(?:[._-][^/]*)?\.(?:pem|key)$/i;
/** Whether reading `written` may return secrets: by its name, by where it leads, and for a pattern by the name before its `*`. Public keys and example files do not. */
export const sensitive = (written: string, cwd: Cwd) => [normalized(written), ...places(written, cwd).spelled]
  .some((path) => [path, path.replace(/[.*?]+$/, "")].some((name) => secretFile(name) && !PUBLIC_KEY.test(name)));
/** What deleting the word `arg` reaches, in each directory the command may run in. */
function targetsOf(arg: string, cwd: Cwd): Target[] {
  const word = normalized(arg);
  if (!word) return [];
  if (/[$`]/.test(word)) return [{ arg, area: "unknown", why: "expansion" }];
  const glob = computed(word);
  // A glob or brace word names what the shell finds in its literal directory: the part before the first computed component.
  const literalOf = (path: string) => { const cut = path.lastIndexOf("/", path.search(/[*?[]|\{[^}]*(?:,|\.\.)/)); return cut < 0 ? "." : cut === 0 ? "/" : path.slice(0, cut); };
  const literal = glob ? literalOf(word) : word, written = glob ? literalOf(expanded(arg)) : arg;
  return cwd.map((dir): Target => {
    if (!dir) return { arg, area: "unknown", why: "directory unknown" };
    try {
      const lexical = resolve(dir, literal), path = real(opened(dir, written));
      // A wildcard over a whole temp root reaches every program's temp files, so it is not routine cleanup.
      if (glob) return wholeTempGlob(word, literal, path) ? { arg, area: "unknown", why: "glob over a whole top directory" } : { arg, path, area: areaOf(path), why: "glob" };
      return { arg, path, area: areaOf(path), exists: existsSync(path), ...(sameFile(path, settled(lexical)) ? {} : { link: true as const }) };
    } catch (error) { return { arg, area: "unknown", why: `unresolved: ${(error as NodeJS.ErrnoException).code ?? "error"}` }; }
  });
}
export function addTarget(target: Target) {
  if (check.targets.length < MAX_TARGETS && !check.targets.some((known) => JSON.stringify(known) === JSON.stringify(target))) check.targets.push(target);
}
/** Records what a deletion command removes; riskOf's walk calls it where it sees one, so the targets come from the same reading of the command. */
export const noteDeletion = (words: readonly string[], cwd: Cwd) => { for (const word of words) for (const target of targetsOf(word, cwd)) addTarget(target); };

/** Programs that remove, move, truncate or change the mode or owner of the files they name; a mode or owner operand is never a path that exists. */
export const FILE_CHANGERS = /^(?:rm|rmdir|unlink|truncate|shred|chmod|chown|chgrp|mv)$/;
/** Tools that change a file at `path`; `write` replaces it, `edit` replaces lines of it. */
export const FILE_TOOLS: ReadonlySet<string> = new Set(["edit", "write"]);
/** Metadata whose files run code or steer later runs: VCS hooks and config, and Pi's project settings and MCP servers. */
const METADATA = new Set([".git", ".jj", ".hg", CONFIG_DIR_NAME]);
const isMetadata = (part: string) => METADATA.has(part) || (FOLDS && [...METADATA].some((name) => name.toLowerCase() === part.toLowerCase()));
// A worker's checkout, `.pi/worktrees/<host>/<name>/` (pi-durable-shared's worktree.ts): project files that only live under `.pi`.
const WORKTREE = new RegExp(String.raw`(^|/)${CONFIG_DIR_NAME.replace(/\./g, "\\.")}/worktrees/[A-Za-z0-9][^/]*/[A-Za-z0-9][^/]*/(?=[^/])`, FOLDS ? "gi" : "g");
/** Whether `path` names VCS metadata or Pi's project config, a worktree's own included. */
const namesMetadata = (path: string) => path.replace(WORKTREE, "$1").split("/").some(isMetadata);
/** The settings file of pi-guards, in Pi's agent directory and in a project's `.pi`. */
export const CONFIG_FILE = "pi-guards.json";
/** Pi's list of the folders the user trusts, in its agent directory. */
const TRUST_FILE = "trust.json";
/** What grants permission in Pi's agent directory `dir`: the user's own rules, the lock around their saves and the trusted folders. */
export const grantingFiles = (dir: string) => [join(dir, CONFIG_FILE), join(dir, `${CONFIG_FILE}.lock`), join(dir, TRUST_FILE)];
/** The files that grant permission and the project's rules file, as loadRules names them: any may be a link to a file of another name. */
export const rulesFiles = processState("pi-guards.rules-files", () => ({ user: grantingFiles(getAgentDir()), project: [] as string[] }));
const inode = (path: string) => fact(`inode\0${path}`, () => { try { const { dev, ino } = statSync(path); return `${dev}:${ino}`; } catch { return undefined; } });
const sameInode = (a: string, b: string) => { const one = inode(a); return one !== undefined && one === inode(b); };
const isOneOf = (files: readonly string[], path: string) => files.some((file) => [file, ...realRoots(file)].some((other) => sameFile(other, path)) || sameInode(file, path));
/** Whether `path` is a file the guards read their rules from, wherever the workspace is: by its name, or as the file one in use leads to. */
export const isRulesFile = (path: string) => (sameFile(basename(path), CONFIG_FILE)
  && (sameFile(basename(dirname(path)), CONFIG_DIR_NAME) || [getAgentDir(), ...realRoots(getAgentDir())].some((dir) => sameFile(dirname(path), dir))))
  || isOneOf([...rulesFiles.user, ...rulesFiles.project], path);
/** Whether the folder `path` holds one of `files`, which a change to all of it replaces. */
const holds = (files: readonly string[], path: string) => files.some((file) => existsSync(file) && [file, ...realRoots(file)].some((other) => withinFolded(path, other)));
/** `path` and every folder above it. */
const upward = (path: string): string[] => dirname(path) === path ? [path] : [path, ...upward(dirname(path))];
/** Whether the pattern `path` may name `file`, told by what stands before its first wildcard and after its last. A leading wildcard names no hidden file. */
function mayName(path: string, file: string): boolean {
  const [name, head, tail] = [file, path.slice(0, path.search(/[*?[{]/)), /[^*?[\]{}]*$/.exec(path)![0]].map((text) => FOLDS ? text.toLowerCase() : text);
  return name.startsWith(head) && name.endsWith(tail) && name.length >= head.length + tail.length
    && !(head.endsWith("/") && name[head.length] === "." && path[head.length] !== "{")
    && (/\*\*|\{/.test(path) || path.split("/").length === name.split("/").length);
}
/**
 * Whether a change to `path`, with all it holds, may change a file that grants permission. What a variable names counts in the
 * agent directory alone, and a folder above home does not: a change to all of that has its own reasons.
 */
const changesGrants = (path: string) => isOneOf(rulesFiles.user, path)
  || (holds(rulesFiles.user, path) && !homeRoots().some((home) => !withinFolded(home, path) && withinFolded(path, home)))
  || (computed(path) && rulesFiles.user.flatMap((file) => [file, ...realRoots(file)]).some((file) => /[$`]/.test(path)
    ? withinFolded(dirname(file), dirname(path.slice(0, path.search(/[$`]/)) + "x")) && !/[*?[{]/.test(dirname(path))
    : upward(file).some((name) => mayName(path, name))));
/** Whether a change to `written` may change a file that grants permission; with `names`, only what fits one of them is changed there. */
export const grants = (written: string, cwd: Cwd, names: readonly string[] = []) => places(written, cwd).spelled.some(changesGrants)
  && (!names.length || names.some((name) => rulesFiles.user.some((file) => changesGrants(join(dirname(file), name)))));
/** Whether `target` may be a rules file in a directory that is not known: by its name, alone or in Pi's config folder. */
const mayNameRules = (target: string, cwd: Cwd) => cwd.includes("") && (sameFile(target, CONFIG_FILE) || isRulesFile(target));
/** Whether a change to all of `written` may change a rules file. */
export const changesRules = (written: string, cwd: Cwd) => places(written, cwd).spelled.some((path) => isRulesFile(path) || holds([...rulesFiles.user, ...rulesFiles.project], path)) || mayNameRules(normalized(written), cwd);
const STARTUP_ITEM = new RegExp("^(?:LaunchAgents|LaunchDaemons|StartupItems)$", FOLDS ? "i" : "");
export const withinFolded = (parent: string, child: string) => FOLDS ? within(parent.toLowerCase(), child.toLowerCase()) : within(parent, child);
// /var/folders holds each user's temp and cache directories, not system files.
const SYSTEM_DIR = new RegExp(String.raw`^\/(?:etc|bin|sbin|usr|opt|var(?!\/folders\/)|boot|lib\w*|System|Library|Applications|private\/(?:etc|var(?!\/folders\/)))(?:\/|$)`, FOLDS ? "i" : "");

/** Errors that say a path (or a directory above it) does not exist, as opposed to one that cannot be read. */
const MISSING = new Set(["ENOENT", "ENOTDIR"]);
/**
 * The real path of a target, following symlinks of the part that exists, a dangling one included (a write through it
 * creates its target); the rest is appended as written. Any other failure (a loop, no permission) throws: such a path
 * is never taken for the plain path it is spelled as.
 * A `..` in a link leaves the directory the link before it leads to, as the system reads it. realpathSync without
 * `.native`, and resolve() on a link's text, would drop it with the name before it.
 */
export function real(target: string): string {
  const found = fact(`real\0${target}`, () => { try { return followed(target, 0); } catch (error) { return { error }; } });
  if (typeof found === "string") return found;
  throw found.error;
}
function followed(target: string, links: number): string {
  try { return realpathSync.native(target); } catch (error) {
    if (!MISSING.has((error as NodeJS.ErrnoException).code ?? "")) throw error;
    let link: string | undefined;
    try { link = readlinkSync(target); } catch (inner) { if (!MISSING.has((inner as NodeJS.ErrnoException).code ?? "") && (inner as NodeJS.ErrnoException).code !== "EINVAL") throw inner; }
    if (link !== undefined) {
      if (links >= 40) throw Object.assign(new Error("too many symbolic links"), { code: "ELOOP" });
      return followed((link.startsWith("/") ? link : `${dirname(target)}/${link}`).replace(/(?<=.)\/+$/, ""), links + 1);
    }
    const parent = dirname(target);
    return parent === target ? target : join(links ? followed(parent, links) : real(parent), basename(target));
  }
}

const within = (parent: string, child: string) => child === parent || child.startsWith(parent.endsWith(sep) ? parent : parent + sep);
const inRepo = (file: string) => { for (let dir = dirname(file); ; dir = dirname(dir)) { if ([".git", ".jj", ".hg"].some((name) => existsSync(join(dir, name)))) return true; if (dirname(dir) === dir) return false; } };

/**
 * Why a file tool's call on `path` needs a person's approval, or undefined when it does not. A `read` or `grep` asks for a
 * file that may hold secrets. For a change: inside the workspace,
 * a temp directory, a VCS repository or as a new file (it only adds content) a change can be undone or is the task's
 * own; VCS metadata, Pi's project config, home config, and system or startup files always ask, wherever they are.
 * Symlinks are followed, so a link inside the workspace to a file outside it counts as outside.
 * A `write` opens the path as written. An `edit`, and `generate_image` reading an input, take the first spelling that
 * exists when they run, which an earlier call or a long wait for approval can change: every spelling is judged.
 */
export function fileRisk(tool: string, path: string, directory?: string): string | undefined {
  const found = fileReasons(tool, path, directory);
  return found.includes(GRANTS) ? GRANTS : strongest(found);
}
/** Every reason fileRisk finds, over all spellings of the path. */
export function fileReasons(tool: string, path: string, directory?: string): string[] {
  if (tool === "read" || tool === "grep") {
    const base = resolve(directory ?? process.cwd());
    let paths = [path];
    // A malformed file URL opens nothing, or is taken as a plain path.
    try { paths = readPaths(path, base); } catch { /* judged as spelled */ }
    return paths.some((path) => sensitive(path, [base])) ? [SENSITIVE_READ] : [];
  }
  if (!FILE_TOOLS.has(tool) && tool !== "generate_image") return [];
  // Pi places a relative path in the directory as given, before any symlink in it is followed.
  const base = resolve(directory ?? process.cwd());
  let paths: string[];
  try { paths = tool === "write" ? [writtenPath(path, base)] : readPaths(path, base); } catch { return [TOO_COMPLEX]; }
  return paths.flatMap((path) => placeRisk(tool, path, base) ?? []);
}
/** fileRisk for one absolute path the tool may open. */
function placeRisk(tool: string, path: string, directory: string): string | undefined {
  let cwd: string;
  let file: string;
  let home: string | undefined;
  try {
    cwd = real(directory);
    file = real(path);
    home = process.env.HOME ? real(process.env.HOME) : undefined;
  } catch { return TOO_COMPLEX; }
  if (isOneOf(rulesFiles.user, file)) return GRANTS;
  // The always-ask system and startup files first: `/etc/.git/config` is a system file before it is metadata.
  if (home && withinFolded(join(home, "Library"), file) && STARTUP_ITEM.test(file.slice(home.length + 1).split(sep)[1] ?? "")) return SYSTEM_FILE;
  // Before the workspace: Pi running in /etc makes no system file the task's own.
  if (DEVICE.test(file)) return DISK_SYSTEM;
  if (SYSTEM_DIR.test(file)) return SYSTEM_FILE;
  if (namesMetadata(file) || isRulesFile(file)) return METADATA_REASON;
  if (home && withinFolded(home, file) && /^\.(?!cache$)/.test(file.slice(home.length + 1).split(sep)[0] ?? "") && !ownWorkspace(file, cwd)) return HOME_CONFIG;
  const temp = [real("/tmp"), ...(process.env.TMPDIR ? [real(process.env.TMPDIR)] : [])];
  if (temp.some((dir) => dir !== sep && within(dir, file)) || within(cwd, file)) return undefined;
  if (tool !== "generate_image" && inRepo(file)) return undefined;
  if (file.split(sep).some((part) => /^\.[^.]/.test(part))) return EDIT_HIDDEN;
  if (tool === "write" && !existsSync(file)) return undefined;
  return tool === "generate_image" ? IMAGE_OUTSIDE : EDIT_OUTSIDE;
}
