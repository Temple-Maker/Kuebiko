// "Read your own traces and do better next time."
// After each run the model reads the trace (from traceroot if configured, else the local step log)
// and writes a few short lessons. The next run of the same chore gets them in its system prompt.
import { generateText, Output } from "ai";
import { z } from "zod";
import { modelOptions } from "../llm";
import { fetchTrace } from "../tracing";
import { read, update, now, type Run } from "../store";

const MAX_LESSONS = 8;

export function lessonsFor(choreId: string): string[] {
  return read()
    .lessons.filter((l) => l.choreId === choreId)
    .slice(-MAX_LESSONS)
    .map((l) => l.text);
}

export async function learnFromRun(run: Run): Promise<string[]> {
  const trace = run.traceId ? await fetchTrace(run.traceId) : undefined;
  const evidence = JSON.stringify(
    trace ?? {
      steps: run.steps,
      status: run.status,
      summary: run.summary,
      error: run.error,
    },
  ).slice(0, 30_000);
  const { output: object } = await generateText({
    ...modelOptions(),
    output: Output.object({
      schema: z.object({ lessons: z.array(z.string()).max(3) }),
    }),
    prompt: `You are reviewing a browser agent's run of the chore "${run.choreId}" (outcome: ${run.status}).
Existing lessons: ${JSON.stringify(lessonsFor(run.choreId))}
Trace:
${evidence}

Write up to 3 NEW, short, concrete lessons that would make the next run faster or safer
(e.g. which element to use, a step to skip, a trap to avoid). Skip anything already covered. Return [] if nothing new.`,
  });
  update((db) => {
    for (const text of object.lessons)
      db.lessons.push({
        choreId: run.choreId,
        text,
        fromRunId: run.id,
        at: now(),
      });
  });
  return object.lessons;
}

/** Deterministic trace analysis for the constrained billing planner.
 * Learn only a permitted optimization, never a new destination or a payment decision.
 */
export function learnBilling(run: Run) {
  const repeated = run.steps.some(
    (step, i, steps) =>
      step.tool === "observe" &&
      steps[i + 1]?.tool === "fill" &&
      steps[i + 2]?.tool === "observe" &&
      steps[i + 2].output === step.output &&
      steps[i + 3]?.tool === "fill",
  );
  const lessons: string[] = [];
  if (repeated)
    lessons.push(
      "Group independent fills on the same form before observing again.",
    );
  if (run.steps.some((s) => s.blocked && String(s.output).includes("autopay")))
    lessons.push("Read the enrollment checkbox before review and keep it off.");
  if (run.steps.some((s) => s.blocked && String(s.output).includes("total")))
    lessons.push(
      "Check the individual invoice selection before opening review.",
    );
  const known = lessonsFor(run.choreId);
  const additions = lessons.filter((l) => !known.includes(l));
  if (additions.length)
    update((db) => {
      for (const text of additions)
        db.lessons.push({
          choreId: run.choreId,
          text,
          fromRunId: run.id,
          at: now(),
        });
    });
  return additions;
}
