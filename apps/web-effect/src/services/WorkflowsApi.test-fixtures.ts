import {
  WorkflowRequestError,
  type WorkflowRun,
  type WorkflowRunsAboutInput,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as UsageApiFixtures from "./UsageApi.test-fixtures.ts";
import { type WorkflowAnswer, WorkflowsRequestError, WorkflowsApi } from "./WorkflowsApi.ts";
import { defaultWorkflowsState, type WorkflowsState } from "../../testkit/fixtures/Workflows.ts";

export interface WorkflowsMemoryState extends WorkflowsState {
  readonly usage?: UsageApiFixtures.UsageMemoryOptions;
}

export const defaultWorkflowsMemoryState: WorkflowsMemoryState = defaultWorkflowsState;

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
