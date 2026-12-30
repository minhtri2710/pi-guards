/** Which program a simple command runs, past what only starts another: keywords, assignments, wrappers and runners. */
import { nameOf } from "./paths.ts";
import { KEYWORDS } from "./shell.ts";

export const ASSIGNMENT = /^([A-Za-z_]\w*)(?:\[[^\]]*\])?\+?=/;
export const SHELL = /^(?:ba|z|da|k|fi|a)?sh$/;
export const INTERPRETER =
  /^(?:python[\d.]*|node|nodejs|tsx|ts-node|bun|deno|perl|ruby|php|lua|[rR]script|osascript|pwsh|powershell)$/;

/** A program that runs the command behind it: its options that take the next word, how many words stand before the command, and the options whose value is itself a command. */
type Wrapper = { valued?: string; before?: number; script?: string };
const WRAPPERS: Readonly<Record<string, Wrapper>> = {
  env: { valued: "-u -C -P -L --unset --chdir", script: "-S --split-string" },
  sudo: { valued: "-u -g -p -C -D -h -R -r -T -t -U --user --group --prompt --chdir --host" },
  doas: { valued: "-u -C" },
  run0: { valued: "-u -g -D --user --group" },
  pkexec: { valued: "-u --user" },
  timeout: { valued: "-s -k --signal --kill-after", before: 1 },
  nice: { valued: "-n --adjustment" },
  ionice: { valued: "-c -n -p -P -u --class --classdata" },
  time: { valued: "-f -o --format --output" },
  stdbuf: { valued: "-i -o -e --input --output --error" },
  exec: { valued: "-a" },
  xargs: { valued: "-I -L -n -P -s -E -d -a -R -S -J --arg-file --delimiter --max-args --max-procs --max-chars --max-lines" },
  flock: { valued: "-E -w --timeout --conflict-exit-code", before: 1, script: "-c --command" },
  caffeinate: { valued: "-t -w" },
  taskset: { before: 1 },
  chrt: { valued: "-T -P -D", before: 1 },
  ...Object.fromEntries(
    "nohup command builtin setsid unbuffer busybox noglob nocorrect chronic arch".split(" ").map((name) => [name, {}]),
  ),
};
/** Those that also run what a later word names, by how: "" at once, any other only with that subcommand. Their options are not known here. */
const RUNNERS: ReadonlyMap<string, string> = new Map(
  Object.entries({
    "": "npx bunx pnpx uvx cross-env dotenv nix-shell systemd-run chroot unshare gosu su-exec proxychains proxychains4 torsocks watchexec entr hyperfine strace",
    run: "pipx poetry pipenv pdm hatch rye conda mamba dotenvx devbox op doppler",
    exec: "bundle direnv asdf rbenv pyenv aws-vault",
    "exec|x": "npm mise",
    "exec|dlx": "pnpm yarn",
    "run|x": "bun",
    "run|tool run": "uv",
    "run|exec": "pixi docker-compose podman-compose",
    "exec|run|container exec|container run|compose exec|compose run": "docker podman",
    "exec|run|debug": "kubectl",
    "exec|rsh|debug": "oc",
    "shell|develop|run": "nix",
  }).flatMap(([how, names]) => names.split(" ").map((name) => [name, how] as const)),
);
export const isRunner = (name: string) => RUNNERS.has(name);
/** Runners with a word of their own before the command. */
const BEFORE_COMMAND = /^(?:direnv|aws-vault)$/;
/** The options of a runner whose value is a command. */
const RUNNER_SCRIPT = "-c --call --command --run";
/** Programs that are a subcommand of another. */
export const SUBCOMMAND_OF: ReadonlyMap<string, readonly [name: string, subcommand: string]> = new Map([
  ["docker-compose", ["docker", "compose"]],
  ["podman-compose", ["podman", "compose"]],
]);
/** Packages that are named otherwise than the program they hold. */
const PACKAGES: ReadonlyMap<string, string> = new Map([
  ["netlify-cli", "netlify"],
  ["firebase-tools", "firebase"],
]);
/** Package managers that run an installed program named right behind them. */
const PACKAGE_MANAGER = /^(?:pnpm|yarn|bun)$/;
/** Runners whose command runs in a place of its own, where this folder is not. */
export const ELSEWHERE = /^(?:(?:docker|podman)(?:-compose)?|kubectl|oc|chroot)$/;

/** The options that take the next word, of the programs told apart by a subcommand or an operand. */
const VALUED: Readonly<Record<string, string>> = {
  git: "-C -c --git-dir --work-tree --namespace --config-env --super-prefix",
  "git checkout": "-b -B --orphan --conflict --pathspec-from-file",
  "git switch": "-c -C --orphan --conflict",
  "git clean": "-e --exclude",
  "git rebase": "-x --exec -s -X --onto",
  "git config": "-f --file --blob --type --default --comment",
  "git restore": "-s --source",
  npm: "--prefix -C -w --workspace --registry --tag --otp --access --loglevel --userconfig",
  pnpm: "-C --dir -F --filter --registry --tag --otp --access",
  yarn: "--cwd --registry --tag --otp --access",
  bun: "--cwd --filter --registry --tag --access",
  docker: "-H --host -c --context -l --log-level --config -f --file -p --project-name --profile --env-file --project-directory",
  kubectl:
    "-n --namespace --context --cluster --user --kubeconfig -s --server --token --as -f --filename -l --selector -o --output -c --container -k --kustomize",
  helm: "-n --namespace --kube-context --kubeconfig -f --values --set --version",
  gh: "-R --repo --hostname --org --env",
  aws: "--profile --region --output --query --endpoint-url",
  gcloud: "--project --account --configuration --format --region --zone",
  pulumi: "-C --cwd -s --stack",
  cargo: "--manifest-path --config -Z --color -p --package",
  make: "-C -f -j -I -o -W --directory --file --makefile",
  wrangler: "-c --config -e --env",
  vercel: "-t --token -S --scope --cwd -A --local-config",
  fly: "-a --app -c --config",
  firebase: "-P --project -c --config --token",
  uv: "--project --directory --python -p --with",
  poetry: "-C -P --directory --project",
  grep: "-A -B -C -m -e -f -d -D --include --exclude --exclude-dir --max-count --context --regexp --file",
  rg: "-A -B -C -m -e -f -g -t -T -j -r --glob --type --type-not --max-depth --max-count --context --regexp --file --replace",
  sed: "-e -f --expression --file",
  perl: "-e -E -I",
  awk: "-F -v -f --file",
  jq: "-f --from-file --indent",
  head: "-n -c --lines --bytes",
  tail: "-n -c --lines --bytes",
  cut: "-d -f -c -b",
  sort: "-k -t -o -S -T",
  curl: "-X -H -d -o -u -A -e -b -c -F -T -m -w -x -K --request --header --data --data-raw --data-binary --data-urlencode --output --output-dir --user --user-agent --cookie --cookie-jar --form --upload-file --max-time --connect-timeout --retry --write-out --proxy --config --cacert --cert --key",
  wget: "-O -o -P -U -t -T -e -i --output-document --output-file --directory-prefix --header --user-agent --post-data --post-file --body-file --timeout --tries",
  http: "-a -A -s -p -o --auth --auth-type --session --output --style --print --timeout --ssl --ciphers --boundary --verify --cert",
  nc: "-w -s -p -i -q -x -X -G",
  ssh: "-B -b -c -D -E -e -F -I -i -J -L -l -m -O -o -p -Q -R -S -W -w",
  scp: "-c -D -F -i -J -l -o -P -S -X",
  rsync:
    "-e -f --rsh --exclude --include --exclude-from --include-from --files-from --filter --log-file --port --bwlimit --chmod --rsync-path",
  cp: "-t -S --target-directory --suffix",
  mv: "-t -S --target-directory --suffix",
  ln: "-t -S --target-directory --suffix",
  install: "-t -m -o -g -S --target-directory --mode --owner --group --suffix",
  tar: "-f -C -T -X -I --file --directory --exclude --files-from",
  unzip: "-d -x",
  truncate: "-s -r --size --reference",
  shred: "-n -s",
  watch: "-n --interval",
  xargs: WRAPPERS.xargs.valued!,
  mapfile: "-d -n -O -s -u -C -c",
  readarray: "-d -n -O -s -u -C -c",
  python: "-W -X -c -m",
  node: "-r --require --import --loader --input-type --env-file -e --eval -p --print",
  psql: "-c -f -d -h -p -U -v --command --file --dbname --host --port --username",
  tmux: "-L -S -f -t -s -n -c",
};
const ALIASES: Readonly<Record<string, string>> = {
  podman: "docker",
  "docker-compose": "docker",
  "podman-compose": "docker",
  oc: "kubectl",
  flyctl: "fly",
  egrep: "grep",
  fgrep: "grep",
  zgrep: "grep",
  gsed: "sed",
  gawk: "awk",
  https: "http",
  xh: "http",
  ncat: "nc",
  netcat: "nc",
  bsdtar: "tar",
  gtar: "tar",
  ruby: "perl",
};
const setsOf = (table: Readonly<Record<string, string>>) =>
  new Map(Object.entries(table).map(([name, options]) => [name, new Set(options.split(" "))] as const));
const VALUES = setsOf(VALUED),
  WRAPPED = new Map(
    Object.entries(WRAPPERS).map(
      ([name, { valued = "", before = 0, script = "" }]) =>
        [name, { valued: new Set(valued.split(" ")), before, script: script.split(" ").filter(Boolean) }] as const,
    ),
  );
/** The options of the program that take the next word as their value. */
export const valuedBy = (name: string): ReadonlySet<string> | undefined =>
  VALUES.get(Object.hasOwn(ALIASES, name) ? ALIASES[name] : name.replace(/^python[\d.]+$/, "python"));

/** Where the words stand that are neither options nor their values, at most "most" of them. */
export function operandsAt(name: string, args: readonly string[], most = Infinity): number[] {
  const valued = valuedBy(name),
    found: number[] = [];
  for (let at = 0, options = true; at < args.length && found.length < most; at++) {
    if (options && args[at] === "--") options = false;
    else if (options && args[at].length > 1 && args[at].startsWith("-")) {
      if (takesNext(args[at], valued)) at++;
    } else found.push(at);
  }
  return found;
}
/** Whether the option takes the next word: a long one by its name, short ones by the last letter of the word. */
const takesNext = (option: string, valued: ReadonlySet<string> | undefined) =>
  !!valued &&
  (valued.has(option) ||
    (/^-[a-zA-Z\d]{2,8}$/.test(option) &&
      valued.has("-" + option.at(-1)) &&
      ![...option.slice(1, -1)].some((letter) => valued.has("-" + letter))));

/** The value the word gives one of these options: in the word itself (-cX, --call=X), or the next word (-c X, -xc X). */
export function valueFor(
  options: readonly string[],
  words: readonly string[],
  at: number,
  valued?: ReadonlySet<string>,
): string | undefined {
  const word = words[at];
  if (!word.startsWith("-") || word.length < 2) return undefined;
  if (word.startsWith("--")) {
    const equals = word.indexOf("="),
      name = equals < 0 ? word : word.slice(0, equals);
    return !options.includes(name) ? undefined : equals < 0 ? words[at + 1] : word.slice(equals + 1);
  }
  for (let k = 1; k < word.length && k < 9; k++) {
    if (options.includes("-" + word[k])) return k + 1 < word.length ? word.slice(k + 1).replace(/^=/, "") : words[at + 1];
    if (!/[a-zA-Z\d]/.test(word[k]) || valued?.has("-" + word[k])) return undefined;
  }
  return undefined;
}

/** "at" is where the program stands, words.length when there is none. "via" are the wrappers and runners before it, each with where its own words start and end. "scripts" are commands their options hold. */
export type Program = {
  at: number;
  name: string;
  via: readonly { name: string; from: number; to: number }[];
  scripts: readonly string[];
};

/**
 * Every step moves right, so this is one pass over the words. "listed" tells the programs a runner is searched for: a
 * runner's options are not known, so the first of its words that names one is taken for what it runs. One that "ships"
 * may be named like a file to work on, so it counts only where the command starts.
 */
export function programOf(
  words: readonly string[],
  listed: (name: string) => boolean,
  ships: (name: string) => boolean,
): Program {
  const via: { name: string; from: number; to: number }[] = [],
    scripts: string[] = [];
  let at = 0,
    name = "";
  // A runner may be told the version to run: wrangler@4.
  const named = (word: string) => {
    const name = nameOf(word).replace(/(?<=.)@[\w.^~-]*$/, "");
    return PACKAGES.get(name) ?? name;
  };
  const starts = (word: string) => {
    const name = named(word);
    return listed(name) || SHELL.test(name) || INTERPRETER.test(name) || WRAPPED.has(name);
  };
  const step = (to: number) => {
    via.push({ name, from: at, to });
    at = to;
  };
  for (let keyword = true; ;) {
    if (words[at] === "function") at += 2;
    while (at < words.length && ((keyword && KEYWORDS.has(words[at])) || ASSIGNMENT.test(words[at]))) at++;
    if (at >= words.length) return { at: words.length, name: "", via, scripts };
    name = named(words[at]);
    const wrapper = WRAPPED.get(name);
    if (wrapper) {
      let to = at + 1;
      if (name === "command" && /^-[pvV]*[vV]/.test(words[to] ?? "")) return { at: words.length, name: "", via, scripts };
      const options = () => {
        for (; to < words.length && words[to].length > 1 && words[to].startsWith("-"); to++) {
          if (words[to] === "--") {
            to++;
            return;
          }
          const script = wrapper.script.length ? valueFor(wrapper.script, words, to, wrapper.valued) : undefined;
          if (script !== undefined) scripts.push(script);
          if (takesNext(words[to], wrapper.valued) || (script !== undefined && script === words[to + 1])) to++;
        }
      };
      options();
      if (wrapper.before) {
        to += wrapper.before;
        if (wrapper.script.length) options();
      }
      keyword = name === "time";
      step(Math.min(to, words.length));
      continue;
    }
    keyword = false;
    const subcommands = RUNNERS.get(name);
    if (subcommands !== undefined) {
      const near = words.slice(at + 1, at + 20),
        [first = "", second = ""] = operandsAt(name, near, 2).map((at) => near[at]);
      let to = words.length;
      if (subcommands === "" || subcommands.split("|").some((item) => item === first || item === first + " " + second)) {
        const from = subcommands === "" ? at : words.indexOf(subcommands.split("|").includes(first) ? first : second, at + 1),
          dashes = words.slice(from + 1, from + 20).indexOf("--"),
          skipped = BEFORE_COMMAND.test(name) ? 1 : 0,
          start = dashes < 0 ? operandsAt(name, words.slice(from + 1, from + 20), 1 + skipped)[skipped] : dashes + 1,
          command = start === undefined || ELSEWHERE.test(name) ? -1 : from + 1 + start;
        for (let next = from + 1; next < words.length; next++) {
          // The package to take it from may have its name.
          if (words[next] === "-p" || words[next] === "--package") {
            next++;
            continue;
          }
          const script =
            /\s/.test(words[next]) || /\s/.test(words[next + 1] ?? "")
              ? valueFor(RUNNER_SCRIPT.split(" "), words, next)
              : undefined;
          if (script !== undefined) {
            scripts.push(script);
            if (!words[next].includes(script)) next++;
          } else if (starts(words[next]) || (next === command && ships(named(words[next])))) {
            to = next;
            break;
          }
        }
      } else if (PACKAGE_MANAGER.test(name) && starts(first)) to = words.indexOf(first, at + 1);
      if (to < words.length) {
        step(to);
        continue;
      }
    }
    return { at, name, via, scripts };
  }
}
