import {
  applyWorkflowRunsUpdate,
  type WorkflowDefinitionChangeResult,
  type WorkflowDefinitionFiles,
  type WorkflowRunDetail,
  type WorkflowRunsAbout,
  type WorkflowRunsAboutInput,
  type WorkflowRunsSnapshot,
} from "@t3tools/contracts/workflow";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as UsageApi from "./UsageApi.ts";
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
      "about",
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
    /** The runs about an issue or pull request, or that touched it, for that item's own view. */
    readonly about: (
      input: WorkflowRunsAboutInput,
    ) => Effect.Effect<WorkflowRunsAbout, WorkflowsRequestError>;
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

/**
 * A call's failure, a server crash included: the server's Die reaches the client as a defect,
 * which a Query or Command never settles on.
 */
const requestError =
  (operation: WorkflowsRequestError["operation"], runId?: string) =>
  <A, E, R>(self: Effect.Effect<A, E, R>) => {
    const failed = (cause: unknown) =>
      new WorkflowsRequestError({ operation, ...(runId === undefined ? {} : { runId }), cause });
    return self.pipe(
      Effect.mapError(failed),
      Effect.catchDefect((defect) => Effect.fail(failed(defect))),
    );
  };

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
      requestError("getRun", runId),
    );
  });

  const about = Effect.fn("WorkflowsApi.about")(function* (input: WorkflowRunsAboutInput) {
    return yield* client.pipe(
      Effect.flatMap((c) => c[WS_METHODS.workflowsAbout](input)),
      requestError("about"),
    );
  });

  const answer = Effect.fn("WorkflowsApi.answer")(function* (input: WorkflowAnswer) {
    yield* client.pipe(
      Effect.flatMap((c) => c[WS_METHODS.workflowsAnswer](input)),
      requestError("answer", input.runId),
    );
  });

  const resume = Effect.fn("WorkflowsApi.resume")(function* (runId: string) {
    yield* client.pipe(
      Effect.flatMap((c) => c[WS_METHODS.workflowsResume]({ runId })),
      requestError("resume", runId),
    );
  });

  const cancel = Effect.fn("WorkflowsApi.cancel")(function* (runId: string) {
    yield* client.pipe(
      Effect.flatMap((c) => c[WS_METHODS.workflowsCancel]({ runId })),
      requestError("cancel", runId),
    );
  });

  const getDefinitions = client.pipe(
    Effect.flatMap((c) => c[WS_METHODS.workflowsGetDefinition]({})),
    requestError("getDefinitions"),
  );

  const saveDefinition = Effect.fn("WorkflowsApi.saveDefinition")(function* (input: {
    readonly name: string;
    readonly source: string;
  }) {
    return yield* client.pipe(
      Effect.flatMap((c) => c[WS_METHODS.workflowsSaveDefinition](input)),
      requestError("saveDefinition"),
    );
  });

  const deleteDefinition = Effect.fn("WorkflowsApi.deleteDefinition")(function* (name: string) {
    return yield* client.pipe(
      Effect.flatMap((c) => c[WS_METHODS.workflowsDeleteDefinition]({ name })),
      requestError("deleteDefinition"),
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
    about,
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
