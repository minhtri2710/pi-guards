import { appendFileSync, closeSync, constants as fsConstants, fchmodSync, lstatSync, openSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { AgentVerdict } from "./agent.ts";
import type { Verdict } from "./judge.ts";

export const CALIBRATION_FILE = "pi-guards-calibration.jsonl";
const SUMMARY_CHARS = 200;

/** What one judged or prompted command left behind, for tuning `decisionThreshold`: who judged, what they said, and what happened. */
export type CalibrationInput = {
  /** The main agent's own call, or a host's worker. */
  source: "main" | "worker";
  tool: string;
  reason: string;
  command: string;
  /** Jev's answer; absent when it did not judge. */
  jev?: Verdict | undefined;
  /** The review model (after a Jev ask) or the guard model (without a Jev verdict). */
  second?: (AgentVerdict & { by: "reviewModel" | "agentModel"; model?: string | undefined }) | undefined;
  decisionModel?: string | undefined;
  outcome: "allow" | "deny";
  /** Who settled it. */
  by: "jev" | "review model" | "guard model" | "person" | "no ui";
};

// Credentials a command line may carry: a named secret and its value, an Authorization or token header, and well-known token shapes.
const NAMED_SECRET = /\b([\w.-]*(?:token|secret|passw(?:or)?d|passwd|mysql_pwd|api[_-]?key|access[_-]?key|auth(?:orization)?|bearer|credential)[\w.-]*)(\s*[=:]\s*|\s+)(?:"[^"]*"|'[^']*'|\S+)/gi;
const TOKEN_SHAPES = /\b(?:sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{12,}|github_pat_\w{12,}|xox[abprs]-[\w-]{8,}|AKIA[0-9A-Z]{12,}|eyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{4,})\b/g;
const SCHEME_CREDENTIAL = /\b(bearer|basic)\s+[\w.~+/=-]+/gi;
const URL_AUTH = /(\w+:\/\/)[^\s/:@]+:[^\s/@]+@/g;
// curl's -u, --user and --proxy-user carry user:password, and the mysql family reads a password glued to -p.
const USER_PASSWORD = /(\s(?:-[a-zA-Z]*[uU]|--(?:proxy-)?user)(?:=|\s*)[^\s:]+:)(?!\/\/)(?:"[^"]*"|'[^']*'|\S+)/g;
const GLUED_DB_PASSWORD = /(\b(?:mysql\w*|mariadb\w*|mycli)\b[^|;&]*?\s-p)(?!\s|$)\S+/g;

/** One line of a command, control characters and credentials out, cut to a summary: the log never holds the whole command. */
export function summarize(command: string): string {
  const flat = command.replace(/[\p{Cf}\u0000-\u001f\u007f-\u009f]+/gu, " ").replace(/\s+/g, " ").trim()
    .replace(URL_AUTH, "$1***@")
      .replace(USER_PASSWORD, "$1***")
      .replace(GLUED_DB_PASSWORD, "$1***")
      .replace(SCHEME_CREDENTIAL, "$1 ***")
      .replace(TOKEN_SHAPES, "***")
      .replace(NAMED_SECRET, (_all, name: string, glue: string) => `${name}${glue.trim() ? glue : " "}***`);
  return flat.length > SUMMARY_CHARS ? `${flat.slice(0, SUMMARY_CHARS - 1)}…` : flat;
}

/** The JSON line for \`input\`, stamped with \`now\`. */
export function calibrationLine(input: CalibrationInput, now = new Date()): string {
  const { jev, second } = input;
  return JSON.stringify({
    timestamp: now.toISOString(),
    source: input.source,
    tool: input.tool,
    reason: input.reason,
    command: summarize(input.command),
    decisionModel: input.decisionModel ?? jev?.model ?? null,
    jev: jev ? { choice: jev.choice, probability: jev.probability, probabilities: jev.probabilities, threshold: jev.threshold, allow: jev.allow } : null,
    secondOpinion: second ? { by: second.by, model: second.model ?? null, verdict: second.verdict, why: summarize(second.why), ...(second.failed ? { failed: true } : {}) } : null,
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
