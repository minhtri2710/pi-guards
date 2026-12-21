import type { AgentJudge, AgentVerdict } from "./agent.ts";
import type { Judge, Verdict } from "./judge.ts";
import type { Target } from "./risk-paths.ts";

/** What a worker's call remembers across a wake or restart: a verdict is read back before its judge is asked again, and written once it exists. */
type Slot<T> = { read(): Promise<T | undefined>; write(value: T): Promise<T> };
export type Memory = { jev: Slot<Verdict>; model: Slot<AgentVerdict> };
export type Judges = { judge?: Judge; agent?: AgentJudge; reviewer?: AgentJudge };
export type CascadeInput = { command: string; reason: string; targets?: readonly Target[]; cwd?: string; signal?: AbortSignal; intent: () => readonly string[] | Promise<readonly string[]> };
/** Who judged first, and what each said. `verdict.allow` ends the cascade; `second` is the review model's when Jev said ask, the guard model's when Jev gave no verdict. */
export type Cascaded = { verdict?: Verdict; second?: AgentVerdict };
/** Who a verdict is credited to in the calibration log and in notices. */
export const speakerOf = (verdict: Verdict | undefined) => verdict ? "review model" : "guard model";

/**
 * The order both gates judge a flagged call in: Jev; then a model that reads what the user asked for (the review model
 * if Jev said ask, the guard model if Jev gave no verdict). Neither model blocks: what they do not allow is left to a
 * person. A judge that throws or is cut off gives no verdict, and a cut-off verdict is not remembered.
 */
export async function cascade({ judge, agent, reviewer }: Judges, { command, reason, targets, cwd, signal, intent }: CascadeInput, memory?: Memory): Promise<Cascaded> {
  const where = { ...(targets?.length ? { targets } : {}), ...(cwd ? { cwd } : {}), ...(signal ? { signal } : {}) };
  const recall = async <T>(slot: Slot<T> | undefined, run: (() => Promise<T | undefined>) | undefined): Promise<T | undefined> => {
    const known = await slot?.read();
    if (known || !run) return known;
    const fresh = await run();
    return fresh && slot ? slot.write(fresh) : fresh;
  };
  const verdict = await recall(memory?.jev, judge && (() => judge({ command, reason, ...where }).catch(() => undefined)));
  if (verdict?.allow) return { verdict };
  const model = verdict ? reviewer : agent;
  const second = await recall(memory?.model, model && (() => model({ command, reason, intent, ...where }).catch(() => undefined)));
  return { ...(verdict ? { verdict } : {}), ...(second ? { second } : {}) };
}
