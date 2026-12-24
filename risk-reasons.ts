/** The reasons a command or tool call is flagged, and the sets that rank and gate them. */
/** Reasons whose command or tool call names a file: the ones a "for this session" allowance never covers by program. */
export const OUTSIDE = "changing a file outside the workspace";
export const HOME_CONFIG = "changing a home config file";
export const EDIT_OUTSIDE = "editing a file outside the workspace";
export const EDIT_HIDDEN = "editing a hidden file outside the workspace";
export const IMAGE_OUTSIDE = "reading an image outside the workspace";
export const SYSTEM_FILE = "writing a system or startup file";
export const METADATA_REASON = "changing VCS metadata or agent config";
/** Hard reasons by name: a reason is written once here, emitted by name below and listed in HARD_REASONS and ALWAYS_ASK, so renaming one cannot drop it from a set. */
export const PUSH = "pushing to a remote";
export const PUBLISH = "publishing or remote change";
export const PRIVILEGE = "privilege escalation";
export const DISK_SYSTEM = "disk or system command";
export const DOWNLOAD_INTO_SHELL = "piping a download into a shell";
export const SECRET_UPLOAD = "sending secrets to another machine";
export const VARIABLE_RUNS_CODE = "setting a variable that runs code";
export const TEXT_INTO_SHELL = "piping text into a shell";
export const HIDDEN_IN_EXPANSION = "command hidden in an expansion";
export const TOO_COMPLEX = "command too complex to check";
export const MAY_DEPLOY = "may deploy or publish";
/** Code from an option, a here-document or the input: the command itself does not show what runs. */
export const INLINE_CODE = "running inline code";
/** A read of a file that names keys, tokens or passwords: what it returns goes to the model's provider. */
export const SENSITIVE_READ = "reading a sensitive file";
export const FILE_TARGET_REASONS: ReadonlySet<string> = new Set([OUTSIDE, HOME_CONFIG, EDIT_OUTSIDE, EDIT_HIDDEN, IMAGE_OUTSIDE, SYSTEM_FILE, METADATA_REASON, SENSITIVE_READ]);
/** A tool of an MCP server: its effects are unknown to these rules, so a worker's call is flagged and only a person answers it, whatever `judgeAlwaysAsk` says. */
export const MCP_REASON = "calling an MCP server tool";
/** Reasons that change shared or remote state, the system, or run code nobody can read here. They gate nothing by
 * themselves: riskOf shows one of these before a milder reason when a command has several. Only ALWAYS_ASK keeps a
 * model from clearing a command, unless `judgeAlwaysAsk` is set in pi-guards.json. */
export const HARD_REASONS: ReadonlySet<string> = new Set([
  PUSH,
  PUBLISH,
  PRIVILEGE,
  DISK_SYSTEM,
  DOWNLOAD_INTO_SHELL,
  SECRET_UPLOAD,
  VARIABLE_RUNS_CODE,
  HOME_CONFIG,
  TEXT_INTO_SHELL,
  HIDDEN_IN_EXPANSION,
  TOO_COMPLEX,
  METADATA_REASON,
  SYSTEM_FILE,
  MAY_DEPLOY,
  MCP_REASON
]);
/** Hard reasons no model may clear: a person always answers these (root, disk and system changes, downloads run as
 * code, secret uploads), unless `judgeAlwaysAsk` in pi-guards.json sends them through Jev and the models too. The
 * guard and review models judge every other flagged reason, opaque code included, and may only allow or ask. */
export const ALWAYS_ASK: ReadonlySet<string> = new Set([PRIVILEGE, DISK_SYSTEM, SYSTEM_FILE, DOWNLOAD_INTO_SHELL, SECRET_UPLOAD]);

/** Reasons only a person answers, whatever `judgeAlwaysAsk` says and whatever other reason the call has. */
export const PERSON_ONLY: ReadonlySet<string> = new Set([MCP_REASON, SENSITIVE_READ]);

/** True when any of `reasons` is person-only or names a file: a session key for the program would clear the command it hides, so only its exact text may be allowed. */
export const needsExactText = (reasons: readonly string[]) => reasons.some((reason) => ALWAYS_ASK.has(reason) || FILE_TARGET_REASONS.has(reason));

/** The reason that decides who answers when a call has several: an always-ask one, then a sensitive read, then a hard one, then a file-target one (it keeps a session key from clearing the call), then the first. */
export function strongest(reasons: readonly string[]): string | undefined {
  return reasons.find((reason) => ALWAYS_ASK.has(reason)) ?? reasons.find((reason) => PERSON_ONLY.has(reason)) ?? reasons.find((reason) => HARD_REASONS.has(reason)) ?? reasons.find((reason) => FILE_TARGET_REASONS.has(reason)) ?? reasons[0];
}
