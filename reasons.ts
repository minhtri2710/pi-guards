/** Why a call is stopped, and who may answer for each reason. A reason is what a person reads and what the models are told. */
export const DELETE = "deleting the project, files outside it, or what cannot be told";
export const OVERWRITE = "overwriting a file outside the project";
export const EDIT_OUTSIDE = "editing a file outside the project";
export const EDIT_HIDDEN = "editing a hidden file outside the project";
export const IMAGE_OUTSIDE = "reading an image outside the project";
export const HOME_CONFIG = "changing a home config file";
export const SYSTEM_FILE = "writing a system or startup file";
export const METADATA = "changing VCS metadata or agent config";
/** The user's own rules and Pi's trusted folders: with a model's yes an agent could give itself any permission. */
export const GRANTS = "changing your permission rules or trusted folders";
export const DISK = "disk or system command";
export const PRIVILEGE = "privilege escalation";
export const GIT_LOSS = "discarding git work or history";
export const PUSH = "rewriting or deleting on a git remote";
export const PUBLISH = "publishing or remote change";
export const DATA = "deleting data";
export const DOWNLOAD = "running a download";
/** The program or the script is computed, so nobody can say here what runs. */
export const HIDDEN = "running what the command does not show";
/** What it returns goes to the model's provider. */
export const SECRET_READ = "reading a sensitive file";
export const SECRET_SEND = "sending secrets to another machine";
/** Text without a clear end, or scripts too deep in others or run too often to follow, that name a program of the danger list. */
export const UNREAD = "command that cannot be read to its end";

/** The gravest reasons. No allow rule clears them. */
export const ALWAYS_ASK: ReadonlySet<string> = new Set([PRIVILEGE, DISK, SYSTEM_FILE, DOWNLOAD, SECRET_SEND]);
/** Reasons only a person answers: no model sees the call. */
export const PERSON_ONLY: ReadonlySet<string> = new Set([GRANTS, SECRET_READ, UNREAD]);
/** Reasons no Bash allow rule clears: a file that grants permission or steers later runs, a secret, and what is not shown. */
export const NO_BASH_RULE: ReadonlySet<string> = new Set([...ALWAYS_ASK, ...PERSON_ONLY, HIDDEN, HOME_CONFIG, METADATA]);
/** Reasons the decision model may not clear, whatever other reason the call has: the judge reads what the user asked for. */
export const JUDGE_ONLY: ReadonlySet<string> = new Set([...ALWAYS_ASK, PUSH, PUBLISH, METADATA, HIDDEN]);

/** The reason to show when a call has several: the one that leaves the fewest to answer it. */
export const strongest = (reasons: readonly string[]): string | undefined =>
  reasons.find((reason) => reason === GRANTS) ??
  [ALWAYS_ASK, PERSON_ONLY, JUDGE_ONLY]
    .map((set) => reasons.find((reason) => set.has(reason)))
    .find((reason) => reason !== undefined) ??
  reasons[0];
