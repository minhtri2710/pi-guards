/**
 * What a shell command may destroy, change or give away: the one list the guard stops for. It guards against accidents;
 * a command written to get past it can. Every simple command is checked once, and every script in it once more.
 */
import { basename } from "node:path";
import {
  ASSIGNMENT, ELSEWHERE, INTERPRETER, SHELL,
  isRunner, operandsAt, type Program, programOf, SUBCOMMAND_OF, valuedBy, valueFor,
} from "./program.ts";
import { CONFIG_FILE, Files, folded, MAX_PATH, nameOf, namesSecret, PROTECTED } from "./paths.ts";
import {
  DATA,
  DELETE,
  DISK,
  DOWNLOAD,
  GIT_LOSS,
  GRANTS,
  HIDDEN,
  HOME_CONFIG,
  METADATA,
  OVERWRITE,
  PRIVILEGE,
  PUBLISH,
  PUSH,
  SECRET_READ,
  SECRET_SEND,
  SYSTEM_FILE,
  UNREAD,
} from "./reasons.ts";
import { computed, type Command, END, type Range, readShell, type Scope, spelled, SUB, unmarked, VAR, withNames } from "./shell.ts";

/** One path a command deletes, as the guard resolves it, for the models that judge the command. */
export type Target = {
  arg: string;
  path?: string;
  area: "workspace" | "temp" | "home" | "outside" | "unknown";
  exists?: boolean;
  why?: string;
};
/** A file a command names: "real" with its links followed, "named" as spelled out. "reasons" are why this use of it asks, and "redirect" is set where the shell or tee opens it. */
export type FileUse = {
  use: "read" | "write";
  path: string;
  dir: string | undefined;
  real: string | undefined;
  named: string | undefined;
  reasons: string[];
  redirect: boolean;
  /** Whether it is taken away, not filled with something else. */
  gone: boolean;
};
/** One command the reading reached, in nested scripts too. */
export type Run = Pick<Call, "name" | "words" | "program" | "args" | "dir" | "reasons" | "own" | "files" | "from">;
/** "unread" is set when some of the text was not read: it has no clear end, or scripts lie too deep in it or run too often. */
export type Danger = { reasons: string[]; runs: Run[]; targets: Target[]; unread: boolean };

/** Scripts in scripts that are followed. Nobody writes more, and each level reads its text again. */
const MAX_LEVELS = 8;
const MAX_TARGETS = 20;
/** Longest value kept of a variable. */
const MAX_VALUE = 1_000;
/**
 * How many characters one check may read: so many, and so many times the length of the command. A short script that runs
 * itself from several folders is read once for each way through them, which has no end of its own. A command counts as
 * more than its characters, as does a script, so that many short ones cost no more than a few long ones.
 */
const MAY_READ = 100_000,
  MAY_READ_TIMES = 4,
  COMMAND_COST = 4,
  SCRIPT_COST = 20;
const LOCAL = /^(?:[a-z]+:\/\/)?(?:[^\s\/@]+@)?(?:localhost|127\.\d+\.\d+\.\d+|\[?::1\]?|0\.0\.0\.0)(?::\d*)?(?:[\/?#]|$)/i;
const URL = /^(?:https?|ftp):\/\//i;
/** A file on another machine, as scp and rsync name it. */
const REMOTE_FILE = /^(?:[^\s\/@:]+@)?[^\s\/@:]+:|^(?:rsync|scp):\/\//;

/** One simple command as its checks see it. */
class Call {
  /** Why it asks, and which of that is not for a file it names. */
  readonly reasons: Set<string>;
  readonly own: Set<string>;
  readonly files: FileUse[];
  /** All its words, and where in them its program stands. */
  words: readonly string[] = [];
  program!: Program;
  /** The command whose text holds this one; null where a pipe brings it, so that no single command does. */
  from: Call | null | undefined;
  readonly name: string;
  readonly args: readonly string[];
  readonly dir: string | undefined;
  readonly xargs: boolean;
  #operands: string[] | undefined;
  /** With "whole", it is a part of that command, seen as a command of its own. */
  constructor(name: string, args: readonly string[], dir: string | undefined, xargs: boolean, whole?: Call) {
    this.reasons = whole?.reasons ?? new Set();
    this.own = whole?.own ?? new Set();
    this.files = whole?.files ?? [];
    this.name = name;
    this.args = args;
    this.dir = dir;
    this.xargs = xargs;
  }
  stop(reason: string | undefined, file?: FileUse) {
    if (!reason) return;
    this.reasons.add(reason);
    if (file) file.reasons.push(reason);
    else this.own.add(reason);
  }
  /** The words that are neither options nor their values. */
  get operands(): readonly string[] {
    return (this.#operands ??= this.#standing().map((at) => this.args[at]));
  }
  #standing(most?: number) {
    return operandsAt(this.name, this.args, most);
  }
  /** The same with each name that braces stand for. */
  get paths(): readonly string[] {
    // So many are enough to be told apart.
    let left = 1_000;
    return this.operands.flatMap((word) => {
      const found = left > 0 ? alternatives(word, Math.min(left, 100)) : [word];
      left -= found.length > 1 ? found.length : 0;
      return found;
    });
  }
  /** All words behind the first of them, options too: what ssh runs, or "git submodule foreach". */
  get behindFirst(): readonly string[] {
    const [at] = this.#standing(1);
    return at === undefined ? [] : this.args.slice(at + 1);
  }
  /** The first of them on one line, to match subcommands against. */
  get verbs(): string {
    return this.operands
      .slice(0, 6)
      .map((word) => word.slice(0, 100).replace(/\s/g, "_"))
      .join(" ");
  }
  /** Whether an option is given: one of the letters, alone or with others, or a long option, which most programs let you shorten. */
  has(letters: string, ...longs: string[]): boolean {
    const valued = valuedBy(this.name);
    return this.args.some((arg) => {
      if (arg.endsWith("=false")) return false;
      if (arg.startsWith("--")) {
        const name = arg.split("=", 1)[0];
        return name.length > 3 && longs.some((long) => long.startsWith(name));
      }
      if (!arg.startsWith("-") || !letters) return false;
      for (const letter of arg.slice(1, 20)) {
        if (letters.includes(letter)) return true;
        // What follows a letter that takes a value is that value.
        if (!/[a-zA-Z\d]/.test(letter) || valued?.has("-" + letter)) return false;
      }
      return false;
    });
  }
  /** Whether it only tells what it would do, or how it is used. What follows "--" is for another program; npm gives a script nothing else. */
  get isTrial(): boolean {
    const dashes = this.args.indexOf("--"),
      passes = this.name === "npm" && /^run(?:-script)?$/.test(this.operands[0] ?? "");
    const own = passes
      ? this.args.slice(dashes < 0 ? this.args.length : dashes)
      : /^(?:npm|pnpm|yarn|bun)$/.test(this.name) || dashes < 0
        ? this.args
        : this.args.slice(0, dashes);
    return own.some((arg) => /^--?(?:help|dry-?run)(?:=(?!none$|false$).*)?$/.test(arg));
  }
  /** The values given to these options. */
  values(...options: string[]): string[] {
    const valued = valuedBy(this.name);
    return this.args.flatMap((_, at) => valueFor(options, this.args, at, valued) ?? []);
  }
}

/** The words that a{b,c} stands for; the word itself when they are more than "most". */
function alternatives(word: string, most: number): string[] {
  const found: string[] = [];
  for (const open = [word]; open.length; ) {
    const next = open.pop()!,
      group = /\{([^{},]*(?:,[^{},]*)+)\}/.exec(next);
    if (!group) found.push(next);
    else for (const item of group[1].split(",").reverse()) open.push(next.slice(0, group.index) + item + next.slice(group.index + group[0].length));
    if (found.length + open.length > most) return [word];
  }
  return found;
}

type Check = (call: Call, walk: Walk) => void;
/** Programs and what is checked of them. "harmful" are those that can do harm by themselves: text that cannot be read asks when it names one. */
type Row = { programs: readonly string[]; harmful: boolean; checks: readonly Check[] };
const on = (programs: string, ...checks: Check[]): Row => ({ programs: programs.split(" "), harmful: true, checks });
/** For programs that are harmless but for the files or hosts they are given. */
const also = (programs: string, ...checks: Check[]): Row => ({ programs: programs.split(" "), harmful: false, checks });
const asks =
  (reason: string, when: (call: Call) => boolean = () => true): Check =>
  (call) => {
    if (when(call) && !(reason === PUBLISH && call.isTrial)) call.stop(reason);
  };
/** Names people give to a script or target that ships something, not to one whose last part says that it looks at it. */
const SHIPS = String.raw`(?:\S+:)?(?:deploy|release|publish)(?!(?:[.:_-][\w.:-]*)?(?:[.:_-](?:build|checks?|notes?|status|logs?|plan|verify|validate|lint|dry(?:[_-]run)?)|[._-]tests?)(?:\.\w+)?(?: |$))(?:[.:_-][\w.:-]*)?`;
const SHIPPER = new RegExp(`^${SHIPS}$`);
/** No script has a longer name. */
const ships = (name: string) => name.length <= 255 && SHIPPER.test(name);
const verb = (reason: string, pattern: string): Check => {
  const verbs = new RegExp("^(?:" + pattern + ")(?: |$)");
  return asks(reason, (call) => verbs.test(call.verbs));
};
/** Everything but the subcommands that only show something. */
const verbsBut = (reason: string, pattern: string): Check => {
  const verbs = new RegExp("^(?:" + pattern + ")(?: |$)");
  return asks(reason, (call) => call.verbs !== "" && !verbs.test(call.verbs));
};

/** The folders "find" looks in, and what of them: with a test that names something a part, else all. "worst" is the first of which that much may not go. */
function searched(call: Call, walk: Walk) {
  const { args } = call,
    first = args.findIndex((arg) => /^[-!(]/.test(arg) && !/^-[HLP]$/.test(arg));
  const given = first < 0 ? args : args.slice(0, first),
    starts = given.filter((arg) => !arg.startsWith("-")),
    tests = first < 0 ? [] : args.slice(first);
  if (!starts.length) starts.push(".");
  const narrows = (arg: string, at: number) =>
    /^-(?:i?name|i?path|i?regex|[acm]?newer\w*|[acm](?:time|min)|size|empty|user|perm)$/.test(arg) &&
    !/^(?:!|-not)$/.test(tests[at - 1] ?? "") &&
    (arg === "-empty" || /\w/.test(tests[at + 1] ?? ""));
  const filtered = tests.some(narrows);
  return { tests, starts, filtered, worst: starts.find((start) => !walk.disposable(start, call.dir, filtered)) };
}
/** Whether the word does not show the names of the files it copies: some of them may exist where they go. */
const hidesNames = (path: string) => computed(path) || /[*?[]/.test(path) || /^~[^/]/.test(path) || /(?:^|\/)\.{0,2}$/.test(path);
const destinations: Check = (call, walk) => {
  if (call.name === "rsync" && (call.isTrial || call.has("n"))) return;
  const folder = call.values("-t", "--target-directory")[0],
    operands = call.paths;
  if (folder === undefined && operands.length < 2) return;
  const moves = call.name === "mv" || call.has("", "--remove-source-files");
  const to = folder ?? operands.at(-1)!,
    from = folder === undefined ? operands.slice(0, -1) : operands;
  for (const path of from)
    if (moves && !(call.name === "rsync" && REMOTE_FILE.test(path))) walk.deletes(call, path, false, true);
    else walk.uses(call, "read", path);
  if (REMOTE_FILE.test(to)) return;
  if (call.name === "ln" ? call.has("nhT", "--no-dereference", "--no-target-directory") : call.name === "mv" && call.has("T"))
    walk.replaces(call, to);
  const exists = walk.isFolder(to, call.dir);
  if (!exists) walk.writes(call, to);
  const place = walk.placeOf(to, call.dir),
    parents = call.has("", "--parents"),
    merges = call.name !== "rsync" && call.has("T", "--no-target-directory");
  for (const path of from) {
    walk.copies(call, path, to);
    if (!exists) continue;
    if (patternOf(basename(path)).all && place === "grants") call.stop(GRANTS);
    walk.writes(call, walk.filled(to + "/" + basename(path)) ?? SUB);
    if (!(parents || merges || hidesNames(path))) continue;
    // A pattern names some files, and none that is hidden; a whole folder may hold any.
    const some = /[*?[]/.test(path);
    if (place === "outside" || (place === "home" && some)) call.stop(OVERWRITE);
    else if (!some) walk.unpacks(call, to);
  }
};
/** Git settings that make git run a program or send what is pushed elsewhere. */
const STEERS_GIT =
  /^(?:core\.(?:hookspath|sshcommand|fsmonitor|pager|editor|askpass|gitproxy)|include(?:if\..+)?\.path|credential(?:\..+)?\.helper|(?:filter|diff|merge|difftool|mergetool)\..+|pager\..+|sequence\.editor|gpg\..*program|url\..+|remote\..+\.(?:push)?url)$/i;
const SQL =
  /\b(?:drop\s+(?:table|database|schema)|truncate\s|delete\s+from|flushall|flushdb)\b|\.(?:drop|dropDatabase|deleteMany)\(/i;
const showsFiles =
  (skips: (call: Call) => number): Check =>
  (call, walk) => {
    for (const path of call.operands.slice(skips(call))) walk.reads(call, path);
  };
/** Whether a network program goes no further than this machine: curl and wget take any number of addresses, the others one. */
function isLocal(call: Call): boolean {
  const named = call.operands.filter((word) => !/^[A-Z]+$/.test(word)),
    hosts = /^(?:curl|wget)$/.test(call.name) ? [...named, ...call.values("--url")] : named.slice(0, 1);
  return hosts.length > 0 && hosts.every((host) => LOCAL.test(host));
}
const sends: Check = (call, walk) => {
  if (isLocal(call)) return;
  const uploads = [
    ...call.values("-T", "--upload-file", "--post-file", "--body-file"),
    ...call.args.flatMap((arg) => /(?:^|[=\w-])@(.+)$/s.exec(arg)?.[1] ?? []),
  ];
  const copies =
    /^(?:scp|rsync)$/.test(call.name) && REMOTE_FILE.test(call.operands.at(-1) ?? "") ? call.operands.slice(0, -1) : [];
  for (const path of [...uploads, ...copies]) walk.uses(call, "read", path);
  if (walk.readsSecret || [...uploads, ...copies].some((path) => walk.isSecret(path, call.dir))) call.stop(SECRET_SEND);
};
/** Whether a container is given the host. */
const mounts: Check = (call, walk) => {
  if (
    call.args.some((arg) => /^--privileged(?:=true)?$/.test(arg)) ||
    call.values("--pid").includes("host") ||
    call.values("--cap-add").some((given) => /^(?:cap_)?(?:sys_admin|all)$/i.test(given))
  )
    call.stop(PRIVILEGE);
  for (const mount of call.values("-v", "--volume", "--mount")) {
    const source = /(?:^|,)(?:source|src)=([^,]*)/.exec(mount)?.[1] ?? mount.split(":", 1)[0];
    if (!/^[\/.\u0001]/.test(source)) continue;
    const place = walk.placeOf(source, call.dir),
      readOnly = /:ro$|[:,](?:ro|readonly)(?:,|$)/.test(mount);
    if (
      /docker\.sock$/.test(source) ||
      (place === "home config" && namesSecret(source)) ||
      (!readOnly && /^(?:above|home|system|home config|grants)$/.test(place))
    )
      call.stop(PRIVILEGE);
  }
};

/** The danger list. */
const LIST: readonly Row[] = [
  // Deletion.
  on("rm rmdir unlink shred rimraf", (call, walk) => {
    const whole = call.name === "rimraf" || (call.name === "rm" && call.has("rR", "--recursive"));
    if (call.xargs && (walk.feeds(whole) || walk.isAway(call.dir))) call.stop(DELETE);
    for (const path of call.paths) walk.deletes(call, path, whole, whole || call.name === "rmdir");
  }),
  on("find", (call, walk) => {
    const { tests, starts, worst, filtered } = searched(call, walk),
      path = worst === undefined ? starts[0] + "/found" : worst + "/*";
    // No file has a longer name.
    const found = path.length > MAX_PATH ? SUB : path;
    if (tests.includes("-delete") && worst !== undefined) walk.deletes(call, found, true, !filtered);
    for (let at = 0; at < tests.length; at++) {
      if (!/^-(?:exec|ok)(?:dir)?$/.test(tests[at])) continue;
      const from = ++at;
      while (at < tests.length && tests[at] !== ";" && tests[at] !== "+") at++;
      walk.nested(
        tests.slice(from, at).map((word) => word.replaceAll("{}", () => walk.filled(found) ?? SUB)),
        call,
        filtered,
      );
    }
  }),
  on("rsync", (call, walk) => {
    const to = call.operands.at(-1) ?? "",
      removes = !(call.isTrial || call.has("n")) && call.args.some((arg) => /^--(?:del$|delete)/.test(arg));
    if (removes && REMOTE_FILE.test(to)) call.stop(DELETE);
    else if (removes) walk.deletes(call, to, true);
  }),
  // Changes to files.
  on("cp mv ln install", destinations),
  on("rsync", destinations),
  on("chmod chown chgrp", (call, walk) => {
    const whole = call.has("R", "--recursive"),
      named = call.args.some((arg) => arg.startsWith("--reference") || /^-[rwxXst]+$/.test(arg));
    for (const path of named ? call.paths : call.paths.slice(1)) walk.changes(call, path, whole);
  }),
  on("tee", (call, walk) => {
    const over = !call.has("a", "--append");
    for (const path of call.paths) walk.writes(call, path, over, true);
  }),
  on("truncate", (call, walk) => {
    for (const path of call.paths) walk.writes(call, path);
  }),
  on("dd", (call, walk) => {
    for (const arg of call.args) if (arg.startsWith("of=")) walk.writes(call, arg.slice(3));
  }),
  also("sed gsed perl ruby", (call, walk) => {
    if (!call.has("i", "--in-place")) return;
    // Without -e or -f the first operand is the script.
    for (const path of call.operands.slice(call.has("eEf", "--expression", "--file") ? 0 : 1)) walk.writes(call, path);
  }),
  also("tar bsdtar gtar", (call, walk) => {
    for (const folder of call.values("-C", "--directory")) walk.unpacks(call, folder);
    if (call.has("cru", "--create", "--append", "--update") || /^[a-z]*[cru]/.test(call.args[0] ?? ""))
      for (const path of [
        ...call.values("-f", "--file"),
        ...call.args.flatMap((arg, at) => (/^-?[a-zA-Z]+f$/.test(arg) ? [call.args[at + 1] ?? ""] : [])),
      ])
        walk.writes(call, path);
  }),
  also("tar bsdtar gtar unzip", (_, walk) => walk.opens()),
  also("unzip", (call, walk) => {
    for (const folder of call.values("-d")) walk.unpacks(call, folder);
  }),
  // The system.
  on("sudo sudoedit doas su pkexec run0", asks(PRIVILEGE)),
  on("shutdown reboot halt poweroff csrutil nvram spctl tccutil kextload kextunload", asks(DISK)),
  on(
    "fdisk crontab",
    asks(DISK, (call) => !call.has("l", "--list")),
  ),
  on("diskutil", verbsBut(DISK, "list|info|activity")),
  on("launchctl", verbsBut(DISK, "list|print|print-disabled|blame|help|version")),
  on("systemctl", verbsBut(DISK, "status|list-\\S+|is-\\S+|show|cat|get-default")),
  on("defaults", verb(DISK, "write|delete|import|rename")),
  on("brew", verb(DISK, "services (?:start|stop|restart|run|kill)")),
  on(
    "dscl",
    asks(DISK, (call) => !call.has("", "-read", "-list") && !/ -?(?:read|list|search)/.test(" " + call.args.join(" "))),
  ),
  on(
    "pmset",
    asks(DISK, (call) => !call.has("g")),
  ),
  on(
    "networksetup systemsetup",
    asks(DISK, (call) => call.args.some((arg) => /^-(?:set|add|remove|create|delete|switch)/.test(arg))),
  ),
  on(
    "sysctl",
    asks(DISK, (call) => call.has("w", "--write")),
  ),
  // Git.
  on("git", (call, walk) => {
    const [sub = ""] = call.operands,
      rest = call.behindFirst,
      git = new Call("git " + sub, rest, call.dir, false),
      [first = ""] = git.operands,
      forced = git.has("f", "--force");
    const loses = (when: boolean) => {
      if (when) call.stop(GIT_LOSS);
    };
    if (computed(sub)) call.stop(HIDDEN);
    if (/^(?:checkout|restore|rm|clean)$/.test(sub)) {
      const dir = gitFolder(call, walk.files),
        dash = rest.indexOf("--");
      // Neither touches the file itself.
      const staged =
        sub === "rm" ? git.has("", "--cached") : sub === "restore" && git.has("S", "--staged") && !git.has("W", "--worktree");
      if (rest.some((arg) => arg.startsWith("--pathspec-from-file"))) walk.restores(call, ".", dir, staged);
      for (const path of git.operands)
        if (sub !== "checkout" || dash >= 0 || walk.isPath(path, dir)) walk.restores(call, path, dir, staged);
    }
    switch (sub) {
      case "push":
        if (
          git.has("fd", "--force", "--force-with-lease", "--delete", "--mirror", "--prune") ||
          git.operands.some((arg) => /^[+:]./.test(arg))
        )
          call.stop(PUSH);
        break;
      case "reset":
        loses(git.has("", "--hard", "--merge", "--keep"));
        break;
      case "clean":
        loses(forced && !git.has("n", "--dry-run"));
        break;
      case "reflog":
        loses(/^(?:expire|delete)$/.test(first));
        break;
      case "stash":
        loses(/^(?:drop|clear)$/.test(first));
        break;
      case "gc":
        loses(rest.some((arg) => /^--prune=(?:now|all)$/.test(arg)));
        break;
      case "prune":
        loses(!git.has("n", "--dry-run"));
        break;
      case "filter-branch":
      case "filter-repo":
      case "update-ref":
        call.stop(GIT_LOSS);
        break;
      case "worktree":
        loses(first === "remove" && forced);
        break;
      case "rm":
        loses(forced && !git.has("", "--cached"));
        break;
      case "switch":
        loses(forced || git.has("", "--discard-changes"));
        break;
      case "restore":
        loses(!git.has("S", "--staged") || git.has("W", "--worktree"));
        break;
      case "checkout": {
        // Nothing behind a last "--": what stands before it is a branch.
        const dash = rest.indexOf("--"),
          branches = git.has("bBt", "--orphan", "--track");
        // A file named alone: git takes it for one unless a branch has its name. xargs puts files behind all of it.
        loses(
          forced ||
            (call.xargs && !branches) ||
            (dash >= 0 && dash < rest.length - 1) ||
            (dash < 0 &&
              !branches &&
              (git.operands.length > 1 || (first !== "" && walk.isPath(first, gitFolder(call, walk.files))))),
        );
        break;
      }
      case "mv":
        destinations(new Call("mv", rest, call.dir, false, call), walk);
        break;
      case "config": {
        const [key = "", value] = /^(?:set|unset)$/.test(first) ? git.operands.slice(1) : git.operands,
          removes = first === "unset" || git.has("", "--unset", "--unset-all");
        if (
          (removes || value !== undefined) &&
          first !== "get" &&
          !git.has("", "--get", "--get-all", "--get-regexp") &&
          (computed(key) || STEERS_GIT.test(key) || (/^alias\./i.test(key) && value?.startsWith("!")))
        )
          call.stop(METADATA);
        break;
      }
      case "bisect":
        if (first === "run") walk.nested(rest.slice(rest.indexOf("run") + 1), call);
        break;
      case "submodule":
        if (first === "foreach") walk.script(git.behindFirst.join(" "), call);
        break;
      case "rebase":
        for (const text of git.values("-x", "--exec")) walk.script(text, call);
        break;
      case "show":
      case "cat-file":
      case "blame":
      case "diff":
      case "log":
      case "grep":
        if ((sub !== "log" || git.has("p", "--patch")) && git.operands.slice(sub === "grep" ? 1 : 0).some(namesSecret))
          walk.showsSecret(call);
    }
  }),
  // Publishing and remote changes.
  on(
    "npm pnpm yarn bun",
    verb(
      PUBLISH,
      `(?:workspace \\S+ |workspaces foreach )?(?:npm |run |run-script )?(?:unpublish|${SHIPS})`,
    ),
  ),
  on(
    "node",
    asks(PUBLISH, (call) => call.values("--run").some(ships)),
  ),
  on(
    "make just task rake cap fastlane",
    asks(
      PUBLISH,
      (call) => !call.has("n", "--dry", "--just-print", "--recon") && call.operands.some(ships),
    ),
  ),
  on("cargo gem twine uv poetry pdm hatch flit", verb(PUBLISH, "(?:\\+\\S+ )?(?:publish|yank|push|upload|owner)")),
  on(
    "docker podman",
    asks(
      PUBLISH,
      (call) =>
        (/^(?:(?:image|manifest|compose) )?push(?: |$)/.test(call.verbs) && !call.operands.some((image) => LOCAL.test(image))) ||
        (/^(?:buildx |compose )?(?:build|bake)(?: |$)/.test(call.verbs) && call.has("", "--push")),
    ),
    verb(DATA, "(?:system|volume|image|container|network|builder|buildx) prune|volume rm"),
    asks(DATA, (call) => /^compose down(?: |$)/.test(call.verbs) && call.has("v", "--volumes")),
  ),
  on("changeset lerna np cdk cdktf serverless sls sst", verb(PUBLISH, "publish|deploy|destroy|remove")),
  on(
    "semantic-release semantic_release",
    asks(PUBLISH, (call) => !call.has("dn", "--dry-run", "--noop")),
  ),
  on("terraform tofu pulumi", verb(PUBLISH, "apply|destroy|up|import|taint|state (?:rm|mv|push)")),
  on(
    "kubectl oc",
    verb(
      PUBLISH,
      "delete|apply|create|replace|patch|edit|scale|autoscale|drain|cordon|uncordon|taint|set|run|expose|label|annotate|rollout (?:restart|undo|pause|resume)",
    ),
  ),
  on("helm", verb(PUBLISH, "install|upgrade|uninstall|delete|rollback|push")),
  on(
    "gh",
    verb(
      PUBLISH,
      "release (?:create|delete|edit|upload)|(?:secret|variable) (?:set|delete|remove)|workflow (?:run|enable|disable)|run (?:cancel|rerun|delete)|pr (?:merge|close|reopen|ready|lock)|issue (?:delete|transfer|close|lock)|repo (?:create|delete|edit|rename|archive|unarchive|fork|sync)|(?:gist|label) delete",
    ),
    asks(
      PUBLISH,
      (call) => call.operands[0] === "api" && call.values("-X", "--method").some((method) => /^delete$/i.test(method)),
    ),
  ),
  on(
    "aws",
    verb(
      PUBLISH,
      "\\S+ (?:rm|rb|mv|publish|invoke|deploy|(?:delete|terminate|put|update|create|modify|stop|start|reboot|run|send|purge|restore|(?:de)?register|(?:dis)?associate|attach|detach|authorize|revoke|add|remove|set|enable|disable|replace|reset|cancel|execute|import|release)-\\S+)|s3 (?:cp|sync) \\S+ s3:\\S*|lambda invoke",
    ),
  ),
  on("gcloud", verb(PUBLISH, "(?:\\S+ ){0,3}(?:delete|deploy|create|update|rm|mv|(?:add|remove|set)-\\S+)")),
  on(
    "vercel netlify fly flyctl firebase wrangler",
    verb(PUBLISH, "(?:\\S+ ){0,2}(?:deploy|publish|delete|destroy|remove|rm|promote|rollback)"),
  ),
  on(
    "vercel",
    asks(PUBLISH, (call) => call.has("", "--prod") || !call.args.length),
  ),
  also(
    "curl",
    asks(PUBLISH, (call) => call.values("-X", "--request").some((method) => /^delete$/i.test(method)) && !isLocal(call)),
  ),
  on(
    "scp rsync",
    asks(PUBLISH, (call) => {
      const to = call.operands.at(-1) ?? "";
      return REMOTE_FILE.test(to) && !LOCAL.test(to) && !(call.name === "rsync" && call.has("n"));
    }),
  ),
  // Data.
  on("dropdb dropuser", asks(DATA)),
  on("psql mysql mariadb sqlite3 redis-cli mongosh mongo", (call, walk) => {
    if ([...call.args, ...walk.stdin()].some((text) => SQL.test(text))) call.stop(DATA);
  }),
  on("rails rake", verb(DATA, "db:(?:drop|reset|purge)(?::\\S+)?")),
  on(
    "prisma",
    verb(DATA, "migrate reset"),
    asks(DATA, (call) => call.has("", "--force-reset")),
  ),
  // Secrets, shown to the model's provider or sent to another machine.
  also(
    "cat tac nl less more bat head tail strings xxd od hexdump base64 cut sort uniq paste diff",
    showsFiles(() => 0),
  ),
  // Their first operand is a pattern or program, unless an option gave it.
  also("grep egrep fgrep zgrep rg", (call, walk) => {
    if (!call.has("qlLc", "--quiet", "--count", "--files-with-matches"))
      showsFiles((call) => (call.has("ef", "--regexp", "--file") ? 0 : 1))(call, walk);
    if (call.values("-g", "--glob", "--include").some((glob) => !glob.startsWith("!") && namesSecret(glob)))
      walk.showsSecret(call);
  }),
  also(
    "awk gawk jq yq",
    showsFiles((call) => (call.has("f", "--file", "--from-file") ? 0 : 1)),
  ),
  also("sed gsed", (call, walk) => {
    if (!call.has("i", "--in-place")) showsFiles((call) => (call.has("ef", "--expression", "--file") ? 0 : 1))(call, walk);
  }),
  // What these make of a secret is shown only where it is sent.
  also("tar zip gzip dd", (call, walk) => {
    if (call.args.some((arg) => namesSecret(arg.replace(/^if=/, "")))) walk.holdsSecret();
  }),
  also("printenv", (_, walk) => walk.holdsSecret()),
  also("export declare readonly", (call, walk) => {
    if (call.has("p") && !call.operands.length) walk.holdsSecret();
  }),
  also("curl wget http https xh nc ncat netcat socat ssh scp rsync", sends),
  // Downloads.
  also("curl wget http https xh aria2c", (call, walk) => {
    const files = [
      ...call.values("--output-document", "--output"),
      ...(call.name === "wget" ? call.values("-O") : call.name === "curl" ? call.values("-o") : []),
    ];
    for (const path of files) if (!URL.test(path)) walk.writes(call, path);
    if (isLocal(call)) return;
    walk.fetches();
    const named =
      call.name === "wget" || call.has("O", "--remote-name", "--remote-name-all")
        ? call.operands.map((url) => basename(url.split(/[?#]/, 1)[0]))
        : [];
    const saved = [...files, ...named],
      folder = call.values("--output-dir", "--directory-prefix", ...(call.name === "wget" ? ["-P"] : [])).at(-1);
    walk.saves(call, folder === undefined ? saved : [...saved, ...saved.map((path) => folder + "/" + path)]);
  }),
  on("docker podman", mounts),
  // Read as "docker compose".
  on([...SUBCOMMAND_OF.keys()].join(" ")),
];
const CHECKS: ReadonlyMap<string, readonly Check[]> = new Map(
  LIST.flatMap(({ programs }) => programs).map((name) => [
    name,
    LIST.flatMap(({ programs, checks }) => (programs.includes(name) ? checks : [])),
  ]),
);
const LISTED: ReadonlySet<string> = new Set(LIST.flatMap(({ programs, harmful }) => (harmful ? programs : [])));
const listed = (name: string) => LISTED.has(name) || name.startsWith("mkfs");

/** Programs that print what they are given: a shell behind them runs text that stands in the command or in a local file. */
const PRINTS = /^(?:echo|printf|cat|tee|true|:|cd|)$/;
/** Programs that pick some of the files of a folder, and those that pass the names on, with how many operands they have when they read no file. */
const PICKS = /^(?:fd|git|ls|rg|grep)$/,
  PASSES: ReadonlyMap<string, number> = new Map(
    Object.entries({ "": 0, sort: 0, uniq: 0, head: 0, tail: 0, cut: 0, sed: 1, awk: 1, tr: 2 }),
  );
/** Whether the files that the command prints the names of are "outside" the project, may be "anywhere" or all in it, or are "some" of those right in it. */
function strays(call: Call, walk: Walk): "outside" | "anywhere" | "some" | undefined {
  const { name, operands } = call,
    picks = PICKS.test(name),
    // These print lines, and names only when told to.
    names = name === "find" || (picks && (!/grep|rg/.test(name) || call.has("lL", "--files", "--files-with-matches")));
  const stray =
    name === "find"
      ? searched(call, walk).worst
      : operands.find((path) => /^(?:[\/\u0001]|\.\.)/.test(path) && !walk.disposable(path, call.dir, true));
  if (stray !== undefined)
    return names && !/^(?:project|inside|temp|temp folder|unknown)$/.test(walk.placeOf(stray, call.dir)) ? "outside" : "anywhere";
  if (name === "find") return searched(call, walk).starts.every((start) => walk.disposable(start, call.dir, false)) ? undefined : "some";
  const some = picks ? operands.length > (name === "git" ? 1 : 0) : operands.length <= (PASSES.get(name) ?? -1);
  return !some ? "anywhere" : picks ? "some" : undefined;
}
/** The item that stands for all: the first that may lead out of the project. */
const worstOf = (items: readonly string[]) => items.find((item) => computed(item) || /^[\/.*]|\.\./.test(item)) ?? items[0] ?? "";
/** What ssh starts to read commands from its input, as it does when it is told nothing. */
const REMOTE_SHELL = /^(?:(?:ba|z|da|k)?sh(?: -[abd-z]*)*)?$/;

/** ~name, ~+ and ~1 are folders the shell fills in. */
const OTHER_FOLDER = /^~[^/]/;
/** The variable that stands for the name xargs puts into a command. */
const ITEM = "{}";
const NOWHERE = { real: undefined, named: undefined };
/** The real path of one that is spelled out. */
const realOf = (files: Files, path: string, dir: string | undefined) =>
  computed(path) || OTHER_FOLDER.test(path) ? undefined : files.real(path, dir);
/** What only a path looks like, not a branch, a tag or a commit. */
const PATH_SHAPE = /^\.\.?(?:\/|$)|^:|\/$|[*?[]/;
/** The name of a file by its extension: v1.2.3, 2.x and v2.0.rc1 are versions. */
const FILE_SHAPE = /\.(?!(?:x|rc\d*)$)[a-z]\w*$/i;

/** Text still to be read: a script, where it runs and what its input is. "download" is set when what it computes comes from another machine. */
type Script = {
  text: string;
  level: number;
  dir: string | undefined;
  document: boolean;
  input: "download" | "text" | undefined;
  download: boolean;
  from: Call["from"];
  /** What stands for $0, $1 and the words behind them. */
  params?: readonly string[] | undefined;
  /** Whether xargs puts names of files outside the project there. */
  stray?: boolean;
};
/** What is known of the commands of one text, summed up to each, so that a range of them is looked up at once. */
type Facts = {
  fetched: Uint32Array;
  secret: Uint32Array;
  opaque: Uint32Array;
  /** Set for those that print names of files: any, those that may be all there are, and those outside the project. */
  names: Uint32Array;
  strays: Uint32Array;
  outside: Uint32Array;
  /** Set for those that show a file. */
  shows: Uint32Array;
  shown: ({ call: Call; paths: readonly string[] } | undefined)[];
  printed: (string | undefined)[];
  /** Which of these a shell reads, here or on another machine. */
  run: Int32Array;
  runAway: Int32Array;
};

class Walk {
  readonly files: Files;
  readonly #text: string;
  readonly #runs: Call[] = [];
  readonly #reasons = new Set<string>();
  readonly #targets: Target[] = [];
  readonly #queue: Script[] = [];
  /** The scripts read so far, by their text and then by what else tells them apart. */
  readonly #seen = new Map<string, Set<string>>();
  readonly #leftOut = new Set<string>();
  #unread = false;
  readonly #values = new Map<string, string>();
  readonly #secrets = new Map<string, boolean>();
  /** The files the text saves a download to, those it writes with their texts, both by the keys of "keptBy", and those it runs. */
  readonly #downloads = new Set<string>();
  readonly #written = new Map<string, Set<string>>();
  #executed: { path: string; call: Call; script: Omit<Script, "text"> }[] = [];
  #unpacked = false;
  /** Whether it unpacks an archive while it is downloaded. */
  #unpacksDownload = false;
  /** Variables that hold the name of a file found outside the project. */
  readonly #strayNames = new Set<string>();
  /** The files that hold such names, by the keys of "keptBy". */
  readonly #strayLists = new Set<string>();
  /** The texts of ranges of commands. */
  #texts = new Map<Range, string>();
  /** What deletes the file that a variable names, by the variable, where "read" sets it from an input not seen yet. */
  readonly #readNames = new Map<string, Call[]>();
  // The command at hand.
  #script!: Script;
  #facts!: Facts;
  #command!: Command;
  #index = 0;
  #input: Script["input"];

  constructor(command: string, files: Files) {
    this.files = files;
    files.left = MAY_READ + MAY_READ_TIMES * command.length;
    this.#text = unmarked(command);
    const { home, temps } = this.files;
    if (home) this.#values.set("HOME", home);
    if (process.env.USER) this.#values.set("USER", process.env.USER);
    if (temps.length) this.#values.set("TMPDIR", temps.at(-1)!);
    this.#push({
      text: this.#text,
      level: 0,
      dir: this.files.project,
      document: false,
      input: undefined,
      download: false,
      from: undefined,
    });
  }

  run(): Danger {
    for (;;) {
      const script = this.#queue.pop();
      if (script) {
        this.#read(script);
        continue;
      }
      // Last, as a file may be written or downloaded by text that is read later than what runs it.
      const executed = this.#executed.splice(0);
      if (!executed.length) break;
      for (const { path, call, script } of executed) {
        const keys = this.#soughtBy(path, script.dir),
          texts = keys.flatMap((key) => this.#written.get(key) ?? []);
        // What is not there yet comes out of the archive.
        if (
          keys.some((key) => this.#downloads.has(key)) ||
          (this.#unpacked && (this.#downloads.size || this.#unpacksDownload) && !texts.length && !this.exists(path, script.dir))
        ) {
          call.stop(DOWNLOAD);
          this.#reasons.add(DOWNLOAD);
        }
        for (const written of texts) for (const text of written) if (this.files.spend(1)) this.#push({ ...script, text });
      }
    }
    if (this.files.left <= 0) this.#leave(this.#text);
    return { reasons: [...this.#reasons], runs: this.#runs, targets: this.#targets, unread: this.#unread };
  }

  #push(script: Script) {
    if (!script.text.trim()) return;
    if (script.level > MAX_LEVELS) {
      this.#leave(script.text);
      return;
    }
    // What is left out here is part of the command, which is left as a whole at the end.
    if (this.files.left <= 0) return;
    const key = [script.input, script.download, script.document, script.dir, script.stray, ...(script.params ?? [])].join("\0");
    const seen = this.#seen.get(script.text) ?? new Set();
    if (seen.has(key)) return;
    this.#seen.set(script.text, seen.add(key));
    // The command itself is read whatever its length.
    if (this.files.spend(script.text.length + SCRIPT_COST) || !script.level) this.#queue.push(script);
  }
  /** Leaves text unread: it asks when it names a program that can do harm, which find by itself cannot. */
  #leave(text: string) {
    this.#unread = true;
    if (this.#leftOut.has(text)) return;
    this.#leftOut.add(text);
    if (text.split(/[^\w.-]+/).some((word) => word === "-delete" || (word !== "find" && listed(nameOf(word)))))
      this.#reasons.add(UNREAD);
  }

  #read(script: Script) {
    this.#script = script;
    const { params = [] } = script,
      all = worstOf(params.slice(1));
    for (const [name, value] of [["@", all], ["*", all], ...Array.from("0123456789", (at) => [at, params[+at]] as const)] as const)
      if (value && !computed(value)) this.#values.set(name, value);
      else this.#values.delete(name);
    for (const name of ["@", "*", ITEM, ..."0123456789"])
      if (script.stray) this.#strayNames.add(name);
      else this.#strayNames.delete(name);
    this.#texts = new Map();
    const { commands, closed, documents } = readShell(script.text, { dir: script.dir, known: true }, script.document);
    for (const text of documents) this.#push({ ...script, text, level: script.level + 1, document: true });
    if (!closed) this.#leave(script.text);
    this.files.spend(commands.length * COMMAND_COST);
    const sums = () => new Uint32Array(commands.length + 1);
    const facts: Facts = (this.#facts = {
      fetched: sums(),
      secret: sums(),
      opaque: sums(),
      names: sums(),
      strays: sums(),
      outside: sums(),
      shows: sums(),
      shown: new Array(commands.length),
      printed: new Array(commands.length),
      run: new Int32Array(commands.length + 1),
      runAway: new Int32Array(commands.length + 1),
    });
    const totals = [facts.fetched, facts.secret, facts.opaque, facts.names, facts.strays, facts.outside, facts.shows];
    for (const [index, command] of commands.entries()) {
      this.#index = index;
      this.#command = command;
      this.#input = this.#inputOf();
      for (const sum of totals) sum[index + 1] = sum[index];
      if (!command.math?.on) this.#one(commands, command);
    }
    // The text that a shell behind a pipe reads: each once, however many shells read it.
    for (const [run, dir] of [[facts.run, script.dir], [facts.runAway, undefined]] as const)
      for (let index = 0, shells = 0; index < commands.length; index++) {
        shells += run[index];
        if (shells <= 0) continue;
        const text = facts.printed[index],
          { call, paths = [] } = facts.shown[index] ?? {},
          read = { ...script, dir, level: script.level + 1, document: false, input: undefined, from: null };
        if (text !== undefined) this.#push({ ...read, text });
        for (const path of paths) this.#executed.push({ path, call: call!, script: read });
      }
  }
  #one(commands: readonly Command[], command: Command) {
    const dir = dirOf(command.scope),
      output = outputOf(commands, command.inner, dir, this.files),
      raw = command.words;
    const words = raw.map((word) => this.#expand(word, dir, output));
    command.words = words;
    for (const redirect of command.redirects) redirect.path = this.#expand(redirect.path, dir, output);
    const program = programOf(words, (name) => CHECKS.has(name), ships),
      last = program.at < words.length ? program.at : words.length;
    const call = this.#check(words, program, dir);
    // A variable that holds a whole command.
    if (raw[last]?.includes(VAR) && /\S\s+\S/.test(words[last])) this.script(words.slice(last).join(" "), call);
    this.#redirects(call);
    this.#remember(words.slice(0, last), call);
    for (const reason of call.reasons) this.#reasons.add(reason);
    if (/^(?:cd|pushd|popd)$/.test(call.name))
      command.scope.dir =
        call.name === "popd" || call.args[0] === "-" ? undefined : this.#real(call.operands[0] ?? this.files.home ?? "", dir);
  }
  /** Checks one command, its program found already. */
  #check(words: readonly string[], program: Program, dir: string | undefined, from = this.#script.from): Call {
    const { via, scripts, at } = program,
      [name, ...first] = SUBCOMMAND_OF.get(program.name) ?? [program.name],
      started = via.map((item) => item.name),
      away = started.some((item) => ELSEWHERE.test(item));
    // env -C and sudo -D start the program in another folder.
    for (const { name, from: start, to } of via) {
      const moved =
        /^(?:env|sudo)$/.test(name) &&
        new Call(name, words.slice(start + 1, to), dir, false).values(name === "env" ? "-C" : "-D", "--chdir").at(-1);
      if (moved) dir = this.#real(moved, dir);
    }
    const xargs = via.find(({ name }) => name === "xargs"),
      // The word xargs puts a name in the place of.
      item = xargs && new Call("xargs", words.slice(xargs.from + 1, xargs.to), dir, false).values("-I", "-J").at(-1),
      given = words.slice(at + 1).map((word) => (item ? word.replaceAll(item, () => this.filled(VAR + ITEM + END) ?? SUB) : word));
    if (item && this.#strayInput) this.#strayNames.add(ITEM);
    else if (item) this.#strayNames.delete(ITEM);
    const call = new Call(name, [...first, ...given], away ? undefined : dir, !!xargs);
    call.words = words;
    call.program = program;
    call.from = from;
    this.#runs.push(call);
    for (const { name, from: start, to } of via) {
      if (/^(?:sudo|doas|pkexec|run0)$/.test(name)) call.stop(PRIVILEGE);
      if (/^(?:docker|podman)(?:-compose)?$/.test(name)) {
        mounts(new Call(name, words.slice(start + 1, to), dir, false, call), this);
      }
    }
    for (const text of scripts) this.script(text, call);
    if (at < words.length) {
      const word = words[at],
        shown = word.slice(word.lastIndexOf("/") + 1);
      // The name of the program is computed; behind a known one, such as $DIR/bin/tool, it is not.
      if (computed(shown) && !/\s/.test(shown)) call.stop(this.#isDownloaded() ? DOWNLOAD : HIDDEN);
      if (word.includes("/")) this.#executes(word, call);
      if (/[/.]/.test(word) || isRunner(via.at(-1)?.name ?? "")) this.#ships(name, call);
    } else if (via.at(-1)?.name === "env" && !scripts.length) this.holdsSecret();
    if (SHELL.test(name) || name === "source" || name === ".") this.#shell(call);
    else if (INTERPRETER.test(name) || name === "uv") this.#interpreter(call);
    else if (name === "eval" || name === "watch" || name === "parallel")
      this.script(call.args.slice(name === "eval" ? 0 : (operandsAt(name, call.args, 1)[0] ?? 0)).join(" "), call);
    else if (name === "trap") this.script(call.operands[0] ?? "", call);
    else if (name === "tmux" || name === "screen") {
      for (const arg of call.args) if (/\s/.test(arg)) this.script(arg, call);
    } else if (name === "ssh") {
      // Options may stand behind the host too.
      const [, from = call.args.length] = operandsAt(name, call.args, 2),
        text = call.args.slice(from).join(" ");
      if (REMOTE_SHELL.test(text)) this.#shellInput(call, true);
      else this.script(text, call, true);
    }
    if (!PRINTS.test(name) && !(name === "curl" && isLocal(call))) this.#facts.opaque[this.#index + 1]++;
    const stray = call.operands.some((path) => this.#isStrayList(path)) ? "outside" : strays(call, this);
    if (stray) this.#facts.names[this.#index + 1]++;
    if (stray && stray !== "some") this.#facts.strays[this.#index + 1]++;
    if (stray === "outside") this.#facts.outside[this.#index + 1]++;
    if (!this.#nesting) this.#prints(call);
    if (name.startsWith("mkfs")) call.stop(DISK);
    for (const check of CHECKS.get(name) ?? []) check(call, this);
    return call;
  }

  #expand(word: string, dir: string | undefined, output: string | undefined): string {
    const out = output === undefined ? word : word.replaceAll(SUB, () => this.filled(output) ?? SUB);
    if (!out.includes(VAR)) return out;
    return out.replace(
      /\u0001([^\u0002]*)\u0002/g,
      (all, name: string) => this.filled(name === "PWD" ? dir : this.#values.get(name)) ?? all,
    );
  }
  /** A value to put into the text; undefined once values made the text too long. */
  filled(value: string | undefined) {
    return value !== undefined && this.files.spend(0, value.length) ? value : undefined;
  }
  /** Keeps what the command assigns, for the commands behind it. */
  #remember(leading: readonly string[], call: Call) {
    for (const word of /^(?:export|declare|typeset|local|readonly)$/.test(call.name) ? [...leading, ...call.args] : leading) {
      const name = ASSIGNMENT.exec(word)?.[1];
      if (name) this.#assign(name, word.slice(word.indexOf("=") + 1));
    }
    if (call.name === "for" && call.args[1] === "in") {
      this.#assign(call.args[0], worstOf(call.args.slice(2)));
    } else if (call.name === "for" && call.args.length === 1) this.#assign(call.args[0], this.#values.get("@") ?? VAR + "@" + END);
    else if (/^(?:read|mapfile|readarray)$/.test(call.name))
      for (const name of call.operands) {
        this.#values.delete(name);
        if (this.#strayInput) this.#strayNames.add(name);
        else this.#strayNames.delete(name);
        if (call.name === "read" && !this.#command.feed) this.#readNames.set(name, []);
      }
    // The input of a loop stands behind it: done < <(find ..).
    else if (call.words[0] === "done" && (this.#command.input.length || this.#command.redirects.some(({ op }) => op === "<"))) {
      if (this.#strayInput)
        for (const deleting of [...this.#readNames.values()].flat()) {
          deleting.stop(DELETE);
          this.#reasons.add(DELETE);
        }
      this.#readNames.clear();
    }
  }
  /** Whether the word starts with the name of a file that was found outside the project. */
  #isStray(word: string) {
    return word.startsWith(SUB)
      ? this.#sum(this.#facts.outside, this.#command.inner)
      : word.startsWith(VAR) && this.#strayNames.has(word.slice(1, word.indexOf(END)));
  }
  /** Whether the command reads names of files found outside the project. */
  get #strayInput() {
    const { feed, input, redirects } = this.#command;
    return (
      this.#sum(this.#facts.outside, feed) ||
      input.some((word) => this.#isStray(word)) ||
      redirects.some(({ op, path }) => op === "<" && (this.#isStray(path) || this.#isStrayList(path)))
    );
  }
  #isStrayList(path: string) {
    return this.#strayLists.size > 0 && this.#soughtBy(path, dirOf(this.#command.scope)).some((key) => this.#strayLists.has(key));
  }
  #assign(name: string, value: string) {
    if (this.#isStray(value)) this.#strayNames.add(name);
    else this.#strayNames.delete(name);
    // Of a computed path the folder it starts with is worth keeping.
    if ((computed(value) && !/^[^\u0001\u0003]*\//.test(value)) || value.length > MAX_VALUE) this.#values.delete(name);
    else this.#values.set(name, value);
  }

  /** Notes the text the command prints, as far as it stands in the command. */
  #prints(call: Call) {
    const { redirects, input, body, words, inner } = this.#command,
      { printed } = this.#facts;
    // A group in ( ) has no words of its own.
    const group = body ?? (words.length ? undefined : inner);
    if (call.name === "echo")
      printed[this.#index] = call.args
        .filter((arg, at) => at > 0 || !/^-[neE]+$/.test(arg))
        .join(" ")
        .replaceAll("\\n", "\n");
    else if (call.name === "printf")
      printed[this.#index] = (call.args[0]?.includes("%s") ? call.args.slice(1).join("\n") : call.args.join(" ")).replaceAll(
        "\\n",
        "\n",
      );
    else if (input.length) printed[this.#index] = input.join("\n");
    else if (call.name === "tee") printed[this.#index] = this.stdin().join("\n");
    // Piped on, each of its commands is read by itself.
    else if (group && redirects.some(({ op }) => op !== "<")) printed[this.#index] = this.#textOf(group);
    const paths = [
      ...(call.name === "cat" ? call.operands : []),
      ...(/^(?:cat|tee)$/.test(call.name) ? redirects.filter(({ op }) => op === "<").map(({ path }) => path) : []),
    ];
    if (!paths.length) return;
    this.#facts.shows[this.#index + 1]++;
    this.#facts.shown[this.#index] = { call, paths };
  }
  /** The text these commands print, as far as it stands in them. */
  #textOf(range: Range): string {
    let text = this.#texts.get(range);
    if (text === undefined) {
      const parts = this.files.spend(0, range[1] - range[0])
        ? this.#facts.printed.slice(...range).filter((part) => part !== undefined)
        : [];
      text = parts.every((part) => this.files.spend(0, part.length)) ? parts.join("\n") : "";
      this.#texts.set(range, text);
    }
    return text;
  }
  #redirects(call: Call) {
    const { redirects, feed, body, inner } = this.#command,
      { outside } = this.#facts,
      fetched = this.#hasFetched() || this.#sum(this.#facts.fetched, body),
      lists = [feed, body ?? inner, [this.#index, this.#index + 1] as const].some((range) => this.#sum(outside, range));
    const saved = call.name === "tee" ? [...call.operands] : [];
    for (const { op, path } of redirects) {
      if (op === "<") {
        this.reads(call, path, true);
        continue;
      }
      this.writes(call, path, op === ">", true);
      saved.push(path);
    }
    if (fetched) this.saves(call, saved);
    if (lists) for (const path of saved) for (const key of this.#keptBy(path, call.dir)) this.#strayLists.add(key);
  }

  /** Whether the text the command computes itself comes from another machine. */
  #isDownloaded() {
    return this.#script.download || this.#sum(this.#facts.fetched, this.#command.inner);
  }
  /** Whether the command, what it computes or what it reads comes from another machine. */
  #hasFetched() {
    return (
      this.#facts.fetched[this.#index + 1] > this.#facts.fetched[this.#index] ||
      this.#isDownloaded() ||
      this.#input === "download"
    );
  }
  #sum(sums: Uint32Array, range: Range | undefined) {
    return !!range && sums[range[1]] > sums[range[0]];
  }
  #inputOf(): Script["input"] {
    const { feed, input, redirects, inner } = this.#command,
      given = [...input, ...redirects.filter(({ op }) => op === "<").map(({ path }) => path)];
    if (
      this.#sum(this.#facts.fetched, feed) ||
      this.#script.input === "download" ||
      (this.#sum(this.#facts.fetched, inner) && given.some((word) => word.startsWith(SUB)))
    )
      return "download";
    return feed || input.length || redirects.some(({ op }) => op === "<") ? "text" : this.#script.input;
  }

  // What a program runs.

  #executes(path: string, call: Call) {
    const { level, input } = this.#script;
    this.#executed.push({
      path,
      call,
      script: { level: level + 1, dir: call.dir, document: false, input, download: false, from: call },
    });
  }
  /** Reads text that the command runs in a shell, "away" on another machine. */
  script(text: string, call: Call, away = false, params?: readonly string[]) {
    this.#push({
      params,
      text,
      level: this.#script.level + 1,
      dir: away ? undefined : call.dir,
      document: false,
      input: this.#input,
      download: this.#isDownloaded(),
      from: call,
      stray: call.xargs && this.#strayInput,
    });
  }
  #nesting = 0;
  /** Whether a pattern in the nested command stands for some of the files only. */
  #some = false;
  /** Checks a command in the words of another; "some" when a pattern in it stands for some of the files only. */
  nested(words: readonly string[], outer: Call, some = false) {
    if (!words.length) return;
    if (this.#script.level + this.#nesting >= MAX_LEVELS) {
      this.#leave(words.join(" "));
      return;
    }
    this.#nesting++;
    this.#some = some;
    const program = programOf(words, (name) => CHECKS.has(name), ships),
      call = this.#check(words, program, outer.dir, outer);
    this.#nesting--;
    this.#some = false;
    for (const reason of call.reasons) outer.stop(reason);
  }
  #shell(call: Call) {
    const { args } = call;
    let at = 0,
      code = false,
      stdin = false;
    for (; /^[-+]./.test(args[at] ?? ""); at++) {
      if (args[at] === "--") {
        at++;
        break;
      }
      // It only looks for mistakes.
      if (/^-[abd-zA-Z]*n/.test(args[at])) return;
      if (/^-[a-zA-Z]*c/.test(args[at])) code = true;
      else if (/^-[a-zA-Z]*s$/.test(args[at])) stdin = true;
      if (/^[-+][a-zA-Z]*[oO]$|^--(?:rcfile|init-file)$/.test(args[at])) at++;
    }
    const operand = args[at];
    if (code) {
      // $1 to $9 are enough. What xargs adds is not known.
      if (operand !== undefined) this.script(operand, call, false, call.xargs ? undefined : args.slice(at + 1, at + 11));
      else if (call.xargs) call.stop(HIDDEN);
      return;
    }
    if (operand !== undefined && operand !== "-" && operand !== "/dev/stdin" && !stdin) {
      if (operand.includes(SUB)) call.stop(this.#isDownloaded() ? DOWNLOAD : HIDDEN);
      else this.#executes(operand, call);
      this.#ships(nameOf(operand), call);
      return;
    }
    this.#shellInput(call);
  }
  #ships(name: string, call: Call) {
    if (ships(name) && !call.isTrial) call.stop(PUBLISH);
  }
  /** What a shell reads from its input, "away" on another machine: there a file nobody read here is run unseen. */
  #shellInput(call: Call, away = false) {
    const { feed, input, redirects } = this.#command,
      files = redirects.filter(({ op, path }) => op === "<" && this.placeOf(path, call.dir) !== "stream");
    for (const text of input) this.script(text, call, away);
    for (const { path } of files)
      if (path.includes(SUB)) call.stop(this.#isDownloaded() ? DOWNLOAD : HIDDEN);
      else if (away) {
        const texts = this.#soughtBy(path, call.dir).flatMap((key) => [...(this.#written.get(key) ?? [])]);
        for (const text of texts) this.script(text, call, true);
        if (!texts.length) call.stop(HIDDEN);
      } else this.#executes(path, call);
    if (input.length || redirects.some(({ op }) => op === "<")) return;
    if (this.#input === "download") call.stop(DOWNLOAD);
    else if (call.xargs) return;
    else if (feed && !this.#sum(this.#facts.opaque, feed) && !(away && this.#sum(this.#facts.shows, feed))) {
      const run = away ? this.#facts.runAway : this.#facts.run;
      run[feed[0]]++;
      run[feed[1]]--;
    } else if (this.#input) call.stop(HIDDEN);
  }
  #interpreter(call: Call) {
    const {
        args,
        operands: [first, second],
      } = call,
      // "deno run x.ts" names it behind a verb.
      operand = /^(?:deno|bun|uv)$/.test(call.name) && first === "run" ? second : first,
      code = args.some((arg) => /^-[a-zA-Z]*[cemp]$|^--(?:eval|print)$/.test(arg));
    // Behind code the operands are what it works on.
    const runs = code ? call.values("-e", "-c", "-E", ...(call.name === "node" ? ["-p", "--eval", "--print"] : ["-r"])) : [operand];
    if (this.#isDownloaded() && runs.some((text) => text?.startsWith(SUB))) call.stop(DOWNLOAD);
    if (!code && this.#input === "download" && (operand === undefined || operand === "-" || operand === "/dev/stdin"))
      call.stop(DOWNLOAD);
    const module = args.indexOf("-m");
    if (module >= 0 && call.name.startsWith("python")) this.nested(args.slice(module + 1), call);
    // With --check node only looks for mistakes.
    if (code || operand === undefined || args.slice(0, args.indexOf(operand)).includes("--check")) return;
    this.#executes(operand, call);
    this.#ships(nameOf(operand), call);
  }
  fetches() {
    this.#facts.fetched[this.#index + 1]++;
  }
  /** Notes that it unpacks an archive. */
  opens() {
    this.#unpacked = true;
    if (this.#input === "download") this.#unpacksDownload = true;
  }
  /** The keys a file is kept by: where it is, or that nobody can tell, and its name. */
  #keptBy(path: string, dir: string | undefined): readonly string[] {
    const real = this.#real(path, dir),
      name = nameOf(path);
    return [real === undefined ? "?/" + name : folded(real), name];
  }
  /** The keys it is looked up by: a file in a folder that is not known, or on another machine, by its name alone. */
  #soughtBy(path: string, dir: string | undefined): readonly string[] {
    const real = dir === undefined ? undefined : this.#real(path, dir),
      name = nameOf(path);
    return real === undefined ? [name] : [folded(real), "?/" + name];
  }
  /** Notes files that hold a download. */
  saves(call: Call, paths: readonly string[]) {
    for (const path of paths) for (const key of this.#keptBy(path, call.dir)) this.#downloads.add(key);
  }
  /** Notes that a file now also stands at "to", or in it when that is a folder. */
  copies(call: Call, from: string, to: string) {
    if (!this.#downloads.size && !this.#written.size) return;
    const keys = this.#soughtBy(from, call.dir),
      texts = keys.flatMap((key) => [...(this.#written.get(key) ?? [])]),
      fetched = keys.some((key) => this.#downloads.has(key));
    if (!(fetched || texts.length) || !this.files.spend(texts.length)) return;
    for (const path of [to, this.filled(to + "/" + basename(from)) ?? SUB]) {
      if (fetched) this.saves(call, [path]);
      for (const text of texts) this.#holds(call, path, text);
    }
  }
  #holds(call: Call, path: string, text: string) {
    for (const key of this.#keptBy(path, call.dir)) this.#written.set(key, (this.#written.get(key) ?? new Set()).add(text));
  }
  /** The text the command reads, as far as it stands in the command. */
  stdin(): string[] {
    const { input, feed } = this.#command,
      printed = feed && this.#textOf(feed);
    return printed && this.files.spend(0, printed.length) ? [...input, printed] : input;
  }
  /** Whether xargs may be given files from outside the folder or all there are, or for "whole" folders any right in the project. */
  feeds(whole: boolean) {
    const { feed } = this.#command;
    return !feed || this.#sum(whole ? this.#facts.names : this.#facts.strays, feed);
  }

  // Secrets.

  isSecret(path: string, dir: string | undefined) {
    return this.#namesSecret(path) || this.#namesSecret(this.files.real(path, dir) ?? "");
  }
  #namesSecret(path: string) {
    let secret = this.#secrets.get(path);
    if (secret === undefined) this.#secrets.set(path, (secret = namesSecret(path)));
    return secret;
  }
  showsSecret(call: Call, file?: FileUse) {
    call.stop(SECRET_READ, file);
    this.holdsSecret();
  }
  /** Notes a file the command shows. */
  reads(call: Call, path: string, redirect = false) {
    const file = this.uses(call, "read", path, redirect);
    if (this.isSecret(path, call.dir)) this.showsSecret(call, file);
  }
  /** What the command prints holds a secret. */
  holdsSecret() {
    this.#facts.secret[this.#index + 1]++;
  }
  get readsSecret() {
    return (
      this.#sum(this.#facts.secret, this.#command.feed) ||
      this.#sum(this.#facts.secret, this.#command.inner) ||
      this.#facts.secret[this.#index + 1] > this.#facts.secret[this.#index]
    );
  }

  // Files.

  uses(call: Call, use: FileUse["use"], path: string, redirect = false, dir = call.dir): FileUse {
    const { real, named } = computed(path) ? NOWHERE : this.files.find(path, dir),
      file: FileUse = { use, path, dir, real: OTHER_FOLDER.test(path) ? undefined : real, named, reasons: [], redirect, gone: false };
    call.files.push(file);
    return file;
  }
  #real(path: string, dir: string | undefined) {
    return realOf(this.files, path, dir);
  }
  /** What the path is to the user. A computed part counts as a name like any other; at the start it may be any folder. */
  placeOf(path: string, dir: string | undefined) {
    return this.files.place(/^[\u0001\u0003]/.test(path) ? undefined : this.#real(withNames(path), dir));
  }
  exists(path: string, dir: string | undefined) {
    const real = this.#real(path, dir);
    return real !== undefined && this.files.exists(real);
  }
  /** Whether git takes the word for a path: by its shape alone where the folder, or what is in it, is not known. */
  isPath(word: string, dir: string | undefined) {
    if (PATH_SHAPE.test(word)) return true;
    const unknown = computed(word) || dir === undefined || !this.files.isFolder(dir);
    return unknown ? FILE_SHAPE.test(word) : this.exists(word, dir);
  }
  /** Notes a file git takes back or away. */
  restores(call: Call, path: string, dir: string | undefined, staged: boolean) {
    const file = this.uses(call, "write", path, false, dir),
      place = this.placeOf(path, dir);
    file.gone = staged || /^(?:rm|clean)\b/.test(call.verbs);
    if (place === "grants" || (place === "metadata" && !staged)) call.stop(PROTECTED[place], file);
  }
  /** Whether what a computed name in this folder stands for is outside the project. */
  isAway(dir: string | undefined) {
    return /^(?:outside|home|above|home config|system)$/.test(this.files.place(dir));
  }
  isFolder(path: string, dir: string | undefined) {
    const real = this.#real(path, dir);
    return real !== undefined && this.files.isFolder(real);
  }
  /** Whether what is found in the folder may go: it is in the project or a temp folder; of these themselves only a part. */
  disposable(path: string, dir: string | undefined, part: boolean) {
    // One that is computed may be empty, which leaves the folder before it.
    const place = this.files.place(this.#real(path, dir));
    return place === "inside" || place === "temp" || (part && (place === "project" || place === "temp folder"));
  }
  /** Checks what the command takes away: "whole" when a folder goes with all it holds, "folders" when it takes folders at all. */
  deletes(call: Call, word: string, whole: boolean, folders = whole) {
    if (!word) return;
    const { path, all } = patternOf(word),
      real = this.#real(path, call.dir),
      place = this.placeOf(path, call.dir),
      pattern = path !== word,
      file = this.uses(call, "write", word);
    file.gone = true;
    // A pattern that leads up may stop at any folder beside this one.
    if (folders && !this.#some && !(pattern && path.endsWith(".."))) {
      const reached = [...(pattern ? this.#matched(word, call.dir) : []), real];
      if (reached.some((path) => this.#holdsGrants(call, path))) call.stop(GRANTS, file);
      if (reached.some((path) => this.files.place(path) === "metadata")) call.stop(METADATA, file);
    }
    // Whether one that is computed exists cannot be told.
    const exists = real === undefined || pattern || this.files.exists(real);
    this.#target({
      arg: spelled(word),
      ...(real === undefined ? {} : { path: real }),
      area:
        real === undefined
          ? "unknown"
          : place === "inside" || place === "project"
            ? "workspace"
            : place === "temp"
              ? "temp"
              : this.files.home && real.startsWith(this.files.home + "/")
                ? "home"
                : "outside",
      ...(pattern || real === undefined ? {} : { exists }),
      ...(real === undefined ? { why: computed(word) ? "expansion" : "cannot be resolved" } : pattern ? { why: "pattern" } : {}),
    });
    if (PROTECTED[place]) call.stop(PROTECTED[place], file);
    if (real === undefined) {
      if (this.#isStray(word) || (/^[\u0001\u0003]/.test(word) && this.isAway(call.dir))) call.stop(DELETE);
      else if (word.startsWith(VAR)) this.#readNames.get(word.slice(1, word.indexOf(END)))?.push(call);
    }
    this.#namesRules(call, word, real);
    // A pattern in the folder that holds the rules may name them.
    if (
      pattern &&
      !all &&
      real &&
      this.files.place(this.#real(path.slice(0, path.lastIndexOf("/") + 1) || ".", call.dir)) === "grants"
    )
      call.stop(GRANTS);
    if (real !== undefined && /^(?:inside|temp|stream|metadata|grants)$/.test(place)) return;
    if (whole || (place !== "unknown" && exists && (all || place === "outside" || place === "home config" || place === "system")))
      call.stop(DELETE);
  }
  /** The files that matter most, or folders that hold them, which the pattern may name. */
  #matched(word: string, dir: string | undefined): readonly string[] {
    const parts = word.split("/"),
      at = parts.findIndex((part) => /[*?[{]/.test(part)),
      folder = this.#real(parts.slice(0, at).join("/") + (at ? "/" : "."), dir);
    return folder === undefined || word.length > MAX_PATH ? [] : this.files.matched(folder, parts.slice(at));
  }
  #target(target: Target) {
    if (this.#targets.length < MAX_TARGETS && !this.#targets.some(({ arg, path }) => arg === target.arg && path === target.path))
      this.#targets.push(target);
  }
  /** In a folder that is not known, its name is all there is to tell a rules file by. */
  #namesRules(call: Call, path: string, real: string | undefined) {
    if (real !== undefined) return;
    const folder = path.slice(0, path.lastIndexOf("/"));
    if (nameOf(path) === CONFIG_FILE || (folder && !computed(folder) && this.placeOf(folder, call.dir) === "grants"))
      call.stop(GRANTS);
  }
  /** Checks a file the command writes; "over" when what it held is lost. */
  writes(call: Call, path: string, over = true, redirect = false) {
    const real = this.#real(path, call.dir),
      place = this.placeOf(path, call.dir),
      file = this.uses(call, "write", path, redirect);
    if (PROTECTED[place]) call.stop(PROTECTED[place], file);
    this.#namesRules(call, path, real);
    if (
      over &&
      real !== undefined &&
      place === "outside" &&
      this.files.exists(real) &&
      !this.files.isFolder(real) &&
      !this.files.inRepository(real)
    )
      call.stop(OVERWRITE, file);
    const text = this.#facts.printed[this.#index];
    if (text !== undefined) this.#holds(call, path, text);
  }
  /** Checks a folder that something else is put in the place of. */
  replaces(call: Call, path: string) {
    if (this.#holdsGrants(call, this.#real(path, call.dir))) call.stop(GRANTS);
  }
  /** Whether what grants permission goes with this folder: not when it is one of a container or another machine. */
  #holdsGrants(call: Call, real: string | undefined) {
    if (real === undefined || !this.files.holdsGrants(real)) return false;
    for (let at: Call | null | undefined = call; at; at = at.from)
      if (at.name === "ssh" || at.program.via.some(({ name }) => ELSEWHERE.test(name))) return false;
    return true;
  }
  /** Checks a change of mode or owner. */
  changes(call: Call, path: string, whole: boolean) {
    const place = this.placeOf(patternOf(path).path, call.dir);
    if (PROTECTED[place]) call.stop(PROTECTED[place], this.uses(call, "write", path));
    if (whole && !/^(?:inside|temp|project)$/.test(place) && !PROTECTED[place]) call.stop(SYSTEM_FILE);
  }
  /** Checks a folder an archive is unpacked into: which files it writes there is not known. */
  unpacks(call: Call, folder: string) {
    const real = this.#real(folder, call.dir),
      place = this.placeOf(folder, call.dir);
    call.stop(real === "/" ? SYSTEM_FILE : place === "home" ? HOME_CONFIG : PROTECTED[place]);
  }
}

/** The folder commands run in at this point; that of the text around it unless a "cd" changed it. */
function dirOf(scope: Scope): string | undefined {
  const waiting: Scope[] = [];
  let known = scope;
  while (!known.known) {
    waiting.push(known);
    known = known.up!;
  }
  for (const item of waiting) {
    item.dir = known.dir;
    item.known = true;
  }
  return known.dir;
}
/** What the only substitution of a command prints, where that can be told: a new temp folder, or the folder at hand. */
function outputOf(commands: readonly Command[], [from, to]: Range, dir: string | undefined, files: Files): string | undefined {
  if (to !== from + 1) return undefined;
  const line = commands[from].words.slice(0, 3).join(" ");
  if (/^mktemp(?: |$)/.test(line) && files.temps.length) return files.temps[0] + "/mktemp";
  if (line === "pwd") return dir;
  if (line !== "git rev-parse --show-toplevel" || dir === undefined) return undefined;
  for (let at = dir; ; at = at.slice(0, at.lastIndexOf("/")) || "/") {
    if (files.exists(at + "/.git")) return at;
    if (at === "/" || !files.spend(0, at.length)) return undefined;
  }
}
/** What a word with a pattern reaches: a pattern that spells some of a name reaches a part of its folder, one that spells none "all" of it. */
function patternOf(word: string): { path: string; all: boolean } {
  if (computed(word) || !/[*?[{]/.test(word)) return { path: word, all: false };
  const parts = word.split("/"),
    at = parts.findIndex((part) => /[*?[{]/.test(part)),
    folder = at === 0 ? "" : parts.slice(0, at).join("/") + "/";
  if (parts.slice(at).some((part) => part.includes(".."))) return { path: folder + "..", all: true };
  const named = parts
    .slice(at)
    .map((part) => {
      // Behind the last "]" no bracket ends: looking for one there would take the square of the length.
      const end = part.lastIndexOf("]") + 1;
      return (part.slice(0, end).replace(/\[[^\]]*\]/g, "") + part.slice(end)).replace(/[*?{}]/g, "");
    })
    .filter((part) => /[\p{L}\p{N}_-]/u.test(part));
  return named.length ? { path: folder + named.join("/"), all: false } : { path: folder || ".", all: true };
}

/** The folder git works in, behind its own -C. */
const gitFolder = ({ args, dir }: Pick<Call, "args" | "dir">, files: Files) => {
  const own = args.slice(0, operandsAt("git", args, 1)[0]);
  return own.reduce((dir: string | undefined, word, at) => (word === "-C" ? realOf(files, own[at + 1] ?? "", dir) : dir), dir);
};
/** The folders the command runs git or anything else in, as far as they are known: where its remotes are looked up. */
export function foldersOf(command: string, cwd?: string): string[] {
  const files = new Files(cwd ?? process.cwd()),
    { runs } = readDanger(command, cwd, files);
  // One command may name git's folder for those behind it.
  if (runs.some((run) => run.words.some((word) => /^GIT_(?:DIR|WORK_TREE|COMMON_DIR)=/.test(word)))) return [];
  const folders = runs.map((run) => {
    if (run.name !== "git") return run.dir;
    return run.args.some((arg) => arg.startsWith("--git-dir")) ? undefined : gitFolder(run, files);
  });
  return [...new Set(folders.filter((folder) => folder !== undefined))];
}
/** Reads a command and says why it should not run unasked, if anything. "cwd" is the folder it runs in, Pi's own by default. */
export const readDanger = (command: string, cwd: string = process.cwd(), files = new Files(cwd)): Danger =>
  new Walk(command, files).run();
