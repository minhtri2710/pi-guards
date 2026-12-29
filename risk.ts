import { resolve } from "node:path";
import { DISK_SYSTEM, GRANTS, SECRET_UPLOAD, SENSITIVE_READ, DOWNLOAD_INTO_SHELL, HIDDEN_IN_EXPANSION, HOME_CONFIG, INLINE_CODE, MANY_FOLDERS, MAY_DEPLOY, METADATA_REASON, OUTSIDE, PRIVILEGE, PUBLISH, PUSH, TEXT_INTO_SHELL, TOO_COMPLEX, UNREAD_INDEX, VARIABLE_RUNS_CODE, strongest } from "./risk-reasons.ts";
import { ASSIGNMENT, type Command, FOLDS, LITERAL, OUTPUT, REDIRECT, SUBSTITUTED, WRAPPERS, XARGS_INPUT, baseName, computed, hereStrings, laterRun, lex, names, naming, optionValues, peel, programName, programOf, start, stdinFrom, SUBSCRIPT, subscripted, unredirected, unseen } from "./risk-shell.ts";
import { BUDGET, MAX_FOLDERS, REST, type Cwd, FILE_CHANGERS, type Run, type Target, addTarget, changesRules, check, grants, homeRoots, inWorkspace, isDirectory, moved, normalized, noteDeletion, present, remembering, real, secretFile, sensitive,
  fact, namesSecret, writeRisks, writesDevice, writesHome, writesOutside, writesProtected } from "./risk-paths.ts";
import {
  COPIES,
  DELETING_STDIN,
  GIT_VALUED,
  gitWrites,
  PM_VALUED,
  REMOTE_OPERAND,
  RISKY,
  RUNNERS,
  SHELLS,
  codeRunner,
  codeVariable,
  copyOperands,
  discarded,
  downloadFiles,
  exportsEnv,
  fetches,
  fetchesRemote,
  foldMounts,
  gitCall,
  gitShellValues,
  hostMountPattern,
  inputIsData,
  interpreterOf,
  namesShell,
  ownOptions,
  readFiles,
  readsCode,
  readsInput,
  reachesRemote,
  remoteChange,
  rmRisk,
  runnerTails,
  scriptFile,
  setsAllExport,
  shellEnv,
  shellScript,
  sshTakesValue,
  tarStreamsArchive,
  valuedOption,
  writtenBy
} from "./risk-programs.ts";

const CODE_KEYS = [
  /^core\.(?:hooksPath|fsmonitor|sshCommand|pager|editor|askPass|gitProxy|alternateRefsCommand|attributesFile|excludesFile)$/i,
  /^(?:include|includeIf\..+)\.path$|^credential(?:\..+)?\.helper$|^pager\./i,
  /^(?:filter\..+\.(?:clean|smudge|process)|diff(?:\.external|\..+\.(?:command|textconv))|merge\..+\.driver)$/i,
  /^(?:(?:diff|merge)tool\..+\.(?:cmd|path)|sequence\.editor|gpg(?:\..+)?\.(?:program|defaultKeyCommand)|interactive\.diffFilter)$/i,
  /^(?:remote\..+\.(?:uploadpack|receivepack|vcs)|submodule\..+\.update|tar\..+\.command|man\..+\.cmd|browser\..+\.(?:cmd|path)|sendemail(?:\..+)?\.(?:smtpserver|toCmd|ccCmd))$/i,
];

function configRisk(args: readonly string[], cwd: Cwd): string[] {
  const change = ["changing git config"], operands: string[] = [];
  let unset = false, section = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--") { operands.push(...args.slice(i + 1)); break; }
    if (arg === "-e" || names(arg, "--edit") || (!operands.length && arg === "edit")) return change;
    if (/^(?:--get(?:-.*)?|--list|-l)$/.test(arg) || (!operands.length && /^(?:get|list)$/.test(arg))) return [];
    if (/^(?:--file|-f|--blob|--type|--comment|--value|--default)$/.test(arg)) { i++; continue; }
    if (/^(?:--)?(?:rename|remove)-section$/.test(arg)) section = true;
    else if (/^(?:--)?unset(?:-all)?$/.test(arg)) unset = true;
    else if (!arg.startsWith("-") && (operands.length || arg !== "set")) operands.push(arg);
  }
  if (section) return change;
  const [key, value] = operands;
  if (!key) return [];
  if (computed(key)) return change;
  if (!unset && value === undefined) return [];
  if (CODE_KEYS.some((pattern) => pattern.test(key))) return change;
  if (!/^alias\./i.test(key)) return [];
  if (unset || value.startsWith("!") || computed(value)) return change;
  return risks("git " + value, cwd).length ? change : [];
}

function gitRisk(args: readonly string[], cwd: Cwd): string[] {
  let index = 0, config = false, code = false, repo = cwd;
  while (index < args.length && args[index].startsWith("-")) {
    const arg = args[index];
    // `-c key=value`, `-ckey=value`, `--config-env` and `--exec-path=dir` set what git runs.
    config ||= /^-c/.test(arg) || /^--config-env(?:=|$)/.test(arg) || /^--exec-path=/.test(arg);
    // An alias that starts with `!` is a shell command.
    code ||= /^-c\s*alias\.[^=]*=\s*!/i.test(arg === "-c" ? arg + (args[index + 1] ?? "") : arg);
    // Each `-C` moves git, a relative one from the last.
    if (arg === "-C") repo = moved(repo, args[index + 1] ?? "");
    index += GIT_VALUED.has(arg) ? 2 : 1;
  }
  const sub = args[index], rest = args.slice(index + 1);
  if (sub === undefined) return config ? ["git with inline config"] : [];
  if (computed(sub)) return [HIDDEN_IN_EXPANSION];
  // Settings such as `core.sshCommand`, `core.pager` or an alias run commands of their own.
  code ||= /^filter-(?:branch|repo)$/.test(sub) && rest.some((arg) => /^--(?:setup$|(?:env|tree|index|parent|msg|commit|tag-name)-filter|[\w-]+-callback)/.test(arg));
  const inline = [...(config ? ["git with inline config"] : []), ...(code ? [INLINE_CODE] : [])];
  // `submodule foreach` runs its text as a script in each submodule; `bisect run` runs its command.
  const foreach = sub === "submodule" ? rest.indexOf("foreach") : -1;
  if (foreach >= 0) { const script = rest.slice(foreach + 1); while (script[0]?.startsWith("-")) script.shift(); return [...inline, ...risks(script.join(" "), cwd)]; }
  if (sub === "bisect" && rest[0] === "run") return [...inline, ...commandRisks(rest.slice(1), [], false, cwd)];
  // `rebase --exec`, `fetch --upload-pack` and the like run their value as a command.
  const ran = gitShellValues(sub, rest).flatMap((value) => risks(value, cwd));
  return [...inline, ...ran, ...subcommandRisk(sub, rest, cwd, repo)];
}
/** What a git subcommand itself risks, whatever runs beside it. `repo` is where git's own options place it. */
function subcommandRisk(sub: string, rest: readonly string[], cwd: Cwd, repo: Cwd): string[] {
  const has = (pattern: RegExp) => rest.some((arg) => pattern.test(arg));
  const named = (...longs: string[]) => rest.some((arg) => names(arg, ...longs));
  // Short flags of every word, so `-df` counts as `-d -f`.
  // A flag that takes a value ends its word (`-Bfeat`, `-e*.log`), so the value letters are no flags.
  const valueFlag = sub === "clean" ? "e" : sub === "push" ? "o" : /^(?:checkout|switch)$/.test(sub) ? "bBcC" : "";
  const flags = rest
    .flatMap((arg) => {
      if (!/^-[a-zA-Z]/.test(arg)) return [];
      let letters = "";
      for (const c of arg.slice(1)) {
        if (!/[a-zA-Z]/.test(c)) break;
        letters += c;
        if (valueFlag.includes(c)) break;
      }
      return [letters];
    })
    .join("");
  const forced = flags.includes("f") || named("--force");
  // Expiring the reflog or pruning now drops the commits a reset or rebase would otherwise leave recoverable.
  if ((sub === "reflog" && /^(?:expire|delete)$/.test(rest[0] ?? "")) || (sub === "gc" && has(/^--prune=(?:now|all)$/))) return ["history-changing git command"];
  if ((sub === "reset" && named("--hard", "--merge", "--keep")) || (sub === "clean" && forced)) return ["history-changing git command"];
  // Only a push that rewrites or deletes remote refs counts: a forced one, a `+` or `:` refspec, `--delete`, `--mirror`, `--prune`.
  if (sub === "push" && (forced || flags.includes("d") || named("--force-with-lease", "--force-if-includes", "--delete", "--mirror", "--prune") || rest.some((arg) => /^[+:]/.test(arg)))) return [PUSH];
  if (sub === "config") return configRisk(rest, cwd);
  if (/^(?:filter-branch|filter-repo|prune|prune-packed|fast-import|unpack-objects|update-ref)$/.test(sub)
    || (sub === "symbolic-ref" && (flags.includes("d") || named("--delete")))) return ["history-changing git command"];
  if (/^(?:send-pack|http-push|send-email)$/.test(sub)) return [PUBLISH];
  const separator = rest.indexOf("--");
  const checkoutArgs = separator < 0 ? rest : rest.slice(0, separator);
  const createsBranch = /[bB]/.test(flags) || named("--track", "--orphan");
  const checkoutOperands = checkoutArgs.filter((arg, index) => !arg.startsWith("-")
    && !names(checkoutArgs[index - 1] ?? "", "--conflict", "--pathspec-from-file"));
  // Text cannot tell a lone file from a branch: the operand that exists where git runs is read as the file. A deleted one passes.
  const checkoutFile = separator < 0 && !createsBranch && !flags.includes("t") && checkoutOperands.length === 1 && present(checkoutOperands[0], repo);
  const checkout = sub === "checkout" && (forced || (separator >= 0 && separator < rest.length - 1) || checkoutFile
    || rest.includes(".") || named("--pathspec-from-file") || (!createsBranch && checkoutOperands.length >= 2));
  const restore = sub === "restore" && (!rest.slice(0, separator < 0 ? undefined : separator).some((arg) => /^-[pqSW]*S/.test(arg) || names(arg, "--staged")) || flags.includes("W") || named("--worktree", "--no-staged"));
  if (checkout || restore || (sub === "switch" && (forced || named("--discard-changes")))
    || (sub === "stash" && /^(?:drop|clear)$/.test(rest[0] ?? "")) || (sub === "worktree" && rest.includes("remove") && forced)
    || (sub === "rm" && forced) || (sub === "checkout-index" && forced) || (sub === "read-tree" && named("--reset"))) return ["discarding uncommitted changes"];
  return [];
}

/** Check the runner's shell options and the command, not the package's origin. */
function packageRisks(name: string, args: readonly string[], cwd: Cwd): string[] {
  // The first word that is not an option or an option's value: a package manager's subcommand.
  const operandAt = (from: number) => { for (let index = from; index < args.length; index++) { if (!args[index].startsWith("-")) return index; if (PM_VALUED.test(args[index])) index++; } return -1; };
  let sub = /^(?:npm|bun)$/.test(name) ? operandAt(0) : -1;
  // A word after an option this does not know may be its value: an `exec` or `x` past only options and such words is
  // the subcommand (`npm --omit dev exec x`).
  if (sub > 0 && args[sub - 1].startsWith("-") && !/^(?:exec|x)$/.test(args[sub])) {
    const later = args.findIndex((arg, index) => index > sub && /^(?:exec|x)$/.test(arg) && args.slice(0, index).every((word, k) => word.startsWith("-") || (args[k - 1] ?? "").startsWith("-")));
    if (later > 0) sub = later;
  }
  const subName = sub < 0 ? "" : args[sub];
  if (name === "npx" || name === "bunx" || (name === "npm" && /^(?:exec|x)$/.test(subName)) || (name === "bun" && subName === "x")) {
    // The runner's own options come before the package; later words belong to the program it runs, as `npx tsc -p .`.
    let at = -1;
    for (let index = sub + 1; index < args.length; index++) {
      if (args[index] === "--") { at = index + 1 < args.length ? index + 1 : -1; break; }
      if (!args[index].startsWith("-")) { at = index; break; }
      if (PM_VALUED.test(args[index])) index++;
    }
    // After a `--` before the package, every later word is the program's.
    const dashed = at > 0 && args[at - 1] === "--", dash = args.indexOf("--", at + 1);
    const after = name === "npm" && at >= 0 && !dashed ? args.slice(at + 1, dash < 0 ? undefined : dash) : [];
    const options = [...args.slice(0, Math.max(sub, 0)), ...(at < 0 ? args.slice(sub + 1) : args.slice(sub + 1, at)), ...after];
    // `--prefix`, `-C`, `--dir`, `--cwd` move where the command runs.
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
    if (at >= 0) reasons.push(...commandRisks(args.slice(at), [], false, cwd));
    return reasons;
  }
  return [];
}

function secretSource(words: readonly string[]) {
  const inner = peel(words)?.words ?? words, name = programOf(inner);
  const args = unredirected(inner.slice(start(inner) + 1));
  return (tarStreamsArchive(name, args) && args.some(secretFile)) || secretFile(stdinFrom(words) ?? "") || (programOf(words) === "env" && !name) || name === "printenv"
    || (name === "set" && !args.length) || (/^(?:export|declare|typeset|readonly)$/.test(name) && args.every((arg) => /^-[a-eg-zA-EG-Z]+$/.test(arg)))
    || (/^(?:cat|head|tail|base64|sed|awk|grep|cut|jq|tr|strings)$/.test(name) && (inner.some(namesSecret) || readFiles(inner).some(secretFile)));
}

function uploadsSecret(name: string, args: readonly string[], input: boolean) {
  if (name === "wget") return input || optionValues(args, "", ["--post-file", "--body-file"]).some(secretFile);
  if (name !== "curl") return input;
  const data = optionValues(args, "d", ["--data", "--data-ascii", "--data-binary", "--data-urlencode", "--json"]);
  const forms = optionValues(args, "F", ["--form"]);
  return input || optionValues(args, "T", ["--upload-file"]).some(secretFile)
    || data.some((value) => /^[^@\s]*@/.test(value) && secretFile(value.slice(value.indexOf("@") + 1)))
    || forms.some((value) => value.split(/=[@<]/)[1]?.split(";")[0].split(",").some(secretFile));
}

/** Whether `words` visibly reads out a file that holds secrets. A copy that keeps a secret's name (`cp .env ../wt/.env`) shows nothing, and its copy still asks. */
function readsSecret(name: string, args: readonly string[], words: readonly string[], cwd: Cwd): boolean {
  const files = readFiles(words).filter((file) => sensitive(file, cwd));
  if (!COPIES.test(name) || !files.length) return files.length > 0;
  const { dirs } = writtenBy(words), to = dirs[0] ?? copyOperands(name, args).at(-1) ?? "";
  return files.some((file) => !sensitive(to, cwd) && !((dirs.length > 0 || isDirectory(to, cwd)) && sensitive(`${to}/${baseName(file)}`, cwd)));
}

/** Every reason `words` needs a person; the caller takes the hardest. Each command is recorded with its own, for the permission rules. */
function commandRisks(words: readonly string[], bodies: readonly string[], piped: boolean, from: Cwd): string[] {
  if (check.rest < 0) return [TOO_COMPLEX];
  const cwd = [...new Set(from)];
  return once(["command", words, bodies, piped, cwd], () => readCommand(words, bodies, piped, cwd));
}
/** Once the budget is spent the call asks whatever follows, so the same text is not read again; what it was found to risk still counts everywhere it stands, until `rest` is spent too. */
function once(key: readonly unknown[], read: () => string[]): string[] {
  if (check.budget >= 0) return read();
  const text = JSON.stringify(key);
  if ((check.rest -= text.length) < 0) return [TOO_COMPLEX];
  let found = check.late.get(text);
  if (!found) check.late.set(text, found = [...new Set(read())]);
  return found;
}
function readCommand(words: readonly string[], bodies: readonly string[], piped: boolean, cwd: Cwd): string[] {
  const at = check.runs.push({ words, cwd, reasons: [] }) - 1;
  const reasons = programRisks(words, bodies, piped, cwd);
  // `a[0]=x command` is no everyday form, and alone it may be a program with a pattern for a name.
  if (subscripted(words) && (start(words) < words.length || computed(baseName(words.find((word) => SUBSCRIPT.test(word))!)))) reasons.push(HIDDEN_IN_EXPANSION);
  check.runs[at] = { words, cwd, reasons };
  return reasons;
}
/** What `text` runs once it is computed. */
function laterRisks(text: string, cwd: Cwd): string[] {
  const later = laterRun(text), end = "x" + later.replace(/[^x]/g, "");
  return later ? risks(`: <<${end}\n${later}\n${end}\n`, cwd) : [];
}
function programRisks(words: readonly string[], bodies: readonly string[], piped: boolean, cwd: Cwd): string[] {
  const name = programOf(words), at = start(words);
  // Redirects are not arguments: `cp evil ~/.bashrc 2> /dev/null` copies to ~/.bashrc. A here-string is input.
  const args = unredirected(words.slice(at + 1)), heredocs = [...bodies, ...hereStrings(words)];
  // Redirected input feeds a shell or interpreter code as a pipe does.
  const fed = piped || stdinFrom(words) !== undefined;
  const reasons: string[] = [];
  if (
    words.slice(0, at).some((word) => codeVariable(word) || (shellEnv(word) && namesShell(words.slice(at)))) ||
    (/^(?:export|declare|typeset|readonly|local)$/.test(name) && words.some((word) => codeVariable(word) || shellEnv(word))) ||
    exportsEnv(name, args))
    reasons.push(VARIABLE_RUNS_CODE);
  const operands = args.filter((arg) => !arg.startsWith("-") && !REDIRECT.test(arg));
  const { files, dirs, into, keeps } = writtenBy(words);
  // A copy into a directory leaves the directory itself as it is.
  const stays = (target: string, to: string | undefined) => target === to && isDirectory(target, cwd);
  reasons.push(...files.flatMap((target) => writeRisks(target, cwd).filter((reason) => !(reason === OUTSIDE && stays(target, into)) && !(reason === GRANTS && stays(target, keeps)))));
  if (name === "shred" && operands.some((arg) => writesDevice(arg, cwd))) reasons.push(DISK_SYSTEM);
  // Extracting into a directory may write any file there: home itself counts as its config.
  // macOS paths compare without case, as everywhere else in this file.
  const homes = homeRoots();
  const sameHome = (path: string) => homes.some((home) => FOLDS ? path.toLowerCase() === home.toLowerCase() : path === home);
  if (
    dirs.some((dir) => {
      const target = normalized(dir);
      return (
        sameHome(target) ||
        /^(?:~|\$HOME|\$\{HOME\})\/?$/.test(target) ||
        writesHome(target, cwd) ||
        cwd.some((at) => at !== "" && sameHome(resolve(at, target)))
      );
    })
  )
    reasons.push(HOME_CONFIG);
  reasons.push(...dirs.flatMap((dir) => writesProtected(dir, cwd)));
  // Removing ssh keys or a shell's startup file changes what later programs do as much as writing one.
  if (FILE_CHANGERS.test(name) && operands.some((target) => writesHome(target, cwd))) reasons.push(HOME_CONFIG);
  // A folder's mode or owner is not what its files say. Every operand: a mode or owner word (`755`, `u+x`, `root:wheel`) names no protected path, and `chmod -x f` or `--reference` leave the files first.
  if (FILE_CHANGERS.test(name)) reasons.push(...operands.flatMap((target) => writesProtected(target, cwd).filter((reason) => reason !== GRANTS || !(stays(target, keeps) || (/^ch/.test(name) && isDirectory(target, cwd))))));
  // What `rm` removes and `mv` takes away is gone from where it was, as a write over it would be.
  const mvSources = name === "mv" ? (optionValues(args, "t", ["--target-directory"]).length > 0 ? copyOperands("mv", args) : copyOperands("mv", args).slice(0, -1)) : [];
  if ((name === "mv" ? mvSources : /^(?:rm|rmdir|unlink|truncate|shred)$/.test(name) ? operands : []).some((target) => writesOutside(target, cwd))) reasons.push(OUTSIDE);
  if (readsSecret(name, args, words, cwd)) reasons.push(SENSITIVE_READ);
  // Text that is computed as a number or a name, now or once it is stored, runs a substitution in an index, quoted or not: `let 'a[$(x)]=1'`, `x='a[$(x)]'; echo $((x))`.
  const computes = /^(?:let|declare|typeset|local|readonly|export|read|getopts|for|select|set|unset|integer|exit|return|shift|repeat)$/.test(name) || (/^(?:test|\[|printf)$/.test(name) && args.some((arg) => arg.startsWith("-v")));
  for (const text of new Set([...words.slice(0, at).filter((word) => ASSIGNMENT.test(word)), ...(computes ? args : []), ...(/^(?:read|mapfile|readarray)$/.test(name) ? heredocs.map((body) => name === "read" && !args.some((arg) => /^-[a-zA-Z]*r/.test(arg)) ? body.replace(/\\([^])/g, "$1") : body) : [])]))
    reasons.push(...laterRisks(text, cwd));
  if (!name) return reasons;
  if (--check.budget < 0) return [TOO_COMPLEX];
  if (computed(name) && name !== "[" && name !== "[[") return [...reasons, HIDDEN_IN_EXPANSION];
  // `let` reads a word as `((...))` does: an index in it that has no certain end hides what runs.
  if (name === "let") for (const arg of args) if (/\[[^]*(?:\$\(|`)/.test(arg.replaceAll(SUBSTITUTED, ""))) reasons.push(...risks(`(( ${arg} ))`, cwd));
  if (name === "rm") { const risk = rmRisk(args, cwd); if (risk) reasons.push(risk); }
  else if (name === "git") {
    reasons.push(...gitRisk(args, cwd));
    if (gitWrites(args).some((path) => changesRules(path, cwd))) reasons.push(METADATA_REASON);
    if (gitWrites(args).some((path) => grants(path, cwd))) reasons.push(GRANTS);
  }
  if (/^(?:psql|mysql|mariadb|sqlite3|redis-cli)$/.test(name) && heredocs.some((body) => DELETING_STDIN.test(body))) reasons.push("deleting data");
  if (/^mongo(?:sh)?$/.test(name) && [...args, ...heredocs].some((body) => /\.\s*(?:dropDatabase|drop|deleteMany)\s*\(/.test(body))) reasons.push("deleting data");
  const line = [name, ...(/^(?:docker|podman)$/.test(name) ? args.map(foldMounts) : args)].join(" ");
  const hit = RISKY.find(([pattern]) => pattern.test(line))?.[1] ?? (hostMountPattern().test(line) ? PRIVILEGE : undefined);
  if (hit) reasons.push(hit);
  if
    ((name === "chmod" || name === "chown" || name === "chgrp") &&
    args.some((arg) => /^-[a-zA-Z]*R/.test(arg) || names(arg, "--recursive")) &&
    !(operands.length > 1 && operands.slice(1).every((target) => inWorkspace(target, cwd, true))))
    reasons.push("recursive permission change");
  // `--del` is rsync's short name for `--delete-during`. What it deletes is in the destination, the last operand.
  const rsyncDeletes = name === "rsync" && args.some((arg) => /^--(?:del$|delete|remove-source-files)/.test(arg));
  if (rsyncDeletes) {
    const destination = copyOperands(name, args).at(-1);
    if (destination !== undefined) {
      if (REMOTE_OPERAND.test(destination)) addTarget({ arg: destination, area: "unknown", why: "remote" });
      else noteDeletion([destination], cwd);
    }
  }
  if (rsyncDeletes && !inWorkspace(copyOperands(name, args).at(-1) ?? "", cwd)) reasons.push("recursive or forced rm");
  // `publish` or `unpublish` as the subcommand, past options and the words that may be their values (`npm --otp 1 publish`) and yarn's
  // prefixes (`yarn workspace app npm publish`); a word after a script's name is the script's (`npm test -- --grep publish`).
  const optionLike = (word: string) => word.startsWith("-") || computed(word);
  const prefix = (word: string, k: number) => name === "yarn" && (/^(?:npm|workspaces?|foreach)$/.test(word) || args[k - 1] === "workspace");
  if (/^(?:npm|pnpm|yarn|bun)$/.test(name) && args.some((arg, index) => /^(?:un)?publish$/.test(arg) && args.slice(0, index).every((word, k) => optionLike(word) || optionLike(args[k - 1] ?? "") || prefix(word, k)))) reasons.push(PUBLISH);
  if (remoteChange(name, args)) reasons.push(PUBLISH);
  // Data sent to another machine: a copy whose destination is host:path, or a file or text fed into a network tool.
  if
    ((/^(?:scp|rsync)$/.test(name) && REMOTE_OPERAND.test((name === "rsync" ? copyOperands(name, args) : operands).at(-1) ?? "")) ||
    (/^(?:nc|ncat|netcat|socat)$/.test(name) &&
      reachesRemote(name, args) &&
      (piped || words.slice(at + 1).some((word) => /^\d*<(?![<(])/.test(word)) || heredocs.length > 0)))
    reasons.push(PUBLISH);
  reasons.push(...packageRisks(name, args, cwd));
  if (/^(?:deploy|release|publish)\b/.test(name)) reasons.push(MAY_DEPLOY);
  if (/^(?:bsd|g)?tar$/.test(name) && args.some((arg) => names(arg, "--checkpoint-action", "--to-command", "--rmt-command", "--rsh-command"))) reasons.push(INLINE_CODE);
  if (
    /^g?make$/.test(name) &&
    (heredocs.length > 0 ||
      args.some((
        arg, index) =>
          /^(?:-E|--eval(?:=|$))/.test(arg) ||
          (/^(?:-f|--file|--makefile)$/.test(arg) && /^(?:-|\/dev\/stdin|\$\(\))$/.test(args[index + 1] ?? "")) ||
          /^--(?:file|makefile)=(?:-|\/dev\/stdin|\$\(\))$/.test(arg) ||
          /^-f(?:-|\/dev\/stdin|\$\(\))$/.test(arg))))
    reasons.push(INLINE_CODE);
  if (/^python[\d.]*$/.test(name)) {
    for (let index = 0; index < args.length; index++) {
      const arg = args[index];
      if (arg === "--" || (!arg.startsWith("-") && !arg.startsWith("+"))) break;
      if (valuedOption(name, arg)) { index++; continue; }
      if (/^-[a-ln-vyzA-VYZ]*[WX]/.test(arg)) continue;
      const match = /^-[a-ln-vyzA-VYZ]*m(.*)$/.exec(arg);
      if (!match) continue;
      const mod = match[1] || args[index + 1] || "";
      if (computed(mod)) reasons.push(HIDDEN_IN_EXPANSION);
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
    if (args.includes("-delete") && starts.some((target) => grants(target, cwd, args.filter((_, index) => /^-i?name$/.test(args[index - 1] ?? ""))))) reasons.push(GRANTS);
    if (args.includes("-delete") && !(starts.length > 0 && starts.every((target) => inWorkspace(target, cwd)))) reasons.push("recursive or forced rm");
    // `{}` becomes each path found, so the command acts on paths nobody listed, as a substitution's output does.
    for (let index = 0; index < args.length; index++)
      if (/^-(?:exec|execdir|ok|okdir)$/.test(args[index])) {
        const rest = args.slice(index + 1),
          end = rest.findIndex((arg) => arg === ";" || arg === "+");
        reasons.push(
          ...commandRisks((
            end < 0 ? rest : rest.slice(0, end)).map((arg) => arg === "{}" ? SUBSTITUTED : arg),
            [],
            false,
            /dir$/.test(args[index]) ? [""] : cwd
      )); }
  }
  // What these run is already a person's to answer; it is walked for the permission rules, which may forbid it.
  if (/^(?:sudo|doas|pkexec|run0)$/.test(name)) for (let index = 0; index < args.length; index++) reasons.push(...commandRisks(args.slice(index), [], false, [...cwd, ""]).filter((reason) => reason === SENSITIVE_READ || reason === GRANTS));
  const interpreter = interpreterOf(name);
  // Code on the command line, in a heredoc or from the input, or a script nobody can read first (`<(...)`, a found path).
  // Only the interpreter's own options hand it code; words after the script are the script's (`python3 a.py -c x`).
  // A preload given as data or a URL (`node --import data:...`) is code on the command line too.
  const preload = /^(?:node|nodejs|bun)$/.test(name) && ownOptions(name, args).options.some((arg, index, options) => {
    const value = /^(?:-r|--require|--import|--loader|--experimental-loader)$/.test(arg) ? options[index + 1] : /^(?:--require|--import|--loader|--experimental-loader)=/.test(arg) ? arg.slice(arg.indexOf("=") + 1) : undefined;
    return value !== undefined && /^(?:data:|https?:)/i.test(value);
  });
  if (interpreter && (preload || (heredocs.length > 0 && !inputIsData(args, name)) || operands[0] === SUBSTITUTED || (fed && readsInput(args, name)))) reasons.push(INLINE_CODE);
  if (SHELLS.has(name)) {
    // Code a shell reads from a pipe or a trailing `-c` is not on this line.
    // ssh runs what it reads when its only operand is the host.
    const sshOperands = args.filter((arg, index) => !arg.startsWith("-") && !sshTakesValue(args[index - 1] ?? "")).length;
    if ((fed && (name === "ssh" ? sshOperands <= 1 : readsInput(args, name))) || args.at(-1) === "-c") reasons.push(TEXT_INTO_SHELL);
    // `bash -c '...'`, `eval ...`, `ssh host '...'` and `bash <<EOF` run their text: check each tail of it as a script.
    // The words after a script file are the script's own arguments (`bash build.sh release`).
    const file = shellScript(name, args);
    if (file !== undefined) reasons.push(...commandRisks([file], [], piped, cwd));
    else for (let index = 0; index < args.length; index++) reasons.push(...risks(args.slice(index).join(" "), cwd, piped));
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
  const { rest, count } = runnerTails(name, args);
  for (let index = 0; index < count; index++) {
    const tail = rest.slice(index);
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
      if (peeled.hidden || subscripted(peeled.words)) reasons.push(HIDDEN_IN_EXPANSION);
      // A variable set for a wrapper that only runs a script (`env BASH_ENV=x flock f -c '...'`) reaches that script.
      if (start(peeled.words) === peeled.words.length && peeled.words.some((word) => codeVariable(word) || shellEnv(word))) reasons.push(VARIABLE_RUNS_CODE);
      reasons.push(...peeled.writes.flatMap(({ target, chdir }) => writeRisks(target, chdir.reduce(moved, cwd))));
      for (const script of peeled.scripts) reasons.push(...risks(script, inner, piped));
      if (start(peeled.words) < peeled.words.length) reasons.push(...(peeled.xargs ? xargsRisks(peeled.words, inner) : commandRisks(peeled.words, heredocs, piped, inner)));
    } else {
      // An option this does not know may take the next word as its value: every tail may be the command.
      for (let index = 0; index < args.length; index++) {
        const wrapped = args.slice(index);
        // A redirect of the wrapper's own (`xargs echo < list`) starts no command.
        if (REDIRECT.test(wrapped[0])) continue;
        // An unknown option may also move the directory (`env -C "$d"`).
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
function risks(text: string, from: Cwd, inherited = false): string[] {
  if (check.rest < 0) return [TOO_COMPLEX];
  const cwd = [...new Set(from)];
  return once(["text", text, cwd, inherited], () => readText(text, cwd, inherited));
}
function readText(text: string, cwd: Cwd, inherited: boolean): string[] {
  // Text run as a script is shell again: a word marked as quoted data is read afresh, so its marker goes.
  const command = text.replaceAll(LITERAL, "");
  const { commands, closed, complex, defines, unread } = lex(command, 0);
  if (defines) check.defines = true;
  const reasons: string[] = [...(complex ? [TOO_COMPLEX] : []), ...(unread ? [UNREAD_INDEX] : [])];
  if (commands.some((item) => item.substituted)) check.substituted = true;
  if (!closed) {
    check.closed = false;
    const words = command.split(/[\s;&|()`'"]+/).filter(Boolean);
    for (let index = 0; index < words.length; index++) reasons.push(...commandRisks(words.slice(index), [], false, cwd));
  }
  // `x='$(y)'; let "a[$x]"` runs y: a stored substitution counts where an index is made of its variable.
  const stored = commands.flatMap((item) => item.words.filter((word) => ASSIGNMENT.test(word) && laterRun(`x[${word}]`)));
  if (stored.length) {
    const used = new Set([...command.matchAll(/\w\[([^\]]*)/g)].flatMap((index) => [...index[1].matchAll(/\$\{?(\w+)/g)].map((name) => name[1])));
    for (const word of new Set(stored)) if (used.has(/^\w+/.exec(word)![0])) reasons.push(...laterRisks(`x[${word}]`, cwd));
  }
  // A download is code to what reads it through a pipe as code, and may be what any other command in the text runs:
  // saved first (`curl -o a.sh x && sh a.sh`), or read through a substitution (`python3 <(curl x)`).
  // Only inspect text written to a file this command also runs. Match by basename across directory changes.
  const scripts = new Set(commands.map((item) => scriptFile(item.words)).filter((file) => file !== undefined).map((file) => baseName(normalized(file))));
  const printers = commands.filter((item) => /^(?:echo|printf)$/.test(programOf(item.words)));
  // The commands in the `{ ...; }` that `end` closes, whose output is the group's.
  const groupOf = (end: Command): Command[] => {
    if (end.words[0] !== "}") return [];
    const at = commands.indexOf(end);
    for (let from = at - 1, open = 1; from >= 0; from--) {
      const { words } = commands[from];
      if (words[0] === "}") open++;
      open -= words.slice(0, start(words)).filter((word) => word === "{").length;
      if (open <= 0) return commands.slice(from, at);
    }
    return [];
  };
  // `chain` is the commands joined to this one by `|` alone: what a miscounted group adds to `pipeline` must hide no download.
  let pipeline: Command[] = [], chain: Command[] = [], here = cwd;
  // Where every `cd` so far leads when each took effect.
  let straight: Cwd = [cwd[0]];
  const move = (target: string) => {
    straight = [...new Set(moved(straight, target))];
    here = [...new Set([...here, ...moved(here, target)])];
    if (here.length <= MAX_FOLDERS) return;
    reasons.push(MANY_FOLDERS);
    // The likeliest stay, for the reasons and deny rules that name a folder: the start, one `cd` from it, all in a row, and the
    // shallowest, as a system folder is.
    const depth = (dir: string) => dir.split("/").length;
    here = [...new Set([cwd[0], ...moved([cwd[0]], target), ...straight, "", ...here.toSorted((a, b) => depth(a) - depth(b)).slice(0, MAX_FOLDERS / 4)])];
  };
  for (const item of commands) {
    if (!item.piped) pipeline = [];
    if (!item.joined) chain = [];
    const runner = codeRunner(item.words, check.seen);
    if (runner) {
      const fed = pipeline.some((other) => fetches(other.words, 0, check.seen));
      const file = scriptFile(item.words), sourcing = runner.program === "source" || runner.program === ".";
      const elsewhere = commands.some((other) => {
        if (other === item || chain.includes(other) || !fetches(other.words, 0, check.seen) || discarded(other)) return false;
        if (!sourcing) return true;
        return file !== undefined && ((file.includes(SUBSTITUTED) && other.substituted)
          || downloadFiles(other.words).some((target) => baseName(normalized(target)) === baseName(normalized(file))));
      });
      // A script an earlier command of the same pipeline wrote runs the download too (`curl x | (cat > a.sh && sh a.sh)`).
      const saved =
        file !== undefined &&
        pipeline.some((other) => {
          const peeled = peel(other.words);
          return [...writtenBy(other.words).files, ...(peeled ? writtenBy(peeled.words).files : [])].some((
            target) => baseName(normalized(target)) === baseName(normalized(file)));
        });
      if ((fed && (readsCode(item.words, 0, check.seen) || saved)) || elsewhere) reasons.push(DOWNLOAD_INTO_SHELL);
    }
    pipeline.push(item);
    chain.push(item);
    // Text an earlier `echo`/`printf` of the pipeline, or a `<(...)`, feeds in is input as a heredoc body is.
    const feeds = printers
      .filter((other) => (pipeline.includes(other) || other.substituted) && other !== item)
      .map((other) => unredirected(other.words.slice(start(other.words) + 1)).join(" "));
    reasons.push(...commandRisks(item.words, item.piped || stdinFrom(item.words) !== undefined ? [...item.heredocs, ...feeds] : item.heredocs, item.piped || (inherited && pipeline.length === 1), here));
    // A `cd` moves the commands after it, unless it ran in a subshell the split does not show: both directories count.
    // Past `command cd` and `builtin cd`; a wrapper this cannot peel may hide a cd, so the directory is then unknown.
    const peeled = peel(item.words), words = peeled?.words ?? item.words, name = programOf(words);
    const options = unredirected(words.slice(start(words) + 1)), dash = options.indexOf("--");
    if (/^(?:curl|wget|nc|ncat|netcat|socat|ssh|http|https|xh|xhs)$/.test(name)) {
      const input = secretFile(stdinFrom(item.words) ?? "") || pipeline.slice(0, -1).some((other) => [other, ...groupOf(other)].some((source) => secretSource(source.words)))
        || (options.some((arg) => arg.includes(SUBSTITUTED)) && commands.some((other) => other.substituted && secretSource(other.words)));
      const remote = /^(?:curl|wget)$/.test(name) ? fetchesRemote(item.words, true) : reachesRemote(name, options);
      if (remote && uploadsSecret(name, options, input)) reasons.push(SECRET_UPLOAD);
    }
    if (/^(?:scp|rsync)$/.test(name)) {
      const operands = options.filter((arg) => !arg.startsWith("-")), destination = (name === "rsync" ? copyOperands(name, options) : operands).at(-1) ?? "";
      if (REMOTE_OPERAND.test(destination) && operands.some((arg) => arg !== destination && !REMOTE_OPERAND.test(arg) && secretFile(arg))) reasons.push(SECRET_UPLOAD);
    }
    if (scripts.size && [...writtenBy(item.words).files, ...writtenBy(words).files].some((target) => scripts.has(baseName(normalized(target))))) {
      const bodies = [...item.heredocs, ...hereStrings(item.words), ...feeds];
      if (name === "echo" || name === "printf") bodies.push(options.slice(/^-[neE]+$/.test(options[0] ?? "") ? 1 : 0).join(" "));
      for (const body of bodies) reasons.push(...risks(body.replace(/^%s(?:\\n)?\s+/, "").replaceAll("\\n", "\n"), here));
      if (fetches(item.words, 0, check.seen) || pipeline.slice(0, -1).some((other) => fetches(other.words, 0, check.seen))) reasons.push(DOWNLOAD_INTO_SHELL);
    }
    const target = (dash < 0 ? options.filter((arg) => !/^-[LPe@]+$/.test(arg)) : options.slice(dash + 1))[0];
    // A cd in eval's text moves this shell too (a `sh -c` one does not), and one CDPATH may send elsewhere: either
    // leaves the directory unknown.
    // shortcut: a `source`d file's cd is not seen, as its text is not here; upgrade if sourced scripts start to matter.
    const cdPath = /\bCDPATH=/.test(command) || !!process.env.CDPATH;
    const evaled = name === "eval" && lex(unredirected(words.slice(start(words) + 1)).join(" "), 0).commands.some((inner) => /^(?:cd|pushd|popd)$/.test(programOf(inner.words)));
    if ((!peeled && item.words.some((word) => /^(?:cd|pushd|popd)$/.test(baseName(word)))) || evaled) here = [...new Set([...here, ""])];
    else if ((name === "cd" || name === "pushd") && cdPath && target !== undefined && !/^(?:\/|\.{1,2}(?:\/|$)|~)/.test(target)) here = [...new Set([...here, ""])];
    else if (name === "cd" || name === "pushd") { if (target === "-") here = [...new Set([...here, ""])]; else move(target ?? "~"); }
    else if (name === "popd") here = [...new Set([...here, ""])];
  }
  // Under `set -a` a plain assignment is an export.
  if (commands.some((item) => setsAllExport(item.words)) && commands.some((item) => start(item.words) === item.words.length && item.words.some(shellEnv))) reasons.push(VARIABLE_RUNS_CODE);
  return reasons;
}

/** The one walk over `command`: every reason it needs a person, and the paths its deletions reach. With a program named in another case it is walked again under the folded names, and with an escape that shells read differently under each reading, which only adds. */
const walk = (command: string, directory?: string) => remembering(() => {
  const from = resolve(directory ?? process.cwd());
  // One check asks for the same walk several times. What it left in `check` is put back, where the callers read it.
  const { found, left } = fact(JSON.stringify(["walk", from, command]), () => ({ found: walked(command, from), left: { ...check } }));
  Object.assign(check, left);
  return found;
});
function walked(command: string, directory: string): { reasons: string[]; targets: Target[] } {
  const cwd: Cwd = [directory];
  check.targets = [];
  check.runs = [];
  check.closed = true;
  check.substituted = false;
  check.defines = false;
  try {
    check.workspace = real(cwd[0]);
  } catch {
    return { reasons: [TOO_COMPLEX], targets: [] };
  }
  let reasons: string[] = [];
  const read = () => {
    check.budget = BUDGET;
    check.rest = REST;
    check.late = new Map();
    // The names and texts read differently each time.
    check.seen = unseen();
    const before = new Set(reasons);
    reasons = [...reasons, ...risks(command, cwd).filter((reason) => !before.has(reason))];
  };
  const readings = () => {
    const keeping = (kept: typeof naming.kept) => { naming.kept = kept; try { read(); } finally { naming.kept = ""; } };
    // As zsh reads $'...', then bash 3.2, then bash since 4.2, which differs from both only where the text has both kinds of escape.
    read();
    if (naming.unknown || naming.unicode) keeping("all");
    if (naming.unknown && naming.unicode) keeping("unknown");
  };
  naming.cased = false;
  naming.unknown = naming.unicode = false;
  naming.asWritten = true;
  try { readings(); } finally { naming.asWritten = false; }
  if (naming.cased) readings();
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
 * closed. `cwd` is where the command runs, for resolving paths; Pi's by default.
 */
export function riskOf(command: string, directory?: string): string | undefined {
  return strongest(reasonsOf(command, directory));
}

/** Every reason `command` needs a person, in the order the walk found them; `riskOf` shows the strongest. */
export function reasonsOf(command: string, directory?: string): string[] {
  // Nesting deep enough to exhaust the stack is too complex to check, never a pass.
  try { return walk(command, directory).reasons; } catch (error) { if (error instanceof RangeError) return [TOO_COMPLEX]; throw error; }
}

/** Every command the walk reaches in `command`, for the permission rules; `closed` is false when any text it runs has no clear end, `substituted` and `defines` true when any runs a substitution or may define a function. */
export function runsOf(command: string, directory?: string): { runs: readonly Run[]; reasons: readonly string[]; closed: boolean; substituted: boolean; defines: boolean } {
  const reasons = reasonsOf(command, directory);
  return { runs: check.runs, reasons, closed: check.closed, substituted: check.substituted, defines: check.defines };
}

/** The folders the commands in `command` run in, a git command where its options place it; one that is not known is left out. None when a variable may point git at another repository. */
export function foldersOf(command: string, directory?: string): string[] {
  const { runs } = runsOf(command, directory);
  if (runs.some(({ words }) => words.some((word) => /GIT_(?:DIR|WORK_TREE|COMMON_DIR)/.test(word)))) return [];
  const folders = runs.flatMap(({ words, cwd }) => programOf(words) === "git"
    ? gitCall(unredirected(words.slice(start(words) + 1)).map((word) => word.replaceAll(LITERAL, ""))).placed(".").flatMap((path) => moved(cwd, normalized(path)))
    : cwd);
  return [...new Set(folders.filter(Boolean))];
}

/** Programs whose first word after the name picks what they do (`git push`, `npm publish`): that word belongs to the key. */
const SUBCOMMANDS = new Set([
  "git",
  "gh",
  "glab",
  "npm",
  "pnpm",
  "yarn",
  "bun",
  "npx",
  "cargo",
  "go",
  "docker",
  "podman",
  "kubectl",
  "helm",
  "terraform",
  "tofu",
  "gcloud",
  "aws",
  "az",
  "brew",
  "pip",
  "pip3",
  "uv",
  "poetry",
  "deno",
  "make",
  "just",
  "systemctl",
  "launchctl",
  "apt",
  "apt-get",
  "dnf",
  "yum",
  "pacman",
  "gem",
  "bundle",
  "mvn",
  "gradle"
]);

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
 * option between a subcommand program and its subcommand (`git -C x push`), or a git option that carries a command (`push --receive-pack`). A group or runner program (`gh repo delete`,
 * `npm run deploy`) keeps its next word too, and is exact text only when that word is missing or an option.
 */
export function commandKeys(command: string): string[] | undefined {
  const { commands, closed, complex, unread } = lex(command.replaceAll(LITERAL, ""), 0);
  if (!closed || complex || unread || commands.length === 0) return undefined;
  const keys = new Set<string>();
  for (const item of commands) {
    if (item.words.some((word) => OUTPUT.test(word))) return undefined;
    const peeled = peel(item.words);
    if (!peeled || peeled.scripts.length || peeled.hidden || peeled.xargs) return undefined;
    const words = unredirected(peeled.words);
    // The key keeps the case it was written in; what kind of program it is does not depend on it.
    const name = programName(words[0] ?? "");
    const isPackageRunner = (name === "npx" || name === "bunx" || name === "pnpx" || name === "pipx")
      || (name === "npm" && words[1] === "exec")
      || ((name === "pnpm" || name === "yarn") && words[1] === "dlx");
    const isActiveRunner = words.length > 0 && Object.hasOwn(RUNNERS, name) && RUNNERS[name].some((sub) => sub === "" || words.slice(1).includes(sub));
    if (words.length === 0 || start(words) !== 0 || codeRunner(words) || words.some(computed) || isActiveRunner || isPackageRunner) return undefined;
    const [program, next] = words;
    if (next?.includes("/")) return undefined;
    if (!SUBCOMMANDS.has(name) || next === undefined) { keys.add(program); continue; }
    if (next.startsWith("-") || (name === "git" && gitShellValues(next, words.slice(2)).length)) return undefined;
    if (GROUPED.has(name) && (GROUPED.get(name)?.has(next) ?? true)) {
      const third = words[2];
      if (third === undefined || third.startsWith("-") || third.includes("/")) return undefined;
      keys.add(`${program} ${next} ${third}`);
      continue;
    }
    keys.add(`${program} ${next}`);
  }
  return [...keys];
}
