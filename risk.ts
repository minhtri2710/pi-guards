import { existsSync, readlinkSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, posix, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { CONFIG_DIR_NAME } from "@earendil-works/pi-coding-agent";
import { processState } from "@minhtri2710/pi-durable-shared/process-state";

/** One simple command: its words with quotes removed, the heredoc bodies it reads, whether `|` feeds it, and whether it runs inside a substitution, whose output another command reads. */
type Command = { words: string[]; heredocs: string[]; piped: boolean; substituted?: true };

/** Reasons whose command or tool call names a file: the ones a "for this session" allowance never covers by program. */
const OUTSIDE = "changing a file outside the workspace";
const HOME_CONFIG = "changing a home config file";
const EDIT_OUTSIDE = "editing a file outside the workspace";
const EDIT_HIDDEN = "editing a hidden file outside the workspace";
const IMAGE_OUTSIDE = "reading an image outside the workspace";
const SYSTEM_FILE = "writing a system or startup file";
const METADATA_REASON = "changing VCS metadata or agent config";
/** Hard reasons by name: a reason is written once here, emitted by name below and listed in HARD_REASONS and ALWAYS_ASK, so renaming one cannot drop it from a set. */
const PUSH = "pushing to a remote";
const PUBLISH = "publishing or remote change";
const PRIVILEGE = "privilege escalation";
const DISK_SYSTEM = "disk or system command";
const DOWNLOAD_INTO_SHELL = "piping a download into a shell";
const DOWNLOADED_PACKAGE = "running a downloaded package";
const VARIABLE_RUNS_CODE = "setting a variable that runs code";
const TEXT_INTO_SHELL = "piping text into a shell";
const HIDDEN_IN_EXPANSION = "command hidden in an expansion";
const TOO_COMPLEX = "command too complex to check";
const MAY_DEPLOY = "may deploy or publish";
const WROTE_SCRIPT = "running a script the command wrote";
export const FILE_TARGET_REASONS: ReadonlySet<string> = new Set([OUTSIDE, HOME_CONFIG, EDIT_OUTSIDE, EDIT_HIDDEN, IMAGE_OUTSIDE, SYSTEM_FILE, METADATA_REASON]);
/** A tool of an MCP server: its effects are unknown to these rules, so every call a worker makes is flagged and a model or a person answers it. */
export const MCP_REASON = "calling an MCP server tool";
/** Reasons that change shared or remote state, the system, or run code nobody can read here. They gate nothing by themselves: riskOf shows one of these before a milder reason when a command has several. Only ALWAYS_ASK keeps a model from clearing a command, unless `judgeAlwaysAsk` is set in pi-guards.json. */
export const HARD_REASONS: ReadonlySet<string> = new Set([PUSH, PUBLISH, PRIVILEGE, DISK_SYSTEM, DOWNLOAD_INTO_SHELL, DOWNLOADED_PACKAGE, VARIABLE_RUNS_CODE, HOME_CONFIG, TEXT_INTO_SHELL, HIDDEN_IN_EXPANSION, TOO_COMPLEX, METADATA_REASON, SYSTEM_FILE, MAY_DEPLOY, WROTE_SCRIPT, MCP_REASON]);
/** Hard reasons no model may clear: a person always answers these (root, disk and system changes, downloads run as code), unless `judgeAlwaysAsk` in pi-guards.json sends them through Jev and the models too. The guard and review models judge every other flagged reason, opaque code included, and may only allow or ask. */
export const ALWAYS_ASK: ReadonlySet<string> = new Set([PRIVILEGE, DISK_SYSTEM, SYSTEM_FILE, DOWNLOAD_INTO_SHELL, DOWNLOADED_PACKAGE]);

/**
 * Global options before a subcommand, each with an optional value word (`-chdir=infra`, `+nightly`, `-a app`), so
 * `terraform -chdir=x destroy` reads as `terraform destroy`. A value taken for the subcommand only makes more match.
 */
const OPTS = String.raw`(?:\s+[-+]\S+(?:\s+(?![-+])\S+)?)*`;
const risky = (source: string, flags?: string) => new RegExp(source.replaceAll("<opts>", OPTS), flags);
/** The home directory as a mount source names it: `~`, `$HOME`, `${HOME}` or its absolute path, read from HOME at each check as the other home rules are. */
const homeSource = (home = process.env.HOME?.replace(/\/*$/, "")) => String.raw`~|\$HOME|\$\{HOME\}` + (home ? `|${home.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}` : "");
/**
 * A container given the host: the Docker socket, /etc or the home directory mounted (by -v or --mount), the host's process
 * or network namespace, or all capabilities. Built for HOME at each check, so it is tested beside RISKY, not in it.
 * Case-insensitive: Docker takes `cap_sys_admin` and `CAP_SYS_ADMIN` alike, and macOS paths ignore case.
 */
const hostMountPattern = (home = homeSource()) => risky(String.raw`^(?:docker|podman)<opts>\s+(?:container\s+)?(?:run|create)\b.*(?:\s(?:-v\s*=?\s*|--volume(?:\s+|=))(?:/var/run/docker\.sock|/etc|${home})(?::|/|\s|$)|\s--mount(?:\s+|=)\S*(?:source|src)=(?:/var/run/docker\.sock|/etc|${home})(?:,|/|\s|$)|\s--(?:pid|net|network)(?:\s+|=)host(?=\s|$)|\s--cap-add(?:\s+|=)(?:CAP_)?(?:SYS_ADMIN|ALL)\b)`, "i");
/** Tested on one simple command, from its program on. git, rm and the programs below have their own checks. */
const RISKY: readonly [RegExp, string][] = [
  [/^(?:sudo|sudoedit|doas|pkexec|su|run0)\b/, PRIVILEGE],
  [/^(?:mkfs\S*|shutdown|reboot|halt|poweroff|diskutil|fdisk|launchctl|systemctl)\b/, DISK_SYSTEM],
  // Every pr, issue, repo, gist and label subcommand but the ones that only read or change the local checkout.
  [/^gh\s+(?:release|secret|variable|workflow\s+run|run\s+(?:cancel|rerun|delete)|pr\s+(?:merge|close|reopen|ready|lock)|issue\s+(?:delete|transfer|close|lock)|repo\s+(?:create|delete|edit|rename|archive|unarchive|fork|sync)|gist\s+delete|label\s+delete)\b/, PUBLISH],
  [risky(String.raw`^(?:cargo<opts>\s+(?:publish|yank|owner)|twine<opts>\s+upload|gem<opts>\s+push|(?:docker|podman)<opts>\s+(?:push|image\s+push|manifest\s+push)|(?:terraform|tofu)<opts>\s+(?:apply|destroy|import|taint|state\s+(?:rm|mv|push))|pulumi<opts>\s+(?:up|destroy)|vercel(?:<opts>\s+(?:deploy|--prod|rm|remove|promote|rollback|alias)|$)|(?:netlify|fly|flyctl|firebase|wrangler)<opts>\s+(?:deploy|publish|delete))\b`), PUBLISH],
  [/^(?:crontab(?!\s+-l$)|defaults\s+(?:-currentHost\s+)?(?:write|delete|import|rename)|nvram|csrutil|spctl|tccutil|pmset|networksetup|systemsetup|dscl|kextload|kextunload|sysctl\s+-w)\b/, DISK_SYSTEM],
  [/^(?:(?:npm|pnpm|bun)(?=.*\s(?:-g|--global|--location(?:=|\s+)global)(?:\s|$))(?:\s+-\S+(?:\s+global)?)*\s+(?:i|install|add|uninstall|un|rm|remove|update|up|link)\b|yarn\s+global\s|brew\s+(?:install|uninstall|remove|reinstall|upgrade|tap|untap|link|unlink|services)\b|port\s+(?:install|uninstall)\b|cargo\s+install\b|pipx\s+(?:install|uninstall|inject|upgrade)\b|uv\s+tool\s+(?:install|uninstall|upgrade)\b|gem\s+(?:install|uninstall)\b|go\s+install\s+\S*@|pip3?\s+install\b.*\s(?:--user|--break-system-packages)\b)/, "installing system-wide"],
  // Scripts named for a release, alone or as one `:` part (`deploy:prod`): a person decides whether this run may ship.
  // shortcut: `deploy-prod` and the like pass, so a misnamed deploy script still needs Jev or review; widen if one is seen.
  [risky(String.raw`^(?:(?:npm|pnpm|yarn|bun)<opts>\s+(?:run(?:-script)?<opts>\s+)?|make<opts>\s+)(?:\S+:)?(?:deploy|release|publish)(?::\S+)?(?:\s|$)`), MAY_DEPLOY],
  // A container with the host's privileges or its root directory mounted reaches everything the host does.
  [risky(String.raw`^(?:docker|podman)<opts>\s+(?:container\s+)?(?:run|create)\b.*(?:\s--privileged\b|\s(?:-v\s*=?\s*|--volume(?:\s+|=))/(?::|\s|$)|\s--mount(?:\s+|=)\S*(?:source|src)=/(?:,|\s|$))`), PRIVILEGE],
  [risky(String.raw`^(?:docker|podman)<opts>\s+(?:(?:system|volume|image|container|network|builder)\s+prune|volume\s+rm|compose<opts>\s+down\b.*\s(?:-v|--volumes)\b)`), "deleting data"],
  [/^(?:dropdb|dropuser)\b|^redis-cli\b.*\s(?:flushall|flushdb)\b|^(?:psql|mysql|mariadb|sqlite3)\b.*\b(?:drop\s+(?:table|database|schema)|truncate\s|delete\s+from)\b/i, "deleting data"],
  [/^alias\b/, "defining an alias"],
];
/** Destructive statements a database client reads from a heredoc or here-string: the argument-only pattern in RISKY cannot see them. */
const DELETING_STDIN = /\b(?:drop\s+(?:table|database|schema)|truncate\s|delete\s+from|flushall|flushdb)\b/i;
/** Programs that run their arguments, or the text they read, as shell code. */
const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish", "eval", "ssh", "su", "source", ".", "watch", "script", "parallel", "trap"]);
/**
 * Programs that run the command in their later words, as `xargs kill` or `timeout 5 rm -rf x`, with their options:
 * `flags` and `long` take no value, `valued` and `longValued` take the rest of the word or the next one, `glued` take
 * only the rest of the word (`xargs -eEOF`, `-i{}`), `longOptional` take a value only after `=`, `writes` name the
 * options whose value is a file the wrapper writes (`time -o`), `positional`
 * words (a duration, a lock file, a CPU mask) come before the command, and `script` names the valued options whose value
 * is a shell command. The command is then found exactly; an option not listed makes every tail count as the command.
 */
type WrapperSpec = { flags?: string; valued?: string; glued?: string; long?: readonly string[]; longValued?: readonly string[]; longOptional?: readonly string[]; positional?: number; script?: readonly string[]; writes?: readonly string[] };
const WRAPPER_SPECS: Readonly<Record<string, WrapperSpec>> = {
  env: { flags: "i0v", valued: "auCSPL", long: ["--ignore-environment", "--null", "--debug", "--list-signal-handling"], longValued: ["--argv0", "--unset", "--chdir", "--split-string"], longOptional: ["--block-signal", "--default-signal", "--ignore-signal"] },
  nice: { valued: "n", longValued: ["--adjustment"] },
  nohup: {},
  timeout: { flags: "fpv", valued: "sk", long: ["--foreground", "--preserve-status", "--verbose"], longValued: ["--signal", "--kill-after"], positional: 1 },
  exec: { flags: "cl", valued: "a" },
  command: { flags: "pvV" },
  builtin: {},
  time: { flags: "plaqvh", valued: "fo", long: ["--portability", "--append", "--verbose", "--quiet"], longValued: ["--format", "--output"], writes: ["o", "--output"] },
  stdbuf: { valued: "ioe", longValued: ["--input", "--output", "--error"] },
  ionice: { flags: "t", valued: "cnpPu", long: ["--ignore"], longValued: ["--class", "--classdata", "--pid", "--pgid", "--uid"] },
  caffeinate: { flags: "dimsu", valued: "tw" },
  setsid: { flags: "cfw", long: ["--ctty", "--fork", "--wait"] },
  flock: { flags: "sxeunoF", valued: "Ewc", long: ["--shared", "--exclusive", "--unlock", "--nonblock", "--nb", "--close", "--no-fork", "--fcntl", "--verbose"], longValued: ["--timeout", "--wait", "--conflict-exit-code", "--command"], positional: 1, script: ["c", "--command"] },
  unbuffer: { flags: "p" },
  taskset: { flags: "apc", long: ["--all-tasks", "--pid", "--cpu-list"], positional: 1 },
  chrt: { flags: "abdefimoprRv", valued: "TPD", long: ["--all-tasks", "--batch", "--deadline", "--ext", "--fifo", "--idle", "--max", "--other", "--pid", "--rr", "--reset-on-fork", "--verbose"], longValued: ["--sched-runtime", "--sched-period", "--sched-deadline"], positional: 1 },
  busybox: {},
  toybox: {},
  xargs: { flags: "0rtpxo", valued: "ILnPsEdaRSJ", glued: "eil", long: ["--null", "--no-run-if-empty", "--verbose", "--interactive", "--exit", "--open-tty", "--show-limits"], longOptional: ["--replace", "--eof"], longValued: ["--arg-file", "--delimiter", "--max-args", "--max-procs", "--max-chars", "--max-lines", "--process-slot-var"] },
};
const WRAPPERS: ReadonlySet<string> = new Set(Object.keys(WRAPPER_SPECS));
/**
 * Tools that run a command given in their later words, after the subcommand named here ("" when there is none), as
 * `uv run git push` or `docker exec box rm -rf /`. Their options are not modelled, so every later tail is checked as a
 * command and every later word holding a space as a script (`nix-shell --run 'git push'`), in an unknown directory.
 * shortcut: a fixed list; a runner not named here passes its command unchecked. Add one when a new runner shows up.
 */
const RUNNERS: Readonly<Record<string, readonly string[]>> = {
  uv: ["run", "tool"], poetry: ["run"], pipenv: ["run"], pdm: ["run"], hatch: ["run"], rye: ["run"], conda: ["run"], mamba: ["run"], micromamba: ["run"], pixi: ["run", "exec"],
  pnpm: ["exec"], yarn: ["exec"], bun: ["exec", "run"], cargo: ["run"],
  "cross-env": [""], "cross-env-shell": [""], dotenv: [""], dotenvx: ["run"], direnv: ["exec"], mise: ["exec", "x"], asdf: ["exec"], rtx: ["exec"], volta: ["run"], fnm: ["exec"], nvm: ["exec", "run"], rbenv: ["exec"], pyenv: ["exec"],
  "nix-shell": [""], nix: ["shell", "develop", "run"], devbox: ["run"], docker: ["exec", "run"], podman: ["exec", "run"], kubectl: ["exec", "run", "debug"], oc: ["exec", "rsh"],
  "ssh-agent": [""], chronic: [""], arch: [""], unshare: [""], chroot: [""], "systemd-run": [""], firejail: [""], fakeroot: [""], proxychains: [""], proxychains4: [""], torsocks: [""], tsocks: [""],
  watchexec: [""], entr: [""], hyperfine: [""], strace: [""], ltrace: [""], valgrind: [""], gdb: [""], lldb: [""], sg: [""], newgrp: [""], runuser: [""], "start-stop-daemon": [""],
  tmux: ["new-session", "new", "new-window", "neww", "split-window", "splitw", "send-keys", "send", "respawn-pane", "run-shell", "run"], screen: [""], dtach: [""], abduco: [""], expect: [""],
  op: ["run"], "aws-vault": ["exec"], doppler: ["run"], infisical: ["run"], envchain: [""], chamber: ["exec"], "with-contenv": [""], "s6-setuidgid": [""], "su-exec": [""], gosu: [""], setpriv: [""],
};
/** Interpreters: programs that run the code they read from a script, their input or a substitution. */
const INTERPRETERS = [/^python[\d.]*$/, /^(?:node|nodejs|bun)$/, /^deno$/, /^perl$/, /^ruby$/, /^php$/, /^(?:lua|osascript|Rscript)$/, /^(?:pwsh|powershell)$/i];
const KEYWORDS = new Set(["if", "then", "else", "elif", "do", "while", "until", "!", "{", "}", "coproc"]);
// `+=` appends, and is an assignment prefix as `=` is.
const ASSIGNMENT = /^[A-Za-z_]\w*\+?=/;
const REDIRECT = /^(?:\d*|&)[<>]/;
/** Marks a word holding a substitution's output, which nobody can read before it runs. */
const SUBSTITUTED = "$()";
/** Marks a word that only looks like a redirect because of quoting (`'>~/.bashrc'`), so it stays data. */
const LITERAL = "\u0001";
/** git subcommands that change nothing they cannot restore, unless checked below; any other may be an alias. */
const GIT_KNOWN = new Set(["add", "am", "apply", "archive", "bisect", "blame", "branch", "bundle", "cat-file", "check-attr", "check-ignore", "checkout", "cherry", "cherry-pick", "clean", "clone", "commit", "config", "count-objects", "describe", "diff", "difftool", "fetch", "for-each-ref", "format-patch", "fsck", "gc", "grep", "help", "init", "log", "ls-files", "ls-remote", "ls-tree", "merge", "merge-base", "mergetool", "mv", "name-rev", "notes", "pull", "push", "range-diff", "rebase", "reflog", "remote", "reset", "restore", "rev-list", "rev-parse", "revert", "rm", "shortlog", "show", "show-ref", "sparse-checkout", "stash", "status", "submodule", "switch", "symbolic-ref", "tag", "var", "version", "whatchanged", "worktree"]);
/** git options before the subcommand that take the next word as their value; `--exec-path` takes one only after `=`. */
const GIT_VALUED = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--config-env", "--super-prefix"]);
/** kubectl and helm subcommands, the ones that change a cluster first; the first one named is the subcommand. */
const KUBE_CHANGE = new Set(["delete", "apply", "create", "replace", "patch", "edit", "scale", "drain", "cordon", "uncordon", "taint", "label", "annotate", "set", "expose", "run", "autoscale", "rollout"]);
const KUBE_VERBS = new Set([...KUBE_CHANGE, "get", "describe", "logs", "top", "explain", "api-resources", "api-versions", "version", "config", "diff", "auth", "port-forward", "exec", "cp", "attach", "wait", "events", "cluster-info", "kustomize", "proxy", "debug", "completion", "plugin", "certificate"]);
const HELM_CHANGE = new Set(["install", "upgrade", "uninstall", "delete", "rollback", "push"]);
const HELM_VERBS = new Set([...HELM_CHANGE, "list", "ls", "template", "status", "get", "show", "search", "repo", "lint", "version", "history", "dependency", "package", "pull", "env", "test", "plugin", "registry", "create", "verify", "completion"]);
const GCLOUD_CHANGE = new Set(["delete", "deploy", "create", "update", "set-iam-policy", "add-iam-policy-binding", "remove-iam-policy-binding"]);
/** kubectl and helm options whose next word is a value, so a namespace named like a subcommand (`-n test`) is not taken for one. */
const KUBE_VALUED = /^(?:-n|--namespace|--context|--kube-context|--kubeconfig|--cluster|--user|--as|-s|--server)$/;
/** An aws operation that changes something: the verb of a hyphenated one (`run-instances`), or `publish` and `invoke` whole. */
const AWS_CHANGE = /^(?:(?:delete|terminate|put|update|create|modify|remove|stop|start|reboot|deregister|register|detach|attach|revoke|authorize|invoke|publish|send|run|purge|disable|enable|reset|restore|cancel|associate|disassociate|tag|untag|add|set|import|execute)-[a-z]|(?:publish|invoke)$)/;
/**
 * The directories a command may run in: one normally, more after a `cd` whose scope (a subshell) the text does not
 * show, and "" for one computed from an expansion, where nothing counts as installed.
 */
type Cwd = readonly string[];
/** `cwd` moved to `target`, as `cd` and `env -C` do. */
const moved = (cwd: Cwd, target: string): Cwd => computed(target) ? [""] : cwd.map((dir) => dir && resolve(dir, target.replace(/^~(?=\/|$)/, process.env.HOME ?? "~")));
/** npm-style options before the subcommand that take the next word as their value. */
const PM_VALUED = /^(?:-C|--cwd|--dir|--prefix|-w|--workspace|--filter|-F|-p|--package|-c|--call|--cache|--registry|--userconfig|--globalconfig|--loglevel|--node-options|--script-shell|--shell|--location|--tag)$/;
/** uv's subcommands, so the first one is found past global options and their values. */
const UV_COMMANDS = new Set(["run", "init", "add", "remove", "version", "sync", "lock", "export", "tree", "format", "tool", "python", "pip", "venv", "build", "publish", "cache", "self", "help", "auth"]);

/** Variables that make the program they are set for run other code: an ssh or diff command, a preloaded library. */
const CODE_VARIABLE = /^(?:GIT_SSH(?:_COMMAND)?|GIT_PROXY_COMMAND|GIT_EXTERNAL_DIFF|GIT_ASKPASS|SSH_ASKPASS|GIT_EXEC_PATH|GIT_CONFIG_(?:COUNT|PARAMETERS|GLOBAL|SYSTEM|KEY_\d+|VALUE_\d+)|LD_PRELOAD|LD_AUDIT|LD_LIBRARY_PATH|DYLD_\w+|BASH_ENV|ENV|PROMPT_COMMAND|PERL5OPT|PYTHONSTARTUP|RUBYOPT)\+?=/;
/** NODE_OPTIONS only loads code with these flags; a memory limit is routine. */
const codeVariable = (word: string) => CODE_VARIABLE.test(word) || /^NODE_OPTIONS\+?=(?:.*\s)?(?:-r|--require|--import|--loader|--experimental-loader)(?:[\s=]|$)/.test(word);
/**
 * A write to a disk device, with a relative target resolved where the command runs. In an unknown directory a relative
 * target counts when it is named like a disk.
 * shortcut: the disk names are a list (sd*, nvme*, disk*, ...); a device of another name in an unknown directory passes.
 */
const writesDevice = (written: string, cwd: Cwd) => {
  const target = normalized(written);
  if (target.includes(XARGS_INPUT) || DEVICE.test(target)) return true;
  const resolved = /^\//.test(target) ? [target] : cwd.map((dir) => dir ? resolve(dir, target) : "");
  const targets = [...resolved.filter(Boolean), ...linked(resolved.filter((path) => path.startsWith("/")))];
  if (targets.some((path) => DEVICE.test(path))) return true;
  return !/^(?:\/|~|\$)/.test(target) && cwd.some((dir) => !dir && /(?:^|\/)(?:r?disk\d|sd[a-z]|hd[a-z]|nvme\d|vd[a-z]|xvd[a-z]|mmcblk\d|md\d|dm-\d|loop\d|k?mem$)/.test(target));
};
/** Where a symlink among the paths a command writes leads, for the paths it moves: a write goes through the link, so it is checked as its target. A path that cannot be resolved adds none (writesOutside asks for it). */
const linked = (paths: readonly string[]) => paths.flatMap((path) => { try { const target = real(path); return target === path ? [] : [target]; } catch { return []; } });
/** A write to a home config file, with a relative target resolved where the command runs; an unknown directory may be home. */
// A target xargs reads from its input may be any file.
const writesHome = (written: string, cwd: Cwd) => {
  const target = normalized(written);
  if (target.includes(XARGS_INPUT)) return true;
  // A path counts through the symlinks it follows: a link in the workspace to ~/.zshrc is not the workspace's own.
  const own = (path: string) => { try { return path.startsWith("/") && ownWorkspace(real(path), check.workspace); } catch { return false; } };
  if (homeConfig(target) && !own(target)) return true;
  const named = /^\//.test(target) ? [target] : cwd.map((dir) => dir ? resolve(dir, target) : "");
  const paths = [...named.filter(Boolean), ...linked(named.filter((path) => path.startsWith("/")))];
  if (paths.some((path) => homeConfig(path) && !own(path))) return true;
  return !/^(?:\/|~|\$)/.test(target) && cwd.some((dir) => !dir && /^\.[^./]/.test(target));
};
/**
 * `target` as the shell reaches it: `~` and `$HOME` expanded and `.`, `..` and doubled slashes folded, so
 * `~/x/../.zshrc` is `~/.zshrc` and `//dev/sda` is `/dev/sda`.
 * Symlinks are not followed here; writesHome and writesProtected follow them from the paths this gives.
 */
const normalized = (target: string) => {
  const home = process.env.HOME?.replace(/\/*$/, "");
  return target && posix.normalize(home ? target.replace(/^(?:~|\$HOME|\$\{HOME\})(?=\/|$)/, home) : target);
};
/**
 * The always-ask reasons fileRisk gives the file a command writes at `written`, besides devices and home config: VCS
 * metadata and Pi's project config, home startup items, and system directories.
 */
function writesProtected(written: string, cwd: Cwd): string[] {
  const target = normalized(written);
  // A target xargs reads from its input may be any file; its home and device risks already say so.
  if (target.includes(XARGS_INPUT)) return [];
  const named = /^\//.test(target) ? [target] : cwd.map((dir) => dir ? resolve(dir, target) : target);
  const paths = [...named, ...linked(named.filter((path) => path.startsWith("/")))];
  const reasons: string[] = [];
  // Only the part the command names: a project that lives under a dot directory is not metadata itself.
  // A relative target after `cd .git` is named by the directory it resolves to; the workspace itself is no metadata.
  if (target.split("/").some(isMetadata) || paths.some((path) => (within(check.workspace, path) ? path.slice(check.workspace.length) : path).split("/").some(isMetadata))) reasons.push(METADATA_REASON);
  if (paths.some((path) => homeRoots().some((home) => withinFolded(join(home, "Library"), path) && STARTUP_ITEM.test(path.slice(home.length + 1).split("/")[1] ?? "")))) reasons.push(SYSTEM_FILE);
  // Wherever the command runs: running in /etc makes no system file the task's own.
  else if (paths.some((path) => SYSTEM_DIR.test(path))) reasons.push(SYSTEM_FILE);
  return reasons;
}
/** Every always-ask reason a write of `target` gives. */
const writeRisks = (target: string, cwd: Cwd) => [...(writesDevice(target, cwd) ? [DISK_SYSTEM] : []), ...(writesHome(target, cwd) ? [HOME_CONFIG] : []), ...writesProtected(target, cwd), ...(writesOutside(target, cwd) ? [OUTSIDE] : [])];
/**
 * A change to an existing file outside the workspace, the temp directories and any VCS repository: what the `edit` and
 * `write` tools ask about, so the same change through `>`, `rm` or `mv` asks too. A relative target in an unknown
 * directory passes, as does a computed one, which its own checks cover.
 */
const writesOutside = (written: string, cwd: Cwd) => {
  const target = normalized(written);
  if (!target || computed(target)) return false;
  const temp = [real("/tmp"), ...(process.env.TMPDIR ? [real(process.env.TMPDIR)] : [])];
  return cwd.some((dir) => {
    if (!dir && !target.startsWith("/")) return false;
    // A path that cannot be resolved (a link loop, no permission) is not known to be inside the workspace.
    let file: string;
    try { file = real(resolve(dir, target)); } catch { return true; }
    return !file.startsWith("/dev/") && existsSync(file) && !within(check.workspace, file) && !temp.some((root) => root !== sep && within(root, file)) && !inRepo(file);
  });
};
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
const homeRoots = () => {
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
/** `name@version`, `@scope/name@version`: a package npx and its kind fetch instead of the project's copy. */
const PINNED_PACKAGE = /^(?:@[^/\s]+\/)?[^@/\s-][^@/\s]*@/;

/** A device a write can destroy: a disk, not a stream such as /dev/null or a terminal. */
const DEVICE = /^\/dev\/(?!null$|zero$|u?random$|std(?:in|out|err)$|tty\w*$|fd\/)/;
/** An output redirect word, alone (`>`) or holding its target (`2>/dev/sda`): `>`, `>>`, `>|`, `&>`, `>&`, `<>`. */
const OUTPUT = /^(?:\d*|&)(?:>>?(?:&[|!]?|[|!])?|<>)(.*)$/;

/** ssh options that take the next word as their value. */
const sshTakesValue = (arg: string) => { const found = /^-[a-zA-Z]*?([BbcDEeFIiJLlmOoPpQRSWw])(.*)$/.exec(arg); return !!found && found[2] === ""; };
/** Simple commands checked per riskOf() call; nested shells and wrappers each check every tail, so this bounds the work. */
const BUDGET = 2_000;
/** The command being checked, set by riskOf: `workspace` is where it starts, whatever `cd` it runs, and `budget` the simple commands left to check. A /reload loads this file again, so a gate kept across it must see the same cell. */
const check = processState("pi-guards.risk-check", () => ({ workspace: "", budget: BUDGET, targets: [] as Target[] }));

/**
 * One path a deletion command (rm, find -delete, rsync --delete) removes, as the guard itself resolves it, for the models that judge the command.
 * `path` is the real path (a glob's literal directory); `link` says a symlink below the top directory leads elsewhere; `why` says what could not be resolved.
 */
export type Target = { arg: string; path?: string; area: "workspace" | "temp" | "home" | "outside" | "unknown"; exists?: boolean; link?: true; why?: string };
/** Most targets kept per command. */
const MAX_TARGETS = 20;

// Windows spells programs with .exe in any case: PowerShell.EXE is powershell.
const interpreterOf = (name: string) => INTERPRETERS.find((program) => program.test(name.replace(/\.exe$/i, "")));

/**
 * Splits shell text into simple commands, at `; & | ( )`, newlines, `$(...)`, `<(...)` and backticks. Quotes and heredoc
 * bodies become words or bodies of their command, never commands; substitutions inside double quotes and unquoted
 * heredocs still run, so they are commands of their own, and the word holding one reads `$()`. `closed` is false when
 * a quote, substitution or heredoc never ends.
 */
function lex(s: string, from: number, until?: ")", spans?: [number, number][]): { commands: Command[]; end: number; closed: boolean; complex: boolean } {
  const commands: Command[] = [], nested: Command[] = [];
  const pending: { delimiter: string; strip: boolean; expand: boolean; into: string[] }[] = [];
  let words: string[] = [], heredocs: string[] = [], word: string | undefined, piped = false, closed = true, depth = 0, complex = false;
  // Whether the word so far began quoted or escaped: a quoted `>` is data, so its word is marked LITERAL, and an unquoted
  // `<` or `>` after it starts a redirect of its own (`''>x`, `"2">x`).
  let literal = false;
  // Groups opened as a pipe's reader: every command in them may read that pipe, `( true; sh )` and `{ true; sh; }`.
  const groups: boolean[] = [];
  // Depths at which a `case` is open: a `)` at that depth ends a pattern, it closes no substitution or subshell.
  const cases: number[] = [];
  const atStart = () => words.every((item) => KEYWORDS.has(item));
  const grouped = () => groups.includes(true);
  const quoting = () => { if (/^(?:\d*|&)$/.test(word ?? "")) literal = true; };
  const endWord = () => { if (word !== undefined && !literal && atStart()) { if (word === "case") cases.push(depth); else if (word === "esac") cases.pop(); } if (word !== undefined) words.push(literal && REDIRECT.test(word) ? LITERAL + word : word); word = undefined; literal = false; };
  const endCommand = (nextPiped = false) => {
    endWord();
    const empty = !words.length && !heredocs.length;
    if (!empty) {
      commands.push({ words, heredocs, piped });
      // A compound command reading a pipe passes it to every command in it, as a group does.
      if (/^(?:\{|if|while|until|for|select|case)$/.test(words[0])) groups.push(piped);
      if (/^(?:\}|fi|done|esac)$/.test(words[0])) groups.pop();
    }
    // A line ending in `|` continues the pipeline on the next line.
    const continued = empty && piped;
    words = []; heredocs = []; piped = nextPiped || continued || grouped();
  };
  const take = (inner: { commands: Command[]; closed: boolean; complex: boolean }) => { for (const item of inner.commands) item.substituted = true; nested.push(...inner.commands); closed &&= inner.closed; complex ||= inner.complex; };
  // `$(...)` in `text` from `start`, the index after `$(`: returns the index of its `)`.
  const paren = (text: string, start: number) => { const inner = lex(text, start, ")", text === s ? spans : undefined); take(inner); return inner.end; };
  // A backtick substitution, as the shell reads it: `\\`, `` \` `` and `\$` (and `\"` inside double quotes) unescaped.
  const tick = (text: string, start: number, quoted: boolean) => {
    let end = start, raw = "";
    // Where each character of `raw` stands in `text`, to place the comments found in it.
    const where: number[] = [];
    for (; end < text.length && text[end] !== "`"; end++) {
      if (text[end] === "\\" && (/[\\`$]/.test(text[end + 1] ?? "") || (quoted && text[end + 1] === '"'))) raw += text[++end];
      else raw += text[end];
      where.push(end);
    }
    if (end >= text.length) closed = false;
    const inner: [number, number][] | undefined = text === s && spans ? [] : undefined;
    take(lex(raw, 0, undefined, inner));
    for (const [from, to] of inner ?? []) spans!.push([where[from], to < raw.length ? where[to] : end]);
    return end;
  };
  const add = (text: string) => { word = `${word ?? ""}${text}`; };
  // The body of a double-quoted string from `start`, after its opening quote, into `word`; the index of the closing quote.
  const dquote = (start: number): number => {
    let j = start, end: number;
    for (; j < s.length && s[j] !== '"'; j++) {
      if (s[j] === "\\") { if (s[j + 1] !== "\n") add(s[j + 1] ?? ""); j++; }
      else if (s[j] === "$" && (end = dollar(j, true)) >= 0) j = end;
      else if (s.startsWith("$(", j)) { j = paren(s, j + 2); add(SUBSTITUTED); }
      else if (s[j] === "`") { j = tick(s, j + 1, true); add(SUBSTITUTED); }
      else add(s[j]);
    }
    if (j >= s.length) closed = false;
    return j;
  };
  // `${...}` from `start`, into `word`: a `"` in it opens a string of its own, even inside double quotes, and `'` quotes only outside them. The index of its `}`.
  const braced = (start: number, inQuotes: boolean): number => {
    add("${");
    let j = start + 2, end: number;
    for (; j < s.length; j++) {
      const d = s[j];
      if (d === "}") { add(d); return j; }
      if (d === "\\") { if (s[j + 1] !== "\n") add(s[j + 1] ?? ""); j++; }
      else if (d === '"') j = dquote(j + 1);
      else if (d === "'" && !inQuotes) {
        const close = s.indexOf("'", j + 1);
        if (close < 0) { closed = false; add(s.slice(j + 1)); return s.length; }
        add(s.slice(j + 1, close)); j = close;
      }
      else if (d === "$" && (end = dollar(j, inQuotes)) >= 0) j = end;
      else if (s.startsWith("$(", j)) { j = paren(s, j + 2); add(SUBSTITUTED); }
      else if (d === "`") { j = tick(s, j + 1, inQuotes); add(SUBSTITUTED); }
      else add(d);
    }
    closed = false;
    return j;
  };
  // An arithmetic expression, from the index after its opener: `((...))` and `$((...))` (kind "("), or `$[...]` (kind "["). `<<` shifts there and
  // starts no heredoc, and only its substitutions run, so they alone become commands. The index of its last character; -1,
  // with nothing taken, when it is none (`((a); b)` is two subshells).
  const arithmetic = (from: number, kind: "(" | "["): number => {
    const mark = nested.length, wasClosed = closed, wasComplex = complex, saved = word;
    const close = kind === "(" ? ")" : "]";
    let level = 0;
    for (let j = from, end = -1; j < s.length; j++) {
      const d = s[j];
      if (d === "\\") j++;
      else if (d === "'") { const quote = s.indexOf("'", j + 1); if (quote < 0) break; j = quote; }
      else if (d === '"') { j = dquote(j + 1); if (j >= s.length) break; }
      else if (d === "$" && (end = dollar(j, false)) >= 0) j = end;
      else if (s.startsWith("$(", j)) j = paren(s, j + 2);
      else if (d === "`") j = tick(s, j + 1, false);
      else if (d === kind) level++;
      else if (d === close) {
        if (level) level--;
        else if (kind === "[" || s[j + 1] === ")") { word = saved; return kind === "[" ? j : j + 1; }
        else break;
      }
    }
    nested.length = mark; closed = wasClosed; complex = wasComplex; word = saved;
    return -1;
  };
  // A `$((`, `$[` or `${` at `j`, into `word`: the index of its last character, or -1 when none starts there.
  const dollar = (j: number, inQuotes: boolean): number => {
    const end = s.startsWith("$((", j) ? arithmetic(j + 3, "(") : s.startsWith("$[", j) ? arithmetic(j + 2, "[") : s.startsWith("${", j) ? braced(j, inQuotes) : -1;
    if (end >= 0 && !s.startsWith("${", j)) add(SUBSTITUTED);
    return end;
  };
  let i = from, at = -1;
  for (; i < s.length; i++) {
    const c = s[i];
    if (c === ")" && cases.length && cases.at(-1) === depth && !(word === "esac" && atStart())) { endCommand(); piped = grouped(); continue; }
    if (c === until && depth === 0) { endCommand(); return { commands: [...commands, ...nested], end: i, closed, complex }; }
    if (c === "\\") { if (s[i + 1] !== "\n") { quoting(); word = `${word ?? ""}${s[i + 1] ?? ""}`; } i++; }
    else if (c === "'") {
      quoting();
      const end = s.indexOf("'", i + 1);
      if (end < 0) { closed = false; word = `${word ?? ""}${s.slice(i + 1)}`; i = s.length; }
      else { word = `${word ?? ""}${s.slice(i + 1, end)}`; i = end; }
    } else if (c === "$" && s[i + 1] === "'") {
      quoting();
      // ANSI-C quoting: an escape may spell any text, so a body with one keeps a `$` and counts as an expansion.
      let end = i + 2;
      while (end < s.length && s[end] !== "'") end += s[end] === "\\" ? 2 : 1;
      if (end >= s.length) closed = false;
      const body = s.slice(i + 2, end);
      word = `${word ?? ""}${body.includes("\\") ? `$${body}` : body}`;
      i = end;
    } else if (c === "$" && s[i + 1] === '"') continue;
    else if (c === '"') {
      quoting();
      word ??= "";
      i = dquote(i + 1);
    } else if (c === "$" && (at = dollar(i, false)) >= 0) i = at;
    // A `((` where a command starts is an arithmetic command, `for ((;;))` a loop's.
    else if (c === "(" && s[i + 1] === "(" && word === undefined && (atStart() || (words.length === 1 && words[0] === "for")) && (at = arithmetic(i + 2, "(")) >= 0) { word = "(("; i = at; }
    else if ((c === "$" || c === "<" || c === ">") && s[i + 1] === "(") {
      // `>(...)` reads what its command writes there, as a pipe's reader does.
      const first = nested.length;
      i = paren(s, i + 2);
      if (c === ">") for (const item of nested.slice(first)) item.piped = true;
      word = `${word ?? ""}${SUBSTITUTED}`;
    }
    else if (c === "`") { i = tick(s, i + 1, false); word = `${word ?? ""}${SUBSTITUTED}`; }
    else if (c === "#" && word === undefined) { const end = s.indexOf("\n", i); spans?.push([i, end < 0 ? s.length : end]); i = (end < 0 ? s.length : end) - 1; }
    // A here-string's word is its body: `<<<` stands alone, so the body is the next word, as the shell reads it. A
    // number before it is the fd it feeds (`3<<<x`), so it is no word of its own.
    else if (s.startsWith("<<<", i)) {
      if (word !== undefined && !literal && /^\d+$/.test(word)) { words.push(`${word}<<<`); word = undefined; } else { endWord(); words.push("<<<"); }
      i += 2;
    }
    else if (c === "<" && s.startsWith("<<", i)) {
      const match = heredocDelimiter(s, i + 2);
      if (!match) { word = `${word ?? ""}<<`; i++; continue; }
      // A number before it is the fd it feeds (`3<<EOF`), no word of its own; the body is still checked as input.
      if (word !== undefined && !literal && /^\d+$/.test(word)) word = undefined;
      endWord();
      // A delimiter that is no plain word (`'E O F'`, `$x`) may end the body where this cannot tell.
      complex ||= !match.simple;
      // Any quoting in the delimiter word keeps the body literal; otherwise it expands.
      pending.push({ delimiter: match.delimiter, strip: match.strip, expand: !match.quoted, into: heredocs });
      i = match.end - 1;
    } else if (c === "\n") {
      endCommand();
      let position = i + 1;
      for (const heredoc of pending.splice(0)) {
        const lines: string[] = [];
        let ended = false;
        while (position < s.length && !ended) {
          const newline = s.indexOf("\n", position), lineEnd = newline < 0 ? s.length : newline;
          const line = s.slice(position, lineEnd);
          position = lineEnd + 1;
          if ((heredoc.strip ? line.replace(/^\t+/, "") : line) === heredoc.delimiter) ended = true;
          else lines.push(line);
        }
        closed &&= ended;
        const body = lines.join("\n");
        if (heredoc.expand) for (let k = 0; k < body.length; k++) {
          if (body[k] === "\\") k++;
          else if (body.startsWith("$(", k)) k = paren(body, k + 2);
          else if (body[k] === "`") k = tick(body, k + 1, false);
        }
        heredoc.into.push(body);
      }
      i = position - 1;
    } else if (c === "&" && ((word !== undefined && !literal && /^(?:\d*|&)[<>]+$/.test(word)) || s[i + 1] === ">")) {
      // `&>` and `&>>` start a redirect, so they end the word before them, as in `sh&>/dev/null`. The word, not the
      // previous character, tells `>&`, so a backslash-newline between them still joins them.
      if (s[i + 1] === ">" && !(word !== undefined && /[<>]$/.test(word))) endWord();
      word = `${word ?? ""}${c}`;
    }
    // `>|` writes over a file, as `>` does, and zsh's `>&|` writes both streams; neither is a pipe.
    else if (c === "|" && word !== undefined && !literal && /^(?:\d*|&)>>?&?$/.test(word)) word += c;
    // zsh's `>!` and `>&!` write over a file as `>|` does; `!` ends no word, so only the redirect word is checked here.
    else if (c === "!" && word !== undefined && !literal && /^(?:\d*|&)>>?&?$/.test(word)) word += c;
    else if (c === "|") { const pipe = s[i + 1] !== "|"; if (s[i + 1] === "|" || s[i + 1] === "&") i++; endCommand(pipe); }
    else if (c === "(") { depth++; const reads: boolean = piped && !words.length && word === undefined; endCommand(); groups.push(reads); piped = piped || reads || grouped(); }
    else if (c === ")") { depth = Math.max(0, depth - 1); endCommand(); groups.pop(); piped = grouped(); }
    else if (c === ";" || c === "&") { if (s[i + 1] === c) i++; endCommand(); }
    else if (c === " " || c === "\t") endWord();
    // `<` and `>` end the word before them, as in `sh>/dev/null`, unless it is the redirect's own fd or operator.
    else if ((c === "<" || c === ">") && word !== undefined && (literal || !/^(?:\d*|&)(?:[<>]+&?)?$/.test(word))) { endWord(); word = c; }
    else word = `${word ?? ""}${c}`;
  }
  endCommand();
  if (until || pending.length) closed = false;
  for (const heredoc of pending) heredoc.into.push("");
  return { commands: [...commands, ...nested], end: i, closed, complex };
}

/** Where the comments of `command` stand, as [from, to) index pairs; each ends before its newline. */
export function commentSpans(command: string): [number, number][] {
  const spans: [number, number][] = [];
  lex(command, 0, undefined, spans);
  return spans;
}

/**
 * The heredoc delimiter word after `<<` at `at`, read as the shell reads a word: quotes and escapes removed, up to an
 * unquoted blank or operator. `simple` when it is a plain word, quoted or not; undefined when no word follows.
 */
function heredocDelimiter(s: string, at: number): { delimiter: string; strip: boolean; quoted: boolean; simple: boolean; end: number } | undefined {
  const strip = s[at] === "-";
  let j = strip ? at + 1 : at, delimiter = "", quoted = false, simple = true;
  while (s[j] === " " || s[j] === "\t") j++;
  const begin = j;
  for (; j < s.length && !/[\s<>;&|()]/.test(s[j]); j++) {
    const c = s[j];
    if (c === "\\") { quoted = true; if (s[j + 1] === undefined || s[j + 1] === "\n") simple = false; delimiter += s[++j] ?? ""; }
    else if (c === "'" || c === '"') {
      quoted = true;
      const close = s.indexOf(c, j + 1);
      if (close < 0) { simple = false; delimiter += s.slice(j + 1); j = s.length; break; }
      const inner = s.slice(j + 1, close);
      if (c === '"' && /[$`\\]/.test(inner)) simple = false;
      delimiter += inner;
      j = close;
    } else { if (c === "$" || c === "`") simple = false; delimiter += c; }
  }
  if (j === begin) return undefined;
  return { delimiter, strip, quoted, simple: simple && /^[\w.@%+:,\/=!-]+$/.test(delimiter), end: j };
}

/** A redirect operator whose target is the next word, as `>` in `> out.txt`. */
const BARE_REDIRECT = /^(?:\d*|&)[<>]+(?:&[|!]?|[|!])?$/;
const start = (words: readonly string[]) => {
  let index = 0;
  while (index < words.length) {
    const word = words[index];
    // `function name { ... }` declares, and its body runs where it is called.
    if (word === "function") index += 2;
    // A redirect may stand before the program, as `2>/dev/null git push`.
    else if (REDIRECT.test(word)) index += BARE_REDIRECT.test(word) ? 2 : 1;
    // `{fd}>file` names the descriptor it opens; `coproc NAME { ... }` names the coprocess.
    else if (/^\{\w+\}$/.test(word) && REDIRECT.test(words[index + 1] ?? "")) index++;
    else if (word === "coproc" && words[index + 2] === "{") index += 2;
    else if (KEYWORDS.has(word) || ASSIGNMENT.test(word)) index++;
    else break;
  }
  return index;
};
const baseName = (word: string) => word.replace(/^.*\//, "");
/** `words` without redirects and their targets, so a `2> /dev/null` reads as no operand. */
const unredirected = (words: readonly string[]) => {
  const kept: string[] = [];
  for (let index = 0; index < words.length; index++) {
    if (REDIRECT.test(words[index])) { if (BARE_REDIRECT.test(words[index])) index++; }
    else kept.push(words[index]);
  }
  return kept;
};
/**
 * Words as `env -S` splits its text: at unquoted blanks and `\_`, with quotes and backslash escapes, and no `;` or `|`
 * of the shell's. A word starting with an unescaped `#`, or a `\c`, ends the text; `${NAME}` keeps its `$`, so the word
 * counts as computed.
 */
function splitWords(value: string) {
  const words: string[] = [], text = value.replaceAll(LITERAL, "");
  let word: string | undefined, quote = "";
  const ESCAPES: Record<string, string> = { f: "\f", n: "\n", r: "\r", t: "\t", v: "\v", "#": "#", $: "$", '"': '"', "'": "'", "\\": "\\" };
  for (let i = 0; i < text.length; i++) {
    const c = text[i], next = text[i + 1];
    if (quote === "'") { if (c === "'") quote = ""; else if (c === "\\" && (next === "'" || next === "\\")) word += text[++i]; else word += c; continue; }
    if (c === "\\" && next !== undefined) {
      i++;
      if (next === "c" && !quote) break;
      if (next === "_") { if (quote) word = (word ?? "") + " "; else { if (word !== undefined) words.push(word); word = undefined; } continue; }
      word = (word ?? "") + (ESCAPES[next] ?? next);
      continue;
    }
    if (quote === '"') { if (c === '"') quote = ""; else word += c; continue; }
    if (c === "'" || c === '"') { quote = c; word ??= ""; }
    else if (/\s/.test(c)) { if (word !== undefined) words.push(word); word = undefined; }
    else if (c === "#" && word === undefined) break;
    else word = (word ?? "") + c;
  }
  if (word !== undefined) words.push(word);
  // env passes them as arguments: a `>` among them is no redirect.
  return words.map((item) => REDIRECT.test(item) ? LITERAL + item : item);
}

type Unwrapped = { command?: readonly string[]; scripts: string[]; writes: string[]; chdir: string[]; replace?: string; hidden?: true };
/**
 * The command wrapper `name` runs from its words `args`, the shell scripts it runs (`flock f -c '...'`), the files it
 * writes (`time -o f`), the directories it runs in (`env -C d`) and xargs's replace string (`-I {}`); env's `-S` text is
 * split into its words in place, as env does. Undefined when an option is not in the wrapper's table, or a word that
 * may be an option or its value is computed (`timeout $opt 1 cmd`): the caller then checks every tail.
 */
function unwrap(name: string, args: readonly string[]): Unwrapped | undefined {
  const spec = WRAPPER_SPECS[name];
  if (!spec) return undefined;
  const words = [...args], result: Unwrapped = { scripts: [], writes: [], chdir: [] }, assignments: string[] = [];
  let positional = spec.positional ?? 0, options = true, script = false;
  // A valued option's value: env's -S text is spliced in as words, a script option's value is the command it runs.
  const split = (option: string, at: number, value: string) => {
    // Text the shell expands first (`env -S "A=$S"`) may hold any words: the command is hidden.
    if (name === "env" && (option === "S" || option === "--split-string")) { if (computed(value)) result.hidden = true; else words.splice(at + 1, 0, ...splitWords(value)); }
    // env changes directory once, to its last -C; nested envs each move from where the outer one left.
    if (name === "env" && (option === "C" || option === "--chdir")) result.chdir = [value];
    if (name === "xargs" && (option === "I" || option === "J" || option === "--replace")) result.replace = value;
    if (spec.writes?.includes(option)) result.writes.push(value);
    if (spec.script?.includes(option)) { result.scripts.push(value); script = true; }
  };
  // getopt_long takes a unique prefix of a long option (`timeout --pres`).
  const longs = [...spec.long ?? [], ...spec.longValued ?? [], ...spec.longOptional ?? []];
  const full = (option: string) => { const named = longsOf(option, longs); return named.length === 1 ? named[0] : undefined; };
  // `command -v x` and `-V` only look the name up.
  if (name === "command" && /^-[a-zA-Z]*[vV]/.test(words.find((word) => !word.startsWith("-") || /[vV]/.test(word)) ?? "")) return result;
  for (let index = 0; index < words.length; index++) {
    if (script) return result;
    const word = words[index];
    // env takes any `name=value` before its command as a variable; one named like a shell variable stays with the
    // command, so a variable that runs code is still seen there.
    if (name === "env" && /^[^=-][^=]*=/.test(word) && !computed(word.slice(0, word.indexOf("=")))) { if (ASSIGNMENT.test(word)) assignments.push(word); options = false; continue; }
    if ((options || positional > 0) && computed(word)) return undefined;
    if (options && word === "--") { options = false; continue; }
    if (options && ((name === "env" && word === "-") || (name === "nice" && /^-\d+$/.test(word)))) continue;
    if (options && word.startsWith("--")) {
      const equals = word.indexOf("="), option = full(equals < 0 ? word : word.slice(0, equals));
      if (option === undefined) return undefined;
      if (spec.longOptional?.includes(option)) { if (name === "xargs" && option === "--replace") result.replace = equals < 0 ? "{}" : word.slice(equals + 1); continue; }
      if (spec.long?.includes(option)) { if (equals >= 0) return undefined; continue; }
      const at = equals < 0 ? ++index : index;
      // A computed value is fine where its use is recorded, as for a short option.
      if (equals < 0 && computed(words[at] ?? "") && !spec.writes?.includes(option) && !(name === "env" && option === "--split-string")) return undefined;
      split(option, at, equals < 0 ? words[at] ?? "" : word.slice(equals + 1));
      continue;
    }
    if (options && word.length > 1 && word.startsWith("-")) {
      for (let k = 1; k < word.length; k++) {
        const c = word[k];
        if (spec.flags?.includes(c)) continue;
        if (spec.glued?.includes(c)) { if (name === "xargs" && c === "i") result.replace = word.slice(k + 1) || "{}"; break; }
        if (!spec.valued?.includes(c)) return undefined;
        const glued = k + 1 < word.length, at = glued ? index : ++index;
        // A computed value is fine where its use is recorded: a written file, env's split text.
        if (!glued && computed(words[at] ?? "") && !spec.writes?.includes(c) && !(name === "env" && c === "S")) return undefined;
        split(c, at, glued ? word.slice(k + 1) : words[at] ?? "");
        break;
      }
      continue;
    }
    if (positional > 0) { positional--; continue; }
    return { ...result, command: [...assignments, ...words.slice(index)] };
  }
  return result;
}

/** A file a wrapper writes, with the `env -C` directories of the layers outside it, where its relative path resolves. */
type Write = { target: string; chdir: readonly string[] };
/**
 * The command `words` runs once its wrappers are peeled, with the assignments before each layer kept in front (so
 * `env LD_PRELOAD=x command ls` keeps its variable), the scripts wrappers run, and whether xargs adds words read from its
 * input. Undefined when a wrapper's options are not all in its table: the caller then checks every tail.
 */
function peel(command: readonly string[]): { words: readonly string[]; scripts: string[]; writes: Write[]; chdir: string[]; xargs: boolean; hidden: boolean } | undefined {
  let words: readonly string[] = unredirected(command);
  const scripts: string[] = [], writes: Write[] = [], chdir: string[] = [], assignments: string[] = [];
  let xargs = false, hidden = false;
  for (let depth = 0; depth < 32; depth++) {
    const at = start(words), name = programOf(words);
    assignments.push(...words.slice(0, at).filter((word) => ASSIGNMENT.test(word)));
    if (!WRAPPERS.has(name)) return { words: [...assignments, ...words.slice(at)], scripts, writes, chdir, xargs, hidden };
    const inner = unwrap(name, words.slice(at + 1));
    if (!inner) return undefined;
    scripts.push(...inner.scripts);
    hidden ||= !!inner.hidden;
    writes.push(...inner.writes.map((target) => ({ target, chdir: [...chdir] })));
    chdir.push(...inner.chdir);
    // Under xargs, a wrapper that names no command runs the first word read from the input (`xargs env`), and words
    // holding the replace string are replaced by input (`xargs -I status git status`).
    const command = inner.command ?? (xargs ? [XARGS_INPUT] : []);
    // The utility name itself is never replaced (`xargs -I cat cat cat` runs cat).
    words = inner.replace === undefined ? command : command.map((word, index) => index > start(command) && word.includes(inner.replace!) ? XARGS_INPUT : word);
    xargs ||= name === "xargs";
  }
  return undefined;
}
/** A word xargs reads from its input. */
const XARGS_INPUT = "$xargs";
/** The word stdin is redirected from (`< a.sh`, `0< a.sh`, `< <(...)`); not a heredoc, here-string, `<&` or `<>`. */
const stdinFrom = (words: readonly string[]) => {
  for (let index = 0; index < words.length; index++) {
    const match = /^0*<(?![<&>])(.*)$/.exec(words[index]);
    if (match) return match[1] || words[index + 1] || SUBSTITUTED;
  }
  return undefined;
};
/** The bodies of `<<< body`, which the command reads as its input, as a heredoc's. */
const hereStrings = (words: readonly string[]) => words.flatMap((word, index) => /^0*<<<$/.test(word) && index + 1 < words.length ? [words[index + 1]] : []);
const programOf = (words: readonly string[]) => baseName(words[start(words)] ?? "");
/**
 * The long options of `longs` that `arg` may name, as getopt_long and git read it: the exact one, else every one it is a
 * prefix of (`--forc` for `--force`), with any `=value` dropped. A check for a risky option counts every candidate, so
 * an ambiguous prefix fails closed.
 */
const longsOf = (arg: string, longs: readonly string[]) => {
  const option = arg.split("=")[0];
  if (!/^--./.test(option)) return [];
  return longs.includes(option) ? [option] : longs.filter((long) => long.startsWith(option));
};
/** True when `arg` may name one of `longs`, a unique prefix of it included. */
const names = (arg: string, ...longs: string[]) => longsOf(arg, longs).length > 0;
/** A word the shell may turn into other words: an expansion, a substitution, a glob or a brace list. */
const computed = (word: string) => /[$*?[`]|\{[^}]*(?:,|\.\.)/.test(word);

/**
 * True for a direct child of the temp directory, named literally: removing it removes that entry, a symlink included,
 * so nothing outside the temp directory is reached, whatever another command links meanwhile. `$TMPDIR` never counts:
 * the same text may point it anywhere first, through quotes or a computed name.
 */
function insideTemp(target: string) {
  const temp = process.env.TMPDIR?.replace(/\/*$/, "/");
  const roots = ["/tmp/", "/private/tmp/", ...(temp && temp !== "/" ? [temp] : [])];
  const root = roots.find((prefix) => target.startsWith(prefix));
  const rest = root === undefined ? "" : target.slice(root.length);
  return rest !== "" && rest !== "." && rest !== ".." && !rest.includes("/") && !rest.includes("~") && !computed(rest);
}

/**
 * True when every directory the command may run in resolves `target`, a literal path with no `..`, to a place inside the
 * workspace that holds no VCS metadata. The workspace itself counts only with `root`. Links are followed, so one that leads
 * out of the workspace is outside.
 */
function inWorkspace(target: string, cwd: Cwd, root = false) {
  const path = normalized(target);
  if (!path || computed(path) || /^[^/]*:/.test(path) || path.split("/").includes("..") || cwd.length === 0) return false;
  return cwd.every((dir) => {
    if (!dir) return false;
    let file: string;
    try { file = real(resolve(dir, path)); } catch { return false; }
    if (!ownWorkspace(file, check.workspace)) return false;
    return file === check.workspace ? root : !file.slice(check.workspace.length + 1).split(sep).some(isMetadata);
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

/** What deleting the word `arg` reaches, in each directory the command may run in. */
function targetsOf(arg: string, cwd: Cwd): Target[] {
  const word = normalized(arg);
  if (!word) return [];
  if (/[$`]/.test(word)) return [{ arg, area: "unknown", why: "expansion" }];
  const glob = computed(word);
  // A glob or brace word names what the shell finds in its literal directory: the part before the first computed component.
  const literal = glob ? (() => { const cut = word.lastIndexOf("/", word.search(/[*?[]|\{[^}]*(?:,|\.\.)/)); return cut < 0 ? "." : cut === 0 ? "/" : word.slice(0, cut); })() : word;
  return cwd.map((dir): Target => {
    if (!dir) return { arg, area: "unknown", why: "directory unknown" };
    try {
      const lexical = resolve(dir, literal), path = real(lexical);
      // A wildcard over a whole temp root reaches every program's temp files, so it is not routine cleanup.
      if (glob) return wholeTempGlob(word, literal, path) ? { arg, area: "unknown", why: "glob over a whole top directory" } : { arg, path, area: areaOf(path), why: "glob" };
      return { arg, path, area: areaOf(path), exists: existsSync(path), ...(sameFile(path, settled(lexical)) ? {} : { link: true as const }) };
    } catch (error) { return { arg, area: "unknown", why: `unresolved: ${(error as NodeJS.ErrnoException).code ?? "error"}` }; }
  });
}
function addTarget(target: Target) {
  if (check.targets.length < MAX_TARGETS && !check.targets.some((known) => JSON.stringify(known) === JSON.stringify(target))) check.targets.push(target);
}
/** Records what a deletion command removes; riskOf's walk calls it where it sees one, so the targets come from the same reading of the command. */
const noteDeletion = (words: readonly string[], cwd: Cwd) => { for (const word of words) for (const target of targetsOf(word, cwd)) addTarget(target); };

function rmRisk(args: readonly string[], cwd: Cwd) {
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
function gitShellValues(sub: string, rest: readonly string[]): string[] {
  const spec = GIT_SHELL_OPTIONS[sub];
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

function gitRisk(args: readonly string[], cwd: Cwd): string[] {
  let index = 0, config = false;
  while (index < args.length && args[index].startsWith("-")) {
    const arg = args[index];
    // `-c key=value`, `-ckey=value`, `--config-env` and `--exec-path=dir` set what git runs.
    config ||= /^-c/.test(arg) || /^--config-env(?:=|$)/.test(arg) || /^--exec-path=/.test(arg);
    index += GIT_VALUED.has(arg) ? 2 : 1;
  }
  const sub = args[index], rest = args.slice(index + 1);
  if (sub === undefined) return config ? ["git with inline config"] : [];
  if (computed(sub)) return [HIDDEN_IN_EXPANSION];
  // Settings such as `core.sshCommand`, `core.pager` or an alias run commands of their own.
  const inline = config ? ["git with inline config"] : [];
  if (!GIT_KNOWN.has(sub)) return [config ? "git with inline config" : "unrecognized git command"];
  // `submodule foreach` runs its text as a script in each submodule; `bisect run` runs its command.
  const foreach = sub === "submodule" ? rest.indexOf("foreach") : -1;
  if (foreach >= 0) { const script = rest.slice(foreach + 1); while (script[0]?.startsWith("-")) script.shift(); return [...inline, ...risks(script.join(" "), cwd)]; }
  if (sub === "bisect" && rest[0] === "run") return [...inline, ...commandRisks(rest.slice(1), [], false, cwd)];
  // `rebase --exec`, `fetch --upload-pack` and the like run their value as a command.
  const ran = gitShellValues(sub, rest).flatMap((value) => risks(value, cwd));
  if (config || ran.length) return [...inline, ...ran];
  const has = (pattern: RegExp) => rest.some((arg) => pattern.test(arg));
  const named = (...longs: string[]) => rest.some((arg) => names(arg, ...longs));
  // Short flags of every word, so `-df` counts as `-d -f`.
  // A flag that takes a value ends its word (`-Bfeat`, `-e*.log`), so the value letters are no flags.
  const valueFlag = sub === "clean" ? "e" : sub === "push" ? "o" : /^(?:checkout|switch)$/.test(sub) ? "bBcC" : "";
  const flags = rest.flatMap((arg) => { if (!/^-[a-zA-Z]/.test(arg)) return []; let letters = ""; for (const c of arg.slice(1)) { if (!/[a-zA-Z]/.test(c)) break; letters += c; if (valueFlag.includes(c)) break; } return [letters]; }).join("");
  // An ANSI-C quoted flag (`$'--\x68ard'`) may spell any flag.
  if (/^(?:reset|clean|checkout|switch|push)$/.test(sub) && has(/^\$-/)) return ["history-changing git command"];
  const forced = flags.includes("f") || named("--force");
  // Expiring the reflog or pruning now drops the commits a reset or rebase would otherwise leave recoverable.
  if ((sub === "reflog" && /^(?:expire|delete)$/.test(rest[0] ?? "")) || (sub === "gc" && has(/^--prune=(?:now|all)$/))) return ["history-changing git command"];
  if ((sub === "reset" && named("--hard", "--merge", "--keep")) || (sub === "clean" && forced)) return ["history-changing git command"];
  // Only a push that rewrites or deletes remote refs counts: a forced one, a `+` or `:` refspec, `--delete`, `--mirror`, `--prune`.
  if (sub === "push" && (forced || flags.includes("d") || named("--force-with-lease", "--force-if-includes", "--delete", "--mirror", "--prune") || rest.some((arg) => /^[+:]/.test(arg)))) return [PUSH];
  // A setting such as core.fsmonitor, core.hooksPath or an alias runs commands in later, ordinary git commands.
  // `git config get` and `list` (git 2.46+) only read.
  // `--unset`, `--remove-section` and the like change a setting with a single operand.
  if (sub === "config" && (named("--unset", "--unset-all", "--remove-section", "--rename-section", "--replace-all", "--add") || /^(?:unset|remove-section|rename-section)$/.test(rest[0] ?? ""))) return ["changing git config"];
  if (sub === "config" && !/^(?:get|list)$/.test(rest[0] ?? "") && !has(/^(?:--get|--get-all|--get-regexp|--list|-l|--show-origin|--show-scope|--name-only)$/) && rest.filter((arg) => !arg.startsWith("-")).length >= 2) return ["changing git config"];
  if ((sub === "checkout" && (flags.includes("f") || named("--force"))) || (sub === "switch" && (flags.includes("f") || named("--force", "--discard-changes")))) return ["discarding uncommitted changes"];
  return [];
}

/** True when the project at `cwd`, or a parent, installs the binary a package runner names, so it runs that copy. */
function installedBin(spec: string, cwd: Cwd): boolean {
  // A path runs the project's file; `user/repo`, `github:x/y` or a URL is fetched.
  if (/^(?:\.{1,2})?\//.test(spec)) return true;
  // A scoped package is found by its own name: `@evil/tsc` is fetched even where `typescript` installs a `tsc`.
  const scoped = /^@[^/]+\/[^/]+$/.test(spec);
  if ((!scoped && spec.includes("/")) || spec.includes(":") || computed(spec)) return false;
  // Installed only where it is installed in every directory the command may run in; an unknown one (`cd "$x"`) has none.
  if (cwd.length !== 1) return cwd.length > 0 && cwd.every((dir) => installedBin(spec, [dir]));
  if (!cwd[0]) return false;
  for (let dir = cwd[0]; ; dir = dirname(dir)) {
    if (existsSync(scoped ? join(dir, "node_modules", spec, "package.json") : join(dir, "node_modules", ".bin", spec))) return true;
    if (dirname(dir) === dir) return false;
  }
}

/**
 * npx, bunx, `npm exec`/`npm x` and `bun x` run a package's binary, fetching the package when the project at `cwd` (or a
 * parent) does not install it, and always with `--yes`, `--package` or a version. npm assumes `--yes` without a
 * terminal, so a missing package runs with no prompt. `dlx`, uvx, `pipx run` and the like always fetch.
 */
function packageRisks(name: string, args: readonly string[], cwd: Cwd): string[] {
  // The first word that is not an option or an option's value: a package manager's subcommand.
  const operandAt = (from: number) => { for (let index = from; index < args.length; index++) { if (!args[index].startsWith("-")) return index; if (PM_VALUED.test(args[index])) index++; } return -1; };
  let sub = /^(?:npm|pnpm|yarn|bun)$/.test(name) ? operandAt(0) : -1;
  // A word after an option this does not know may be its value: an `exec` or `x` past only options and such words is
  // the subcommand (`npm --omit dev exec x`).
  if (sub > 0 && args[sub - 1].startsWith("-") && !/^(?:exec|x|dlx)$/.test(args[sub])) {
    const later = args.findIndex((arg, index) => index > sub && /^(?:exec|x|dlx)$/.test(arg) && args.slice(0, index).every((word, k) => word.startsWith("-") || (args[k - 1] ?? "").startsWith("-")));
    if (later > 0) sub = later;
  }
  const subName = sub < 0 ? "" : args[sub];
  if (name === "pnpx" || (/^(?:pnpm|yarn)$/.test(name) && subName === "dlx")) return [DOWNLOADED_PACKAGE];
  if (name === "npx" || name === "bunx" || (name === "npm" && /^(?:exec|x)$/.test(subName)) || (name === "bun" && subName === "x")) {
    // The runner's own options come before the package; later words belong to the program it runs, as `npx tsc -p .`.
    let at = -1;
    for (let index = sub + 1; index < args.length; index++) {
      if (args[index] === "--") { at = index + 1 < args.length ? index + 1 : -1; break; }
      if (!args[index].startsWith("-")) { at = index; break; }
      if (PM_VALUED.test(args[index])) index++;
    }
    // npm's options before `exec` count as its own: `npm --package=x exec tsc` fetches x. npm (not npx) also reads its
    // options after the command, up to `--`: `npm exec tsc --package=x` fetches x too.
    // After a `--` before the package, every later word is the program's.
    const dashed = at > 0 && args[at - 1] === "--", dash = args.indexOf("--", at + 1);
    const after = name === "npm" && at >= 0 && !dashed ? args.slice(at + 1, dash < 0 ? undefined : dash) : [];
    const options = [...args.slice(0, Math.max(sub, 0)), ...(at < 0 ? args.slice(sub + 1) : args.slice(sub + 1, at)), ...after];
    // `--prefix`, `-C`, `--dir`, `--cwd` move where the runner looks for installed binaries.
    // The last one wins, resolved where the runner starts (`--prefix /a --prefix .` is the start directory).
    let prefix: string | undefined;
    options.forEach((option, index) => {
      const value = /^(?:--prefix|-C|--dir|--cwd)$/.test(option) ? options[index + 1] : /^(?:--prefix|--dir|--cwd)=/.exec(option) ? option.slice(option.indexOf("=") + 1) : undefined;
      if (value !== undefined) prefix = value;
    });
    if (prefix !== undefined) cwd = moved(cwd, prefix);
    const reasons: string[] = [];
    // `-c` runs its text as a shell script.
    options.forEach((option, index) => {
      if (/^(?:-c|--call)$/.test(option)) reasons.push(...risks(options[index + 1] ?? "", cwd));
      else if (option.startsWith("--call=")) reasons.push(...risks(option.slice(7), cwd));
      else if (/^-[a-zA-Z]+c$/.test(option)) reasons.push(...risks(options[index + 1] ?? (index === options.length - 1 ? args[at] : undefined) ?? "", cwd));
      // A glued cluster (`-qc"text"`) is `-q -c text`.
      else if (/^-[a-zA-Z]*?c./s.test(option)) reasons.push(...risks(option.slice(option.indexOf("c") + 1), cwd));
    });
    // A path right after a long option not known to take a value may be that value (`--cache /tmp evil`): the next
    // word is checked as the package too.
    if (at > 0 && /^(?:\.{1,2})?\//.test(args[at]) && /^--[^=]+$/.test(args[at - 1]) && !PM_VALUED.test(args[at - 1])) {
      const next = args.findIndex((arg, index) => index > at && !arg.startsWith("-"));
      if (next >= 0 && !installedBin(args[next], cwd)) return [...reasons, DOWNLOADED_PACKAGE];
    }
    const spec = at < 0 ? undefined : args[at];
    // A path runs the project's own file, which is a command like any other.
    if (spec !== undefined && /^(?:\.{1,2})?\//.test(spec)) reasons.push(...commandRisks(args.slice(at), [], false, cwd));
    // `--yes=false` refuses to install, so only an affirmative `--yes` counts.
    if (options.some((option) => /^--yes(?:$|=(?!false$|0$))/.test(option) || /^--package(?:=|$)/.test(option) || /^-[a-zA-Z]*y[a-zA-Z]*$/.test(option) || /^-[a-zA-Z]*p/.test(option)) || (spec !== undefined && (PINNED_PACKAGE.test(spec) || !installedBin(spec, cwd)))) reasons.push(DOWNLOADED_PACKAGE);
    return reasons;
  }
  // uv's global options may come before its subcommand: the first known subcommand word is it, whatever an unknown
  // option's value before it.
  // go's `-C dir` comes before its subcommand.
  const goArgs = name === "go" ? args.slice(args[0] === "-C" ? 2 : /^-C=?./.test(args[0] ?? "") ? 1 : 0) : [];
  // Each such word is tried, as an earlier one may be a global option's value (`uv --project run tool run x`).
  const uvRuns = name === "uv" && args.some((arg, index) => UV_COMMANDS.has(arg) && ((arg === "tool" && args.slice(index + 1).includes("run")) || (arg === "run" && args.slice(index).some((rest) => /^(?:--with(?:-requirements|-editable)?(?:=|$)|-w|https?:)/i.test(rest)))));
  if (name === "uvx" || (name === "pipx" && args.find((arg) => !arg.startsWith("-")) === "run") || uvRuns
    || (name === "deno" && /^(?:run|install|x|eval)$/.test(denoArgs(args)[0] ?? "") && args.some((arg) => /^(?:https?:|npm:|jsr:)/.test(arg)))
    || (name === "go" && goArgs[0] === "run" && goArgs.some((arg) => /@/.test(arg) && !arg.startsWith("-")))) return [DOWNLOADED_PACKAGE];
  return [];
}

/** aws options whose next word is their value, so it is no operand. */
const AWS_VALUED = /^--(?:region|profile|endpoint-url|output|query|acl|sse|sse-c|sse-kms-key-id|storage-class|exclude|include|cache-control|content-type|content-encoding|content-disposition|content-language|metadata|metadata-directive|expires|grants|website-redirect|source-region|page-size|cli-read-timeout|cli-connect-timeout|ca-bundle|color|expected-size|follow-symlinks|checksum-algorithm)$/;
/** Cluster and cloud commands that change remote state, told by whole words so a quoted filter naming a verb passes. */
function remoteChange(name: string, args: readonly string[]) {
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
/** The tails of a runner's words that may be the command it runs (`uv run git push` gives `git push`, `push`). */
function runnerTails(name: string, args: readonly string[]): (readonly string[])[] {
  const runner = RUNNERS[name];
  if (!runner) return [];
  const sub = runner.includes("") ? 0 : args.findIndex((arg) => runner.includes(arg)) + 1;
  if (sub === 0 && !runner.includes("")) return [];
  const rest = unredirected(args.slice(sub));
  return rest.map((_, index) => rest.slice(index));
}
/** Options of shells and interpreters that take the next word as their value (`-o pipefail`, `-W ignore`), so it is no script. */
const valuedOption = (program: string, word: string) => SHELLS.has(program) ? /^(?:[-+][a-zA-Z]*[oO]|--rcfile|--init-file|--emulate)$/.test(word)
  : /^python/.test(program) ? /^-[a-zA-Z]*[WX]$/.test(word)
  : /^(?:node|nodejs|bun)$/.test(program) ? /^(?:--input-type|-r|--require|--import|--loader|--experimental-loader|-C|--conditions|--title|--env-file|--env-file-if-exists|--watch-path|--redirect-warnings|--disable-warning)$/.test(word)
  : program === "perl" ? /^-[a-zA-Z]*I$/.test(word)
  : program === "ruby" ? /^-[a-zA-Z]*[IrCEFx]$/.test(word)
  : program === "php" ? /^-[a-zA-Z]*[cdz]$/.test(word)
  : program === "lua" ? /^-[a-zA-Z]*l$/.test(word) : false;
/** A shell's or interpreter's own options, before its script operand, and that operand (undefined when none). */
function ownOptions(program: string, args: readonly string[]) {
  // deno's subcommand comes first: `deno run -` reads its input, `deno eval x` runs x.
  if (program === "deno" && /^(?:run|eval)$/.test(denoArgs(args)[0] ?? "")) args = denoArgs(args).slice(1);
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--") return { options: args.slice(0, index), script: args[index + 1] };
    if (arg === "-" || (!arg.startsWith("-") && !arg.startsWith("+"))) return { options: args.slice(0, index), script: arg };
    if (valuedOption(program, arg)) index++;
  }
  return { options: args, script: undefined };
}
/** True when a shell or interpreter reads its code from its input: no script operand, or `-`, `/dev/stdin`, `sh -s`. */
function readsInput(words: readonly string[], program: string) {
  const { options, script } = ownOptions(program, unredirected(words));
  // An interpreter's long option this does not know may take the next word as its value (`node --icu-data-dir /tmp`).
  const unknownValue = !SHELLS.has(program) && script !== undefined && /^--[^=]+$/.test(options.at(-1) ?? "");
  // `.` and `source` need a file; with none they read nothing (`jq .` under a runner is jq's filter).
  if ((program === "." || program === "source") && script === undefined) return false;
  return unknownValue || script === undefined || script === "-" || /^(?:\/dev\/stdin|\/dev\/fd\/0|\/proc\/self\/fd\/0)$/.test(posix.normalize(script)) || (SHELLS.has(program) && options.some((arg) => /^-[a-zA-Z]*s[a-zA-Z]*$/.test(arg)));
}

/**
 * What runs code in `words`, past any wrappers: a shell, an interpreter or a file run by its path, with the words after
 * it, so `timeout 30 bash -s` gives bash and `-s`.
 */
function codeRunner(command: readonly string[]): { reads: boolean; program: string; args: readonly string[]; scripts: readonly string[] } | undefined {
  const peeled = peel(command);
  if (peeled) {
    const at = start(peeled.words), word = peeled.words[at], { scripts } = peeled;
    // A wrapper's script (`flock f -c '...'`) runs code too, with the wrapper's input.
    if (word === undefined) return scripts.length ? { reads: false, program: "sh", args: [], scripts } : undefined;
    const name = baseName(word);
    if (SHELLS.has(name) || interpreterOf(name)) return { reads: true, program: name, args: peeled.words.slice(at + 1), scripts };
    // A runner (`docker exec -i box python3`) runs a later tail: the first that runs code is the runner's program.
    // A runner's option value may look like a path (`docker exec -w /app box python3`).
    const inners = runnerTails(name, peeled.words.slice(at + 1)).map(codeRunner).filter((inner) => inner !== undefined);
    // An image or container named like an interpreter (`docker run node python3`) is no reader: one that reads its input wins.
    const inner = inners.find((item) => item.reads && readsInput(item.args, item.program)) ?? inners.find((item) => item.reads) ?? inners[0];
    if (inner) return inner;
    return word.includes("/") || scripts.length ? { reads: false, program: name, args: peeled.words.slice(at + 1), scripts } : undefined;
  }
  // A wrapper option this does not know: any shell or interpreter word may be the program, else any path.
  const words = unredirected(command), at = start(words);
  const index = words.findIndex((word, position) => position >= at && (SHELLS.has(baseName(word)) || interpreterOf(baseName(word)) !== undefined));
  if (index >= 0) return { reads: true, program: baseName(words[index]), args: words.slice(index + 1), scripts: [] };
  const path = words.findIndex((word, position) => position > at && word.includes("/") && !word.startsWith("-") && !ASSIGNMENT.test(word));
  return path >= 0 ? { reads: false, program: baseName(words[path]), args: words.slice(path + 1), scripts: [] } : undefined;
}

/**
 * True when `words` runs code read from its input: a shell or interpreter reading it, or a script that does, given as a
 * shell's `-c` text or a wrapper's (`bash -c sh`, `flock f -c 'python3'`), whose commands share that input.
 */
function readsCode(words: readonly string[], depth = 0): boolean {
  const runner = codeRunner(words);
  if (!runner) return false;
  if (depth > 8 || (runner.reads && readsInput(runner.args, runner.program))) return true;
  return scriptsOf(runner).some((text) => lex(text, 0).commands.some((item) => readsCode(item.words, depth + 1)));
}
/** The shell scripts a code runner runs: a wrapper's (`flock f -c '...'`) and a shell's `-c` text. */
function scriptsOf(runner: NonNullable<ReturnType<typeof codeRunner>>) {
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
function fetches(words: readonly string[], depth = 0): boolean {
  if (fetchesRemote(words)) return true;
  // A runner's program (`uv run curl x`, `docker exec box curl x`) fetches the same as on its own.
  const peeled = peel(words)?.words ?? words, at = start(peeled);
  // A tail that is one word with spaces is a script (`nix-shell --run 'curl x'`).
  const tailFetches = (tail: readonly string[]) => fetches(tail, depth + 1) || (/\s/.test(tail[0]) && lex(tail[0], 0).commands.some((item) => fetches(item.words, depth + 1)));
  if (depth <= 8 && runnerTails(baseName(peeled[at] ?? ""), peeled.slice(at + 1)).some(tailFetches)) return true;
  const runner = codeRunner(words);
  return !!runner && (depth > 8 || scriptsOf(runner).some((text) => lex(text, 0).commands.some((item) => fetches(item.words, depth + 1))));
}

// The host must end at a port, a path or the end: `localhost:80@evil.com` names evil.com.
const LOCAL_URL = /^(?:https?:\/\/)?(?:localhost|127(?:\.\d+){3}|\[::1\]|0\.0\.0\.0)(?::\d+)?(?:[/?#]|$)/i;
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
  curl: { short: "AbcCdDeEFhHKmoPQrtTuUwXYyz", hostShort: "x", long: new Set(["--user-agent", "--cookie", "--cookie-jar", "--continue-at", "--data", "--data-ascii", "--data-binary", "--data-raw", "--data-urlencode", "--json", "--dump-header", "--referer", "--cert", "--cacert", "--capath", "--key", "--cert-type", "--key-type", "--pass", "--form", "--form-string", "--header", "--proxy-header", "--config", "--max-time", "--connect-timeout", "--output", "--output-dir", "--ftp-port", "--quote", "--range", "--upload-file", "--user", "--proxy-user", "--write-out", "--request", "--speed-limit", "--speed-time", "--time-cond", "--retry", "--retry-delay", "--retry-max-time", "--max-filesize", "--max-redirs", "--limit-rate", "--trace", "--trace-ascii", "--stderr", "--oauth2-bearer", "--etag-save", "--etag-compare", "--variable", "--create-file-mode", "--keepalive-time", "--expect100-timeout", "--happy-eyeballs-timeout-ms", "--parallel-max", "--netrc-file", "--ciphers", "--tls-max", "--pinnedpubkey", "--interface", "--local-port", "--unix-socket", "--abstract-unix-socket", "--aws-sigv4", "--hsts", "--alt-svc", "--url-query"]) },
  wget: { short: "oaOPtTwQUARIXl", hostShort: "eiBD", long: new Set(["--output-file", "--append-output", "--output-document", "--directory-prefix", "--tries", "--timeout", "--wait", "--quota", "--user-agent", "--header", "--post-data", "--post-file", "--body-data", "--body-file", "--method", "--load-cookies", "--save-cookies", "--ca-certificate", "--ca-directory", "--certificate", "--private-key", "--user", "--password", "--http-user", "--http-password", "--accept", "--reject", "--level", "--limit-rate", "--dns-timeout", "--connect-timeout", "--read-timeout", "--max-redirect"]) },
};
/** Programs that fetch from another machine; only curl's and wget's local targets are told apart. */
const FETCHERS = /^(?:curl|wget|http|https|xh|xhs|aria2c|scp|sftp|nc|ncat|netcat|socat)$/;
/** A curl or wget, also under a wrapper, that may reach beyond this machine: every operand must be a clear localhost. */
function fetchesRemote(command: readonly string[]) {
  const peeled = peel(command), words = peeled?.words ?? unredirected(command), at = start(words);
  // Under a wrapper with an option not known, any curl or wget word may be the program.
  const index = peeled ? (FETCHERS.test(baseName(words[at] ?? "")) ? at : -1) : words.findIndex((word, position) => position >= at && FETCHERS.test(baseName(word)));
  if (index < 0) return false;
  // Their options are not modelled: any use may fetch from anywhere.
  if (!/^(?:curl|wget)$/.test(baseName(words[index]))) return true;
  const program = baseName(words[index]), valued = FETCH_VALUED[program], unknown = FETCH_UNKNOWN[program], args = words.slice(index + 1), operands: string[] = [];
  // wget follows redirects unless its last --max-redirect is 0, so a local address may still send it anywhere.
  let redirects = program === "wget";
  for (let position = 0; position < args.length; position++) {
    const arg = args[position];
    if (arg === "--") { operands.push(...args.slice(position + 1)); break; }
    // wget takes a unique prefix of a long option (`--rec`), so a prefix of one of these counts.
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

/** Short and long options of a writer whose value is a file it writes, or a directory it writes into. */
const WRITER_FILES: Readonly<Record<string, readonly [string, readonly string[]]>> = { curl: ["o", ["--output"]], wget: ["O", ["--output-document"]] };
const WRITER_DIRS: Readonly<Record<string, readonly [string, readonly string[]]>> = { tar: ["C", ["--directory"]], bsdtar: ["C", ["--directory"]], gtar: ["C", ["--directory"]], unzip: ["d", []], curl: ["", ["--output-dir"]], wget: ["P", ["--directory-prefix"]], cp: ["t", ["--target-directory"]], mv: ["t", ["--target-directory"]], ln: ["t", ["--target-directory"]], install: ["t", ["--target-directory"]] };
/** The values of `name`'s option `short` (`-o f`, `-of`, bundled last as `-so f`) or one of `longs` (`--output f`, `--output=f`, a prefix). */
function optionValues(args: readonly string[], short: string, longs: readonly string[]) {
  const values: string[] = [];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--") break;
    if (longsOf(arg, longs).length) values.push(arg.includes("=") ? arg.slice(arg.indexOf("=") + 1) : args[++index] ?? "");
    else if (short && /^-[a-zA-Z]/.test(arg) && arg.slice(1).includes(short)) { const rest = arg.slice(arg.indexOf(short, 1) + 1); values.push(rest || (args[++index] ?? "")); }
  }
  return values;
}
/** Options of install and rsync that take the next word as their value, so it is no file operand. */
const COPY_VALUED = { install: /^(?:--(?:suffix|target-directory|mode|owner|group)|-[a-zA-Z]*[StmogS])$/, rsync: /^(?:--(?:exclude|include|filter|exclude-from|include-from|files-from|rsh|port|bwlimit|backup-dir|suffix|compare-dest|copy-dest|link-dest|partial-dir|temp-dir|chmod|chown|usermap|groupmap|max-size|min-size|timeout|log-file|rsync-path|out-format|info|debug|iconv|password-file|read-batch|write-batch|only-write-batch|remote-option|block-size|max-delete|modify-window|checksum-choice|skip-compress|address|sockopts|stop-after|stop-at)|-[a-zA-Z]*[efMTBhP])$/ };
/** The file operands of cp, mv, ln, install and rsync: the values of options such as -t, -m, -o and --exclude are no files. */
function copyOperands(name: string, args: readonly string[]) {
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
/**
 * The files `words` writes: its redirects wherever they stand, tee's files, a copy's or link's destination (and the
 * source's name inside it, as `cp .zshrc ~` writes), `sed -i`'s files, a download's output; and the directories it
 * writes into (`tar -C`, `unzip -d`, `cp -t`).
 */
function writtenBy(words: readonly string[]): { files: string[]; dirs: string[] } {
  const name = programOf(words), args = unredirected(words.slice(start(words) + 1));
  const operands = args.filter((arg) => !arg.startsWith("-") && !REDIRECT.test(arg));
  const files = words.flatMap((word, index) => { const output = OUTPUT.exec(word); return output ? [output[1] || (words[index + 1] ?? "")] : []; });
  if (name === "tee") files.push(...operands);
  if (name === "dd") files.push(...args.filter((arg) => arg.startsWith("of=")).map((arg) => arg.slice(3)));
  const copied = /^(?:cp|mv|ln|install|rsync)$/.test(name) ? copyOperands(name, args) : operands;
  // `tar -C`, `unzip -d`, `cp -t`, etc.
  const tarReads = /^(?:bsd|g)?tar$/.test(name) && (/[ct]/.test(tarModes(args)) || args.some((arg) => names(arg, "--create", "--list"))) && !tarExtracts(args);
  const file = WRITER_FILES[name], dir = tarReads ? undefined : WRITER_DIRS[name];
  const dirs = dir ? optionValues(args, ...dir) : [];
  if (/^(?:cp|mv|ln|install|rsync)$/.test(name)) {
    if (dirs.length > 0 && name !== "rsync") {
      for (const to of dirs) for (const from of copied) files.push(`${to.replace(/\/+$/, "")}/${baseName(from.replace(/\/+$/, ""))}`);
    } else if (copied.length > 1) {
      const to = copied.at(-1)!;
      files.push(to, ...copied.slice(0, -1).map((from) => `${to}/${baseName(from.replace(/\/+$/, ""))}`));
    }
  }
  // `sed -i` rewrites every file operand; the script is the first operand unless -e or -f gave it.
  if (/^g?sed$/.test(name) && args.some((arg) => /^-[a-zA-Z]*i/.test(arg) || names(arg, "--in-place"))) files.push(...(args.some((arg) => /^-[a-zA-Z]*[ef]/.test(arg) || names(arg, "--expression", "--file")) ? operands : operands.slice(1)));
  if (file) files.push(...optionValues(args, ...file));
  // tar -f names the archive it creates or updates (`tar -cf out.tar .`, old style `tar cf out.tar .`); `-` is stdout.
  if (/^(?:bsd|g)?tar$/.test(name) && !tarExtracts(args) && (/[cru]/.test(tarModes(args)) || args.some((arg) => names(arg, "--create", "--append", "--update")))) files.push(...optionValues(/^[a-zA-Z]+$/.test(args[0] ?? "") ? ["-" + args[0], ...args.slice(1)] : args, "f", ["--file"]).filter((target) => target !== "-"));
  return { files, dirs };
}
/** tar's mode letters: the old-style first word (`cf`) and every cluster of short flags (`-v -cf`), but no archive name or value. */
const tarModes = (args: readonly string[]) => args.filter((arg, index) => (index === 0 ? /^-?[a-zA-Z]+$/ : /^-[a-zA-Z]+$/).test(arg)).join("");
const tarExtracts = (args: readonly string[]) => tarModes(args).includes("x") || args.some((arg) => names(arg, "--extract", "--get"));
/** The script file `words` runs by name: a shell's or `source`'s file operand, or a program run by its path (`./a.sh`). */
function scriptFile(words: readonly string[]): string | undefined {
  const peeled = peel(words)?.words;
  if (!peeled) return undefined;
  const at = start(peeled), word = peeled[at];
  if (word === undefined) return undefined;
  const name = baseName(word), args = unredirected(peeled.slice(at + 1));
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
const CURL_FILES = { short: "oOJDcK", long: ["--output", "--output-dir", "--remote-name", "--remote-name-all", "--remote-header-name", "--dump-header", "--cookie-jar", "--trace", "--trace-ascii", "--stderr", "--etag-save", "--hsts", "--alt-svc", "--config", "--next", "--libcurl"] };
/**
 * True when a fetch's download reaches no other command: a curl that saves no file and whose output ends in /dev/null
 * (`curl -s https://e/health > /dev/null`). Output left on stdout may still feed a pipe of an enclosing group
 * (`{ curl x; } | sh`), so it counts.
 * shortcut: only plain curl and its stdout redirect; `-o /dev/null`, wget and wrapped fetches still count as saved.
 */
function discarded(fetch: Command) {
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

/** A copy operand on another machine: `host:path`, `user@host:path` or an rsync:// or scp:// URL. */
const REMOTE_OPERAND = /^(?:(?:[^\s/@:]+@)?[^\s/@:]+:|(?:rsync|scp):\/\/)/;
/** Programs that remove, move, truncate or change the mode or owner of the files they name; a mode or owner operand is never a path that exists. */
const FILE_CHANGERS = /^(?:rm|rmdir|unlink|truncate|shred|chmod|chown|chgrp|mv)$/;
/** Every reason `words` needs a person; the caller takes the hardest. */
function commandRisks(words: readonly string[], bodies: readonly string[], piped: boolean, cwd: Cwd): string[] {
  const name = programOf(words), at = start(words);
  // Redirects are not arguments: `cp evil ~/.bashrc 2> /dev/null` copies to ~/.bashrc. A here-string is input.
  const args = unredirected(words.slice(at + 1)), heredocs = [...bodies, ...hereStrings(words)];
  // Redirected input feeds a shell or interpreter code as a pipe does.
  const fed = piped || stdinFrom(words) !== undefined;
  const reasons: string[] = [];
  if (words.slice(0, at).some(codeVariable) || (/^(?:export|declare|typeset|readonly|local)$/.test(name) && words.some(codeVariable))) reasons.push(VARIABLE_RUNS_CODE);
  const operands = args.filter((arg) => !arg.startsWith("-") && !REDIRECT.test(arg));
  const { files, dirs } = writtenBy(words);
  reasons.push(...files.flatMap((target) => writeRisks(target, cwd)));
  if (name === "shred" && operands.some((arg) => writesDevice(arg, cwd))) reasons.push(DISK_SYSTEM);
  // Extracting into a directory may write any file there: home itself counts as its config.
  // macOS paths compare without case, as everywhere else in this file.
  const homes = homeRoots();
  const sameHome = (path: string) => homes.some((home) => FOLDS ? path.toLowerCase() === home.toLowerCase() : path === home);
  if (dirs.some((dir) => { const target = normalized(dir); return sameHome(target) || /^(?:~|\$HOME|\$\{HOME\})\/?$/.test(target) || writesHome(target, cwd) || cwd.some((at) => at !== "" && sameHome(resolve(at, target))); })) reasons.push(HOME_CONFIG);
  reasons.push(...dirs.flatMap((dir) => writesProtected(dir, cwd)));
  // Removing ssh keys or a shell's startup file changes what later programs do as much as writing one.
  if (FILE_CHANGERS.test(name) && operands.some((target) => writesHome(target, cwd))) reasons.push(HOME_CONFIG);
  // Every operand: a mode or owner word (`755`, `u+x`, `root:wheel`) names no protected path, and `chmod -x f` or `--reference` leave the files first.
  if (FILE_CHANGERS.test(name)) reasons.push(...operands.flatMap((target) => writesProtected(target, cwd)));
  // What `rm` removes and `mv` takes away is gone from where it was, as a write over it would be.
  const mvSources = name === "mv" ? (optionValues(args, "t", ["--target-directory"]).length > 0 ? copyOperands("mv", args) : copyOperands("mv", args).slice(0, -1)) : [];
  if ((name === "mv" ? mvSources : /^(?:rm|rmdir|unlink|truncate|shred)$/.test(name) ? operands : []).some((target) => writesOutside(target, cwd))) reasons.push(OUTSIDE);
  if (!name) return reasons;
  if (--check.budget < 0) return [TOO_COMPLEX];
  if (computed(name) && name !== "[" && name !== "[[") return [HIDDEN_IN_EXPANSION];
  if (name === "rm") { const risk = rmRisk(args, cwd); if (risk) reasons.push(risk); }
  else if (name === "git") reasons.push(...gitRisk(args, cwd));
  if (/^(?:psql|mysql|mariadb|sqlite3|redis-cli)$/.test(name) && heredocs.some((body) => DELETING_STDIN.test(body))) reasons.push("deleting data");
  const line = [name, ...args].join(" ");
  const hit = RISKY.find(([pattern]) => pattern.test(line))?.[1] ?? (hostMountPattern().test(line) ? PRIVILEGE : undefined);
  if (hit) reasons.push(hit);
  if ((name === "chmod" || name === "chown" || name === "chgrp") && args.some((arg) => /^-[a-zA-Z]*R/.test(arg) || names(arg, "--recursive")) && !(operands.length > 1 && operands.slice(1).every((target) => inWorkspace(target, cwd, true)))) reasons.push("recursive permission change");
  // `--del` is rsync's short name for `--delete-during`. What it deletes is in the destination, the last operand.
  const rsyncDeletes = name === "rsync" && args.some((arg) => /^--(?:del$|delete|remove-source-files)/.test(arg));
  if (rsyncDeletes) { const destination = copyOperands(name, args).at(-1); if (destination !== undefined) { if (REMOTE_OPERAND.test(destination)) addTarget({ arg: destination, area: "unknown", why: "remote" }); else noteDeletion([destination], cwd); } }
  if (rsyncDeletes && !inWorkspace(copyOperands(name, args).at(-1) ?? "", cwd)) reasons.push("recursive or forced rm");
  // `publish` as the subcommand, past options and the words that may be their values (`npm --otp 1 publish`) and yarn's
  // prefixes (`yarn workspace app npm publish`); a word after a script's name is the script's (`npm test -- --grep publish`).
  const optionLike = (word: string) => word.startsWith("-") || computed(word);
  const prefix = (word: string, k: number) => name === "yarn" && (/^(?:npm|workspaces?|foreach)$/.test(word) || args[k - 1] === "workspace");
  if (/^(?:npm|pnpm|yarn|bun)$/.test(name) && args.some((arg, index) => arg === "publish" && args.slice(0, index).every((word, k) => optionLike(word) || optionLike(args[k - 1] ?? "") || prefix(word, k)))) reasons.push(PUBLISH);
  if (remoteChange(name, args)) reasons.push(PUBLISH);
  // Data sent to another machine: a copy whose destination is host:path, or a file or text fed into a network tool.
  if ((/^(?:scp|rsync)$/.test(name) && REMOTE_OPERAND.test((name === "rsync" ? copyOperands(name, args) : operands).at(-1) ?? "")) || (/^(?:nc|ncat|netcat|socat)$/.test(name) && (piped || words.slice(at + 1).some((word) => /^\d*<(?![<(])/.test(word)) || heredocs.length > 0))) reasons.push(PUBLISH);
  reasons.push(...packageRisks(name, args, cwd));
  if (/^(?:deploy|release|publish)\b/.test(name)) reasons.push(MAY_DEPLOY);
  if (/^(?:bsd|g)?tar$/.test(name) && args.some((arg) => names(arg, "--checkpoint-action", "--to-command", "--rmt-command", "--rsh-command"))) reasons.push("running inline code");
  if (/^g?make$/.test(name) && (heredocs.length > 0 || args.some((arg, index) => /^(?:-E|--eval(?:=|$))/.test(arg) || (/^(?:-f|--file|--makefile)$/.test(arg) && /^(?:-|\/dev\/stdin|\$\(\))$/.test(args[index + 1] ?? "")) || /^--(?:file|makefile)=(?:-|\/dev\/stdin|\$\(\))$/.test(arg) || /^-f(?:-|\/dev\/stdin|\$\(\))$/.test(arg)))) reasons.push("running inline code");
  if (/^python[\d.]*$/.test(name)) {
    for (let index = 0; index < args.length; index++) {
      const arg = args[index];
      if (arg === "--" || (!arg.startsWith("-") && !arg.startsWith("+"))) break;
      if (valuedOption(name, arg)) { index++; continue; }
      if (/^-[a-ln-vyzA-VYZ]*[WX]/.test(arg)) continue;
      const match = /^-[a-ln-vyzA-VYZ]*m(.*)$/.exec(arg);
      if (!match) continue;
      const mod = match[1] || args[index + 1] || "";
      const modArgs = args.slice(match[1] ? index + 1 : index + 2);
      if (computed(mod)) reasons.push(HIDDEN_IN_EXPANSION);
      else if (mod === "pip") reasons.push(...commandRisks(["pip", ...modArgs], [], piped, cwd));
      break;
    }
  }
  // A DELETE request to another machine: `curl -X DELETE` or `gh api -X DELETE`. Other methods (POST, PUT, PATCH) are routine API work.
  const deleting = (long: string) => args.some((arg, index) => {
    const method = arg === long || /^-[a-zA-Z]*X$/.test(arg) ? args[index + 1] ?? "" : arg.startsWith(long + "=") ? arg.slice(long.length + 1) : /^-[a-zA-Z]*?X./.test(arg) ? arg.replace(/^-[a-zA-Z]*?X/, "") : "";
    return /^delete$/i.test(method);
  });
  if ((name === "curl" && deleting("--request") && fetchesRemote(words)) || (name === "gh" && args[0] === "api" && deleting("--method"))) reasons.push(PUBLISH);
  if (name === "find") {
    // The start points come before the first expression; none means `.`, the workspace root.
    const expression = args.findIndex((arg) => /^[-!(]/.test(arg) && !/^-[HLP]$/.test(arg));
    const starts = (expression < 0 ? args : args.slice(0, expression)).filter((arg) => !/^-[HLP]$/.test(arg));
    if (args.includes("-delete")) noteDeletion(starts.length > 0 ? starts : ["."], cwd);
    if (args.includes("-delete") && !(starts.length > 0 && starts.every((target) => inWorkspace(target, cwd)))) reasons.push("recursive or forced rm");
    // `{}` becomes each path found, so the command acts on paths nobody listed, as a substitution's output does.
    for (let index = 0; index < args.length; index++) if (/^-(?:exec|execdir|ok|okdir)$/.test(args[index])) { const rest = args.slice(index + 1), end = rest.findIndex((arg) => arg === ";" || arg === "+"); reasons.push(...commandRisks((end < 0 ? rest : rest.slice(0, end)).map((arg) => arg === "{}" ? SUBSTITUTED : arg), [], false, /dir$/.test(args[index]) ? [""] : cwd)); }
  }
  const interpreter = interpreterOf(name);
  // Code on the command line, in a heredoc or from the input, or a script nobody can read first (`<(...)`, a found path).
  // Only the interpreter's own options hand it code; words after the script are the script's (`python3 a.py -c x`).
  // A preload given as data or a URL (`node --import data:...`) is code on the command line too.
  const preload = /^(?:node|nodejs|bun)$/.test(name) && ownOptions(name, args).options.some((arg, index, options) => {
    const value = /^(?:-r|--require|--import|--loader|--experimental-loader)$/.test(arg) ? options[index + 1] : /^(?:--require|--import|--loader|--experimental-loader)=/.test(arg) ? arg.slice(arg.indexOf("=") + 1) : undefined;
    return value !== undefined && /^(?:data:|https?:)/i.test(value);
  });
  if (interpreter && (preload || heredocs.length > 0 || operands[0] === SUBSTITUTED || (fed && readsInput(args, name)))) reasons.push("running inline code");
  if (SHELLS.has(name)) {
    // Code a shell reads from a pipe or a trailing `-c` is not on this line.
    // ssh runs what it reads when its only operand is the host.
    const sshOperands = args.filter((arg, index) => !arg.startsWith("-") && !sshTakesValue(args[index - 1] ?? "")).length;
    if ((fed && (name === "ssh" ? sshOperands <= 1 : readsInput(args, name))) || args.at(-1) === "-c") reasons.push(TEXT_INTO_SHELL);
    // `bash -c '...'`, `eval ...`, `ssh host '...'` and `bash <<EOF` run their text: check each tail of it as a script.
    for (let index = 0; index < args.length; index++) reasons.push(...risks(args.slice(index).join(" "), cwd, piped));
    for (const body of heredocs) reasons.push(...risks(body, cwd));
    // What ssh runs happens on another machine, past anything checked here: a risky remote command is a remote change.
    if (name === "ssh") {
      // Everything after the host, flags included: options come first, and `--` ends them.
      let host = 0;
      while (host < args.length && args[host] !== "--" && args[host].startsWith("-")) host += sshTakesValue(args[host]) ? 2 : 1;
      if (args[host] === "--") host++;
      const remote = args.slice(host + 1).join(" ");
      if (remote && risks(remote, [""]).length) reasons.push(PUBLISH);
      // `-o ProxyCommand=...` and `LocalCommand` run on this machine, `RemoteCommand` on the other.
      for (let k = 0; k < args.length; k++) {
        const found = /^-[a-zA-Z]*o(.*)$/.exec(args[k]);
        if (!found) continue;
        const option = /^(Proxy|Local|Remote)Command(?:\s*=\s*|\s+)([\s\S]+)$/i.exec(found[1] || args[k + 1] || "");
        if (!option) continue;
        const inner = risks(option[2], cwd);
        reasons.push(...(/^remote$/i.test(option[1]) && inner.length ? [PUBLISH] : inner));
      }
    }
  }
  if (name === "uv" && piped && args.includes("run") && args.slice(args.indexOf("run") + 1).includes("-")) reasons.push(TEXT_INTO_SHELL);
  const unknown: Cwd = [...cwd, ""];
  for (const tail of runnerTails(name, args)) {
    reasons.push(...commandRisks(tail, [], piped, unknown));
    if (/\s/.test(tail[0])) reasons.push(...risks(tail[0], unknown, piped));
  }
  if (WRAPPERS.has(name)) {
    // The wrapped command reads the same pipe and heredoc, except under xargs, which adds words read from its input
    // that may be options or paths. Peeled by each wrapper's option table, so its data words (`env -i jq .`) are not
    // taken for programs.
    const xargsRisks = (wrapped: readonly string[], here: Cwd = cwd) => [
      ...(SHELLS.has(programOf(wrapped)) || interpreterOf(programOf(wrapped)) ? [TEXT_INTO_SHELL] : []),
      // Input of unknown length: the second word stands for what follows a value the first one gave (`xargs git -C`).
      ...commandRisks([...wrapped, XARGS_INPUT, XARGS_INPUT], [], false, here)];
    const peeled = peel(words);
    if (peeled) {
      // `env -C dir` runs the command there; a file the wrapper writes (`time -o f`) is checked as a redirect's.
      const inner = peeled.chdir.reduce(moved, cwd);
      if (peeled.hidden) reasons.push(HIDDEN_IN_EXPANSION);
      // A variable set for a wrapper that only runs a script (`env BASH_ENV=x flock f -c '...'`) reaches that script.
      if (start(peeled.words) === peeled.words.length && peeled.words.some(codeVariable)) reasons.push(VARIABLE_RUNS_CODE);
      reasons.push(...peeled.writes.flatMap(({ target, chdir }) => writeRisks(target, chdir.reduce(moved, cwd))));
      for (const script of peeled.scripts) reasons.push(...risks(script, inner, piped));
      if (start(peeled.words) < peeled.words.length) reasons.push(...(peeled.xargs ? xargsRisks(peeled.words, inner) : commandRisks(peeled.words, heredocs, piped, inner)));
    } else {
      // An option this does not know may take the next word as its value: every tail may be the command.
      for (let index = 0; index < args.length; index++) {
        const wrapped = args.slice(index);
        // A redirect of the wrapper's own (`xargs echo < list`) starts no command.
        if (REDIRECT.test(wrapped[0])) continue;
        // An unknown option may also move the directory (`env -C "$d"`): nothing counts as installed.
        reasons.push(...(name === "xargs" ? xargsRisks(wrapped, [...cwd, ""]) : commandRisks(wrapped, heredocs, piped, [...cwd, ""])));
      }
    }
  }
  return reasons;
}

/**
 * Every reason `command` needs a person. `inherited` is true when the text runs with a pipe as its input (`... | bash -c
 * 'sh'`): its commands read that pipe unless a pipe of their own feeds them.
 */
function risks(text: string, cwd: Cwd, inherited = false): string[] {
  // Text run as a script is shell again: a word marked as quoted data is read afresh, so its marker goes.
  const command = text.replaceAll(LITERAL, "");
  const { commands, closed, complex } = lex(command, 0);
  const reasons: string[] = complex ? [TOO_COMPLEX] : [];
  if (!closed) {
    const words = command.split(/[\s;&|()`'"]+/).filter(Boolean);
    for (let index = 0; index < words.length; index++) reasons.push(...commandRisks(words.slice(index), [], false, cwd));
  }
  // A download is code to what reads it through a pipe as code, and may be what any other command in the text runs:
  // saved first (`curl -o a.sh x && sh a.sh`), or read through a substitution (`python3 <(curl x)`).
  // A script file the same text writes (`printf '...' > a.sh; sh a.sh`) runs code nobody reads here. Matched by name,
  // so a cd between them or another spelling of the path still counts.
  const writtenNames = new Set(commands.flatMap((item) => { const peeled = peel(item.words); return [...writtenBy(item.words).files, ...(peeled ? writtenBy(peeled.words).files : []), ...(peeled?.writes.map((write) => write.target) ?? [])]; }).map((file) => baseName(normalized(file))).filter(Boolean));
  let pipeline: Command[] = [], here = cwd;
  for (const item of commands) {
    if (!item.piped) pipeline = [];
    const runner = codeRunner(item.words);
    if (runner) {
      const fed = pipeline.some((other) => fetches(other.words));
      const elsewhere = commands.some((other) => other !== item && !pipeline.includes(other) && fetches(other.words) && !discarded(other));
      // A script an earlier command of the same pipeline wrote runs the download too (`curl x | (cat > a.sh && sh a.sh)`).
      const file = scriptFile(item.words), saved = file !== undefined && pipeline.some((other) => { const peeled = peel(other.words); return [...writtenBy(other.words).files, ...(peeled ? writtenBy(peeled.words).files : [])].some((target) => baseName(normalized(target)) === baseName(normalized(file))); });
      if ((fed && (readsCode(item.words) || saved)) || elsewhere) reasons.push(DOWNLOAD_INTO_SHELL);
    }
    pipeline.push(item);
    // Text an earlier `echo`/`printf` of the pipeline, or a `<(...)`, feeds in is input as a heredoc body is.
    const feeds = commands.filter((other) => (pipeline.includes(other) || other.substituted) && other !== item && /^(?:echo|printf)$/.test(programOf(other.words))).map((other) => unredirected(other.words.slice(start(other.words) + 1)).join(" "));
    reasons.push(...commandRisks(item.words, item.piped || stdinFrom(item.words) !== undefined ? [...item.heredocs, ...feeds] : item.heredocs, item.piped || (inherited && pipeline.length === 1), here));
    // A `cd` moves the commands after it, unless it ran in a subshell the split does not show: both directories count.
    // Past `command cd` and `builtin cd`; a wrapper this cannot peel may hide a cd, so the directory is then unknown.
    const peeled = peel(item.words), words = peeled?.words ?? item.words, name = programOf(words);
    const options = unredirected(words.slice(start(words) + 1)), dash = options.indexOf("--");
    const target = (dash < 0 ? options.filter((arg) => !/^-[LPe@]+$/.test(arg)) : options.slice(dash + 1))[0];
    // A cd in eval's text moves this shell too (a `sh -c` one does not), and one CDPATH may send elsewhere: either
    // leaves the directory unknown.
    // shortcut: a `source`d file's cd is not seen, as its text is not here; upgrade if sourced scripts start to matter.
    const cdPath = /\bCDPATH=/.test(command) || !!process.env.CDPATH;
    const evaled = name === "eval" && lex(unredirected(words.slice(start(words) + 1)).join(" "), 0).commands.some((inner) => /^(?:cd|pushd|popd)$/.test(programOf(inner.words)));
    if ((!peeled && item.words.some((word) => /^(?:cd|pushd|popd)$/.test(baseName(word)))) || evaled) here = [...new Set([...here, ""])];
    else if ((name === "cd" || name === "pushd") && cdPath && target !== undefined && !/^(?:\/|\.{1,2}(?:\/|$)|~)/.test(target)) here = [...new Set([...here, ""])];
    else if (name === "cd" || name === "pushd") here = [...new Set([...here, ...(target === undefined ? moved(here, "~") : target === "-" ? [""] : moved(here, target))])];
    else if (name === "popd") here = [...new Set([...here, ""])];
  }
  if (commands.some((item) => { const file = scriptFile(item.words); return file !== undefined && writtenNames.has(baseName(normalized(file))); })) reasons.push(WROTE_SCRIPT);
  return reasons;
}

/** The one walk over `command`: every reason it needs a person, and the paths its deletions reach. */
function walk(command: string, directory?: string): { reasons: string[]; targets: Target[] } {
  const cwd: Cwd = [resolve(directory ?? process.cwd())];
  check.budget = BUDGET;
  check.targets = [];
  try {
    check.workspace = real(cwd[0]);
  } catch {
    return { reasons: [TOO_COMPLEX], targets: [] };
  }
  const reasons = risks(command, cwd);
  return { reasons, targets: check.targets };
}

/**
 * The paths the deletions in `command` (rm, find -delete, rsync --delete) reach, resolved as riskOf's walk sees them:
 * where each leads, whether it exists, whether a link is on the way, or why it could not be resolved. Context for the
 * models that judge a flagged command; it flags nothing. Empty when the command deletes nothing.
 */
export function deletionTargets(command: string, directory?: string): Target[] {
  try { return walk(command, directory).targets; } catch (error) { if (error instanceof RangeError) return []; throw error; }
}

/**
 * Why `command` needs a person's approval, or undefined when it does not; a hard reason wins over any other in the same
 * text. A pattern counts only as a command, so the same words in a message, a quoted argument or a quoted heredoc pass.
 * What the shell would compute before it runs (an expansion as the program, a script piped into a shell) is flagged.
 * Text the splitter cannot close (an unterminated quote, substitution or heredoc) is checked word by word, so it fails
 * closed. `cwd` is where the command runs, for the packages a runner such as npx finds installed; Pi's by default.
 */
export function riskOf(command: string, directory?: string): string | undefined {
  return strongest(reasonsOf(command, directory));
}

/** Every reason `command` needs a person, in the order the walk found them; `riskOf` shows the strongest. */
export function reasonsOf(command: string, directory?: string): string[] {
  // Nesting deep enough to exhaust the stack is too complex to check, never a pass.
  try { return walk(command, directory).reasons; } catch (error) { if (error instanceof RangeError) return [TOO_COMPLEX]; throw error; }
}

/** True when any of `reasons` is person-only or names a file: a session key for the program would clear the command it hides, so only its exact text may be allowed. */
export const needsExactText = (reasons: readonly string[]) => reasons.some((reason) => ALWAYS_ASK.has(reason) || FILE_TARGET_REASONS.has(reason));

/** The reason that decides who answers when a call has several: a person-only one, then a hard one, then a file-target one (it keeps a session key from clearing the call), then the first. */
export function strongest(reasons: readonly string[]): string | undefined {
  return reasons.find((reason) => ALWAYS_ASK.has(reason)) ?? reasons.find((reason) => HARD_REASONS.has(reason)) ?? reasons.find((reason) => FILE_TARGET_REASONS.has(reason)) ?? reasons[0];
}

/** Programs whose first word after the name picks what they do (`git push`, `npm publish`): that word belongs to the key. */
const SUBCOMMANDS = new Set(["git", "gh", "glab", "npm", "pnpm", "yarn", "bun", "npx", "cargo", "go", "docker", "podman", "kubectl", "helm", "terraform", "tofu", "gcloud", "aws", "az", "brew", "pip", "pip3", "uv", "poetry", "deno", "make", "just", "systemctl", "launchctl", "apt", "apt-get", "dnf", "yum", "pacman", "gem", "bundle", "mvn", "gradle"]);

/** Programs whose first word is a group or runner, so the word after it picks what runs (`gh repo delete`, `npm run deploy:prod`): it joins the key. A set limits that to those first words; no set takes any. */
const DOCKER_GROUPS = new Set(["image", "volume", "system", "compose", "container", "network"]);
const RUN = new Set(["run"]);
const GROUPED = new Map<string, ReadonlySet<string> | undefined>([
  ["gh", undefined], ["glab", undefined], ["aws", undefined], ["gcloud", undefined], ["az", undefined],
  ["docker", DOCKER_GROUPS], ["podman", DOCKER_GROUPS],
  ["npm", RUN], ["pnpm", RUN], ["yarn", RUN], ["bun", RUN],
]);

/**
 * What a person allows when they allow a command for the session: each simple command as its program, plus the
 * subcommand for programs that have one (`git push`, `rm`), arguments left out. Undefined when the text cannot be
 * read that way, so it is allowed only as the exact text: an unclosed or complex text, a wrapper this cannot peel,
 * a script, a shell or interpreter, a runner, an assignment or keyword before the program, a computed word, or an
 * option between a subcommand program and its subcommand (`git -C x push`). A group or runner program (`gh repo delete`,
 * `npm run deploy`) keeps its next word too, and is exact text only when that word is missing or an option.
 */
export function commandKeys(command: string): string[] | undefined {
  const { commands, closed, complex } = lex(command.replaceAll(LITERAL, ""), 0);
  if (!closed || complex || commands.length === 0) return undefined;
  const keys = new Set<string>();
  for (const item of commands) {
    if (item.words.some((word) => OUTPUT.test(word))) return undefined;
    const peeled = peel(item.words);
    if (!peeled || peeled.scripts.length || peeled.hidden || peeled.xargs) return undefined;
    const words = unredirected(peeled.words);
    const isPackageRunner = (words[0] === "npx" || words[0] === "bunx" || words[0] === "pnpx" || words[0] === "pipx")
      || (words[0] === "npm" && words[1] === "exec")
      || ((words[0] === "pnpm" || words[0] === "yarn") && words[1] === "dlx");
    const isActiveRunner = words.length > 0 && Object.hasOwn(RUNNERS, words[0]) && RUNNERS[words[0]].some((sub) => sub === "" || words.slice(1).includes(sub));
    if (words.length === 0 || start(words) !== 0 || codeRunner(words) || words.some(computed) || isActiveRunner || isPackageRunner) return undefined;
    const [program, next] = words;
    if (next?.includes("/")) return undefined;
    if (!SUBCOMMANDS.has(program) || next === undefined) { keys.add(program); continue; }
    if (next.startsWith("-")) return undefined;
    if (GROUPED.has(program) && (GROUPED.get(program)?.has(next) ?? true)) {
      const third = words[2];
      if (third === undefined || third.startsWith("-") || third.includes("/")) return undefined;
      keys.add(`${program} ${next} ${third}`);
      continue;
    }
    keys.add(`${program} ${next}`);
  }
  return [...keys];
}

/** Tools that change a file at `path`; `write` replaces it, `edit` replaces lines of it. */
export const FILE_TOOLS: ReadonlySet<string> = new Set(["edit", "write"]);
/** Metadata whose files run code or steer later runs: VCS hooks and config, and Pi's project settings and MCP servers. */
const METADATA = new Set([".git", ".jj", ".hg", CONFIG_DIR_NAME]);
// macOS paths ignore case: `/ETC`, `~/library/launchagents` and `.GIT` name the same files.
const FOLDS = process.platform === "darwin";
const isMetadata = (part: string) => METADATA.has(part) || (FOLDS && [...METADATA].some((name) => name.toLowerCase() === part.toLowerCase()));
const STARTUP_ITEM = new RegExp("^(?:LaunchAgents|LaunchDaemons|StartupItems)$", FOLDS ? "i" : "");
const withinFolded = (parent: string, child: string) => FOLDS ? within(parent.toLowerCase(), child.toLowerCase()) : within(parent, child);
// /var/folders holds each user's temp and cache directories, not system files.
const SYSTEM_DIR = new RegExp(String.raw`^\/(?:etc|bin|sbin|usr|opt|var(?!\/folders\/)|boot|lib\w*|System|Library|Applications|private\/(?:etc|var(?!\/folders\/)))(?:\/|$)`, FOLDS ? "i" : "");

/** Errors that say a path (or a directory above it) does not exist, as opposed to one that cannot be read. */
const MISSING = new Set(["ENOENT", "ENOTDIR"]);
/**
 * The real path of a target, following symlinks of the part that exists, a dangling one included (a write through it
 * creates its target); the rest is appended as written. Any other failure (a loop, no permission) throws: such a path
 * is never taken for the plain path it is spelled as.
 */
function real(target: string, links = 0): string {
  try { return realpathSync(target); } catch (error) {
    if (!MISSING.has((error as NodeJS.ErrnoException).code ?? "")) throw error;
    let link: string | undefined;
    try { link = readlinkSync(target); } catch (inner) { if (!MISSING.has((inner as NodeJS.ErrnoException).code ?? "") && (inner as NodeJS.ErrnoException).code !== "EINVAL") throw inner; }
    if (link !== undefined) {
      if (links >= 40) throw Object.assign(new Error("too many symbolic links"), { code: "ELOOP" });
      return real(resolve(dirname(target), link), links + 1);
    }
    const parent = dirname(target);
    return parent === target ? target : join(real(parent, links), basename(target));
  }
}

/** The path a file tool reaches, as Pi resolves it: `@` and `~` expanded, Unicode spaces normalized, a `file://` URL read, relative to `cwd`. */
export function toolPath(path: string, cwd: string): string {
  let value = path.replace(/^@/, "").replace(/[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g, " ");
  if (/^file:\/\//i.test(value)) value = fileURLToPath(value);
  const home = process.env.HOME || homedir();
  if (home && (value === "~" || value.startsWith("~/"))) value = join(home, value.slice(2));
  return real(resolve(cwd, value));
}

const within = (parent: string, child: string) => child === parent || child.startsWith(parent.endsWith(sep) ? parent : parent + sep);
const inRepo = (file: string) => { for (let dir = dirname(file); ; dir = dirname(dir)) { if ([".git", ".jj", ".hg"].some((name) => existsSync(join(dir, name)))) return true; if (dirname(dir) === dir) return false; } };

/**
 * Why an `edit` or `write` of `path` needs a person's approval, or undefined when it does not. Inside the workspace,
 * a temp directory, a VCS repository or as a new file (it only adds content) a change can be undone or is the task's
 * own; VCS metadata, Pi's project config, home config, and system or startup files always ask, wherever they are.
 * Symlinks are followed, so a link inside the workspace to a file outside it counts as outside.
 */
export function fileRisk(tool: string, path: string, directory?: string): string | undefined {
  if (!FILE_TOOLS.has(tool) && tool !== "generate_image") return undefined;
  let cwd: string;
  let file: string;
  let home: string | undefined;
  try {
    cwd = real(resolve(directory ?? process.cwd()));
    file = toolPath(path, cwd);
    home = process.env.HOME ? real(process.env.HOME) : undefined;
  } catch { return TOO_COMPLEX; }
  // The always-ask system and startup files first: `/etc/.git/config` is a system file before it is metadata.
  if (home && withinFolded(join(home, "Library"), file) && STARTUP_ITEM.test(file.slice(home.length + 1).split(sep)[1] ?? "")) return SYSTEM_FILE;
  // Before the workspace: Pi running in /etc makes no system file the task's own.
  if (DEVICE.test(file)) return DISK_SYSTEM;
  if (SYSTEM_DIR.test(file)) return SYSTEM_FILE;
  if (file.split(sep).some(isMetadata)) return METADATA_REASON;
  if (home && withinFolded(home, file) && /^\.(?!cache$)/.test(file.slice(home.length + 1).split(sep)[0] ?? "") && !ownWorkspace(file, cwd)) return HOME_CONFIG;
  const temp = [real("/tmp"), ...(process.env.TMPDIR ? [real(process.env.TMPDIR)] : [])];
  if (temp.some((dir) => dir !== sep && within(dir, file)) || within(cwd, file)) return undefined;
  if (file.split(sep).some((part) => /^\.[^.]/.test(part))) return EDIT_HIDDEN;
  if ((tool !== "generate_image" && inRepo(file)) || (tool === "write" && !existsSync(file))) return undefined;
  return tool === "generate_image" ? IMAGE_OUTSIDE : EDIT_OUTSIDE;
}
