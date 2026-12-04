import {
  type WorkflowDefinitionFiles,
  type WorkflowQuestion,
  WorkflowRequestError,
  type WorkflowRun,
  type WorkflowRunDetail,
  type WorkflowRunsAboutInput,
  type WorkflowRunsSnapshot,
  type WorkflowStep,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as UsageApiFixtures from "./UsageApi.test-fixtures.ts";
import { type WorkflowAnswer, WorkflowsRequestError, WorkflowsApi } from "./WorkflowsApi.ts";

const memoryRun = (run: Partial<WorkflowRun> & Pick<WorkflowRun, "runId" | "title">) =>
  ({
    workflow: "nightly-review",
    version: 1,
    status: "completed",
    detail: null,
    result: null,
    pauses: 0,
    retired: false,
    resumesAt: null,
    parentRunId: null,
    parentStep: null,
    startedAt: "2026-11-26T00:00:00.000Z",
    updatedAt: "2026-11-26T00:04:00.000Z",
    endedAt: "2026-11-26T00:04:00.000Z",
    ...run,
  }) satisfies WorkflowRun;

const memoryStep = (step: Partial<WorkflowStep> & Pick<WorkflowStep, "name" | "kind">) =>
  ({
    status: "completed",
    attempts: 1,
    detail: null,
    threadId: null,
    environmentId: null,
    result: null,
    said: null,
    startedAt: "2026-11-26T00:00:00.000Z",
    endedAt: "2026-11-26T00:01:00.000Z",
    ...step,
  }) satisfies WorkflowStep;

export interface WorkflowsMemoryState {
  readonly snapshot: WorkflowRunsSnapshot;
  readonly details: Readonly<Record<string, WorkflowRunDetail>>;
  readonly definitions: WorkflowDefinitionFiles;
  readonly usage?: UsageApiFixtures.UsageMemoryOptions;
}

const triageRun = memoryRun({
  runId: "wf-1",
  title: "Nightly PR triage",
  detail: "Reviewed 4 open PRs",
});
const releaseRun = memoryRun({
  runId: "wf-2",
  workflow: "release-gate",
  title: "Release 2.0.1",
  status: "waiting",
  detail: "ask ship",
  startedAt: "2026-11-26T01:00:00.000Z",
  updatedAt: "2026-11-26T01:02:00.000Z",
  endedAt: null,
});
const releaseQuestion: WorkflowQuestion = {
  runId: "wf-2",
  name: "ship",
  request: {
    title: "Ship release 2.0.1?",
    choices: ["Ship", "Hold"],
    choiceDetails: [{ value: "Hold", requireReason: true }],
  },
  askedAt: "2026-11-26T01:02:00.000Z",
  thread: null,
};

export const defaultWorkflowsMemoryState: WorkflowsMemoryState = {
  snapshot: {
    workflows: [
      { name: "nightly-review", version: 1, triggers: ["daily at 00:00"] },
      { name: "release-gate", version: 1, triggers: [] },
    ],
    runs: [releaseRun, triageRun],
    questions: [releaseQuestion],
    definition: { revision: 1, problem: null },
  },
  details: {
    "wf-1": {
      run: triageRun,
      steps: [
        memoryStep({ name: "fetch-prs", kind: "step", result: "Found 4 open PRs" }),
        memoryStep({
          name: "review-agent",
          kind: "agent",
          said: "Posted review summaries on all 4 PRs.",
          threadId: "thread-1",
          startedAt: "2026-11-26T00:01:00.000Z",
          endedAt: "2026-11-26T00:04:00.000Z",
        }),
      ],
      references: [
        {
          kind: "pullRequest",
          key: "github:pingdotgg/t3code#142",
          address: { provider: "github", repository: "pingdotgg/t3code", number: 142 },
          title: "feat(web-effect): port T3 Code web app to @effect/ui",
          url: "https://github.com/pingdotgg/t3code/pull/142",
          state: "open",
          steps: ["review-agent"],
          origin: "step",
        },
      ],
    },
    "wf-2": {
      run: releaseRun,
      steps: [
        memoryStep({
          name: "build",
          kind: "step",
          startedAt: "2026-11-26T01:00:00.000Z",
          endedAt: "2026-11-26T01:02:00.000Z",
        }),
        memoryStep({
          name: "ship",
          kind: "ask",
          status: "running",
          startedAt: "2026-11-26T01:02:00.000Z",
          endedAt: null,
        }),
      ],
      references: [],
    },
  },
  definitions: {
    directory: "/repo/.t3/workflows",
    single: false,
    files: [
      {
        name: "nightly-review.ts",
        source: 'export default workflow("nightly-review", async () => {});\n',
        workflows: ["nightly-review@1"],
        problems: [],
      },
    ],
    problems: [],
    revision: 1,
    problem: null,
  },
};

export const makeMemory = (initial: WorkflowsMemoryState = defaultWorkflowsMemoryState) =>
  Layer.effect(
    WorkflowsApi,
    Effect.gen(function* () {
      const snapshotRef = yield* SubscriptionRef.make(initial.snapshot);
      const detailsRef = yield* Ref.make(initial.details);
      const definitionsRef = yield* Ref.make(initial.definitions);

      const updateRun = Effect.fn("WorkflowsApiMemory.updateRun")(function* (
        runId: string,
        patch: Partial<WorkflowRun>,
      ) {
        yield* SubscriptionRef.update(snapshotRef, (snapshot) => ({
          ...snapshot,
          runs: snapshot.runs.map((run) => (run.runId === runId ? { ...run, ...patch } : run)),
        }));
        yield* Ref.update(detailsRef, (details) => {
          const detail = details[runId];
          return detail === undefined
            ? details
            : { ...details, [runId]: { ...detail, run: { ...detail.run, ...patch } } };
        });
      });

      const getRun = (runId: string) =>
        Ref.get(detailsRef).pipe(
          Effect.flatMap((details) => {
            const detail = details[runId];
            return detail === undefined
              ? Effect.fail(
                  new WorkflowsRequestError({
                    operation: "getRun",
                    runId,
                    // As the server answers a run it does not have.
                    cause: new WorkflowRequestError({
                      message: `Workflow run ${runId} was not found.`,
                    }),
                  }),
                )
              : Effect.succeed(detail);
          }),
        );

      return {
        enabled: Stream.make(true),
        runs: SubscriptionRef.changes(snapshotRef),
        getRun,
        // The runs whose subject is the item, or that list it among what they touched.
        about: Effect.fn("WorkflowsApiMemory.about")(function* (input: WorkflowRunsAboutInput) {
          const snapshot = yield* SubscriptionRef.get(snapshotRef);
          const details = yield* Ref.get(detailsRef);
          const runs = snapshot.runs.filter(
            (run) =>
              run.subject?.url === input.subject ||
              (details[run.runId]?.references ?? []).some(
                (reference) => reference.url === input.subject,
              ),
          );
          const ids = new Set(runs.map((run) => run.runId));
          return {
            runs,
            questions: snapshot.questions.filter((question) => ids.has(question.runId)),
          };
        }),
        answer: Effect.fn("WorkflowsApiMemory.answer")(function* (input: WorkflowAnswer) {
          const answeredAt = "2026-11-26T01:05:00.000Z";
          yield* Ref.update(detailsRef, (details) => {
            const detail = details[input.runId];
            if (detail === undefined) return details;
            return {
              ...details,
              [input.runId]: {
                ...detail,
                steps: detail.steps.map((step) =>
                  step.name === input.name
                    ? {
                        ...step,
                        status: "completed" as const,
                        endedAt: answeredAt,
                        result: {
                          choice: input.choice,
                          reason: input.reason ?? null,
                          answeredBy: null,
                          answeredAt,
                        },
                      }
                    : step,
                ),
              },
            };
          });
          yield* SubscriptionRef.update(snapshotRef, (snapshot) => ({
            ...snapshot,
            questions: snapshot.questions.filter(
              (question) => !(question.runId === input.runId && question.name === input.name),
            ),
          }));
          yield* updateRun(input.runId, {
            status: "completed",
            detail: null,
            updatedAt: answeredAt,
            endedAt: answeredAt,
          });
        }),
        resume: Effect.fn("WorkflowsApiMemory.resume")(function* (runId: string) {
          yield* updateRun(runId, { status: "running", detail: null });
        }),
        cancel: Effect.fn("WorkflowsApiMemory.cancel")(function* (runId: string) {
          yield* updateRun(runId, {
            status: "cancelled",
            detail: "Cancelled",
            endedAt: "2026-11-26T01:06:00.000Z",
          });
        }),
        getDefinitions: Ref.get(definitionsRef),
        saveDefinition: Effect.fn("WorkflowsApiMemory.saveDefinition")(function* (input: {
          readonly name: string;
          readonly source: string;
        }) {
          const { name, source } = input;
          yield* Ref.update(definitionsRef, (files) => ({
            ...files,
            files: files.files.some((file) => file.name === name)
              ? files.files.map((file) => (file.name === name ? { ...file, source } : file))
              : [...files.files, { name, source, workflows: [], problems: [] }],
          }));
          return { changed: true, problems: [] };
        }),
        deleteDefinition: Effect.fn("WorkflowsApiMemory.deleteDefinition")(function* (
          name: string,
        ) {
          yield* Ref.update(definitionsRef, (files) => ({
            ...files,
            files: files.files.filter((file) => file.name !== name),
          }));
          return { changed: true, problems: [] };
        }),
        usage: yield* UsageApiFixtures.makeMemory(initial.usage),
      };
    }),
  );

export const layerMemory = makeMemory();
