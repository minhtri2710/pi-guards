/** What a tool call does, read from its arguments: the shell text it runs, the files it opens, the MCP tool it is. */
import { resolve } from "node:path";
import { WORKER_MCP_KEY, type WorkerMcpEntry, type WorkerMcpState } from "@minhtri2710/pi-durable-shared/guards-host";
import { FILE_TOOLS } from "./risk-paths.ts";

/** Tools that run their `command` in a shell: Pi's own and pi-background's. */
// shortcut: PowerShell text is read by the bash rules, which know its programs (git, rm) but not its syntax; give it a reader of its own once Windows is supported.
export const SHELL_TOOLS: ReadonlySet<string> = new Set(["bash", "powershell", "pi-background"]);
/** Tools whose `testCommand` parameter runs directly in a worker's shell after edits. */
export const TEST_COMMAND_TOOLS: ReadonlySet<string> = new Set(["teamwork_workflow"]);
/** Tools whose `verify` action runs its `checks` in a shell: pi-swarm's board and manager tool, in a clean checkout of the commit. */
export const CHECK_TOOLS: ReadonlySet<string> = new Set(["swarm"]);
/** Tools that return the contents of the files at `path`. */
export const READ_TOOLS: ReadonlySet<string> = new Set(["read", "grep"]);
/** A directory no check runs in or near: it is not a temp directory. */
const NO_DIRECTORY = "/nonexistent-pi-guards-check-directory";
/** Pi names a server's tool `mcp__<server>__<tool>`; workers reach them only through durable workers' (pi-orchestrator, pi-teamwork, pi-swarm, pi-workflow) own connections. */
export const isMcpTool = (tool: string) => tool.startsWith("mcp__");
/** The servers workers have now, by name; one that is still connecting has no tools. */
const mcpServers = (): ReadonlyMap<string, WorkerMcpEntry> => (globalThis as Record<symbol, WorkerMcpState | undefined>)[WORKER_MCP_KEY]?.entries ?? new Map();
type NamedServer = WorkerMcpEntry & { name: string };
export const mcpServerNamed = (name: string): NamedServer | undefined => { const entry = mcpServers().get(name); return entry && { name, ...entry }; };
/** The server that gives workers `tool` now; undefined while none is connected. */
export const mcpServerOf = (tool: string): NamedServer | undefined => {
  for (const [name, entry] of mcpServers()) if (entry.extension.tools?.some((item) => item.name === tool)) return { name, ...entry };
  return undefined;
};
/** The pattern of every tool of the server `name`, whose tools pi-mcp names with `_` for `-`. */
export const everyTool = (name: string) => `mcp__${name.replaceAll("-", "_")}__*`;
/** The server the rule `pattern` speaks of, as far as one is known now: that of the tool, or the one whose name it starts with. */
export const mcpServerFor = (pattern: string): NamedServer | undefined => mcpServerOf(pattern)
  ?? [...mcpServers().keys()].filter((name) => pattern.startsWith(everyTool(name).slice(0, -1))).sort((a, b) => b.length - a.length).map(mcpServerNamed)[0];
/** What a rule needs of a file tool's arguments; undefined for another tool. The text a call writes is left out. */
export function fileInput(tool: string, args: unknown): { path?: string; glob?: string; images?: string[] } | undefined {
  if (!FILE_TOOLS.has(tool) && !READ_TOOLS.has(tool) && tool !== "generate_image") return undefined;
  const { path, glob, images } = (args ?? {}) as Record<string, unknown>;
  return { ...(typeof path === "string" ? { path } : {}), ...(typeof glob === "string" ? { glob } : {}), ...(Array.isArray(images) ? { images: images.filter((image) => typeof image === "string") } : {}) };
}

/** `command` is the call as a person reads it, whole: the approval key is made from it. `shell` holds the texts a shell runs and the directories each may run in. */
export type Call = { command: string; shell?: { texts: readonly string[]; dirs: readonly (string | undefined)[] }; edit?: string; reads?: readonly string[]; mcp?: true };

/** Undefined for a call the guards do not read. */
export function callOf(tool: string, args: unknown, cwd?: string): Call | undefined {
  const input = (args ?? {}) as { command?: unknown; path?: unknown; glob?: unknown; testCommand?: unknown; images?: unknown; action?: unknown; checks?: unknown; repo?: unknown };
  if (isMcpTool(tool)) return { command: `${tool} ${JSON.stringify(args)}`, mcp: true };
  if (SHELL_TOOLS.has(tool)) { const command = String(input.command ?? ""); return { command, shell: { texts: [command], dirs: [cwd] } }; }
  if (FILE_TOOLS.has(tool)) { const path = String(input.path ?? ""); return { command: `${tool} ${path}`, edit: path }; }
  if (READ_TOOLS.has(tool)) {
    const path = typeof input.path === "string" && input.path.trim() ? input.path : tool === "grep" ? "." : undefined;
    if (path === undefined) return undefined;
    // A glob names files under the path; one that starts with `!` leaves files out.
    const glob = tool === "grep" && typeof input.glob === "string" && input.glob && !input.glob.startsWith("!") ? [`${path.replace(/\/+$/, "")}/${input.glob}`] : [];
    return { command: tool === "grep" ? `grep ${JSON.stringify(args)}` : `read ${path}`, reads: [path, ...glob] };
  }
  if (TEST_COMMAND_TOOLS.has(tool) && typeof input.testCommand === "string" && input.testCommand.trim()) {
    const text = input.testCommand.trim();
    return { command: `${tool} testCommand: ${text}`, shell: { texts: [text], dirs: [cwd] } };
  }
  if (CHECK_TOOLS.has(tool) && input.action === "verify" && Array.isArray(input.checks)) {
    const checks = input.checks.filter((check): check is string => typeof check === "string" && check.trim() !== "").map((check) => check.trim());
    const repo = typeof input.repo === "string" && input.repo.trim() ? input.repo.trim() : undefined;
    // The checks run in a fresh checkout, which does not exist yet, and pi-swarm may pick another
    // repository than the caller's when none is named. So each is judged twice and flagged if either finds a risk: where
    // it most likely runs (the named repository, else the caller's directory), and in a directory that does not exist,
    // where no temp directory makes a deletion look routine. No directory would not do: the
    // rules then read the process's own, the caller's again.
    const dirs = [...new Set([repo ? resolve(cwd ?? NO_DIRECTORY, repo) : cwd ?? NO_DIRECTORY, NO_DIRECTORY])];
    // Every check, risky or not, and the repository are in the key, serialized so that no other list reads the same: an approval covers this exact list, run in this order, there.
    return { command: `${tool} verify${repo ? ` in ${JSON.stringify(repo)}` : ""} checks: ${JSON.stringify(checks)}`, shell: { texts: checks, dirs } };
  }
  if (tool === "generate_image" && Array.isArray(input.images)) {
    const images = input.images.filter((image): image is string => typeof image === "string");
    return { command: `generate_image ${images.join(" ")}`, reads: images };
  }
  return undefined;
}
