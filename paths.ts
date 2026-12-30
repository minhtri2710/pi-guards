/** Where a path leads, and what a change or a read there means. The shell, edit, write and read checks all go by it. */
import { lstatSync, readlinkSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { CONFIG_DIR_NAME, getAgentDir } from "@earendil-works/pi-coding-agent";
import { processState } from "@minhtri2710/pi-durable-shared/process-state";
import { DISK, GRANTS, HOME_CONFIG, METADATA, SYSTEM_FILE } from "./reasons.ts";

/** macOS takes names of any case for one file. */
export const FOLDS = process.platform === "darwin";
export const folded = (text: string) => (FOLDS ? text.toLowerCase() : text);
const same = (a: string, b: string) => a.length === b.length && folded(a) === folded(b);
export const within = (parent: string, path: string) =>
  same(parent, path.slice(0, parent.length)) &&
  (path.length === parent.length || parent.endsWith("/") || path[parent.length] === "/");

/** The settings file of pi-guards, in Pi's agent directory and in a project's .pi. */
export const CONFIG_FILE = "pi-guards.json";
/** What grants permission in Pi's agent directory: the user's own rules, the lock around their saves and the trusted folders. */
export const grantingFiles = (dir: string) => [CONFIG_FILE, `${CONFIG_FILE}.lock`, "trust.json"].map((name) => join(dir, name));
/** The files in use, as loadRules names them: any may be a link to a file of another name. */
export const rulesFiles = processState("pi-guards.rules-files", () => ({
  user: grantingFiles(getAgentDir()),
  project: [] as string[],
}));

/** Tells whether a text is "pattern", where "*" stands for any text: each literal part is found once, left to right. */
export function matcher(pattern: string): (text: string) => boolean {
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
/** Longer than any system opens. */
export const MAX_PATH = 4096;
const MAX_LINKS = 40;
const DEVICE = /^\/dev\//;
const STREAM = /^\/dev\/(?:null|zero|full|u?random|std(?:in|out|err)|tty\w*|fd\/\d+)$/;
// /var/folders holds each user's temp and cache directories, not system files.
const SYSTEM = new RegExp(
  String.raw`^/(?:etc|bin|sbin|usr|opt|var(?!/folders/)|boot|lib\w*|System|Library|Applications|private/(?:etc|var(?!/folders/)))(?:/|$)`,
  FOLDS ? "i" : "",
);
const STARTUP = /^\/Library\/(?:LaunchAgents|LaunchDaemons|StartupItems)(?:\/|$)/i;
const VCS = [".git", ".jj", ".hg"];
/** A worker's checkout, .pi/worktrees/<host>/<name>/: project files that only live under .pi. */
const WORKTREE = new RegExp(
  String.raw`(^|/)${CONFIG_DIR_NAME.replace(/\./g, "\\.")}/worktrees/[A-Za-z0-9][^/]*/[A-Za-z0-9][^/]*/(?=[^/])`,
  FOLDS ? "gi" : "g",
);
const METADATA_NAME = new RegExp(
  String.raw`(?:^|/)(?:${[...VCS, CONFIG_DIR_NAME].join("|").replace(/\./g, "\\.")})(?:/|$)`,
  FOLDS ? "i" : "",
);
/** Whether a path names VCS metadata or Pi's project config, a worktree's own included. */
const namesMetadata = (path: string) => METADATA_NAME.test(path.replace(WORKTREE, "$1"));

/**
 * What a path is to the user. "inside" is in the project, "project" the project itself, "above" a folder that holds the
 * project or home, "home" the home folder, "temp" in a temp folder and "temp folder" such a folder itself.
 */
type Place =
  | "inside"
  | "project"
  | "above"
  | "home"
  | "temp"
  | "temp folder"
  | "stream"
  | "device"
  | "system"
  | "grants"
  | "metadata"
  | "home config"
  | "outside"
  | "unknown";
/** The places whose files steer the system, the user's tools or Pi: a change to one always asks. */
export const PROTECTED: Readonly<Partial<Record<Place, string>>> = {
  device: DISK,
  system: SYSTEM_FILE,
  grants: GRANTS,
  metadata: METADATA,
  "home config": HOME_CONFIG,
};

/** How many characters that are only looked at, as those of a path, cost as much as one of a script that is read. */
const LOOKED_AT = 15;
/** Where a path leads: "real" with its links followed, "named" as it is spelled out. Either is undefined when it cannot be told. */
type Found = { real: string | undefined; named: string | undefined };
/**
 * The file system as one check sees it: each name is looked up once, however often a text repeats it. It also holds what
 * the check may still spend, as each file of a short text can lie in a very long folder.
 */
export class Files {
  /** Characters that may still be read. Once it is spent, no path can be told. */
  left = Infinity;
  /** What was asked for, by the folder it was seen from. */
  readonly #asked = new Map<string, Map<string, Found>>();
  readonly #folders = new Map<string, boolean>();
  readonly #tracked = new Map<string, boolean>();
  /** What stands at a real path: "" for a file or folder, the text of a link, or null for nothing. */
  readonly #found = new Map<string, string | null>();
  readonly #places = new Map<string, Place>();
  readonly project: string;
  readonly home: string | undefined;
  readonly temps: readonly string[];

  constructor(cwd: string) {
    this.project = this.real(cwd) ?? cwd;
    this.home = process.env.HOME ? this.real(process.env.HOME) : undefined;
    this.temps = ["/tmp", process.env.TMPDIR].flatMap((path) => {
      const real = path && this.real(path);
      return real && real !== "/" ? [real] : [];
    });
  }

  /** Takes the cost of so many characters, and tells whether it could be paid. */
  spend(read: number, lookedAt = 0): boolean {
    this.left -= read + lookedAt / LOOKED_AT;
    return this.left > 0;
  }
  #look(path: string): string | null {
    let found = this.#found.get(path);
    if (found === undefined) {
      try {
        const stat = lstatSync(path, { throwIfNoEntry: false });
        found = !stat ? null : stat.isSymbolicLink() ? readlinkSync(path) : "";
      } catch (error) {
        // Nothing stands below a file either.
        if ((error as NodeJS.ErrnoException).code !== "ENOTDIR") throw error;
        found = null;
      }
      this.#found.set(path, found);
    }
    return found;
  }
  /**
   * The real path of one that is absolute or seen from the real folder "dir", its links followed as the system does, one
   * to nothing included; what does not exist is kept as written. Undefined when it cannot be told: no folder is known, a
   * loop of links, or no permission.
   */
  real(path: string, dir?: string): string | undefined {
    return this.find(path, dir).real;
  }
  find(path: string, dir?: string): Found {
    const from = path.startsWith("/") ? "/" : dir;
    if (path.length > MAX_PATH || from === undefined) return { real: undefined, named: undefined };
    let asked = this.#asked.get(from);
    if (!asked) this.#asked.set(from, (asked = new Map()));
    let found = asked.get(path);
    if (!found) asked.set(path, (found = this.#follow(path, from)));
    return found;
  }
  #follow(path: string, from: string): Found {
    const names = path.split("/").reverse();
    // "missing" counts the names behind the last that exists: nothing stands in a folder that is not there.
    let at = from,
      links = 0,
      missing = 0;
    const lost = () => ({ real: undefined, named: this.left > 0 ? resolve(from, path) : undefined });
    try {
      while (names.length) {
        const name = names.pop()!;
        if (!name || name === ".") continue;
        if (name === "..") {
          if (!this.spend(0, at.length)) return lost();
          at = dirname(at);
          if (missing) missing--;
          continue;
        }
        const next = at === "/" ? "/" + name : at + "/" + name;
        if (!missing && !this.spend(0, next.length)) return lost();
        const link = missing ? null : this.#look(next);
        if (!link) {
          at = next;
          if (link === null) missing++;
          continue;
        }
        if (++links > MAX_LINKS) return lost();
        if (link.startsWith("/")) at = "/";
        names.push(...link.split("/").reverse());
      }
    } catch {
      return lost();
    }
    if (at.length > MAX_PATH) return lost();
    if (missing) {
      if (missing > 1 && !this.spend(0, at.length)) return lost();
      this.#found.set(at, null);
    }
    return { real: at, named: links ? resolve(from, path) : at };
  }
  exists(real: string): boolean {
    if (real === "/") return true;
    try {
      return this.#look(real) !== null;
    } catch {
      return false;
    }
  }
  isFolder(real: string): boolean {
    let folder = this.#folders.get(real);
    if (folder === undefined) {
      try {
        folder = this.exists(real) && statSync(real).isDirectory();
      } catch {
        folder = false;
      }
      this.#folders.set(real, folder);
    }
    return folder;
  }
  /** Whether a repository holds the file, so that git can give it back. */
  inRepository(real: string): boolean {
    const folder = dirname(real);
    let tracked = this.#tracked.get(folder);
    for (let dir = folder; tracked === undefined; dir = dirname(dir))
      if (VCS.some((name) => this.exists(join(dir, name)))) tracked = true;
      else if (dir === dirname(dir) || !this.spend(0, dir.length)) tracked = false;
    this.#tracked.set(folder, tracked);
    return tracked;
  }

  /** What the real path is, whether anything stands there or not. */
  place(real: string | undefined): Place {
    if (real === undefined) return "unknown";
    let place = this.#places.get(real);
    if (!place) this.#places.set(real, (place = this.#placeOf(real)));
    return place;
  }
  #placeOf(real: string): Place {
    const { home, project } = this;
    if (STREAM.test(real)) return "stream";
    if (this.#grants(real)) return "grants";
    if (home && within(home, real) && STARTUP.test(real.slice(home.length))) return "system";
    if (DEVICE.test(real)) return "device";
    if (SYSTEM.test(real)) return "system";
    const inside = within(project, real);
    // A project that lives under a dot folder is no metadata itself.
    if (namesMetadata(inside ? real.slice(project.length) : real) || this.#rules(real)) return "metadata";
    if (home && within(home, real) && /^\/\.(?!cache\/)/.test(real.slice(home.length)) && !(inside && this.#ownsConfig()))
      return "home config";
    if (same(real, project)) return "project";
    if (inside) return "inside";
    if (home && same(real, home)) return "home";
    if (within(real, project) || (home && within(real, home))) return "above";
    if (this.temps.some((temp) => same(real, temp))) return "temp folder";
    return this.temps.some((temp) => within(temp, real)) ? "temp" : "outside";
  }
  /** Whether hidden files of home in the project are the project's own: not when it is home, holds it, or is a first-level hidden folder such as ~/.ssh. */
  #ownsConfig(): boolean {
    const { home, project } = this;
    return !home || !(within(project, home) || (within(home, project) && /^\/\.[^/]*$/.test(project.slice(home.length))));
  }
  /** Whether a change to the path, with all it holds, changes a file that grants permission. A folder that holds home has its own reason. */
  #grants(real: string): boolean {
    return rulesFiles.user.some(
      (file) =>
        this.#is(file, real) ||
        (this.exists(file) &&
          [file, this.real(file)].some((other) => other && within(real, other)) &&
          !(this.home && within(real, this.home)) &&
          !same(real, "/")),
    );
  }
  /** Whether a file that grants permission, or the project it was granted to, goes with this folder, which need not be there now. */
  holdsGrants(real: string): boolean {
    return /^(?:home|above)$/.test(this.place(real)) || rulesFiles.user.some((file) => within(real, this.real(file) ?? file));
  }
  /** What of the user's rules, home, the project and its metadata a pattern in the real folder may name: as the paths it would match. */
  matched(folder: string, pattern: readonly string[]): string[] {
    const { home, project } = this,
      depth = folder === "/" ? 1 : folder.split("/").length,
      tests = pattern.map((part) => {
        const matches = matcher(folded(part.replace(/\[.*\]|\?/g, "*")));
        // A pattern leaves out hidden files unless it starts with their dot.
        return (name: string | undefined) =>
          name !== undefined && (part.startsWith(".") || !name.startsWith(".")) && matches(folded(name));
      });
    const kept = [...rulesFiles.user.map((file) => this.real(file) ?? file), ...(home ? [home] : []), project];
    for (const name of [...VCS, CONFIG_DIR_NAME]) if (this.exists(join(project, name))) kept.push(join(project, name));
    return kept.flatMap((path) => {
      const names = path.split("/");
      return within(folder, path) && tests.every((test, at) => test(names[depth + at]))
        ? [names.slice(0, depth + tests.length).join("/")]
        : [];
    });
  }
  #rules(real: string): boolean {
    return rulesFiles.project.some((file) => this.#is(file, real));
  }
  /** Whether the real path is a file the guards read rules from, or a folder that holds one of the project's. */
  holdsRules(real: string): boolean {
    return this.isRules(real) || rulesFiles.project.some((file) => this.exists(file) && within(real, this.real(file) ?? file));
  }
  /** Whether the real path is a file the guards read rules from, in use now or by its name. */
  isRules(real: string): boolean {
    return nameOf(real) === CONFIG_FILE || this.#grants(real) || this.#rules(real);
  }
  /** Whether the two are one file, by name, by link or as a second name of it. */
  #is(file: string, real: string): boolean {
    if (same(file, real) || same(this.real(file) ?? file, real)) return true;
    if (!this.exists(real) || !this.exists(file)) return false;
    try {
      const [a, b] = [statSync(file), statSync(real)];
      return a.ino === b.ino && a.dev === b.dev;
    } catch {
      return false;
    }
  }
}

const SECRET_FILE =
  /(?:^|[/=@:])(?:\.env(?:\.(?!example$|sample$|template$)[^/]+)?|\.netrc|\.npmrc|\.pypirc|\.git-credentials|id_(?:rsa|dsa|ecdsa|ed25519)(?:_sk)?|[^/=@:]+\.(?:pem|key|p12|pfx)|(?:(?:mcp-)?auth|credentials|application_default_credentials|service[-_]?account)\.json|\.aws\/(?:credentials|config)|\.kube\/config|\.docker\/config\.json|proc\/(?:self|\d+)\/environ)$/i;
const SECRET_FOLDER = /(?:^|[/=@:])(?:\.ssh|\.aws|\.gnupg|\.kube|\.docker|\.config\/(?:gcloud|gh))(?:\/|$)/i;
const PUBLIC_KEY = /\.pub$|(?:^|[/._-])pub(?:lic)?(?:[._-][^/]*)?\.(?:pem|key)$/i;
/** The folder of the texts of a page in one language. */
const TRANSLATIONS = /(?:^|\/)(?:locales?|i18n|lang|languages?|translations?|messages)\//i;
/** Whether a file is named like one that holds keys, tokens or passwords. A pattern counts by what is spelled of the name. */
export const namesSecret = (path: string) => {
  const end = path.slice(-MAX_PATH),
    spelled = end.replace(/[*?[\]{}]/g, "").replace(/\.+$/, "");
  // {,.bak} stands for nothing too.
  return [end, spelled, end.replace(/\{,[^{}]*\}/g, "")].some(
    (name) =>
      (SECRET_FILE.test(name) || SECRET_FOLDER.test(name)) &&
      !PUBLIC_KEY.test(name) &&
      !(/[^/]\.json$/i.test(name) && TRANSLATIONS.test(name)),
  );
};
/** The last name of a path, as programs are told apart. */
export const nameOf = (path: string) => folded(basename(path));
