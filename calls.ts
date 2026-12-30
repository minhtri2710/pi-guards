/** What a tool call does and why it asks, read once from its arguments: the shell text it runs, the files it opens, the MCP tool it is. */
import { resolve } from "node:path";
import { readPaths, writtenPath } from "@minhtri2710/pi-durable-shared/tool-paths";
import { type Danger, type FileUse, type Target, readDanger } from "./danger.ts";
import { Files, PROTECTED, namesSecret } from "./paths.ts";
import { EDIT_HIDDEN, EDIT_OUTSIDE, IMAGE_OUTSIDE, SECRET_READ, UNREAD, strongest } from "./reasons.ts";

/** Tools that run their "command" in a shell: Pi's own and pi-background's. */
// shortcut: PowerShell text is read by the bash rules, which know its programs (git, rm) but not its syntax; give it a reader of its own once Windows is supported.
const SHELL_TOOLS: ReadonlySet<string> = new Set(["bash", "powershell", "pi-background"]);
/** Tools whose "testCommand" runs in a worker's shell after edits. */
const TEST_COMMAND_TOOLS: ReadonlySet<string> = new Set(["teamwork_workflow"]);
/** Tools whose "verify" action runs its "checks" in a shell: pi-swarm's, in a clean checkout of the commit. */
const CHECK_TOOLS: ReadonlySet<string> = new Set(["swarm"]);
/** Tools that change a file at "path"; "write" replaces it, "edit" replaces lines of it. */
const FILE_TOOLS: ReadonlySet<string> = new Set(["edit", "write"]);
/** Tools that return the contents of the files at "path". */
const READ_TOOLS: ReadonlySet<string> = new Set(["read", "grep"]);
/** Whether the tool runs one text in a shell, which the user may allow for the session. A file tool's key holds the path, not what is written. */
export const runsText = (tool: string) => SHELL_TOOLS.has(tool) || TEST_COMMAND_TOOLS.has(tool);
/** A folder no check runs in or near: it is not a temp folder. */
const NO_DIRECTORY = "/nonexistent-pi-guards-check-directory";

/** One call as every part of the guards sees it. */
export type Call = {
  tool: string;
  cwd: string;
  /** The call as a person reads it, whole: the approval key is made from it. */
  command: string;
  /** What the models read; for a shell the texts that run. */
  texts: readonly string[];
  /** Each shell text as read in each folder it may run in. */
  shell?: readonly Danger[];
  /** The files a file tool opens, under each spelling it may take. */
  files?: readonly FileUse[];
  /** Why it asks: every reason, and the one to show. */
  reasons: readonly string[];
  reason: string | undefined;
  targets: readonly Target[];
};
type Input = Record<"command" | "path" | "glob" | "testCommand" | "images" | "action" | "checks" | "repo", unknown>;
const textIn = (value: unknown) => (typeof value === "string" && value.trim() ? value : undefined);
const textsIn = (value: unknown) =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];

/** Undefined for a call the guards do not read. */
export function readCall(tool: string, args: unknown, cwd = process.cwd()): Call | undefined {
  const input = (args ?? {}) as Partial<Input>;
  const made = (command: string, texts: readonly string[], reasons: readonly string[], more: Partial<Call> = {}): Call => ({
    tool,
    cwd,
    command,
    texts,
    reasons,
    reason: strongest(reasons),
    targets: [],
    ...more,
  });
  const runs = (command: string, texts: readonly string[], dirs: readonly string[] = [cwd]) => {
    const read = texts.map((text) => dirs.map((dir) => readDanger(text, dir))),
      shell = read.flat();
    const reasons = [...new Set(shell.flatMap((danger) => danger.reasons))];
    return made(command, texts, reasons, { shell, targets: read.flatMap(([first]) => first.targets) });
  };
  const opens = (command: string, paths: readonly string[]) => {
    const files = paths.flatMap((path) => filesOf(tool, path, cwd));
    return made(command, [command], [...new Set(files.flatMap((file) => file.reasons))], { files });
  };

  if (tool.startsWith("mcp__")) return made(`${tool} ${JSON.stringify(args)}`, [], []);
  if (SHELL_TOOLS.has(tool)) {
    const command = String(input.command ?? "");
    return runs(command, [command]);
  }
  if (FILE_TOOLS.has(tool)) {
    const path = String(input.path ?? "");
    return opens(`${tool} ${path}`, [path]);
  }
  if (READ_TOOLS.has(tool)) {
    const path = textIn(input.path) ?? (tool === "grep" ? "." : undefined),
      glob = tool === "grep" && textIn(input.glob);
    if (path === undefined) return undefined;
    // A glob names files under the path; one that starts with "!" leaves files out.
    const named = glob && !glob.startsWith("!") ? [`${path.replace(/\/+$/, "")}/${glob}`] : [];
    return opens(tool === "grep" ? `grep ${JSON.stringify(args)}` : `read ${path}`, [path, ...named]);
  }
  if (tool === "generate_image" && Array.isArray(input.images)) {
    const images = textsIn(input.images);
    return opens(`generate_image ${images.join(" ")}`, images);
  }
  const test = TEST_COMMAND_TOOLS.has(tool) && textIn(input.testCommand)?.trim();
  if (test) return runs(`${tool} testCommand: ${test}`, [test]);
  if (CHECK_TOOLS.has(tool) && input.action === "verify" && Array.isArray(input.checks)) {
    const checks = textsIn(input.checks)
        .map((check) => check.trim())
        .filter(Boolean),
      repo = textIn(input.repo)?.trim();
    // The checks run in a fresh checkout, which does not exist yet, and pi-swarm may pick another repository than the
    // caller's when none is named. So each is read where it most likely runs, and in a folder that does not exist, where
    // no temp folder makes a deletion look routine.
    const dirs = [...new Set([repo ? resolve(cwd, repo) : cwd, NO_DIRECTORY])];
    // Every check and the repository are in the key, serialized so that no other list reads the same.
    return runs(`${tool} verify${repo ? ` in ${JSON.stringify(repo)}` : ""} checks: ${JSON.stringify(checks)}`, checks, dirs);
  }
  return undefined;
}

/**
 * The files a file tool may open for "path". A "write" opens it as written. The others take the first spelling that
 * exists when they run, which an earlier call or a long wait for approval can change: every spelling is judged.
 */
function filesOf(tool: string, path: string, cwd: string): FileUse[] {
  // Pi places a relative path in the folder as given, before any link in it is followed.
  const base = resolve(cwd),
    files = new Files(base),
    use = FILE_TOOLS.has(tool) ? "write" : "read";
  const file = (path: string, reason: string | undefined, real = files.real(path, files.project)): FileUse => ({
    use,
    path,
    dir: files.project,
    real,
    named: resolve(files.project, path),
    reasons: reason ? [reason] : [],
    redirect: false,
    gone: false,
  });
  let paths: string[];
  try {
    paths = tool === "write" ? [writtenPath(path, base)] : readPaths(path, base);
  } catch {
    // A malformed file URL opens nothing, or is taken as a plain path.
    return [file(path, READ_TOOLS.has(tool) ? secretOf(files, path) : UNREAD)];
  }
  return paths.map((path) => file(path, READ_TOOLS.has(tool) ? secretOf(files, path) : placeReason(tool, path, files)));
}
const secretOf = (files: Files, path: string) =>
  namesSecret(path) || namesSecret(files.real(path, files.project) ?? "") ? SECRET_READ : undefined;
/**
 * Why a change to the file asks. In the project, a temp folder or a repository, and as a new file, it can be undone or is
 * the task's own. Files that steer the system, the user's tools or Pi always ask.
 */
function placeReason(tool: string, path: string, files: Files): string | undefined {
  const real = files.real(path);
  // Without a home that can be told, none of its files can be either.
  if (real === undefined || (process.env.HOME && !files.home)) return UNREAD;
  const place = files.place(real);
  if (PROTECTED[place]) return PROTECTED[place];
  if (/^(?:inside|project|temp|temp folder|stream)$/.test(place)) return undefined;
  if (tool === "generate_image") return IMAGE_OUTSIDE;
  if (files.inRepository(real)) return undefined;
  if (/\/\.[^./]/.test(real)) return EDIT_HIDDEN;
  return tool === "write" && !files.exists(real) ? undefined : EDIT_OUTSIDE;
}

/** What a parked call keeps of its arguments for a rule: the paths of a file call. The text it writes is left out. */
export function fileInput(tool: string, args: unknown): { path?: string; glob?: string; images?: string[] } | undefined {
  if (!FILE_TOOLS.has(tool) && !READ_TOOLS.has(tool) && tool !== "generate_image") return undefined;
  const { path, glob, images } = (args ?? {}) as Partial<Input>;
  return {
    ...(typeof path === "string" ? { path } : {}),
    ...(typeof glob === "string" ? { glob } : {}),
    ...(Array.isArray(images) ? { images: textsIn(images) } : {}),
  };
}
