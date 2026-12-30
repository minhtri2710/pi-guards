import { appendFileSync, closeSync, constants as fsConstants, fchmodSync, lstatSync, openSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { Verdict } from "./decision.ts";
import type { Judgement } from "./judge.ts";

export const CALIBRATION_FILE = "pi-guards-calibration.jsonl";
const SUMMARY_CHARS = 200;

/** What one judged or prompted command left behind, for tuning `decisionThreshold`: who judged, what they said, and what happened. */
export type CalibrationInput = {
  /** The main agent's own call, or a host's worker. */
  source: "main" | "worker";
  tool: string;
  reason: string;
  command: string;
  /** The decision model's answer; absent when it was not asked or gave none. */
  decision?: Verdict | undefined;
  judgement?: Judgement | undefined;
  outcome: "allow" | "deny";
  /** Who settled it. */
  by: "decision model" | "judge" | "person" | "no ui";
};

// Credentials a command line may carry: a named secret and its value, an Authorization or token header, and well-known token shapes.
const NAMED_SECRET = /(?<![\w.-])(?=[\w.-]*(?:token|secret|passw(?:or)?d|passwd|mysql_pwd|api[_-]?key|access[_-]?key|auth(?:orization)?|bearer|credential))([\w.-]+)(\s*[=:]\s*|\s+)(?:"[^"]*"|'[^']*'|\S+)/gi;
const TOKEN_SHAPES = /\b(?:sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{12,}|github_pat_\w{12,}|xox[abprs]-[\w-]{8,}|AKIA[0-9A-Z]{12,})\b/g;
// Each also takes what fails to match, unchanged: looking again from every word in it would take the square of its length.
const JWT = /\b(?:(eyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{4,})\b|eyJ[\w-]+)/g;
const SCHEME_CREDENTIAL = /\b(bearer|basic)\s+[\w.~+/=-]+/gi;
const URL_AUTH = /(\b\w+:\/\/)[^\s/:@]+:[^\s/@]+@/g;
// curl's -u, --user and --proxy-user carry user:password, and the mysql family reads a password glued to -p.
const USER_PASSWORD = /(\s(?:-[a-zA-Z]{0,20}[uU]|--(?:proxy-)?user)(?:=|\s*)[^\s:]+:)(?!\/\/)(?:"[^"]*"|'[^']*'|\S+)/g;
const GLUED_DB_PASSWORD = /(\b(?:mysql\w*|mariadb\w*|mycli)\b[^|;&]*?\s-p)(?!\s|$)\S+|\b(?:mysql\w*|mariadb\w*|mycli)\b[^|;&]*/g;

const redacted = (text: string) => text
  .replace(URL_AUTH, "$1***@")
  .replace(USER_PASSWORD, "$1***")
  .replace(GLUED_DB_PASSWORD, (all, before?: string) => before === undefined ? all : `${before}***`)
  .replace(SCHEME_CREDENTIAL, "$1 ***")
  .replace(TOKEN_SHAPES, "***")
  .replace(JWT, (all, token?: string) => token === undefined ? all : "***")
  .replace(NAMED_SECRET, (_all, name: string, glue: string) => `${name}${glue.trim() ? glue : " "}***`);
/** Whether `command` may carry a credential, which no file is to hold. */
export const carriesCredential = (command: string) => redacted(command) !== command;

/** One line of a command, control characters and credentials out, cut to a summary: the log never holds the whole command. */
export function summarize(command: string): string {
  const flat = redacted(command.replace(/[\p{Cf}\u0000-\u001f\u007f-\u009f]+/gu, " ").replace(/\s+/g, " ").trim());
  return flat.length > SUMMARY_CHARS ? `${flat.slice(0, SUMMARY_CHARS - 1)}…` : flat;
}

/** The JSON line for \`input\`, stamped with \`now\`. */
export function calibrationLine(input: CalibrationInput, now = new Date()): string {
  const { decision, judgement } = input;
  return JSON.stringify({
    timestamp: now.toISOString(),
    source: input.source,
    tool: input.tool,
    reason: input.reason,
    command: summarize(input.command),
    decision: decision ?? null,
    judge: judgement ? { ...judgement, why: summarize(judgement.why) } : null,
    outcome: input.outcome,
    by: input.by,
  });
}

/**
 * Appends one JSON line to \`<agent dir>/pi-guards-calibration.jsonl\` (mode 0600) when \`enabled()\` says so. Never throws: a log
 * that cannot be written must not change what a command is allowed to do. \`once\` keys an answer that a durable gate may
 * report again after a restart, so the line is written once per process.
 */
export function createCalibrationLog(enabled: () => boolean, file: () => string = () => join(getAgentDir(), CALIBRATION_FILE)) {
  const seen = new Set<string>();
  return (input: CalibrationInput, once?: string) => {
    try {
      if (!enabled()) return;
      if (once !== undefined) {
        if (seen.has(once)) return;
        if (seen.size >= 1000) {
          const oldest = seen.values().next().value;
          if (oldest !== undefined) seen.delete(oldest);
        }
        seen.add(once);
      }
      const path = file();
      try {
        if (!lstatSync(path).isFile()) return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") return;
      }
      const fd = openSync(path, fsConstants.O_WRONLY | fsConstants.O_APPEND | fsConstants.O_CREAT | (fsConstants.O_NOFOLLOW ?? 0), 0o600);
      try {
        fchmodSync(fd, 0o600);
        appendFileSync(fd, `${calibrationLine(input)}\n`);
      } finally {
        closeSync(fd);
      }
    } catch {}
  };
}
