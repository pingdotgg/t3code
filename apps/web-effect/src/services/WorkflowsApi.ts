import {
  applyWorkflowRunsUpdate,
  WS_METHODS,
  type WorkflowDefinitionChangeResult,
  type WorkflowDefinitionFiles,
  type WorkflowQuestion,
  type WorkflowRun,
  type WorkflowRunDetail,
  type WorkflowRunsSnapshot,
  type WorkflowStep,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as UsageApi from "../components/usage/usageApi.ts";
import { failureReason } from "../lib/failureReason.ts";
import * as ServerConfig from "./ServerConfig.ts";
import * as T3Rpc from "./T3Rpc.ts";

export interface WorkflowAnswer {
  readonly runId: string;
  readonly name: string;
  readonly choice: string;
  readonly reason?: string;
}

export class WorkflowsRequestError extends Schema.TaggedError<WorkflowsRequestError>()(
  "WorkflowsRequestError",
  {
    operation: Schema.Literals([
      "readSettings",
      "subscribeRuns",
      "getRun",
      "answer",
      "resume",
      "cancel",
      "getDefinitions",
      "saveDefinition",
      "deleteDefinition",
    ]),
    runId: Schema.optional(Schema.String),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return this.runId === undefined
      ? `Workflow request '${this.operation}' failed.`
      : `Workflow request '${this.operation}' failed for run ${this.runId}.`;
  }
}

/** What the workflows pages show for a failure: the server's own reason. */
export const workflowsErrorText = (error: WorkflowsRequestError): string =>
  failureReason(error.cause);

export class WorkflowsApi extends Context.Service<
  WorkflowsApi,
  {
    /** Whether this server has workflows turned on in Labs. */
    /** The server's workflows setting, live. */
    readonly enabled: Stream.Stream<boolean, WorkflowsRequestError>;
    /** The runs list, kept whole from the server's change frames. */
    readonly runs: Stream.Stream<WorkflowRunsSnapshot, WorkflowsRequestError>;
    readonly getRun: (runId: string) => Effect.Effect<WorkflowRunDetail, WorkflowsRequestError>;
    readonly answer: (input: WorkflowAnswer) => Effect.Effect<void, WorkflowsRequestError>;
    readonly resume: (runId: string) => Effect.Effect<void, WorkflowsRequestError>;
    readonly cancel: (runId: string) => Effect.Effect<void, WorkflowsRequestError>;
    readonly getDefinitions: Effect.Effect<WorkflowDefinitionFiles, WorkflowsRequestError>;
    readonly saveDefinition: (input: {
      readonly name: string;
      readonly source: string;
    }) => Effect.Effect<WorkflowDefinitionChangeResult, WorkflowsRequestError>;
    readonly deleteDefinition: (
      name: string,
    ) => Effect.Effect<WorkflowDefinitionChangeResult, WorkflowsRequestError>;
    /** Usage lives with this area's service until it gets its own. */
    readonly usage: UsageApi.UsageApi;
  }
>()("@t3tools/web-effect/services/WorkflowsApi") {}

const make = Effect.gen(function* () {
  const rpc = yield* T3Rpc.T3Rpc;
  const client = rpc.client;
  const serverConfig = yield* ServerConfig.ServerConfig;

  const runs: Stream.Stream<WorkflowRunsSnapshot, WorkflowsRequestError> = Stream.unwrap(
    Effect.map(client, (c) =>
      c[WS_METHODS.workflowsSubscribe]({ changes: true }).pipe(
        Stream.mapAccum(
          () => undefined as WorkflowRunsSnapshot | undefined,
          (held, update) => {
            const next = applyWorkflowRunsUpdate(held, update);
            return [next, [next]] as const;
          },
        ),
      ),
    ),
  ).pipe(
    Stream.mapError((cause) => new WorkflowsRequestError({ operation: "subscribeRuns", cause })),
  );

  const getRun = Effect.fn("WorkflowsApi.getRun")(function* (runId: string) {
    return yield* client.pipe(
      Effect.flatMap((c) => c[WS_METHODS.workflowsGet]({ runId })),
      Effect.mapError((cause) => new WorkflowsRequestError({ operation: "getRun", runId, cause })),
    );
  });

  const answer = Effect.fn("WorkflowsApi.answer")(function* (input: WorkflowAnswer) {
    yield* client.pipe(
      Effect.flatMap((c) => c[WS_METHODS.workflowsAnswer](input)),
      Effect.mapError(
        (cause) => new WorkflowsRequestError({ operation: "answer", runId: input.runId, cause }),
      ),
    );
  });

  const resume = Effect.fn("WorkflowsApi.resume")(function* (runId: string) {
    yield* client.pipe(
      Effect.flatMap((c) => c[WS_METHODS.workflowsResume]({ runId })),
      Effect.mapError((cause) => new WorkflowsRequestError({ operation: "resume", runId, cause })),
    );
  });

  const cancel = Effect.fn("WorkflowsApi.cancel")(function* (runId: string) {
    yield* client.pipe(
      Effect.flatMap((c) => c[WS_METHODS.workflowsCancel]({ runId })),
      Effect.mapError((cause) => new WorkflowsRequestError({ operation: "cancel", runId, cause })),
    );
  });

  const getDefinitions = client.pipe(
    Effect.flatMap((c) => c[WS_METHODS.workflowsGetDefinition]({})),
    Effect.mapError((cause) => new WorkflowsRequestError({ operation: "getDefinitions", cause })),
  );

  const saveDefinition = Effect.fn("WorkflowsApi.saveDefinition")(function* (input: {
    readonly name: string;
    readonly source: string;
  }) {
    return yield* client.pipe(
      Effect.flatMap((c) => c[WS_METHODS.workflowsSaveDefinition](input)),
      Effect.mapError((cause) => new WorkflowsRequestError({ operation: "saveDefinition", cause })),
    );
  });

  const deleteDefinition = Effect.fn("WorkflowsApi.deleteDefinition")(function* (name: string) {
    return yield* client.pipe(
      Effect.flatMap((c) => c[WS_METHODS.workflowsDeleteDefinition]({ name })),
      Effect.mapError(
        (cause) => new WorkflowsRequestError({ operation: "deleteDefinition", cause }),
      ),
    );
  });

  // The session's config subscription already holds the setting, as apps/web reads it.
  const enabled = serverConfig.config.pipe(
    Stream.map((config) => config.settings.workflowsEnabled === true),
    Stream.changes,
    Stream.mapError((cause) => new WorkflowsRequestError({ operation: "readSettings", cause })),
  );

  return {
    enabled,
    runs,
    getRun,
    answer,
    resume,
    cancel,
    getDefinitions,
    saveDefinition,
    deleteDefinition,
    usage: yield* UsageApi.make(),
  };
});

export const layer = Layer.effect(WorkflowsApi, make);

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
  readonly usage?: UsageApi.UsageMemoryOptions;
}

const triageRun = memoryRun({
  runId: "wf-1",
  // oxlint-disable-next-line t3code/no-untranslated-copy -- memory fixture data, standing in for workflow-authored text
  title: "Nightly PR triage",
  // oxlint-disable-next-line t3code/no-untranslated-copy -- memory fixture data, standing in for workflow-authored text
  detail: "Reviewed 4 open PRs",
});
const releaseRun = memoryRun({
  runId: "wf-2",
  workflow: "release-gate",
  // oxlint-disable-next-line t3code/no-untranslated-copy -- memory fixture data, standing in for workflow-authored text
  title: "Release 2.0.1",
  status: "waiting",
  // oxlint-disable-next-line t3code/no-untranslated-copy -- memory fixture data, standing in for workflow-authored text
  detail: "ask ship",
  startedAt: "2026-11-26T01:00:00.000Z",
  updatedAt: "2026-11-26T01:02:00.000Z",
  endedAt: null,
});
const releaseQuestion: WorkflowQuestion = {
  runId: "wf-2",
  name: "ship",
  request: {
    // oxlint-disable-next-line t3code/no-untranslated-copy -- memory fixture data, standing in for workflow-authored text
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
          // oxlint-disable-next-line t3code/no-untranslated-copy -- memory fixture data, standing in for workflow-authored text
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
                    cause: new Error(`No workflow run ${runId}`),
                  }),
                )
              : Effect.succeed(detail);
          }),
        );

      return {
        enabled: Stream.make(true),
        runs: SubscriptionRef.changes(snapshotRef),
        getRun,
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
            // oxlint-disable-next-line t3code/no-untranslated-copy -- the memory server's cancel reason, standing in for server-authored text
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
        usage: yield* UsageApi.makeMemory(initial.usage),
      };
    }),
  );

export const layerMemory = makeMemory();
