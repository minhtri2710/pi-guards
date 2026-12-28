/** The reasons a command or tool call is flagged, and the sets that rank and gate them. */
/** Reasons whose command or tool call names a file: the ones a "for this session" allowance never covers by program. */
export const OUTSIDE = "changing a file outside the workspace";
export const HOME_CONFIG = "changing a home config file";
export const EDIT_OUTSIDE = "editing a file outside the workspace";
export const EDIT_HIDDEN = "editing a hidden file outside the workspace";
export const IMAGE_OUTSIDE = "reading an image outside the workspace";
export const SYSTEM_FILE = "writing a system or startup file";
export const METADATA_REASON = "changing VCS metadata or agent config";
/** The user's own rules and Pi's trusted folders: with a model's yes an agent could give itself any permission. */
export const GRANTS = "changing your permission rules or trusted folders";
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
/** Not all of the call was read, so it may have any other reason. */
export const TOO_COMPLEX = "command too complex to check";
/** Some of the folders a command may run in were left out, so what it does there may have any other reason. */
export const MANY_FOLDERS = "running in too many folders to check";
export const MAY_DEPLOY = "may deploy or publish";
/** What bash runs behind such an assignment is not known here, a secret read included. */
export const UNREAD_INDEX = "command behind an array index that cannot be read";
/** Code from an option, a here-document or the input: the command itself does not show what runs. */
export const INLINE_CODE = "running inline code";
/** A read of a file that names keys, tokens or passwords: what it returns goes to the model's provider. */
export const SENSITIVE_READ = "reading a sensitive file";
export const FILE_TARGET_REASONS: ReadonlySet<string> = new Set([OUTSIDE, HOME_CONFIG, EDIT_OUTSIDE, EDIT_HIDDEN, IMAGE_OUTSIDE, SYSTEM_FILE, METADATA_REASON, GRANTS, SENSITIVE_READ]);
/** A tool of an MCP server: its effects are unknown to these rules, so a worker's call is flagged and only a person answers it. */
export const MCP_REASON = "calling an MCP server tool";
/** Reasons that change shared or remote state, the system, or run code nobody can read here. riskOf shows one of these before a milder reason when a command has several. */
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
  MANY_FOLDERS,
  UNREAD_INDEX,
  METADATA_REASON,
  SYSTEM_FILE,
  MAY_DEPLOY,
  MCP_REASON
]);
/** The gravest reasons: root, disk and system changes, downloads run as code, secret uploads. No allow rule clears them. */
export const ALWAYS_ASK: ReadonlySet<string> = new Set([PRIVILEGE, DISK_SYSTEM, SYSTEM_FILE, DOWNLOAD_INTO_SHELL, SECRET_UPLOAD]);

/** Reasons only a person answers, whatever other reason the call has: no model sees the call. */
export const PERSON_ONLY: ReadonlySet<string> = new Set([MCP_REASON, SENSITIVE_READ, TOO_COMPLEX, UNREAD_INDEX, MANY_FOLDERS, GRANTS]);
/** Reasons the decision model may not clear, whatever other reason the call has: the judge reads what the user asked for. The guard could not read what runs for the last three, so they may hide any of the others. */
export const JUDGE_ONLY: ReadonlySet<string> = new Set([PUSH, PUBLISH, MAY_DEPLOY, METADATA_REASON, ...ALWAYS_ASK, HIDDEN_IN_EXPANSION, TEXT_INTO_SHELL, VARIABLE_RUNS_CODE]);

/** True when any of `reasons` is person-only or names a file: a session key for the program would clear the command it hides, so only its exact text may be allowed. */
export const needsExactText = (reasons: readonly string[]) => reasons.some((reason) => ALWAYS_ASK.has(reason) || PERSON_ONLY.has(reason) || FILE_TARGET_REASONS.has(reason));

/** The reason that decides who answers when a call has several: an always-ask one, then a person-only one, then a hard one, then a file-target one (it keeps a session key from clearing the call), then the first. */
export function strongest(reasons: readonly string[]): string | undefined {
  return reasons.find((reason) => ALWAYS_ASK.has(reason)) ?? reasons.find((reason) => PERSON_ONLY.has(reason)) ?? reasons.find((reason) => HARD_REASONS.has(reason)) ?? reasons.find((reason) => FILE_TARGET_REASONS.has(reason)) ?? reasons[0];
}
