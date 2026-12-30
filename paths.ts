/** Where a path leads, and what a change or a read there means. The shell, edit, write and read checks all go by it. */
import { lstatSync, readlinkSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { CONFIG_DIR_NAME, getAgentDir } from "@earendil-works/pi-coding-agent";
import { processState } from "@minhtri2710/pi-durable-shared/process-state";
import { DISK, GRANTS, HOME_CONFIG, METADATA, SYSTEM_FILE } from "./reasons.ts";

/** macOS takes names of any case for one file. */
export const FOLDS = process.platform === "darwin";
const folded = (text: string) => (FOLDS ? text.toLowerCase() : text);
export const within = (parent: string, path: string) => {
  const [outer, inner] = [folded(parent), folded(path)];
  return inner === outer || inner.startsWith(outer.endsWith("/") ? outer : outer + "/");
};
const same = (a: string, b: string) => folded(a) === folded(b);

/** The settings file of pi-guards, in Pi's agent directory and in a project's .pi. */
export const CONFIG_FILE = "pi-guards.json";
/** What grants permission in Pi's agent directory: the user's own rules, the lock around their saves and the trusted folders. */
export const grantingFiles = (dir: string) => [CONFIG_FILE, `${CONFIG_FILE}.lock`, "trust.json"].map((name) => join(dir, name));
/** The files in use, as loadRules names them: any may be a link to a file of another name. */
export const rulesFiles = processState("pi-guards.rules-files", () => ({
  user: grantingFiles(getAgentDir()),
  project: [] as string[],
}));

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
/** Whether a path names VCS metadata or Pi's project config, a worktree's own included. */
export const namesMetadata = (path: string) =>
  path
    .replace(WORKTREE, "$1")
    .split("/")
    .some((part) => [...VCS, CONFIG_DIR_NAME].some((name) => same(part, name)));

/**
 * What a path is to the user. "inside" is in the project, "project" the project itself, "above" a folder that holds the
 * project or home, "home" the home folder, "temp" in a temp folder and "temp folder" such a folder itself.
 */
export type Place =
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

/** The file system as one check sees it: each name is looked up once, however often a text repeats it. */
export class Files {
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

  #look(path: string, parent: string): string | null {
    let found = this.#found.get(path);
    if (found === undefined) {
      // Nothing stands in a folder that is not there.
      if (this.#found.get(parent) === null) found = null;
      else
        try {
          found = lstatSync(path).isSymbolicLink() ? readlinkSync(path) : "";
        } catch (error) {
          if (!/^(?:ENOENT|ENOTDIR)$/.test((error as NodeJS.ErrnoException).code ?? "")) throw error;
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
    if (path.length > MAX_PATH || (!path.startsWith("/") && dir === undefined)) return undefined;
    const names = path.split("/").reverse();
    let at = path.startsWith("/") ? "/" : dir!,
      links = 0;
    try {
      while (names.length) {
        const name = names.pop()!;
        if (!name || name === ".") continue;
        if (name === "..") {
          at = dirname(at);
          continue;
        }
        const next = at === "/" ? "/" + name : at + "/" + name,
          link = this.#look(next, at);
        if (!link) {
          at = next;
          continue;
        }
        if (++links > MAX_LINKS) return undefined;
        if (link.startsWith("/")) at = "/";
        names.push(...link.split("/").reverse());
      }
    } catch {
      return undefined;
    }
    return at.length > MAX_PATH ? undefined : at;
  }
  exists(real: string): boolean {
    if (real === "/") return true;
    try {
      return this.#look(real, dirname(real)) !== null;
    } catch {
      return false;
    }
  }
  isFolder(real: string): boolean {
    try {
      return this.exists(real) && statSync(real).isDirectory();
    } catch {
      return false;
    }
  }
  /** Whether a repository holds the file, so that git can give it back. */
  inRepository(real: string): boolean {
    for (let dir = dirname(real); ; dir = dirname(dir)) {
      if (VCS.some((name) => this.exists(join(dir, name)))) return true;
      if (dir === dirname(dir)) return false;
    }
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
/** Whether a file is named like one that holds keys, tokens or passwords. A pattern counts by what is spelled of the name. */
export const namesSecret = (path: string) => {
  const end = path.slice(-MAX_PATH),
    spelled = end.replace(/[*?[\]{}]/g, "").replace(/\.+$/, "");
  // {,.bak} stands for nothing too.
  return [end, spelled, end.replace(/\{,[^{}]*\}/g, "")].some(
    (name) => (SECRET_FILE.test(name) || SECRET_FOLDER.test(name)) && !PUBLIC_KEY.test(name),
  );
};
/** The last name of a path, as programs are told apart. */
export const nameOf = (path: string) => folded(basename(path));
