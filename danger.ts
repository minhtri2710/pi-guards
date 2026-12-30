/**
 * What a shell command may destroy, change or give away: the one list the guard stops for. It guards against accidents;
 * a command written to get past it can. Every simple command is checked once, and every script in it once more.
 */
import { basename } from "node:path";
import { ASSIGNMENT, ELSEWHERE, INTERPRETER, SHELL, operandsAt, type Program, programOf, valuedBy, valueFor } from "./program.ts";
import { CONFIG_FILE, Files, MAX_PATH, nameOf, namesSecret, PROTECTED } from "./paths.ts";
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
import { type Command, type Range, readShell, type Scope, spelled, SUB, unmarked, VAR } from "./shell.ts";

/** One path a command deletes, as the guard resolves it, for the models that judge the command. */
export type Target = {
  arg: string;
  path?: string;
  area: "workspace" | "temp" | "home" | "outside" | "unknown";
  exists?: boolean;
  why?: string;
};
/** One command the reading reached, in nested scripts too: its words from the program on, and the folder it runs in where that is known. */
export type Run = {
  words: readonly string[];
  dir: string | undefined;
  reasons: ReadonlySet<string>;
  program: Program;
  command: Command;
};
/** "unread" is set when some of the text was not read: it has no clear end, or scripts lie too deep in it. */
export type Danger = { reasons: string[]; runs: Run[]; targets: Target[]; unread: boolean };

/** Scripts in scripts that are followed. Nobody writes more, and each level reads its text again. */
const MAX_LEVELS = 8;
const MAX_TARGETS = 20;
/** Longest value kept of a variable, and what all uses of variables may add to the text together, so that values made of values cannot grow without end. */
const MAX_VALUE = 1_000,
  MAX_EXPANSION = 100_000;
const LOCAL = /^(?:[a-z]+:\/\/)?(?:[^\s\/@]+@)?(?:localhost|127\.\d+\.\d+\.\d+|\[?::1\]?|0\.0\.0\.0)(?::\d*)?(?:[\/?#]|$)/i;
const URL = /^(?:https?|ftp):\/\//i;
/** A file on another machine, as scp and rsync name it. */
const REMOTE_FILE = /^(?:[^\s\/@:]+@)?[^\s\/@:]+:|^(?:rsync|scp):\/\//;
const computed = (word: string) => word.includes(VAR) || word.includes(SUB);

/** One simple command as its checks see it. */
class Call {
  readonly reasons: Set<string>;
  readonly name: string;
  readonly args: readonly string[];
  readonly dir: string | undefined;
  readonly xargs: boolean;
  #operands: string[] | undefined;
  constructor(name: string, args: readonly string[], dir: string | undefined, xargs: boolean, reasons = new Set<string>()) {
    this.reasons = reasons;
    this.name = name;
    this.args = args;
    this.dir = dir;
    this.xargs = xargs;
  }
  stop(reason: string | undefined) {
    if (reason) this.reasons.add(reason);
  }
  /** The words that are neither options nor their values. */
  get operands(): readonly string[] {
    return (this.#operands ??= this.#standing().map((at) => this.args[at]));
  }
  #standing(most?: number) {
    return operandsAt(this.name, this.args, most);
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
  /** The values given to these options. */
  values(...options: string[]): string[] {
    const valued = valuedBy(this.name);
    return this.args.flatMap((_, at) => valueFor(options, this.args, at, valued) ?? []);
  }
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
    if (when(call)) call.stop(reason);
  };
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
  return { tests, starts, worst: starts.find((start) => !walk.disposable(start, call.dir, filtered)) };
}
const destinations: Check = (call, walk) => {
  const folder = call.values("-t", "--target-directory")[0],
    { operands } = call;
  if (folder === undefined && operands.length < 2) return;
  const to = folder ?? operands.at(-1)!,
    from = folder === undefined ? operands.slice(0, -1) : operands;
  if (call.name === "mv") for (const path of from) walk.deletes(call, path, false);
  if (REMOTE_FILE.test(to)) return;
  if (walk.isFolder(to, call.dir)) for (const path of from) walk.writes(call, to + "/" + basename(path));
  else walk.writes(call, to);
};
/** Git settings that make git run a program or send what is pushed elsewhere. */
const STEERS_GIT =
  /^(?:core\.(?:hookspath|sshcommand|fsmonitor|pager|editor|askpass|gitproxy)|include(?:if\..+)?\.path|credential(?:\..+)?\.helper|(?:filter|diff|merge|difftool|mergetool)\..+|pager\..+|sequence\.editor|gpg\..*program|url\..+|remote\..+\.(?:push)?url)$/i;
const SQL =
  /\b(?:drop\s+(?:table|database|schema)|truncate\s|delete\s+from|flushall|flushdb)\b|\.(?:drop|dropDatabase|deleteMany)\(/i;
const showsFiles =
  (skips: (call: Call) => number): Check =>
  (call, walk) => {
    if (call.operands.slice(skips(call)).some((path) => walk.isSecret(path, call.dir))) walk.showsSecret(call);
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
  if (walk.readsSecret || [...uploads, ...copies].some((path) => walk.isSecret(path, call.dir))) call.stop(SECRET_SEND);
};
/** A container given the host. */
const mounts: Check = (call, walk) => {
  for (const [at, arg] of call.args.entries()) {
    const next = call.args[at + 1] ?? "";
    if (
      /^--privileged(?:=true)?$/.test(arg) ||
      /^--pid=host$/.test(arg) ||
      (arg === "--pid" && next === "host") ||
      /^(?:cap_)?(?:sys_admin|all)$/i.test(/^--cap-add=(.*)$/.exec(arg)?.[1] ?? (arg === "--cap-add" ? next : ""))
    )
      call.stop(PRIVILEGE);
    const mount = /^(?:-v|--volume|--mount)$/.test(arg) ? next : /^(?:-v|--volume=|--mount=)(.+)$/s.exec(arg)?.[1];
    if (!mount) continue;
    const source = /(?:^|,)(?:source|src)=([^,]*)/.exec(mount)?.[1] ?? mount.split(":", 1)[0];
    if (!/^[\/.\u0001]/.test(source)) continue;
    const place = walk.placeOf(source, call.dir),
      readOnly = /:ro$|[:,](?:ro|readonly)(?:,|$)/.test(mount);
    if (
      /docker\.sock$/.test(source) ||
      (!readOnly &&
        (place === "above" || place === "home" || place === "system" || place === "home config" || place === "grants"))
    )
      call.stop(PRIVILEGE);
  }
};

/** The danger list. */
const LIST: readonly Row[] = [
  // Deletion.
  on("rm rmdir unlink shred", (call, walk) => {
    const whole = call.name === "rm" && call.has("rR", "--recursive");
    if (call.xargs && (whole || walk.strays)) call.stop(DELETE);
    for (const path of call.operands) walk.deletes(call, path, whole);
  }),
  on("find", (call, walk) => {
    const { tests, starts, worst } = searched(call, walk),
      path = worst === undefined ? starts[0] + "/found" : worst + "/*";
    // No file has a longer name, and "{}" may stand for it many times.
    const found = path.length > MAX_PATH ? SUB : path;
    if (tests.includes("-delete") && worst !== undefined) walk.deletes(call, found, true);
    for (let at = 0; at < tests.length; at++) {
      if (!/^-(?:exec|ok)(?:dir)?$/.test(tests[at])) continue;
      const from = ++at;
      while (at < tests.length && tests[at] !== ";" && tests[at] !== "+") at++;
      walk.nested(
        tests.slice(from, at).map((word) => word.replaceAll("{}", () => found)),
        call,
      );
    }
  }),
  on("rsync", (call, walk) => {
    const to = call.operands.at(-1) ?? "",
      removes = call.args.some((arg) => /^--(?:del$|delete)/.test(arg));
    if (removes && REMOTE_FILE.test(to)) call.stop(DELETE);
    else if (removes) walk.deletes(call, to, true);
  }),
  // Changes to files.
  on("cp mv ln install", destinations),
  on("rsync", destinations),
  on("chmod chown chgrp", (call, walk) => {
    const whole = call.has("R", "--recursive"),
      named = call.args.some((arg) => arg.startsWith("--reference") || /^-[rwxXst]+$/.test(arg));
    for (const path of named ? call.operands : call.operands.slice(1)) walk.changes(call, path, whole);
  }),
  on("tee", (call, walk) => {
    for (const path of call.operands) walk.writes(call, path, !call.has("a", "--append"));
  }),
  on("truncate", (call, walk) => {
    for (const path of call.operands) walk.writes(call, path);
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
  also("tar bsdtar gtar unzip", (_, walk) => (walk.unpacked = true)),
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
        const dash = rest.indexOf("--"),
          branches = git.has("bBt", "--orphan", "--track");
        // A file named alone: git takes it for one unless a branch has its name.
        loses(
          forced ||
            (dash >= 0 && dash < rest.length - 1) ||
            (!branches && (git.operands.length > 1 || (first !== "" && walk.exists(first, call.dir)))),
        );
        break;
      }
      case "mv":
        destinations(new Call("mv", rest, call.dir, false, call.reasons), walk);
        break;
      case "config": {
        const [key = "", value] = /^(?:set|unset)$/.test(first) ? git.operands.slice(1) : git.operands,
          removes = first === "unset" || git.has("", "--unset", "--unset-all");
        if (
          (removes || value !== undefined) &&
          first !== "get" &&
          !git.has("", "--get", "--get-all", "--get-regexp") &&
          (STEERS_GIT.test(key) || (/^alias\./i.test(key) && value?.startsWith("!")))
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
      "(?:npm )?(?:un)?publish|(?:workspace \\S+ )?(?:npm )?publish|(?:run |run-script )?(?:\\S+:)?(?:deploy|release|publish)(?::\\S+)?",
    ),
  ),
  on(
    "node",
    asks(PUBLISH, (call) => call.values("--run").some((script) => /^(?:\S+:)?(?:deploy|release|publish)(?::\S+)?$/.test(script))),
  ),
  on("make just task", verb(PUBLISH, "(?:\\S+:)?(?:deploy|release|publish)(?::\\S+)?")),
  on("cargo gem twine uv poetry pdm hatch flit", verb(PUBLISH, "(?:\\+\\S+ )?(?:publish|yank|push|upload|owner)")),
  on(
    "docker podman",
    asks(
      PUBLISH,
      (call) =>
        (/^(?:(?:image|manifest|compose) )?push(?: |$)/.test(call.verbs) && !call.operands.some((image) => LOCAL.test(image))) ||
        (/^(?:buildx )?(?:build|bake)(?: |$)/.test(call.verbs) && call.has("", "--push")),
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
      "\\S+ (?:rm|rb|mv|publish|invoke|(?:delete|terminate|put|update|create|modify|stop|start|reboot|run|send|purge|restore)-\\S+)|s3 (?:cp|sync) \\S+ s3:\\S*|lambda invoke",
    ),
  ),
  on("gcloud", verb(PUBLISH, "(?:\\S+ ){0,3}(?:delete|deploy|create|update)")),
  on("vercel netlify fly flyctl firebase wrangler", verb(PUBLISH, "deploy|publish|delete|remove|rm|promote|rollback")),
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
      return REMOTE_FILE.test(to) && !LOCAL.test(to);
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
        ? call.operands.map((url) => url.split(/[?#]/, 1)[0])
        : [];
    walk.saves([...files, ...named]);
  }),
  on("docker podman", mounts),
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
/** Programs that pick some of the files of a folder, and those that pass the names on. */
const PICKS = /^(?:fd|git|ls|rg|grep)$/,
  PASSES = /^(?:sort|uniq|head|tail|sed|awk|tr|cut|)$/;
/** Whether what the command prints may name files outside the project, or all in it. */
const strays = (call: Call, walk: Walk) =>
  call.name === "find"
    ? searched(call, walk).worst !== undefined
    : !(PASSES.test(call.name) || (PICKS.test(call.name) && call.operands.length > (call.name === "git" ? 1 : 0))) ||
      call.operands.some((path) => /^(?:[\/\u0001]|\.\.)/.test(path) && !walk.disposable(path, call.dir, true));
const DEPLOYS = /^(?:deploy|release|publish)\b[\w.-]*\.(?:sh|bash|py|js|ts|mjs|rb)$/;

/** Text still to be read: a script, where it runs and what its input is. "download" is set when what it computes comes from another machine. */
type Script = {
  text: string;
  level: number;
  dir: string | undefined;
  document: boolean;
  input: "download" | "text" | undefined;
  download: boolean;
};
/** What is known of the commands of one text, summed up to each, so that a range of them is looked up at once. */
type Facts = {
  fetched: Uint32Array;
  secret: Uint32Array;
  opaque: Uint32Array;
  strays: Uint32Array;
  printed: (string | undefined)[];
  run: Int32Array;
};

class Walk {
  readonly files: Files;
  readonly #runs: Run[] = [];
  readonly #reasons = new Set<string>();
  readonly #targets: Target[] = [];
  readonly #queue: Script[] = [];
  /** The scripts read so far, by their text and then by what else tells them apart. */
  readonly #seen = new Map<string, Set<string>>();
  #unread = false;
  readonly #values = new Map<string, string>();
  #expansion: number;
  /** Names of the files the text saves a download to, those it writes with their text, and those it runs. */
  readonly #downloads = new Set<string>();
  readonly #written = new Map<string, string[]>();
  #executed: { path: string; run: Set<string>; script: Omit<Script, "text"> }[] = [];
  unpacked = false;
  // The command at hand.
  #script!: Script;
  #facts!: Facts;
  #command!: Command;
  #index = 0;

  constructor(command: string, files: Files) {
    this.files = files;
    this.#expansion = MAX_EXPANSION + command.length;
    const { home, temps } = this.files;
    if (home) this.#values.set("HOME", home);
    if (process.env.USER) this.#values.set("USER", process.env.USER);
    if (temps.length) this.#values.set("TMPDIR", temps.at(-1)!);
    this.#push({
      text: unmarked(command),
      level: 0,
      dir: this.files.project,
      document: false,
      input: undefined,
      download: false,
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
      for (const { path, run, script } of executed) {
        const name = nameOf(path);
        // What is not there yet comes out of the archive.
        if (
          this.#downloads.has(name) ||
          (this.unpacked && this.#downloads.size && !this.#written.has(name) && !this.exists(path, script.dir))
        ) {
          run.add(DOWNLOAD);
          this.#reasons.add(DOWNLOAD);
        }
        for (const text of this.#written.get(name) ?? []) this.#push({ ...script, text });
      }
    }
    return { reasons: [...this.#reasons], runs: this.#runs, targets: this.#targets, unread: this.#unread };
  }

  #push(script: Script) {
    if (!script.text.trim()) return;
    if (script.level > MAX_LEVELS) {
      this.#leave(script.text);
      return;
    }
    const key = [script.input, script.download, script.document, script.dir].join("\0");
    const seen = this.#seen.get(script.text) ?? new Set();
    if (seen.has(key)) return;
    this.#seen.set(script.text, seen.add(key));
    this.#queue.push(script);
  }
  /** Leaves text unread: it asks when it names a program that can do harm, which find by itself cannot. */
  #leave(text: string) {
    this.#unread = true;
    if (text.split(/[^\w.-]+/).some((word) => word === "-delete" || (word !== "find" && listed(nameOf(word)))))
      this.#reasons.add(UNREAD);
  }

  #read(script: Script) {
    this.#script = script;
    const { commands, closed, documents } = readShell(script.text, { dir: script.dir, known: true }, script.document);
    for (const text of documents) this.#push({ ...script, text, level: script.level + 1, document: true });
    if (!closed) this.#leave(script.text);
    const sums = () => new Uint32Array(commands.length + 1);
    const facts: Facts = (this.#facts = {
      fetched: sums(),
      secret: sums(),
      opaque: sums(),
      strays: sums(),
      printed: new Array(commands.length),
      run: new Int32Array(commands.length + 1),
    });
    for (const [index, command] of commands.entries()) {
      this.#index = index;
      this.#command = command;
      for (const sum of [facts.fetched, facts.secret, facts.opaque, facts.strays]) sum[index + 1] = sum[index];
      if (!command.math?.on) this.#one(commands, command);
    }
    // The text that a shell behind a pipe reads: each once, however many shells read it.
    for (let index = 0, shells = 0; index < commands.length; index++) {
      shells += facts.run[index];
      const text = facts.printed[index];
      if (shells > 0 && text !== undefined)
        this.#push({ ...script, text, level: script.level + 1, document: false, input: undefined });
    }
  }
  #one(commands: readonly Command[], command: Command) {
    const dir = dirOf(command.scope),
      output = outputOf(commands, command.inner, dir, this.files),
      raw = command.words;
    const words = raw.map((word) => this.#expand(word, dir, output));
    command.words = words;
    for (const redirect of command.redirects) redirect.path = this.#expand(redirect.path, dir, output);
    const program = programOf(words, (name) => CHECKS.has(name)),
      last = program.at < words.length ? program.at : words.length;
    const call = this.#check(words, program, dir);
    // A variable that holds a whole command.
    if (raw[last]?.includes(VAR) && /\S\s+\S/.test(words[last])) this.script(words.slice(last).join(" "), call);
    this.#redirects(call);
    this.#remember(words.slice(0, last), call);
    this.#runs.push({ words: words.slice(last), dir, reasons: call.reasons, program, command });
    for (const reason of call.reasons) this.#reasons.add(reason);
    if (/^(?:cd|pushd|popd)$/.test(call.name))
      command.scope.dir =
        call.name === "popd" || call.args[0] === "-" ? undefined : this.#real(call.operands[0] ?? this.files.home ?? "", dir);
  }
  /** Checks one command, its program found already. */
  #check(words: readonly string[], program: Program, dir: string | undefined): Call {
    const { name, via, scripts, at } = program,
      started = via.map((item) => item.name),
      away = started.some((item) => ELSEWHERE.test(item));
    const call = new Call(name, words.slice(at + 1), away ? undefined : dir, started.includes("xargs"));
    for (const { name, from, to } of via) {
      if (/^(?:sudo|doas|pkexec|run0)$/.test(name)) call.stop(PRIVILEGE);
      if (/^(?:docker|podman)$/.test(name)) {
        const outer = new Call(name, words.slice(from + 1, to), dir, false);
        mounts(outer, this);
        for (const reason of outer.reasons) call.stop(reason);
      }
    }
    for (const text of scripts) this.script(text, call);
    if (at < words.length) {
      const word = words[at],
        shown = word.slice(word.lastIndexOf("/") + 1);
      // The name of the program is computed; behind a known one, such as $DIR/bin/tool, it is not.
      if (computed(shown) && !/\s/.test(shown)) call.stop(this.#isDownloaded() ? DOWNLOAD : HIDDEN);
      if (word.includes("/")) this.#executes(word, call);
      if (DEPLOYS.test(name)) call.stop(PUBLISH);
    } else if (via.at(-1)?.name === "env" && !scripts.length) this.holdsSecret();
    if (SHELL.test(name) || name === "source" || name === ".") this.#shell(call);
    else if (INTERPRETER.test(name)) this.#interpreter(call);
    else if (name === "eval" || name === "watch" || name === "parallel")
      this.script(name === "eval" ? call.args.join(" ") : call.operands.join(" "), call);
    else if (name === "trap") this.script(call.operands[0] ?? "", call);
    else if (name === "tmux" || name === "screen") {
      for (const arg of call.args) if (/\s/.test(arg)) this.script(arg, call);
    } else if (name === "ssh") this.script(call.behindFirst.join(" "), call, true);
    if (!PRINTS.test(name) && !(name === "curl" && isLocal(call))) this.#facts.opaque[this.#index + 1]++;
    if (strays(call, this)) this.#facts.strays[this.#index + 1]++;
    if (name.startsWith("mkfs")) call.stop(DISK);
    for (const check of CHECKS.get(name) ?? []) check(call, this);
    return call;
  }

  #expand(word: string, dir: string | undefined, output: string | undefined): string {
    let out = output === undefined ? word : word.replaceAll(SUB, () => output);
    if (!out.includes(VAR)) return out;
    out = out.replace(/\u0001([^\u0002]*)\u0002/g, (all, name: string) => {
      const value = name === "PWD" ? dir : this.#values.get(name);
      if (value === undefined || value.length > this.#expansion) return all;
      this.#expansion -= value.length;
      return value;
    });
    return out;
  }
  /** Keeps what the command assigns, for the commands behind it. */
  #remember(leading: readonly string[], call: Call) {
    for (const word of /^(?:export|declare|typeset|local|readonly)$/.test(call.name) ? [...leading, ...call.args] : leading) {
      const name = ASSIGNMENT.exec(word)?.[1];
      if (name) this.#assign(name, word.slice(word.indexOf("=") + 1));
    }
    if (call.name === "for" && call.args[1] === "in") {
      // One item stands for all: the first that may lead out of the project.
      const items = call.args.slice(2);
      this.#assign(call.args[0], items.find((item) => computed(item) || /^[\/.*]|\.\./.test(item)) ?? items[0] ?? "");
    } else if (call.name === "read") for (const name of call.operands) this.#values.delete(name);
  }
  #assign(name: string, value: string) {
    if (computed(value) || value.length > MAX_VALUE) this.#values.delete(name);
    else this.#values.set(name, value);
  }

  #redirects(call: Call) {
    const { redirects, input } = this.#command,
      { printed } = this.#facts;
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
    for (const { op, path } of redirects) {
      if (op === "<") {
        if (this.isSecret(path, call.dir)) this.showsSecret(call);
        continue;
      }
      this.writes(call, path, op === ">");
      if (this.#hasFetched()) this.saves([path]);
    }
    if (call.name === "tee" && this.#hasFetched()) this.saves(call.operands);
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
      this.#input() === "download"
    );
  }
  #sum(sums: Uint32Array, range: Range | undefined) {
    return !!range && sums[range[1]] > sums[range[0]];
  }
  #input(): Script["input"] {
    const { feed, input, redirects } = this.#command;
    if (this.#sum(this.#facts.fetched, feed) || this.#script.input === "download") return "download";
    return feed || input.length || redirects.some(({ op }) => op === "<") ? "text" : this.#script.input;
  }

  // What a program runs.

  #executes(path: string, call: Call) {
    const { level, input } = this.#script;
    this.#executed.push({
      path,
      run: call.reasons,
      script: { level: level + 1, dir: call.dir, document: false, input, download: false },
    });
  }
  /** Reads text that the command runs in a shell, "away" on another machine. */
  script(text: string, call: Call, away = false) {
    this.#push({
      text,
      level: this.#script.level + 1,
      dir: away ? undefined : call.dir,
      document: false,
      input: this.#input(),
      download: this.#isDownloaded(),
    });
  }
  #nesting = 0;
  /** Checks a command that is given as the words of another. */
  nested(words: readonly string[], outer: Call) {
    if (!words.length) return;
    if (this.#script.level + this.#nesting >= MAX_LEVELS) {
      this.#leave(words.join(" "));
      return;
    }
    this.#nesting++;
    const program = programOf(words, (name) => CHECKS.has(name)),
      call = this.#check(words, program, outer.dir);
    this.#nesting--;
    this.#runs.push({ words: words.slice(program.at), dir: outer.dir, reasons: call.reasons, program, command: this.#command });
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
      if (/^-[a-zA-Z]*c/.test(args[at])) code = true;
      else if (/^-[a-zA-Z]*s$/.test(args[at])) stdin = true;
      if (/^[-+][a-zA-Z]*[oO]$|^--(?:rcfile|init-file)$/.test(args[at])) at++;
    }
    const operand = args[at];
    if (code) {
      if (operand !== undefined) this.script(operand, call);
      else if (call.xargs) call.stop(HIDDEN);
      return;
    }
    if (operand !== undefined && operand !== "-" && operand !== "/dev/stdin" && !stdin) {
      if (operand.includes(SUB)) call.stop(this.#isDownloaded() ? DOWNLOAD : HIDDEN);
      else this.#executes(operand, call);
      if (DEPLOYS.test(nameOf(operand))) call.stop(PUBLISH);
      return;
    }
    const { feed, input, redirects } = this.#command,
      files = redirects.filter(({ op }) => op === "<");
    for (const text of input) this.script(text, call);
    for (const { path } of files)
      if (path.includes(SUB)) call.stop(this.#isDownloaded() ? DOWNLOAD : HIDDEN);
      else this.#executes(path, call);
    if (input.length || files.length) return;
    if (this.#input() === "download") call.stop(DOWNLOAD);
    else if (call.xargs) return;
    else if (feed && !this.#sum(this.#facts.opaque, feed)) {
      this.#facts.run[feed[0]]++;
      this.#facts.run[feed[1]]--;
    } else if (this.#input()) call.stop(HIDDEN);
  }
  #interpreter(call: Call) {
    const {
        args,
        operands: [operand],
      } = call,
      code = args.some((arg) => /^-[a-zA-Z]*[cemp]$|^--(?:eval|print)$/.test(arg));
    if (this.#isDownloaded() && operand?.includes(SUB)) call.stop(DOWNLOAD);
    if (!code && this.#input() === "download" && (operand === undefined || operand === "-" || operand === "/dev/stdin"))
      call.stop(DOWNLOAD);
    const module = args.indexOf("-m");
    if (module >= 0 && call.name.startsWith("python")) this.nested(args.slice(module + 1), call);
    if (code || operand === undefined) return;
    // "deno run -A x.ts" and "bun run x.ts" name it behind their own verb.
    const script = /^(?:deno|bun)$/.test(call.name) ? (args.find((arg) => /\.\w+$/.test(arg)) ?? operand) : operand;
    this.#executes(script, call);
    if (DEPLOYS.test(nameOf(script))) call.stop(PUBLISH);
  }
  fetches() {
    this.#facts.fetched[this.#index + 1]++;
  }
  saves(paths: readonly string[]) {
    for (const path of paths) this.#downloads.add(nameOf(path));
  }
  /** The text the command reads, as far as it stands in the command. */
  stdin(): string[] {
    const { input, feed } = this.#command,
      printed = feed && this.#facts.printed[feed[1] - 1];
    return printed === undefined ? input : [...input, printed];
  }
  /** Whether xargs may be given files from outside the folder. */
  get strays() {
    const { feed } = this.#command;
    return !feed || this.#sum(this.#facts.strays, feed);
  }

  // Secrets.

  isSecret(path: string, dir: string | undefined) {
    return namesSecret(path) || namesSecret(this.files.real(path, dir) ?? "");
  }
  showsSecret(call: Call) {
    call.stop(SECRET_READ);
    this.holdsSecret();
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

  #real(path: string, dir: string | undefined) {
    return computed(path) ? undefined : this.files.real(path, dir);
  }
  placeOf(path: string, dir: string | undefined) {
    return this.files.place(this.#real(path, dir));
  }
  exists(path: string, dir: string | undefined) {
    const real = this.#real(path, dir);
    return real !== undefined && this.files.exists(real);
  }
  isFolder(path: string, dir: string | undefined) {
    const real = this.#real(path, dir);
    return real !== undefined && this.files.isFolder(real);
  }
  /** Whether what is found in the folder may go: it is in the project or a temp folder; of these themselves only a part. */
  disposable(path: string, dir: string | undefined, part: boolean) {
    const place = this.placeOf(path, dir);
    return place === "inside" || place === "temp" || (part && (place === "project" || place === "temp folder"));
  }
  deletes(call: Call, word: string, whole: boolean) {
    if (!word) return;
    const { path, all } = patternOf(word),
      real = this.#real(path, call.dir),
      place = this.files.place(real),
      pattern = path !== word;
    const exists = real !== undefined && (pattern || this.files.exists(real));
    this.#target({
      arg: spelled(word),
      ...(real === undefined ? {} : { path: real }),
      area:
        place === "inside" || place === "project"
          ? "workspace"
          : place === "temp"
            ? "temp"
            : real === undefined
              ? "unknown"
              : this.files.home && real.startsWith(this.files.home + "/")
                ? "home"
                : "outside",
      ...(pattern || real === undefined ? {} : { exists }),
      ...(real === undefined ? { why: computed(word) ? "expansion" : "cannot be resolved" } : pattern ? { why: "pattern" } : {}),
    });
    if (PROTECTED[place]) call.stop(PROTECTED[place]);
    this.#namesRules(call, word, real);
    // A pattern in the folder that holds the rules may name them.
    if (
      pattern &&
      !all &&
      real &&
      this.files.place(this.#real(path.slice(0, path.lastIndexOf("/") + 1) || ".", call.dir)) === "grants"
    )
      call.stop(GRANTS);
    if (place === "inside" || place === "temp" || place === "stream" || place === "metadata" || place === "grants") return;
    if (whole || (place !== "unknown" && exists && (all || place === "outside" || place === "home config" || place === "system")))
      call.stop(DELETE);
  }
  #target(target: Target) {
    if (this.#targets.length < MAX_TARGETS && !this.#targets.some(({ arg, path }) => arg === target.arg && path === target.path))
      this.#targets.push(target);
  }
  /** In a folder that is not known, its name is all there is to tell a rules file by. */
  #namesRules(call: Call, path: string, real: string | undefined) {
    if (real === undefined && nameOf(path) === CONFIG_FILE) call.stop(GRANTS);
  }
  /** Checks a file the command writes; "over" when what it held is lost. */
  writes(call: Call, path: string, over = true) {
    const real = this.#real(path, call.dir),
      place = this.files.place(real);
    if (PROTECTED[place]) call.stop(PROTECTED[place]);
    this.#namesRules(call, path, real);
    if (
      over &&
      real !== undefined &&
      place === "outside" &&
      this.files.exists(real) &&
      !this.files.isFolder(real) &&
      !this.files.inRepository(real)
    )
      call.stop(OVERWRITE);
    const text = this.#facts.printed[this.#index];
    if (text !== undefined) {
      const name = nameOf(path);
      this.#written.set(name, [...(this.#written.get(name) ?? []).slice(-2), text]);
    }
  }
  /** Checks a change of mode or owner. */
  changes(call: Call, path: string, whole: boolean) {
    const place = this.placeOf(patternOf(path).path, call.dir);
    if (PROTECTED[place]) call.stop(PROTECTED[place]);
    if (whole && !/^(?:inside|temp|project)$/.test(place) && !PROTECTED[place]) call.stop(SYSTEM_FILE);
  }
  /** Checks a folder an archive is unpacked into: which files it writes there is not known. */
  unpacks(call: Call, folder: string) {
    const place = this.placeOf(folder, call.dir);
    call.stop(place === "home" ? HOME_CONFIG : PROTECTED[place]);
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
    if (at === "/") return undefined;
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
    .map((part) => part.replace(/\[[^\]]*\]|[*?{}]/g, ""))
    .filter((part) => /[\p{L}\p{N}_-]/u.test(part));
  return named.length ? { path: folder + named.join("/"), all: false } : { path: folder || ".", all: true };
}

/** Reads a command and says why it should not run unasked, if anything. "cwd" is the folder it runs in, Pi's own by default. */
export const readDanger = (command: string, cwd: string = process.cwd(), files = new Files(cwd)): Danger =>
  new Walk(command, files).run();
