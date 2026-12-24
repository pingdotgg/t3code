import {
  type WorkflowRun,
  WorkflowRequestError,
  type WorkflowRunsSnapshot,
} from "@t3tools/contracts/workflow";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { answer, subscription, WsDefect } from "@t3tools/client-runtime/testkit/Wire";

import type { WorkflowsState } from "../fixtures/Workflows.ts";
import type { ServerContext } from "./Context.ts";

/** The server's workflow runs and definition files (`fixtures/Workflows.ts`). */
export interface WorkflowsOptions {
  /** No runs and an empty definitions folder unless set. */
  readonly state?: WorkflowsState;
  /** Runs whose read crashes the server's handler with this message. */
  readonly unreadable?: Readonly<Record<string, string>>;
  /** Run reads wait for `releaseRuns`, as a slow server's do. */
  readonly holdRuns?: boolean;
}

// What the server stamps an answer or cancel with, after every fixture run.
const NOW = "2026-11-26T01:05:00.000Z";

const EMPTY: WorkflowsState = {
  snapshot: { workflows: [], runs: [], questions: [] },
  details: {},
  definitions: {
    directory: "/repo/.t3/workflows",
    single: false,
    files: [],
    problems: [],
    revision: 1,
    problem: null,
  },
};

const notFound = (runId: string) =>
  new WorkflowRequestError({ message: `Workflow run ${runId} was not found.` });

const held = (hold: boolean | undefined) => {
  const gate = Deferred.makeUnsafe<void>();
  if (hold !== true) Deferred.doneUnsafe(gate, Exit.void);
  return gate;
};

/**
 * The server's workflow runs: listed whole on every change, read one at a time, answered,
 * resumed and cancelled, and the files that define them saved and deleted.
 */
export const install = (ctx: ServerContext, options: WorkflowsOptions = {}) => {
  const initial = options.state ?? EMPTY;
  let snapshot: WorkflowRunsSnapshot = initial.snapshot;
  const details = new Map(Object.entries(initial.details));
  let definitions = initial.definitions;
  const runsHeld = held(options.holdRuns);
  let answersHeld = held(false);

  const countsOf = () => ({
    needsYou: snapshot.questions.length,
    active: snapshot.runs.filter((run) => run.endedAt === null).length,
    total: snapshot.runs.length,
  });
  // Whole lists on every change, as a server without `changes` sends them.
  const runs = subscription(ctx.host, WS_METHODS.workflowsSubscribe, () => [snapshot]);
  const counts = subscription(ctx.host, WS_METHODS.workflowsCounts, () => [countsOf()]);
  const updateRun = (runId: string, patch: Partial<WorkflowRun>) => {
    snapshot = {
      ...snapshot,
      runs: snapshot.runs.map((run) => (run.runId === runId ? { ...run, ...patch } : run)),
    };
    const detail = details.get(runId);
    if (detail !== undefined) details.set(runId, { ...detail, run: { ...detail.run, ...patch } });
    runs.push([snapshot]);
    counts.push([countsOf()]);
  };

  const reads = answer(ctx.host, WS_METHODS.workflowsGet, ({ runId }) =>
    Effect.andThen(Deferred.await(runsHeld), () => {
      const crash = options.unreadable?.[runId];
      if (crash !== undefined) return Effect.die(new WsDefect({ message: crash }));
      const detail = details.get(runId);
      return detail === undefined ? Effect.fail(notFound(runId)) : Effect.succeed(detail);
    }),
  );
  // The runs whose subject is the item, or that list it among what they touched.
  answer(ctx.host, WS_METHODS.workflowsAbout, (input) => {
    const about = snapshot.runs.filter(
      (run) =>
        run.subject?.url === input.subject ||
        (details.get(run.runId)?.references ?? []).some(
          (reference) => reference.url === input.subject,
        ),
    );
    const ids = new Set(about.map((run) => run.runId));
    return {
      runs: about,
      questions: snapshot.questions.filter((question) => ids.has(question.runId)),
    };
  });
  const answers = answer(ctx.host, WS_METHODS.workflowsAnswer, (input) => {
    const detail = details.get(input.runId);
    if (detail === undefined) return Effect.fail(notFound(input.runId));
    details.set(input.runId, {
      ...detail,
      steps: detail.steps.map((step) =>
        step.name === input.name
          ? {
              ...step,
              status: "completed" as const,
              endedAt: NOW,
              result: {
                choice: input.choice,
                reason: input.reason ?? null,
                answeredBy: null,
                answeredAt: NOW,
              },
            }
          : step,
      ),
    });
    snapshot = {
      ...snapshot,
      questions: snapshot.questions.filter(
        (question) => !(question.runId === input.runId && question.name === input.name),
      ),
    };
    // apps/server Workflows.answer signals the wait: the run wakes and goes on, not done.
    updateRun(input.runId, { status: "running", detail: null, updatedAt: NOW });
    return Deferred.await(answersHeld);
  });
  answer(ctx.host, WS_METHODS.workflowsResume, ({ runId }) =>
    updateRun(runId, { status: "running", detail: null }),
  );
  answer(ctx.host, WS_METHODS.workflowsCancel, ({ runId }) =>
    updateRun(runId, { status: "cancelled", detail: "Cancelled", endedAt: NOW }),
  );

  answer(ctx.host, WS_METHODS.workflowsGetDefinition, () => definitions);
  const saves = answer(ctx.host, WS_METHODS.workflowsSaveDefinition, ({ name, source }) => {
    definitions = {
      ...definitions,
      files: definitions.files.some((file) => file.name === name)
        ? definitions.files.map((file) => (file.name === name ? { ...file, source } : file))
        : [...definitions.files, { name, source, workflows: [], problems: [] }],
    };
    return { changed: true, problems: [] };
  });
  answer(ctx.host, WS_METHODS.workflowsDeleteDefinition, ({ name }) => {
    definitions = { ...definitions, files: definitions.files.filter((file) => file.name !== name) };
    return { changed: true, problems: [] };
  });

  return {
    reads,
    answers,
    saves,
    details,
    releaseRuns: Deferred.succeed(runsHeld, undefined),
    /**
     * Later answers are taken at once but replied to only when the returned effect runs, as on a
     * slow link.
     */
    holdAnswers: () => {
      const gate = held(true);
      answersHeld = gate;
      return Deferred.succeed(gate, undefined);
    },
  };
};

export type FakeWorkflows = ReturnType<typeof install>;
