import type { Decider, Verdict } from "./decision.ts";
import type { Judge, JudgeInput, Judgement } from "./judge.ts";

/** What a worker's call remembers across a wake or restart: a verdict is read back before its model is asked again, and written once it exists. */
type Slot<T> = { read(): Promise<T | undefined>; write(value: T): Promise<T> };
export type Memory = { decision: Slot<Verdict>; judgement: Slot<Judgement> };
/** What each model said: the classifier, when it was asked, and the judge, unless the classifier cleared the call. */
export type Cascaded = { decision?: Verdict; judgement?: Judgement };

/**
 * The order both gates judge a flagged call in. The classifier, when one is set, may clear it, except where `judgeOnly`; the
 * judge decides the rest. A model that throws gives no verdict, and what neither settles is left to a person.
 */
export async function cascade({ decider, judge }: { decider?: Decider; judge?: Judge }, input: JudgeInput & { judgeOnly?: boolean }, memory?: Memory): Promise<Cascaded> {
  const recall = async <T>(slot: Slot<T> | undefined, run: (() => Promise<T | undefined>) | undefined): Promise<T | undefined> => {
    const known = await slot?.read();
    if (known || !run) return known;
    const fresh = await run().catch(() => undefined);
    return fresh && slot ? slot.write(fresh) : fresh;
  };
  const decision = await recall(memory?.decision, decider && !input.judgeOnly ? () => decider(input) : undefined);
  if (decision?.allow) return { decision };
  const judgement = await recall(memory?.judgement, judge && (() => judge(input)));
  return { ...(decision ? { decision } : {}), ...(judgement ? { judgement } : {}) };
}
