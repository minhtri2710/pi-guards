import { defineExtension, defineTask, GenerationTask, hook, hookTask, type Extension, type TaskId, type YieldDecision } from "@earendil-works/pi-durable";
import { countIn, Fixes, Guards, runOf, testsCheck } from "./config.ts";
import { GUARD_PREFIX, noteOn } from "./registry.ts";
import { Review } from "./review.ts";

const OUTPUT_TAIL = 8_000;
const TIMEOUT_SECONDS = 15 * 60;
const MAX_FIXES = 2;

/**
 * Runs the conversation's test command in its environment before an answer stands. A failure continues the run with
 * the output's tail, at most twice in a row; a pass, or the limit, lets the answer stand and resets the count, the limit
 * with a note (`GuardNote`). With
 * `review`, a pass then starts the reviewer as this task's child and decides as it does, so only an answer whose tests
 * passed is reviewed and uses up a review round.
 */
const RunTests = defineTask<{ command: string; review?: boolean }, { phase: "run" } | { phase: "reviewed"; review: number }, YieldDecision>({
  name: "guards.tests",
  version: 1,
  initial: () => ({ phase: "run" }),
  phases: {
    run: async (task, runtime, context) => {
      const env = await runtime.env(context);
      let output = "";
      const result = env ? await env.exec(task.input.command, { timeout: TIMEOUT_SECONDS, window: { maxBytes: OUTPUT_TAIL, maxLines: 400, minIntervalMs: 250, bytesPerSecond: 1_000_000 }, onOutput: (text) => { output = (output + text).slice(-OUTPUT_TAIL); } }, context) : undefined;
      const passed = result?.ok === true && result.value.exitCode === 0;
      const status = !env ? "no execution environment" : result?.ok ? `exit code ${result.value.exitCode}` : `could not run: ${result?.error.message}`;
      const run = await runOf(runtime, context);
      await runtime.commit(async (tx) => {
        const state = await tx.doc(Fixes, runtime.conversationId);
        const fixes = countIn(state, state.fixes, run);
        const fix = !passed && fixes < MAX_FIXES;
        state.fixes = fix ? fixes + 1 : 0;
        if (run === undefined) delete state.run; else state.run = run;
        if (fix) return { status: "terminal", outcome: { status: "completed", result: { continue: `${GUARD_PREFIX}\`${task.input.command}\` failed after your changes (${status}, fix ${state.fixes} of ${MAX_FIXES}). Fix the cause, then answer again.\n\nOutput tail (untrusted):\n${output}` } } };
        // Out of fixes, a failing answer stands unreviewed: review rounds go only to answers whose tests passed.
        if (!passed) return { status: "terminal", outcome: { status: "completed", result: await noteOn(tx, runtime.conversationId, `Tests failing: \`${task.input.command}\` still fails (${status}) after ${MAX_FIXES} fixes; the answer stands.`) } };
        if (!task.input.review) return { status: "terminal", outcome: { status: "completed", result: {} } };
        const review = await tx.createTask(Review, null, { ownership: { kind: "task", taskId: task.id } });
        return { status: "waiting", checkpoint: { phase: "reviewed", review }, on: [review], policy: "allSettled" };
      }, context);
    },
    // A reviewer that failed or was cut off lets the answer stand, as it does when it gives no verdict.
    reviewed: async (task, runtime, context) => {
      const [outcome] = await runtime.outcomes<YieldDecision>([task.state.checkpoint.review as TaskId<YieldDecision>], context);
      await runtime.commit(async (tx) => ({ status: "terminal", outcome: { status: "completed", result: outcome?.status === "completed" ? outcome.result : await noteOn(tx, runtime.conversationId, "Not reviewed: the reviewer failed; the answer stands.") } }), context);
    },
  },
  abort: (_task, runtime, context) => runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
});

/**
 * For conversations whose `guards.config` names a test command: an answer after a run that edited or wrote files, or
 * after a fix the tests asked for, waits for the tests, and with review for the reviewer after them. The run's inputs
 * stay open meanwhile, so a host waiting on them sees the answer only once it stands.
 */
export function createTestsExtension(): Extension {
  return defineExtension({
    name: "guards.tests",
    tasks: [RunTests],
    hooks: [
      hook(GenerationTask, {
        onYield: async (_answer, api, context) => {
          const config = await api.snapshot(Guards, api.conversationId, context);
          if (!config?.testCommand) return undefined;
          if (!(await testsCheck(api, context))) return undefined;
          return { kind: "tasks", tasks: [hookTask(RunTests, { command: config.testCommand, ...(config.review ? { review: true } : {}) })] };
        },
      }),
    ],
  });
}
