/** The settings of pi-guards.json that /guards changes: who judges a flagged call, how sure Jev must be, and the log. */
import { join } from "node:path";
import { readJsonObject, updateJsonObject } from "@minhtri2710/pi-durable-shared/config-file";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { DEFAULT_THRESHOLD } from "./decision.ts";
import { CONFIG_FILE } from "./risk-paths.ts";

/** The chat model that judges a flagged call unless `judgeModel` names another. */
export const DEFAULT_JUDGE = "claude-code/claude-sonnet-5-6";
/**
 * `judgeModel`: the chat model that judges, or "off". `decisionModel`: the classifier that may clear a call before it; none
 * when absent. `decisionThreshold`: a number in (0, 1], how sure the classifier must be. `calibrationLog`: whether each
 * judged call is appended to pi-guards-calibration.jsonl.
 */
export type Settings = { judgeModel: string; decisionModel: string | undefined; decisionThreshold: number; calibrationLog: boolean };
export type SettingKey = keyof Settings;

const isModelName = (value: unknown) => typeof value === "string" && /^[^/\s]+\/\S+$/.test(value);
const SETTINGS: { [K in SettingKey]: { fallback: Settings[K]; expected: string; valid(value: unknown): boolean } } = {
  judgeModel: { fallback: DEFAULT_JUDGE, expected: '"provider/id" or "off"', valid: (value) => value === "off" || isModelName(value) },
  decisionModel: { fallback: undefined, expected: '"provider/id"', valid: isModelName },
  decisionThreshold: { fallback: DEFAULT_THRESHOLD, expected: "a number above 0 and at most 1", valid: (value) => typeof value === "number" && value > 0 && value <= 1 },
  calibrationLog: { fallback: false, expected: "true or false", valid: (value) => typeof value === "boolean" },
};
const KEYS = Object.keys(SETTINGS) as SettingKey[];
const settingsFile = () => join(getAgentDir(), CONFIG_FILE);

function settingIn<K extends SettingKey>(raw: Record<string, unknown> | undefined, key: K, file: string): Settings[K] {
  const value = raw?.[key], { fallback, expected, valid } = SETTINGS[key];
  if (value === null || value === undefined) return fallback;
  if (!valid(value)) throw new Error(`${key} in ${file} must be ${expected}`);
  return value as Settings[K];
}
/** One setting: its default when absent or null; a value of the wrong kind throws, naming the file. */
export const readSetting = <K extends SettingKey>(key: K, file = settingsFile()): Settings[K] => settingIn(readJsonObject(file), key, file);

/**
 * Sets `key`, or back to its default for undefined, and keeps the other keys. An unreadable file or any invalid setting in
 * it throws, and the file is never overwritten. A symlinked file keeps its link.
 */
export function writeSetting<K extends SettingKey>(key: K, value: Settings[K] | undefined, file = settingsFile()) {
  updateJsonObject(file, (raw) => {
    for (const other of KEYS) settingIn(raw, other, file);
    if (value !== undefined && !SETTINGS[key].valid(value)) throw new Error(`${key} must be ${SETTINGS[key].expected}`);
    raw[key] = value ?? null;
  });
}
