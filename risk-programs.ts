/** Program rules: the risky patterns, the code runners, fetchers and writers, and the per-program option tables. */
import { posix } from "node:path";
import { DISK_SYSTEM, MAY_DEPLOY, PRIVILEGE, PUBLISH } from "./risk-reasons.ts";
import { ASSIGNMENT, BARE_REDIRECT, type Command, FOLDS, OUTPUT, REDIRECT, type Runner, SUBSTITUTED, type Seen, XARGS_INPUT, baseName, computed, foldCase, lex, names, optionValues, peel, programName, programOf, start, stdinFrom, unredirected, unseen } from "./risk-shell.ts";
import { type Cwd, homeRoots, inWorkspace, insideTemp, normalized, noteDeletion, withinFolded } from "./risk-paths.ts";

/**
 * Global options before a subcommand, each with an optional value word (`-chdir=infra`, `+nightly`, `-a app`), so
 * `terraform -chdir=x destroy` reads as `terraform destroy`. A value taken for the subcommand only makes more match.
 */
const OPTS = String.raw`(?:\s+[-+]\S+(?:\s+(?![-+])\S+)?)*`;
const risky = (source: string, flags?: string) => new RegExp(source.replaceAll("<opts>", OPTS).replaceAll("<repo>", String.raw`(?:\s+(?:-R|--repo)(?:\s+|=)[^\s-]\S*)*`), flags);
/** The home directory as a mount source names it: `~`, `$HOME`, `${HOME}` or its absolute path, read from HOME at each check as the other home rules are. */
const homeSource = (home = process.env.HOME?.replace(/\/*$/, "")) => String.raw`~|\$HOME|\$\{HOME\}` + (home ? `|${home.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}` : "");
/**
 * A container given the host: the Docker socket, /etc or the home directory mounted (by -v or --mount), the host's process
 * or network namespace, or all capabilities. Built for HOME at each check, so it is tested beside RISKY, not in it.
 * Case-insensitive: Docker takes `cap_sys_admin` and `CAP_SYS_ADMIN` alike, and macOS paths ignore case.
 */
export const hostMountPattern = (home = homeSource()) =>
  risky(
    String.raw`^(?:docker|podman)<opts>\s+(?:container\s+)?(?:run|create)\b.*(?:\s(?:-v\s*=?\s*|--volume(?:\s+|=))(?:/var/run/docker\.sock|/etc|${home})(?::|/|\s|$)|\s--mount(?:\s+|=)\S*(?:source|src)=(?:/var/run/docker\.sock|/etc|${home})(?:,|/|\s|$)|\s--(?:pid|net|network)(?:\s+|=)host(?=\s|$)|\s--cap-add(?:\s+|=)(?:CAP_)?(?:SYS_ADMIN|ALL)\b)`,
    "i");
/** A container option with the paths it names folded, and macOS's `/private` left out, so that `//etc` and `/private/etc` read as `/etc`; a folder above home, which holds it, reads as home. */
export const foldMounts = (arg: string) => arg.replace(/(^(?:-v)?|[=,])(\/[^:,]*)/g, (_, before: string, path: string) => {
  const folded = posix.normalize(path), homes = homeRoots();
  return before + (homes.some((home) => withinFolded(folded, home)) ? homes[0] : folded.replace(/^\/private(?=\/(?:etc|var)(?:\/|$))/i, ""));
});
/** Tested on one simple command, from its program on. git, rm and the programs below have their own checks. */
export const RISKY: readonly [RegExp, string][] = [
  [/^(?:sudo|sudoedit|doas|pkexec|su|run0)\b/, PRIVILEGE],
  [/^(?:mkfs\S*|shutdown|reboot|halt|poweroff|diskutil|fdisk|launchctl|systemctl)\b/, DISK_SYSTEM],
  // Every pr, issue, repo, gist and label subcommand but the ones that only read or change the local checkout. gh takes
  // its options, -R included, before the group and before the verb. A release, secret or
  // variable verb counts unless it surely only reads: after another option than -R, a read verb may be that option's value.
  [risky(String.raw`^gh<opts>\s+(?:release(?!<repo>\s+(?:list|ls|view|download|verify|verify-asset)(?:\s|$))|(?:secret|variable)(?!<repo>\s+(?:list|ls|get)(?:\s|$))|workflow<opts>\s+run|run<opts>\s+(?:cancel|rerun|delete)|pr<opts>\s+(?:merge|close|reopen|ready|lock)|issue<opts>\s+(?:delete|transfer|close|lock)|repo<opts>\s+(?:create|delete|edit|rename|archive|unarchive|fork|sync)|gist<opts>\s+delete|label<opts>\s+delete)\b`), PUBLISH],
  [risky(String.raw`^(?:cargo<opts>\s+(?:publish|yank|owner)|twine<opts>\s+upload|gem<opts>\s+push|(?:uv|poetry|pdm|hatch|flit)<opts>\s+publish|(?:docker|podman)<opts>\s+(?:push|image\s+push|manifest\s+push|(?:buildx<opts>\s+)?(?:build|bake)\b.*\s--push(?!=false)(?=[\s=]|$))|(?:terraform|tofu)<opts>\s+(?:apply|destroy|import|taint|state\s+(?:rm|mv|push))|pulumi<opts>\s+(?:up|destroy)|vercel(?:<opts>\s+(?:deploy|--prod|rm|remove|promote|rollback|alias)|$)|(?:netlify|fly|flyctl|firebase|wrangler)<opts>\s+(?:deploy|publish|delete))\b`), PUBLISH],
  [/^(?:crontab(?!\s+-l$)|defaults\s+(?:-currentHost\s+)?(?:write|delete|import|rename)|nvram|csrutil|spctl|tccutil|pmset|networksetup|systemsetup|dscl|kextload|kextunload|sysctl\s+-w)\b/, DISK_SYSTEM],
  [/^brew\s+services\b/, DISK_SYSTEM],
  [/^(?:rails|rake)\b.*\sdb:(?:drop|reset)(?::|\s|$)|^prisma(?:@\S+)?\s+(?:migrate\s+reset\b|db\s+push\b.*\s--force-reset\b)/, "deleting data"],
  // Scripts named for a release, alone or as one `:` part (`deploy:prod`): the judge or a person decides whether this run may ship.
  // shortcut: `deploy-prod` and the like pass, so a misnamed deploy script is not asked about; widen if one is seen.
  [risky(String.raw`^(?:(?:npm|pnpm|yarn|bun)<opts>\s+(?:run(?:-script)?<opts>\s+)?|make<opts>\s+)(?:\S+:)?(?:deploy|release|publish)(?::\S+)?(?:\s|$)`), MAY_DEPLOY],
  // A container with the host's privileges or its root directory mounted reaches everything the host does.
  [risky(String.raw`^(?:docker|podman)<opts>\s+(?:container\s+)?(?:run|create)\b.*(?:\s--privileged\b|\s(?:-v\s*=?\s*|--volume(?:\s+|=))/(?::|\s|$)|\s--mount(?:\s+|=)\S*(?:source|src)=/(?:,|\s|$))`), PRIVILEGE],
  [risky(String.raw`^(?:docker|podman)<opts>\s+(?:(?:system|volume|image|container|network|builder)\s+prune|volume\s+rm|compose<opts>\s+down\b.*\s(?:-v|--volumes)\b)`), "deleting data"],
  [/^(?:dropdb|dropuser)\b|^redis-cli\b.*\s(?:flushall|flushdb)\b|^(?:psql|mysql|mariadb|sqlite3)\b.*\b(?:drop\s+(?:table|database|schema)|truncate\s|delete\s+from)\b/i, "deleting data"],
  [/^alias\b/, "defining an alias"],
];
/** Destructive statements a database client reads from a heredoc or here-string: the argument-only pattern in RISKY cannot see them. */
export const DELETING_STDIN = /\b(?:drop\s+(?:table|database|schema)|truncate\s|delete\s+from|flushall|flushdb)\b/i;
/** Programs that run their arguments, or the text they read, as shell code. */
export const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish", "eval", "ssh", "su", "source", ".", "watch", "script", "parallel", "trap"]);
/**
 * Tools that run a command given in their later words, after the subcommand named here ("" when there is none), as
 * `uv run git push` or `docker exec box rm -rf /`. Their options are not modelled, so every later tail is checked as a
 * command and every later word holding a space as a script (`nix-shell --run 'git push'`), in an unknown directory.
 * Only a program known to take data (`uv run pytest`) is checked alone.
 * shortcut: a fixed list; a runner not named here passes its command unchecked. Add one when a new runner shows up.
 */
export const RUNNERS: Readonly<Record<string, readonly string[]>> = {
  bundle: ["exec"], uvx: [""], pipx: ["run"], pnpx: [""],
  uv: ["run", "tool"], poetry: ["run"], pipenv: ["run"], pdm: ["run"], hatch: ["run"], rye: ["run"], conda: ["run"], mamba: ["run"], micromamba: ["run"], pixi: ["run", "exec"],
  pnpm: ["exec", "dlx"], yarn: ["exec", "dlx"], bun: ["exec", "run"], cargo: ["run"],
  "cross-env": [""], "cross-env-shell": [""], dotenv: [""], dotenvx: ["run"], direnv: ["exec"], mise: ["exec", "x"], asdf: ["exec"], rtx: ["exec"], volta: ["run"], fnm: ["exec"], nvm: ["exec", "run"], rbenv: ["exec"], pyenv: ["exec"],
  "nix-shell": [""], nix: ["shell", "develop", "run"], devbox: ["run"], docker: ["exec", "run"], podman: ["exec", "run"], kubectl: ["exec", "run", "debug"], oc: ["exec", "rsh"],
  "ssh-agent": [""], chronic: [""], arch: [""], unshare: [""], chroot: [""], "systemd-run": [""], firejail: [""], fakeroot: [""], proxychains: [""], proxychains4: [""], torsocks: [""], tsocks: [""],
  watchexec: [""], entr: [""], hyperfine: [""], strace: [""], ltrace: [""], valgrind: [""], gdb: [""], lldb: [""], sg: [""], newgrp: [""], runuser: [""], "start-stop-daemon": [""],
  tmux: ["new-session", "new", "new-window", "neww", "split-window", "splitw", "send-keys", "send", "respawn-pane", "run-shell", "run"], screen: [""], dtach: [""], abduco: [""], expect: [""],
  op: ["run"], "aws-vault": ["exec"], doppler: ["run"], infisical: ["run"], envchain: [""], chamber: ["exec"], "with-contenv": [""], "s6-setuidgid": [""], "su-exec": [""], gosu: [""], setpriv: [""],
};
/** Interpreters: programs that run the code they read from a script, their input or a substitution. */
const INTERPRETERS = [/^python[\d.]*$/, /^(?:node|nodejs|bun)$/, /^deno$/, /^perl$/, /^ruby$/, /^php$/, new RegExp("^(?:lua|osascript|Rscript)$", FOLDS ? "i" : ""), /^(?:pwsh|powershell)$/i];
/** git options before the subcommand that take the next word as their value; `--exec-path` takes one only after `=`. */
export const GIT_VALUED = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--config-env", "--super-prefix"]);
/** kubectl and helm subcommands, the ones that change a cluster first; the first one named is the subcommand. */
const KUBE_CHANGE = new Set(["delete", "apply", "create", "replace", "patch", "edit", "scale", "drain", "cordon", "uncordon", "taint", "label", "annotate", "set", "expose", "run", "autoscale", "rollout"]);
const KUBE_VERBS = new Set([
  ...KUBE_CHANGE,
  "get",
  "describe",
  "logs",
  "top",
  "explain",
  "api-resources",
  "api-versions",
  "version",
  "config",
  "diff",
  "auth",
  "port-forward",
  "exec",
  "cp",
  "attach",
  "wait",
  "events",
  "cluster-info",
  "kustomize",
  "proxy",
  "debug",
  "completion",
  "plugin",
  "certificate"
]);
const HELM_CHANGE = new Set(["install", "upgrade", "uninstall", "delete", "rollback", "push"]);
const HELM_VERBS = new Set([
  ...HELM_CHANGE,
  "list",
  "ls",
  "template",
  "status",
  "get",
  "show",
  "search",
  "repo",
  "lint",
  "version",
  "history",
  "dependency",
  "package",
  "pull",
  "env",
  "test",
  "plugin",
  "registry",
  "create",
  "verify",
  "completion"
]);
const GCLOUD_CHANGE = new Set(["delete", "deploy", "create", "update", "set-iam-policy", "add-iam-policy-binding", "remove-iam-policy-binding"]);
/** kubectl and helm options whose next word is a value, so a namespace named like a subcommand (`-n test`) is not taken for one. */
const KUBE_VALUED = /^(?:-n|--namespace|--context|--kube-context|--kubeconfig|--cluster|--user|--as|-s|--server)$/;
/** An aws operation that changes something: the verb of a hyphenated one (`run-instances`), or `publish` and `invoke` whole. */
const AWS_CHANGE = /^(?:(?:delete|terminate|put|update|create|modify|remove|stop|start|reboot|deregister|register|detach|attach|revoke|authorize|invoke|publish|send|run|purge|disable|enable|reset|restore|cancel|associate|disassociate|tag|untag|add|set|import|execute)-[a-z]|(?:publish|invoke)$)/;
/** npm-style options before the subcommand that take the next word as their value. */
export const PM_VALUED = /^(?:-C|--cwd|--dir|--prefix|-w|--workspace|--filter|-F|-p|--package|-c|--call|--cache|--registry|--userconfig|--globalconfig|--loglevel|--node-options|--script-shell|--shell|--location|--tag)$/;

/** Variables that make the program they are set for run other code: an ssh or diff command, a preloaded library. */
const CODE_VARIABLE = /^(?:GIT_SSH(?:_COMMAND)?|GIT_PROXY_COMMAND|GIT_EXTERNAL_DIFF|GIT_ASKPASS|SSH_ASKPASS|GIT_EXEC_PATH|GIT_CONFIG_(?:COUNT|PARAMETERS|GLOBAL|SYSTEM|KEY_\d+|VALUE_\d+)|LD_PRELOAD|LD_AUDIT|LD_LIBRARY_PATH|DYLD_\w+|BASH_ENV|PROMPT_COMMAND|PERL5OPT|PYTHONSTARTUP|RUBYOPT)\+?=/;
/** ENV names a file only a POSIX shell runs; to any other program it is a plain setting (`ENV=test npm test`). */
export const shellEnv = (word: string) => /^ENV\+?=/.test(word);
/** True when a command exports an ENV set before (`export ENV`, `typeset -x ENV`), for any later shell to read. */
export const exportsEnv = (name: string, args: readonly string[]) => args.includes("ENV") && (name === "export" || (/^(?:declare|typeset|local|readonly)$/.test(name) && args.some((arg) => /^-[a-zA-Z]*x/.test(arg))));
/** `set -a` and `set -o allexport`: every later assignment is exported. */
export const setsAllExport = (words: readonly string[]) => programOf(words) === "set" && words.slice(start(words) + 1).some((arg) => arg === "allexport" || /^-[a-zA-Z]*a/.test(arg));
/** True when a word of `words`, or a script in one, names a shell that may read ENV. */
export const namesShell = (words: readonly string[]) => /(?:^|[\s\/;&|('"])(?:ba|da|a|k|mk|pdk|z)?sh(?=$|[\s;&|)'"])/.test(foldCase(words.join(" ")));
/** NODE_OPTIONS only loads code with these flags; a memory limit is routine. */
export const codeVariable = (word: string) => CODE_VARIABLE.test(word) || /^NODE_OPTIONS\+?=(?:.*\s)?(?:-r|--require|--import|--loader|--experimental-loader)(?:[\s=]|$)/.test(word);

/** ssh options that take the next word as their value. */
const sshOption = (arg: string) => /^-[a-zA-Z\d]*?([BbcDEeFIiJLlmOoPpQRSWw])([^]*)$/.exec(arg);
export const sshTakesValue = (arg: string) => sshOption(arg)?.[2] === "";
// Windows spells programs with .exe in any case: PowerShell.EXE is powershell.
export const interpreterOf = (name: string) => INTERPRETERS.find((program) => program.test(name.replace(/\.exe$/i, "")));

export function rmRisk(args: readonly string[], cwd: Cwd) {
  const targets: string[] = [];
  let forced = false, operands = false;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (!operands && arg === "--") operands = true;
    else if (REDIRECT.test(arg)) { if (BARE_REDIRECT.test(arg)) index++; }
    else if (!operands && arg.startsWith("-")) forced ||= /^-[a-zA-Z]*[rRf]/.test(arg) || computed(arg) || names(arg, "--recursive", "--force");
    else targets.push(arg);
  }
  noteDeletion(targets, cwd);
  // Removing scratch entries under the temp directory, or a named path inside the workspace, is routine; any other target still needs a person.
  const routine = (target: string) => insideTemp(target) || inWorkspace(target, cwd);
  if (forced && !(targets.length && targets.every(routine))) return "recursive or forced rm";
  // An expansion or glob may become `-rf` or several paths when it runs.
  if (targets.some((target) => computed(target) && !routine(target))) return "rm with computed arguments";
  return undefined;
}

/** Git options whose value runs as a shell command, by subcommand. `glued` options take a value only when attached (`-Ocmd`, `--opt=cmd`). */
const GIT_SHELL_OPTIONS: Readonly<Record<string, { short?: string; longs: readonly string[]; glued?: boolean }>> = {
  rebase: { short: "x", longs: ["--exec"] },
  difftool: { short: "x", longs: ["--extcmd"] },
  grep: { short: "O", longs: ["--open-files-in-pager"], glued: true },
  fetch: { longs: ["--upload-pack"] },
  pull: { longs: ["--upload-pack"] },
  clone: { short: "u", longs: ["--upload-pack"] },
  "ls-remote": { longs: ["--upload-pack", "--exec"] },
  push: { longs: ["--receive-pack", "--exec"] },
};

/** The values of the options of `sub` that run a command, in every form: `-x cmd`, `-xcmd`, `--opt=cmd`, `--opt cmd`, a unique `--opt` prefix. */
export function gitShellValues(sub: string, rest: readonly string[]): string[] {
  const spec = Object.hasOwn(GIT_SHELL_OPTIONS, sub) ? GIT_SHELL_OPTIONS[sub] : undefined;
  const values: string[] = [];
  if (!spec) return values;
  for (let index = 0; index < rest.length; index++) {
    const arg = rest[index];
    if (arg === "--") break;
    if (arg.startsWith("--")) {
      if (!names(arg, ...spec.longs)) continue;
      const eq = arg.indexOf("=");
      if (eq >= 0) values.push(arg.slice(eq + 1));
      else if (!spec.glued && index + 1 < rest.length) values.push(rest[++index]);
    } else if (spec.short && /^-[a-zA-Z]/.test(arg)) {
      const at = arg.indexOf(spec.short, 1);
      if (at < 0) continue;
      if (at + 1 < arg.length) values.push(arg.slice(at + 1));
      else if (!spec.glued && index + 1 < rest.length) values.push(rest[++index]);
    }
  }
  return values;
}

/** aws options whose next word is their value, so it is no operand. */
const AWS_VALUED = /^--(?:region|profile|endpoint-url|output|query|acl|sse|sse-c|sse-kms-key-id|storage-class|exclude|include|cache-control|content-type|content-encoding|content-disposition|content-language|metadata|metadata-directive|expires|grants|website-redirect|source-region|page-size|cli-read-timeout|cli-connect-timeout|ca-bundle|color|expected-size|follow-symlinks|checksum-algorithm)$/;
/** Cluster and cloud commands that change remote state, told by whole words so a quoted filter naming a verb passes. */
export function remoteChange(name: string, args: readonly string[]) {
  if (name === "kubectl" || name === "oc") {
    const at = args.findIndex((arg, index) => KUBE_VERBS.has(arg) && !KUBE_VALUED.test(args[index - 1] ?? ""));
    return at >= 0 && KUBE_CHANGE.has(args[at]) && !(args[at] === "rollout" && /^(?:status|history)$/.test(args[at + 1] ?? ""));
  }
  if (name === "helm") { const verb = args.find((arg, index) => HELM_VERBS.has(arg) && !KUBE_VALUED.test(args[index - 1] ?? "")); return verb !== undefined && HELM_CHANGE.has(verb); }
  if (name === "gcloud") return args.some((arg) => GCLOUD_CHANGE.has(arg));
  if (name === "aws") {
    const s3 = args.indexOf("s3");
    let verb: string | undefined, rest: readonly string[] = [];
    if (s3 >= 0) {
      for (let i = s3 + 1; i < args.length; i++) {
        const arg = args[i];
        if (arg.startsWith("-")) { if (AWS_VALUED.test(arg)) i++; continue; }
        verb = arg;
        rest = args.slice(i + 1);
        break;
      }
    }
    if (verb === "rm" || verb === "rb" || verb === "mv") return true;
    // The destination is the last operand once the values of options like --region are set aside.
    const operands = rest.filter((arg, index, list) => !arg.startsWith("-") && !AWS_VALUED.test(list[index - 1] ?? ""));
    if ((verb === "cp" || verb === "sync") && operands.at(-1)?.startsWith("s3://")) return true;
    return args.some((arg) => AWS_CHANGE.test(arg));
  }
  return false;
}

/** deno's subcommands that run code, so the first one is found past global options and their values (`deno -L debug eval x`). */
const DENO_RUNS = new Set(["run", "eval", "install", "x", "repl", "serve", "test", "bench", "task", "compile"]);
/** deno's words from its subcommand on; none when no word before a script operand is a subcommand. */
const denoArgs = (args: readonly string[]) => { const at = args.findIndex((arg) => DENO_RUNS.has(arg)); return at < 0 ? [] : args.slice(at); };
/** True when the words after the program are surely its data, no command or task: pytest's, and those of a script file or of code on the command line. */
const takesData = ([program = "", ...args]: readonly string[]) => program === "pytest" || shellScript(program, args) !== undefined
  || (/^(?:python[\d.]*|node)$/.test(program) && ((args[0] === "-m" && args[1] === "pytest") || inputIsData(args, program)));
/** The words of a runner that hold the command it runs: each of the first `count` may start it (`uv run git push` gives `git push`, two). The callers cut the tails, as copies of all of them at every level of a nesting fill the memory. */
export function runnerTails(name: string, args: readonly string[]): { rest: readonly string[]; count: number } {
  const runner = Object.hasOwn(RUNNERS, name) ? RUNNERS[name] : undefined;
  if (!runner) return { rest: [], count: 0 };
  const sub = runner.includes("") ? 0 : args.findIndex((arg) => runner.includes(arg)) + 1;
  if (sub === 0 && !runner.includes("")) return { rest: [], count: 0 };
  const rest = unredirected(args.slice(sub));
  // These run the word right after the subcommand; an option or an expansion there leaves the command's place unknown.
  if (/^(?:uv|poetry|pipenv|pdm|pnpm)$/.test(name) && sub === 1 && /^(?:run|exec)$/.test(args[0]) && takesData(rest)) return { rest, count: 1 };
  return { rest, count: rest.length };
}
/** Options of shells and interpreters that take the next word as their value (`-o pipefail`, `-W ignore`), so it is no script. */
export const valuedOption = (program: string, word: string) => SHELLS.has(program) ? /^(?:[-+][a-zA-Z]*[oO]|--rcfile|--init-file|--emulate)$/.test(word)
  : /^python/.test(program) ? /^-[a-zA-Z]*[WX]$/.test(word)
  : /^(?:node|nodejs|bun)$/.test(program)
    ? /^(?:--input-type|-r|--require|--import|--loader|--experimental-loader|-C|--conditions|--title|--env-file|--env-file-if-exists|--watch-path|--redirect-warnings|--disable-warning)$/
    .test(word) || (program === "bun" && /^--(?:cwd|preload)$/.test(word))
  : program === "deno" ? /^(?:-c|--config|-L|--log-level|--import-map|--ext)$/.test(word)
  : program === "perl" ? /^-[a-zA-Z]*I$/.test(word)
  : program === "ruby" ? /^-[a-zA-Z]*[IrCE]$/.test(word)
  : program === "php" ? /^-[a-zA-Z]*[cdtz]$/.test(word)
  : program === "lua" ? /^-[a-zA-Z]*l$/.test(word) : false;
/** Options of interpreters that surely leave the next word alone and read no code from the input. One not listed may take the script's place. */
const PLAIN_OPTIONS: readonly [RegExp, RegExp][] = [
  [/^python/, /^-[bBdEIOPqRsStuvx]*(?:[bBdEIOPqRsStuvx]|[WX].+)$/],
  [/^(?:node|nodejs)$/, /^-c$/],
  [/^bun$/, /^(?:-b|--(?:bun|silent|smol|hot|watch|no-install|if-present))$/],
  [/^deno$/, /^-[AqRWNES]+$/],
  [/^ruby$/, /^-(?:[aclnpsSUvwy]+|W[0-2]?|0[0-7]*|K\w|x|[rIEFxi].+)$/],
  [/^perl$/, /^-(?:(?:[acnpstTwWX]|l[0-7]*|0(?:x[\da-fA-F]+|[0-7]*))+|[Ci].*|[MmIF].+)$/],
  [/^php$/, /^-[nqf]$/],
];
const plainOption = (program: string, word: string) => /^--[\w-]+=/.test(word) || PLAIN_OPTIONS.some(([name, options]) => name.test(program) && options.test(word));
/** A shell's or interpreter's own options, before its script operand, and that operand (undefined when none). */
export function ownOptions(program: string, args: readonly string[]) {
  // deno's subcommand comes first: `deno run -` reads its input, `deno eval x` runs x.
  if (program === "deno" && /^(?:run|eval)$/.test(denoArgs(args)[0] ?? "")) args = denoArgs(args).slice(1);
  // So does bun's `run`, past its flags.
  if (program === "bun") { const run = args.findIndex((arg) => !plainOption(program, arg)); if (args[run] === "run") args = [...args.slice(0, run), ...args.slice(run + 1)]; }
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--") return { options: args.slice(0, index), script: args[index + 1] };
    if (arg === "-" || (!arg.startsWith("-") && !arg.startsWith("+"))) return { options: args.slice(0, index), script: arg };
    if (valuedOption(program, arg)) index++;
  }
  return { options: args, script: undefined };
}
/**
 * The script file a shell surely runs (`bash -x build.sh release`), whose later words are its arguments. Undefined for `-c`, `-s`,
 * an option not known here, or a script that is computed or not spelled as a file.
 */
export function shellScript(program: string, args: readonly string[]) {
  if (!/^(?:ba|z|da|k)?sh$/.test(program)) return undefined;
  const { options, script } = ownOptions(program, args);
  const known = options.every((arg, index) => /^[-+][abefhklmnuvxilETPoO]+$/.test(arg) || /^--(?:norc|noprofile|login|posix|rcfile|init-file)$/.test(arg) || valuedOption(program, options[index - 1] ?? ""));
  return known && script !== undefined && /[./]/.test(script) && !computed(script) && !/^\/(?:dev|proc)\//.test(posix.normalize(script)) ? script : undefined;
}
/** A script named like the input's device, also by a relative path: `cd /dev && python3 ./stdin`. */
const STDIN_FILE = /(?:^|\/)(?:stdin|fd\/\d+)$/;
/** True when a shell or interpreter reads its code from its input: no script operand, or `-`, `/dev/stdin`, `sh -s`. */
export function readsInput(words: readonly string[], program: string) {
  const { options, script } = ownOptions(program, unredirected(words));
  // An interpreter's long option this does not know may take the next word as its value (`node --icu-data-dir /tmp`).
  const unknownValue = !SHELLS.has(program) && script !== undefined && /^--[^=]+$/.test(options.at(-1) ?? "") && !plainOption(program, options.at(-1)!);
  // An option's value names the input as code to load (`node -r /dev/stdin a.js`).
  if (!SHELLS.has(program) && options.some((arg) => STDIN_FILE.test(posix.normalize(arg.slice(arg.indexOf("=") + 1))))) return true;
  // `.` and `source` need a file; with none they read nothing (`jq .` under a runner is jq's filter).
  if ((program === "." || program === "source") && script === undefined) return false;
  return unknownValue || script === undefined || script === "-" || STDIN_FILE.test(posix.normalize(script)) || (SHELLS.has(program) && options.some((arg) => /^-[a-zA-Z]*s[a-zA-Z]*$/.test(arg)));
}

/**
 * True when an interpreter surely takes its code from a script file or its own code option, so its input is that code's
 * data (`node cli.js <<EOF`). Anything less plain is not sure: a computed or device script, an option not known here, which may
 * take the script as its value or read the input, a module that may run its input (`python3 -m code`), or a subcommand.
 */
export function inputIsData(words: readonly string[], program: string) {
  if (!/^(?:python[\d.]*|node|nodejs|bun|deno|ruby|perl|php)$/.test(program) || readsInput(words, program)) return false;
  const args = unredirected(words), { options, script } = ownOptions(program, args);
  if (script === undefined || script === "-" || /^\/(?:dev|proc)\//.test(posix.normalize(script))) return false;
  const python = program.startsWith("python"), last = options.at(-1) ?? "";
  const module = python && /^-[bBdEIOPqRsSuvx]*m$/.test(last);
  const code = python
    ? /^-[bBdEIOPqRsSuvx]*c$/.test(last)
    : /^(?:node|nodejs|bun)$/.test(program)
      ? /^(?:-e|-p|-pe|--eval|--print)$/.test(last)
      : program === "php"
        ? last === "-r"
        : /^(?:ruby|perl)$/.test(program) && /^-[aclnpsw0-9]*e$/.test(last);
  // A long option before another option took no script; only the last one can.
  const known = options.every((arg, index) => valuedOption(program, arg) || valuedOption(program, options[index - 1] ?? "") ? !/^\/(?:dev|proc)\//.test(posix.normalize(arg))
    : (index === options.length - 1 && (module || code)) || plainOption(program, arg) || (/^--[\w-]+$/.test(arg) && arg !== "--interactive" && index < options.length - 1));
  if (!known) return false;
  if (module) return script === "json.tool";
  return code || !computed(script) && /[./]/.test(script);
}

/** The number of `words` and of each of its tails, by where the tail starts. */
function numbered(words: readonly string[], { ids }: Seen): number[] {
  const found = new Array<number>(words.length + 1).fill(0);
  for (let index = words.length - 1; index >= 0; index--) {
    const key = `${found[index + 1]} ${words[index]}`;
    let id = ids.get(key);
    if (id === undefined) ids.set(key, id = ids.size + 1);
    found[index] = id;
  }
  return found;
}

/**
 * What runs code in `words`, past any wrappers: a shell, an interpreter or a file run by its path, with the words after
 * it, so `timeout 30 bash -s` gives bash and `-s`.
 */
export function codeRunner(command: readonly string[], seen = unseen(), id = numbered(command, seen)[0]): Runner | undefined {
  if (!seen.runners.has(id)) seen.runners.set(id, findRunner(command, seen));
  return seen.runners.get(id);
}
function findRunner(command: readonly string[], seen: Seen): Runner | undefined {
  const peeled = peel(command);
  if (peeled) {
    const at = start(peeled.words), word = peeled.words[at], { scripts } = peeled;
    // A wrapper's script (`flock f -c '...'`) runs code too, with the wrapper's input.
    if (word === undefined) return scripts.length ? { reads: false, program: "sh", args: [], scripts } : undefined;
    const name = programName(word);
    if (SHELLS.has(name) || interpreterOf(name)) return { reads: true, program: name, args: peeled.words.slice(at + 1), scripts };
    // A runner (`docker exec -i box python3`) runs a later tail: the first that runs code is the runner's program.
    // A runner's option value may look like a path (`docker exec -w /app box python3`).
    // Every tail is a tail of the first; the shortest goes first, so that a longer one finds its own tails answered.
    const { rest, count } = runnerTails(name, peeled.words.slice(at + 1)), ids = numbered(rest, seen), inners: Runner[] = [];
    for (let index = count - 1; index >= 0; index--) {
      const inner = seen.runners.has(ids[index]) ? seen.runners.get(ids[index]) : codeRunner(rest.slice(index), seen, ids[index]);
      if (inner) inners.unshift(inner);
    }
    // An image or container named like an interpreter (`docker run node python3`) is no reader: one that reads its input wins.
    const inner = inners.find((item) => item.reads && readsInput(item.args, item.program)) ?? inners.find((item) => item.reads) ?? inners[0];
    if (inner) return inner;
    return word.includes("/") || scripts.length ? { reads: false, program: name, args: peeled.words.slice(at + 1), scripts } : undefined;
  }
  // A wrapper option this does not know: any shell or interpreter word may be the program, else any path.
  const words = unredirected(command), at = start(words);
  const index = words.findIndex((word, position) => position >= at && (SHELLS.has(programName(word)) || interpreterOf(programName(word)) !== undefined));
  if (index >= 0) return { reads: true, program: programName(words[index]), args: words.slice(index + 1), scripts: [] };
  const path = words.findIndex((word, position) => position > at && word.includes("/") && !word.startsWith("-") && !ASSIGNMENT.test(word));
  return path >= 0 ? { reads: false, program: programName(words[path]), args: words.slice(path + 1), scripts: [] } : undefined;
}

/**
 * True when `words` runs code read from its input: a shell or interpreter reading it, or a script that does, given as a
 * shell's `-c` text or a wrapper's (`bash -c sh`, `flock f -c 'python3'`), whose commands share that input.
 */
export function readsCode(words: readonly string[], depth = 0, seen = unseen()): boolean {
  const runner = codeRunner(words, seen);
  if (!runner) return false;
  if (depth > 8 || (runner.reads && readsInput(runner.args, runner.program))) return true;
  return scriptsOf(runner).some((text) => lex(text, 0).commands.some((item) => readsCode(item.words, depth + 1, seen)));
}
/** The shell scripts a code runner runs: a wrapper's (`flock f -c '...'`) and a shell's `-c` text. */
function scriptsOf(runner: Runner) {
  const args = unredirected(runner.args);
  // eval, watch, parallel and trap run their words as one script; ssh runs the words after its host.
  if (/^(?:eval|watch|parallel|trap)$/.test(runner.program)) return [...runner.scripts, args.filter((arg) => !arg.startsWith("-")).join(" ")];
  if (runner.program === "ssh") {
    const operands = args.filter((arg, index) => !arg.startsWith("-") && !sshTakesValue(args[index - 1] ?? ""));
    return [...runner.scripts, operands.slice(1).join(" ")];
  }
  const own = runner.reads && SHELLS.has(runner.program) ? ownOptions(runner.program, args) : undefined;
  return [...runner.scripts, ...(own?.script !== undefined && own.options.some((arg) => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(arg)) ? [own.script] : [])];
}
/** True when `words` fetches from beyond this machine, itself or in a script it runs (`bash -c 'curl x'`). */
export function fetches(words: readonly string[], depth = 0, seen = unseen(), id = numbered(words, seen)[0]): boolean {
  const key = `${depth} ${id}`;
  let found = seen.fetched.get(key);
  if (found === undefined) seen.fetched.set(key, found = findFetch(words, depth, seen, id));
  return found;
}
function findFetch(words: readonly string[], depth: number, seen: Seen, id: number): boolean {
  if (fetchesRemote(words)) return true;
  // A runner's program (`uv run curl x`, `docker exec box curl x`) fetches the same as on its own.
  const peeled = peel(words)?.words ?? words, at = start(peeled);
  // A tail that is one word with spaces is a script (`nix-shell --run 'curl x'`).
  const inText = (text: string) => lex(text, 0).commands.some((item) => fetches(item.words, depth + 1, seen));
  const { rest, count } = depth <= 8 ? runnerTails(programName(peeled[at] ?? ""), peeled.slice(at + 1)) : { rest: [], count: 0 }, ids = numbered(rest, seen);
  for (let index = 0; index < count; index++) {
    if (seen.fetched.get(`${depth + 1} ${ids[index]}`) ?? fetches(rest.slice(index), depth + 1, seen, ids[index])) return true;
    if (/\s/.test(rest[index]) && inText(rest[index])) return true;
  }
  const runner = codeRunner(words, seen, id);
  return !!runner && (depth > 8 || scriptsOf(runner).some(inText));
}

// The host must end at a port, a path or the end: `localhost:80@evil.com` names evil.com.
export const LOCAL_URL = /^(?:https?:\/\/)?(?:localhost|127(?:\.\d+){3}|\[::1\]|0\.0\.0\.0)(?::\d+)?(?:[/?#]|$)/i;
/**
 * Options that make where a fetch goes unknowable from its words: curl's redirects (a local server may send it
 * anywhere) and the files curl and wget read options or URLs from. A fetch with one is remote.
 */
const FETCH_UNKNOWN: Readonly<Record<string, { short: string; long: RegExp }>> = {
  curl: { short: "LK:", long: /^--(?:location|location-trusted|follow|config|next)(?:=|$)/ },
  wget: { short: "iBrmpH", long: /^--(?:input-file|base|config|execute|recursive|mirror|page-requisites|span-hosts)(?:=|$)/ },
};
const WGET_UNKNOWN = ["--input-file", "--base", "--config", "--execute", "--recursive", "--mirror", "--page-requisites", "--span-hosts"];
/**
 * curl and wget options whose value is no host (a file, a header, data, a number), so it is skipped. Any other option
 * counts as a flag, and a word after it as an operand: a value taken for a host only makes a fetch look remote. Options
 * whose value is a host (`--url`, `-x`, `--proxy`) are not here, so their value is an operand too.
 */
const FETCH_VALUED: Readonly<Record<string, { short: string; hostShort: string; long: ReadonlySet<string> }>> = {
  // `hostShort` options take a value that names where to connect or what to fetch (`-xhttp://proxy`, wget's `-e`
  // command, `-i` URL list, `-B` base URL, `-D` domains), so their value is an operand.
  curl: {
    short: "AbcCdDeEFhHKmoPQrtTuUwXYyz",
    hostShort: "x",
    long: new Set([
      "--user-agent",
      "--cookie",
      "--cookie-jar",
      "--continue-at",
      "--data",
      "--data-ascii",
      "--data-binary",
      "--data-raw",
      "--data-urlencode",
      "--json",
      "--dump-header",
      "--referer",
      "--cert",
      "--cacert",
      "--capath",
      "--key",
      "--cert-type",
      "--key-type",
      "--pass",
      "--form",
      "--form-string",
      "--header",
      "--proxy-header",
      "--config",
      "--max-time",
      "--connect-timeout",
      "--output",
      "--output-dir",
      "--ftp-port",
      "--quote",
      "--range",
      "--upload-file",
      "--user",
      "--proxy-user",
      "--write-out",
      "--request",
      "--speed-limit",
      "--speed-time",
      "--time-cond",
      "--retry",
      "--retry-delay",
      "--retry-max-time",
      "--max-filesize",
      "--max-redirs",
      "--limit-rate",
      "--trace",
      "--trace-ascii",
      "--stderr",
      "--oauth2-bearer",
      "--etag-save",
      "--etag-compare",
      "--variable",
      "--create-file-mode",
      "--keepalive-time",
      "--expect100-timeout",
      "--happy-eyeballs-timeout-ms",
      "--parallel-max",
      "--netrc-file",
      "--ciphers",
      "--tls-max",
      "--pinnedpubkey",
      "--interface",
      "--local-port",
      "--unix-socket",
      "--abstract-unix-socket",
      "--aws-sigv4",
      "--hsts",
      "--alt-svc",
      "--url-query"
    ])
  },
  wget: {
    short: "oaOPtTwQUARIXl",
    hostShort: "eiBD",
    long: new Set([
      "--output-file",
      "--append-output",
      "--output-document",
      "--directory-prefix",
      "--tries",
      "--timeout",
      "--wait",
      "--quota",
      "--user-agent",
      "--header",
      "--post-data",
      "--post-file",
      "--body-data",
      "--body-file",
      "--method",
      "--load-cookies",
      "--save-cookies",
      "--ca-certificate",
      "--ca-directory",
      "--certificate",
      "--private-key",
      "--user",
      "--password",
      "--http-user",
      "--http-password",
      "--accept",
      "--reject",
      "--level",
      "--limit-rate",
      "--dns-timeout",
      "--connect-timeout",
      "--read-timeout",
      "--max-redirect"
    ])
  },
};
/** Programs that fetch from another machine; only curl's and wget's local targets are told apart. */
const FETCHERS = /^(?:curl|wget|http|https|xh|xhs|aria2c|scp|sftp|nc|ncat|netcat|socat)$/;
/** A curl or wget, also under a wrapper, that may reach beyond this machine: every operand must be a clear localhost. */
export function fetchesRemote(command: readonly string[], upload = false) {
  const peeled = peel(command), words = peeled?.words ?? unredirected(command), at = start(words);
  // Under a wrapper with an option not known, any curl or wget word may be the program.
  const index = peeled ? (FETCHERS.test(programName(words[at] ?? "")) ? at : -1) : words.findIndex((word, position) => position >= at && FETCHERS.test(programName(word)));
  if (index < 0) return false;
  // Their options are not modelled: any use may fetch from anywhere.
  const program = programName(words[index]);
  if (!Object.hasOwn(FETCH_VALUED, program) || !Object.hasOwn(FETCH_UNKNOWN, program)) return true;
  const valued = FETCH_VALUED[program], unknown = FETCH_UNKNOWN[program], args = words.slice(index + 1), operands: string[] = [];
  // wget follows redirects unless its last --max-redirect is 0, so a local address may still send it anywhere.
  let redirects = program === "wget" && !upload;
  for (let position = 0; position < args.length; position++) {
    const arg = args[position];
    if (arg === "--") { operands.push(...args.slice(position + 1)); break; }
    // wget takes a unique prefix of a long option (`--rec`), so a prefix of one of these counts.
    if (upload && arg === "--url") { operands.push(args[++position] ?? ""); continue; }
    if (unknown.long.test(arg) || (program === "wget" && /^--[\w-]{2,}/.test(arg) && WGET_UNKNOWN.some((option) => option.startsWith(arg.split("=")[0])))) return true;
    if (arg.startsWith("--")) {
      const equals = arg.indexOf("="), option = equals < 0 ? arg : arg.slice(0, equals);
      if (valued.long.has(option)) {
        const value = equals < 0 ? args[++position] : arg.slice(equals + 1);
        if (program === "wget" && option === "--max-redirect") redirects = !/^0+$/.test(value ?? "");
      }
      else if (equals >= 0) operands.push(arg.slice(equals + 1));
    } else if (arg.length > 1 && arg.startsWith("-")) {
      for (let k = 1; k < arg.length; k++) {
        if (unknown.short.includes(arg[k])) return true;
        const host = valued.hostShort.includes(arg[k]);
        if (!host && !valued.short.includes(arg[k])) continue;
        const value = k + 1 < arg.length ? arg.slice(k + 1) : args[++position];
        if (host && value !== undefined) operands.push(value);
        break;
      }
    } else operands.push(arg);
  }
  if (redirects) return true;
  return !(operands.length > 0 && operands.every((operand) => LOCAL_URL.test(operand)));
}

/** The options of each network tool that surely take the next word, and those that send it through another host. A value not known is taken for the host, which only makes a call remote. */
const NET_OPTIONS: readonly { names: RegExp; valued: RegExp; proxy: RegExp }[] = [
  { names: /^(?:nc|ncat|netcat)$/, valued: /^(?:-[^wspiqGg-]*[wspiqGg]|--(?:source|source-port|wait|delay|idle-timeout|max-conns))$/, proxy: /^-[a-zA-Z]*x|^--proxy/ },
  { names: /^(?:https?|xhs?)$/, valued: /^(?:-[^aAspo-]*[aAspo]|--(?:auth|auth-type|style|print|output|timeout|session|session-read-only|pretty|verify|cert|cert-key|max-redirects|ssl|ciphers|boundary|default-scheme))$/, proxy: /^--proxy/ },
];
/** The hosts that `-o HostName=` names in place of ssh's operand. ssh reads options before its host and behind it, up to the remote command or a `--`. */
function sshHostNames(args: readonly string[]): string[] {
  const hosts: string[] = [];
  for (let index = 0, host = false; index < args.length && args[index] !== "--"; index++) {
    const option = args[index].startsWith("-") ? sshOption(args[index]) : undefined;
    if (!args[index].startsWith("-")) { if (host) break; host = true; }
    if (!option) continue;
    const value = (option[2] || (args[++index] ?? "")).replace(/["']/g, "");
    const named = option[1] === "o" ? /^[\s=]*hostname(?:\s*=\s*|\s+)([^]*)$/i.exec(value) : null;
    if (named) hosts.push(named[1].trim());
  }
  return hosts;
}
/** Whether nc, httpie, ssh or socat may reach beyond this machine: the host is the first operand, or for httpie the URL behind the method. */
export function reachesRemote(name: string, args: readonly string[]) {
  const tool = NET_OPTIONS.find((item) => item.names.test(name)), valued = (arg: string) => name === "ssh" ? sshTakesValue(arg) : !!tool?.valued.test(arg);
  if (!tool && name !== "ssh" || args.some((arg) => (tool?.proxy ?? /^-[a-zA-Z\d]*J|proxy/i).test(arg))) return true;
  if (name === "ssh" && sshHostNames(args).some((host) => !LOCAL_URL.test(host))) return true;
  const operands = args.filter((arg, index) => !arg.startsWith("-") && !valued(args[index - 1] ?? ""));
  return !LOCAL_URL.test(operands[/^(?:https?|xhs?)$/.test(name) && /^(?:get|post|put|patch|delete|head|options)$/i.test(operands[0] ?? "") ? 1 : 0] ?? "");
}

/** Short and long options of a writer whose value is a file it writes, or a directory it writes into. */
const WRITER_FILES: Readonly<Record<string, readonly [string, readonly string[]]>> = { curl: ["o", ["--output"]], wget: ["O", ["--output-document"]] };
const WRITER_DIRS: Readonly<Record<string, readonly [string, readonly string[]]>> = {
  tar: ["C", ["--directory"]],
  bsdtar: ["C", ["--directory"]],
  gtar: ["C", ["--directory"]],
  unzip: ["d", []],
  curl: ["", ["--output-dir"]],
  wget: ["P", ["--directory-prefix"]],
  cp: ["t", ["--target-directory"]],
  mv: ["t", ["--target-directory"]],
  ln: ["t", ["--target-directory"]],
  install: ["t", ["--target-directory"]]
};
/** A copy operand on another machine: `host:path`, `user@host:path` or an rsync:// or scp:// URL. */
export const REMOTE_OPERAND = /^(?:(?:[^\s/@:]+@)?[^\s/@:]+:|(?:rsync|scp):\/\/)/;
/** Programs that give a file's content a place under another name. */
export const COPIES = /^(?:cp|mv|ln|install|rsync)$/;
/** Options of install and rsync that take the next word as their value, so it is no file operand. */
const COPY_VALUED = {
  install: /^(?:--(?:suffix|target-directory|mode|owner|group)|-[a-zA-Z]*[StmogS])$/,
  rsync:
    /^(?:--(?:exclude|include|filter|exclude-from|include-from|files-from|rsh|port|bwlimit|backup-dir|suffix|compare-dest|copy-dest|link-dest|partial-dir|temp-dir|chmod|chown|usermap|groupmap|max-size|min-size|timeout|log-file|rsync-path|out-format|info|debug|iconv|password-file|read-batch|write-batch|only-write-batch|remote-option|block-size|max-delete|modify-window|checksum-choice|skip-compress|address|sockopts|stop-after|stop-at)|-[a-zA-Z]*[efMTB])$/
};
/** The file operands of cp, mv, ln, install and rsync: the values of options such as -t, -m, -o and --exclude are no files. */
export function copyOperands(name: string, args: readonly string[]) {
  const valued = name === "install" ? COPY_VALUED.install : name === "rsync" ? COPY_VALUED.rsync : /^(?:--(?:suffix|target-directory)|-[a-zA-Z]*[St])$/;
  const kept: string[] = [];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--") { kept.push(...args.slice(index + 1)); break; }
    if (REDIRECT.test(arg)) { if (BARE_REDIRECT.test(arg)) index++; }
    else if (valued.test(arg)) index++;
    else if (!arg.startsWith("-")) kept.push(arg);
  }
  return kept;
}
/** The options of each copying program that leave its sources' names, and a directory it copies into, as they are. */
const KEEPING: Readonly<Record<string, RegExp>> = { cp: /^(?:-[RrapfinvLHPcX]+|--verbose)$/, mv: /^(?:-[finv]+|--verbose)$/, ln: /^-[sfiv]+$/, rsync: /^(?:-[avzrlptgoDPhnu]+|--(?:progress|dry-run|verbose))$/ };
/**
 * The files `words` writes: its redirects wherever they stand, tee's files, a copy's or link's destination (and the
 * source's name inside it, as `cp .zshrc ~` writes), `sed -i`'s files, a download's output; and the directories it
 * writes into (`tar -C`, `unzip -d`, `cp -t`). `into` is the destination of a plain cp or mv: where it is a directory,
 * only the named files inside it are written. A source given by its content (`s/`, `.`), a home (`~`), a glob or an option not listed
 * here may write other names, so there it is absent. `keeps` is the destination, when a directory, of any copy that writes only entries named
 * like its sources, a glob's among them.
 */
export function writtenBy(words: readonly string[]): { files: string[]; dirs: string[]; into?: string; keeps?: string } {
  const name = programOf(words), args = unredirected(words.slice(start(words) + 1));
  const operands = args.filter((arg) => !arg.startsWith("-") && !REDIRECT.test(arg));
  const files = words.flatMap((word, index) => { const output = OUTPUT.exec(word); return output ? [output[1] || (words[index + 1] ?? "")] : []; });
  if (name === "tee") files.push(...operands);
  if (name === "dd") files.push(...args.filter((arg) => arg.startsWith("of=")).map((arg) => arg.slice(3)));
  const copied = COPIES.test(name) ? copyOperands(name, args) : operands;
  // `tar -C`, `unzip -d`, `cp -t`, etc.
  const tarReads = /^(?:bsd|g)?tar$/.test(name) && (/[ct]/.test(tarModes(args)) || args.some((arg) => names(arg, "--create", "--list"))) && !tarExtracts(args);
  const file = Object.hasOwn(WRITER_FILES, name) ? WRITER_FILES[name] : undefined, dir = !tarReads && Object.hasOwn(WRITER_DIRS, name) ? WRITER_DIRS[name] : undefined;
  const dirs = dir ? optionValues(args, ...dir) : [];
  let into: string | undefined, keeps: string | undefined;
  if (COPIES.test(name)) {
    if (dirs.length > 0 && name !== "rsync") {
      for (const to of dirs) for (const from of copied) files.push(`${to.replace(/\/+$/, "")}/${baseName(from.replace(/\/+$/, ""))}`);
    } else if (copied.length > 1) {
      const to = copied.at(-1)!;
      if (/^(?:cp|mv)$/.test(name) && args.every((arg) => !arg.startsWith("-") || /^-[RrapfinvLHPcX]+$/.test(arg)) && copied.slice(0, -1).every((from) => !computed(from) && !/(?:^|\/)\.{0,2}$|^~[^/]*$/.test(from))) into = to;
      if (Object.hasOwn(KEEPING, name) && args.every((arg) => !arg.startsWith("-") || KEEPING[name].test(arg)) && copied.slice(0, -1).every((from) => !/[$`{]|(?:^|\/)\.{0,2}$|^~[^/]*$/.test(from))) keeps = to;
      files.push(to, ...copied.slice(0, -1).map((from) => `${to}/${baseName(from.replace(/\/+$/, ""))}`));
    }
  }
  // `sed -i` rewrites every file operand; the script is the first operand unless -e or -f gave it.
  if (/^g?sed$/.test(name) && args.some((arg) => /^-[a-zA-Z]*i/.test(arg) || names(arg, "--in-place"))) files.push(...(args.some((arg) => /^-[a-zA-Z]*[ef]/.test(arg) || names(arg, "--expression", "--file")) ? operands : operands.slice(1)));
  if (file) files.push(...optionValues(args, ...file));
  // tar -f names the archive it creates or updates (`tar -cf out.tar .`, old style `tar cf out.tar .`); `-` is stdout.
  if (
    /^(?:bsd|g)?tar$/.test(name) &&
    !tarExtracts(args) &&
    (/[cru]/.test(tarModes(args)) || args.some((arg) => names(arg, "--create", "--append", "--update"))))
    files.push(
      ...optionValues(/^[a-zA-Z]+$/.test(args[0] ?? "") ? ["-" + args[0], ...args.slice(1)] : args, "f", ["--file"]).filter((
        target) => target !== "-"));
  return { files, dirs, ...(into === undefined ? {} : { into }), ...(keeps === undefined ? {} : { keeps }) };
}
/** Options by their short letters and long names, as optionValues reads them. */
type Options = readonly [string, readonly string[]];
/**
 * Programs that print what is in the files they are given. `pattern`: the first operand is a pattern or program, unless
 * one of these options gave it. `files`: options whose value is a file it reads. `values`: options whose value is no file.
 */
const READERS: readonly { names: RegExp; pattern?: Options; files?: Options; values?: RegExp }[] = [
  { names: /^[efz]?grep$/, pattern: ["ef", ["--regexp", "--file"]], files: ["f", ["--file", "--include"]], values: /^(?:-[ABCem]|--(?:regexp|exclude|exclude-dir|include))$/ },
  // What `rg -g .env` searches is named by its glob.
  { names: /^rg$/, pattern: ["ef", ["--regexp", "--file", "--files"]], files: ["fg", ["--file", "--glob", "--iglob"]], values: /^(?:-[ABCegmtT]|--(?:regexp|i?glob|type|type-not|max-count|context))$/ },
  { names: /^ag$/, pattern: ["", []], values: /^-[ABCGm]$/ },
  { names: /^g?sed$/, pattern: ["ef", ["--expression", "--file"]], files: ["f", ["--file"]], values: /^(?:-e|--expression)$/ },
  { names: /^[gmn]?awk$/, pattern: ["efE", ["--source", "--file", "--exec"]], files: ["fE", ["--file", "--exec"]], values: /^(?:-[eFv]|--source)$/ },
  { names: /^[jy]q$/, pattern: ["f", ["--from-file"]], files: ["f", ["--from-file"]] },
  { names: /^(?:head|tail)$/, values: /^-[nc]$/ },
  { names: /^sort$/, files: ["", ["--files0-from"]] },
  { names: /^diff$/, files: ["", ["--from-file", "--to-file"]] },
  { names: /^base64$/, files: ["i", ["--input"]] },
  { names: /^(?:cat|tac|nl|less|more|bat|batcat|strings|xxd|od|hexdump|cut|uniq|paste|fold|rev|column|comm|join|fmt|pr|expand|unexpand|iconv|(?:g?z|bz|xz|zstd)cat)$/ },
];
/** A git command past its global options, and `placed`: a path in each directory its `-C`, `--work-tree` and `--git-dir` may place it. */
export function gitCall(args: readonly string[]) {
  const within = (dir: string, path: string) => !dir || /^[/~$]/.test(path) ? path : `${dir}/${path}`;
  const bases = [""];
  let at = 0;
  for (; args[at]?.startsWith("-"); at++) {
    const [option, glued] = args[at].split(/=(.*)/s), value = GIT_VALUED.has(args[at]) ? args[++at] ?? "" : glued ?? "";
    if (option === "-C") bases[0] = within(bases[0], value);
    else if (option === "--work-tree") bases.push(within(bases[0], value));
    else if (option === "--git-dir") bases.push(within(bases[0], value.replace(/(?:^|\/)\.git\/*$/, "") || "."));
  }
  const rest = args.slice(at + 1);
  return { sub: args[at] ?? "", rest, dash: rest.indexOf("--"), placed: (path: string) => bases.map((base) => within(base, path)) };
}
/** The files a git command prints from. */
function gitReads(args: readonly string[]): string[] {
  const { sub, rest, dash, placed } = gitCall(args);
  const files = sub === "grep" ? readFiles(["grep", ...rest])
    : /^(?:show|cat-file|blame|annotate|diff|difftool)$/.test(sub) ? rest.filter((arg) => !arg.startsWith("-"))
    : /^(?:log|whatchanged|reflog)$/.test(sub) && dash >= 0 && rest.slice(0, dash).some((arg) => /^-[a-zA-Z]*[pu]/.test(arg) || names(arg, "--patch", "--patch-with-stat")) ? rest.slice(dash + 1) : [];
  return files.flatMap((file) => placed(file.slice(file.indexOf(":") + 1)));
}
/** The files and folders a git command names to change in the work tree; `$()` for those it names in a way not read here. */
export function gitWrites(args: readonly string[]): string[] {
  const { sub, rest, dash, placed } = gitCall(args);
  if (!/^(?:checkout|restore|rm|mv|clean|stash|checkout-index)$/.test(sub)) return [];
  // These change the index alone, or nothing.
  const letters = rest.filter((arg) => /^-[a-zA-Z]/.test(arg)).join("");
  if (sub === "restore" ? (/S/.test(letters) || rest.some((arg) => names(arg, "--staged"))) && !/W/.test(letters) && !rest.some((arg) => names(arg, "--worktree"))
    : sub === "rm" ? rest.some((arg) => names(arg, "--cached")) : sub === "clean" && (/n/.test(letters) || rest.some((arg) => names(arg, "--dry-run")))) return [];
  // Without `--` a checkout's operand may be a branch, which is then no path that matters; a new branch's name never is one.
  const branch = sub === "stash" || (sub === "checkout" && rest.some((arg) => /^-[a-zA-Z]*[bBt]/.test(arg) || names(arg, "--orphan", "--track")));
  const paths = dash >= 0 ? rest.slice(dash + 1) : branch ? [] : rest.filter((arg) => !arg.startsWith("-"));
  if (sub === "mv" && paths.length > 1) {
    const to = paths.pop()!, into = paths.map((path) => `${to}/${baseName(path)}`);
    // One that ends in `.` or `/` is a folder, which stays.
    paths.push(...into, ...(/(?:^|\/)\.{0,2}$/.test(to) ? [] : [to]));
  }
  return [...(rest.some((arg) => names(arg, "--pathspec-from-file")) ? [SUBSTITUTED] : []), ...paths.flatMap((path) => path.startsWith(":") ? [SUBSTITUTED] : placed(path))];
}
/** Settings of git that change neither where a push goes nor what it runs. */
const INERT_KEY = /^(?:user|author|committer|color|column|advice|init)\.[\w-]+$/i;
/** Git commands that leave remotes, settings, upstreams and the current branch as they are, whatever their options besides the few `gitKeeps` names. */
const KEEPING_GIT = /^(?:add|commit|status|log|diff|show|rev-parse|describe|ls-files|tag|reset|restore|rm|mv|merge|cherry-pick|push)$/;
/** For git commands that may change those, the options under which they surely do not. An abbreviated one is not looked up, so it counts as unknown. */
const KEEPING_OPTIONS: Readonly<Record<string, RegExp>> = {
  fetch: /^(?:-[apqtv]+|--(?:all|prune|quiet|tags|no-tags|verbose))$/,
  pull: /^(?:-[pqrv]+|--(?:rebase|no-rebase|ff|ff-only|no-ff|no-edit|autostash|no-autostash|prune|quiet|tags|no-tags|verbose))$/,
  rebase: /^(?:-[fqv]+|--(?:onto|autostash|no-autostash|autosquash|no-autosquash|force-rebase|no-ff|quiet|verbose|stat|no-stat|signoff|no-verify))$/,
  remote: /^(?:-v|-n|--verbose|--all|--push)$/,
  branch: /^(?:-[arv]+|--(?:all|remotes|verbose|list|show-current|contains|no-contains|merged|no-merged|no-color|no-column))$/,
  config: /^(?:-[lz]|--(?:global|local|system|worktree|null|show-origin|show-scope|name-only|list|get|get-all|get-regexp|all|regexp))$/,
};
/** Whether a git command surely leaves what a later push follows as it is: remotes, settings, upstreams and the current branch. An unknown one may be an alias. */
export function gitKeeps(args: readonly string[]): boolean {
  const { sub, rest } = gitCall(args), globals = args.slice(0, args.length - rest.length - 1);
  const has = (short: RegExp, ...longs: string[]) => rest.some((arg) => short.test(arg) || names(arg, ...longs)), NONE = /(?!)/;
  if (globals.some((arg) => /[$`*?[{]/.test(arg)) || !globals.every((arg, index) => /^(?:-P|--no-pager|(?:-C|--git-dir|--work-tree)(?:=.*)?)$/.test(arg) || /^(?:-C|--git-dir|--work-tree)$/.test(globals[index - 1] ?? ""))) return false;
  // `--output` of a diff writes any file, git's settings too; a strategy may be any program. A word the shell fills in may be such an option:
  // one with a variable, one that starts with a pattern, or an option with a pattern in its name (`-{-output=x,q}`).
  if ((/^(?:diff|log|show|stash|merge|cherry-pick|push)$/.test(sub) && rest.some((arg) => /[$`]|^[*?[{]|^-[^=]*[*?[{]/.test(arg))) || has(NONE, "--output") || (sub === "merge" && has(/^-[a-zA-Z]*s/)) || has(NONE, "--strategy")) return false;
  if (sub === "push") return !has(/^-[a-zA-Z]*u/, "--set-upstream");
  if (KEEPING_GIT.test(sub)) return true;
  const operands = rest.filter((arg, index) => !arg.startsWith("-") && rest[index - 1] !== "--onto"), [first = "", ...more] = operands;
  // `git stash branch` makes a branch and changes to it.
  if (sub === "stash") return /^(?:|push|save|pop|apply|list|show|drop|clear)$/.test(first);
  if (!Object.hasOwn(KEEPING_OPTIONS, sub) || rest.some((arg) => computed(arg) || (arg.startsWith("-") && !KEEPING_OPTIONS[sub].test(arg)))) return false;
  if (sub === "remote") return /^(?:|show|get-url)$/.test(first);
  if (sub === "branch") return !operands.length || rest.some((arg) => /^--(?:list|(?:no-)?(?:contains|merged))$/.test(arg));
  // The second operand of a rebase is a branch it changes to first.
  if (sub === "rebase") return operands.length < 2;
  // A named remote and what to take from it: no address, and no `from:to`, which writes a local branch.
  if (sub === "fetch" || sub === "pull") return (!first || /^\w[\w-]*$/.test(first)) && !more.some((ref) => ref.includes(":"));
  const reads = rest.some((arg) => /^(?:-[lz]*l[lz]*|--list|--get(?:-all|-regexp)?)$/.test(arg)) || /^(?:get|list)$/.test(first) || (operands.length === 1 && first.includes("."));
  const [key = "", ...values] = first === "set" ? more : operands;
  return reads || (INERT_KEY.test(key) && values.length === 1 && rest.every((arg) => !arg.startsWith("-") || /^--(?:global|local)$/.test(arg)));
}
/** The files `words` visibly reads out: a reader's operands and file options, redirected input, a copy's sources and what git prints. */
export function readFiles(words: readonly string[]): string[] {
  const name = programOf(words), args = unredirected(words.slice(start(words) + 1)), input = stdinFrom(words);
  const files = input === undefined || input === SUBSTITUTED ? [] : [input];
  const reader = READERS.find((item) => item.names.test(name));
  if (reader) {
    // `sed -i` changes its files and prints nothing.
    if (/^g?sed$/.test(name) && args.some((arg) => /^-[a-zA-Z]*i/.test(arg) || names(arg, "--in-place"))) return files;
    const dash = args.indexOf("--"), [letters, longs] = reader.pattern ?? ["", []];
    const operands = args.filter((arg, index) => index > dash && dash >= 0 || (!arg.startsWith("-") && !reader.values?.test(args[index - 1] ?? "") && !(name === "jq" && args.slice(Math.max(0, index - 2), index).some((word) => /^--arg(?:json)?$/.test(word)))));
    const given = args.some((arg) => (/^-[a-zA-Z]/.test(arg) && [...letters].some((letter) => /^-[a-zA-Z]*/.exec(arg)![0].includes(letter))) || names(arg, ...longs));
    files.push(...(reader.pattern && !given ? operands.slice(1) : operands));
    if (reader.files) for (const short of reader.files[0] || " ") files.push(...optionValues(args, short.trim(), reader.files[1]));
  } else if (COPIES.test(name) && !(name === "install" && args.some((arg) => /^-[a-zA-Z]*d/.test(arg) || names(arg, "--directory")))) {
    const { dirs } = writtenBy(words), copied = copyOperands(name, args);
    files.push(...(dirs.length ? copied : copied.slice(0, -1)).filter((file) => name !== "rsync" || !REMOTE_OPERAND.test(file)));
  } else if (name === "dd") files.push(...args.filter((arg) => arg.startsWith("if=")).map((arg) => arg.slice(3)));
  else if (name === "git") files.push(...gitReads(args));
  // A glob that starts with ! leaves files out.
  return files.filter((file) => file && !file.startsWith("!") && !file.includes(XARGS_INPUT));
}
/** tar's mode letters: the old-style first word (`cf`) and every cluster of short flags (`-v -cf`), but no archive name or value. */
const tarModes = (args: readonly string[]) => args.filter((arg, index) => (index === 0 ? /^-?[a-zA-Z]+$/ : /^-[a-zA-Z]+$/).test(arg)).join("");
const tarExtracts = (args: readonly string[]) => tarModes(args).includes("x") || args.some((arg) => names(arg, "--extract", "--get"));
/** A tar creation with no named output archive, or an archive explicitly written to stdout. */
export function tarStreamsArchive(name: string, args: readonly string[]): boolean {
  if (!/^(?:bsd|g)?tar$/.test(name) || !(tarModes(args).includes("c") || args.some((arg) => names(arg, "--create")))) return false;
  const options = /^[a-zA-Z]+$/.test(args[0] ?? "") ? ["-" + args[0], ...args.slice(1)] : args;
  const archive = optionValues(options, "f", ["--file"]).at(-1);
  return archive === undefined || archive === "-" || archive === "/dev/stdout";
}

/** Explicit download outputs and the URL basenames saved by curl -O or wget by default. */
export function downloadFiles(words: readonly string[]): string[] {
  const inner = peel(words)?.words ?? words, name = programOf(inner);
  const files = [...writtenBy(words).files, ...writtenBy(inner).files];
  const args = unredirected(inner.slice(start(inner) + 1));
  if ((name === "curl" && args.some((arg) => /^-[a-zA-Z]*O/.test(arg) || names(arg, "--remote-name", "--remote-name-all")))
    || (name === "wget" && !optionValues(args, "O", ["--output-document"]).length)) {
    for (const arg of args) {
      const url = arg.replace(/^--url=/, "");
      const path = /^(?:[a-z][a-z0-9+.-]*:\/\/)?[^/]+(\/[^?#]*)/i.exec(url)?.[1];
      if (path && !path.endsWith("/")) files.push(baseName(path));
    }
  }
  return files;
}

/** The script file `words` runs by name: a shell's or `source`'s file operand, or a program run by its path (`./a.sh`). */
export function scriptFile(words: readonly string[]): string | undefined {
  const peeled = peel(words)?.words;
  if (!peeled) return undefined;
  const at = start(peeled), word = peeled[at];
  if (word === undefined) return undefined;
  const name = programName(word), args = unredirected(peeled.slice(at + 1));
  if (SHELLS.has(name) || interpreterOf(name)) {
    const { options, script } = ownOptions(name, args);
    // The text of `sh -c './a.sh'` runs its own files; `sh < a.sh` runs the file it reads.
    if (options.some((arg) => /^-[a-zA-Z]*c/.test(arg))) return lex(script ?? "", 0).commands.map((inner) => scriptFile(inner.words)).find((file) => file !== undefined);
    return script ?? stdinFrom(peeled.slice(at + 1));
  }
  // A runner's path operand is the file it runs (`npx ./a.sh`).
  if (/^(?:npx|bunx)$/.test(name)) return args.find((arg) => !arg.startsWith("-") && /^(?:\.{1,2})?\//.test(arg));
  return word.includes("/") ? word : undefined;
}

/** curl's options that write a file or read options from one (`-o`, `-O`, `-J`, `-D`, `-c`, `-K`), so where its download goes is not the terminal. */
const CURL_FILES = {
  short: "oOJDcK",
  long: [
    "--output",
    "--output-dir",
    "--remote-name",
    "--remote-name-all",
    "--remote-header-name",
    "--dump-header",
    "--cookie-jar",
    "--trace",
    "--trace-ascii",
    "--stderr",
    "--etag-save",
    "--hsts",
    "--alt-svc",
    "--config",
    "--next",
    "--libcurl"
  ]
};
/**
 * True when a fetch's download reaches no other command: a curl that saves no file and whose output ends in /dev/null
 * (`curl -s https://e/health > /dev/null`). Output left on stdout may still feed a pipe of an enclosing group
 * (`{ curl x; } | sh`), so it counts.
 * shortcut: only plain curl and its stdout redirect; `-o /dev/null`, wget and wrapped fetches still count as saved.
 */
export function discarded(fetch: Command) {
  if (fetch.substituted || programOf(fetch.words) !== "curl") return false;
  const args = fetch.words.slice(start(fetch.words) + 1);
  let nowhere = false, options = true;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index], output = OUTPUT.exec(arg);
    // An expansion may become `-o a.sh`.
    if (computed(arg)) return false;
    if (output) {
      const target = output[1] || (args[++index] ?? ""), stdout = /^(?:1?|&)>/.test(arg);
      // A dup (`2>&1`, `>&2`) writes no file; one of stdout sends the download to a stream another command may read.
      if (/>&$/.test(arg.slice(0, arg.length - output[1].length)) && /^(?:\d+|-)$/.test(target)) { if (stdout) nowhere = false; }
      else if (normalized(target) === "/dev/null") { if (stdout) nowhere = true; }
      else return false;
    } else if (REDIRECT.test(arg)) { if (BARE_REDIRECT.test(arg)) index++; }
    else if (options && arg === "--") options = false;
    else if (options && names(arg, ...CURL_FILES.long)) return false;
    else if (options && /^-[^-]/.test(arg)) for (const c of arg.slice(1)) { if (CURL_FILES.short.includes(c)) return false; if (FETCH_VALUED.curl.short.includes(c)) break; }
  }
  return nowhere;
}
