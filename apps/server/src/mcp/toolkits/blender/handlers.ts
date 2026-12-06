import {
  OrchestratorMcpFailure,
  type BlenderJobOutput,
  type BlenderRequestError,
  type ServerSettingsError,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as Blender from "../../../blender/Blender.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { assertFullAccess, loadCaller } from "../../threadAccess.ts";
import { BlenderOutputLinks } from "./outputLinks.ts";
import { BlenderToolkit, type BlenderJobView } from "./tools.ts";

const JOB_WAIT = "30 seconds";

const failure = (error: BlenderRequestError | ServerSettingsError) =>
  new OrchestratorMcpFailure({
    code:
      error._tag === "BlenderRequestError" &&
      error.reason !== "disabled" &&
      error.reason !== "unavailable"
        ? "invalid_request"
        : "orchestration_error",
    message:
      error._tag === "BlenderRequestError" ? error.message : "Blender settings could not be read.",
  });

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

const callerThread = McpInvocationContext.McpInvocationContext.pipe(
  Effect.flatMap((scope) => McpInvocationContext.requireThreadScope(scope, "Blender")),
  Effect.map((scope) => scope.thread.threadId),
);

/** Agent Python runs with the user's file access, so only a full-access thread may run it. */
const requireFullAccess = loadCaller().pipe(
  Effect.flatMap((caller) =>
    assertFullAccess(caller, "Blender runs Python only for a full-access thread."),
  ),
);

const view = Effect.fn("BlenderMcp.view")(function* (detail: Blender.BlenderJobDetail) {
  const links = yield* BlenderOutputLinks;
  const { origin } = yield* McpInvocationContext.McpInvocationContext;
  const { job } = detail;
  const link = (output: BlenderJobOutput, revision?: number) =>
    links
      .mint({
        threadId: job.threadId,
        jobId: job.id,
        output,
        ...(revision === undefined ? {} : { revision }),
      })
      .pipe(Effect.map((url) => (url === null ? undefined : `${origin ?? ""}${url}`)));
  const preview =
    job.result?.preview === undefined
      ? undefined
      : yield* link("preview", job.result.preview.revision);
  const render = job.result?.render === undefined ? undefined : yield* link("render");
  const animation = job.result?.animation === undefined ? undefined : yield* link("animation");
  return {
    jobId: job.id,
    status: job.status,
    input: job.input,
    ...(job.progress === undefined ? {} : { progress: job.progress }),
    ...(job.failure === undefined
      ? {}
      : { failure: { reason: job.failure.reason, message: job.failure.message } }),
    ...(detail.saved === undefined ? {} : { saved: detail.saved }),
    ...(detail.log === undefined ? {} : { log: detail.log }),
    ...(preview === undefined && render === undefined && animation === undefined
      ? {}
      : {
          links: {
            ...(preview === undefined ? {} : { preview }),
            ...(render === undefined ? {} : { render }),
            ...(animation === undefined ? {} : { animation }),
          },
        }),
  } satisfies BlenderJobView;
});

export const layer = McpToolAccess.toLayer(BlenderToolkit, {
  blender_inspect: McpToolAccess.readsAsCaller(({ path }) =>
    Effect.gen(function* () {
      const blender = yield* Blender.Blender;
      const threadId = yield* callerThread;
      return yield* blender.inspect({ threadId, path }).pipe(Effect.mapError(failure));
    }),
  ),
  blender_edit: McpToolAccess.actsAsCaller(({ path, code, saveAs, outputs, timeoutSeconds }) =>
    Effect.gen(function* () {
      yield* requireFullAccess;
      const blender = yield* Blender.Blender;
      const threadId = yield* callerThread;
      const job = yield* blender
        .runScript({
          threadId,
          input: path,
          code: { inline: code },
          saveAs: saveAs ?? path,
          outputs: outputs ?? ["preview"],
          timeoutSeconds,
        })
        .pipe(Effect.mapError(failure));
      const detail = yield* blender
        .jobDetail({ threadId, jobId: job.id }, { wait: true })
        .pipe(Effect.mapError(failure));
      return yield* view(detail);
    }),
  ),
  blender_run: McpToolAccess.actsAsCaller(({ input, script, saveAs, outputs, timeoutSeconds }) =>
    Effect.gen(function* () {
      const blender = yield* Blender.Blender;
      const threadId = yield* callerThread;
      if (script !== undefined) yield* requireFullAccess;
      const job =
        script !== undefined
          ? yield* blender
              .runScript({
                threadId,
                input,
                code: { file: script },
                saveAs,
                outputs: outputs ?? ((saveAs ?? input) === undefined ? [] : ["preview"]),
                timeoutSeconds,
              })
              .pipe(Effect.mapError(failure))
          : input === undefined
            ? yield* invalid("Give `input`, `script`, or both.")
            : saveAs !== undefined
              ? yield* invalid("`saveAs` needs a `script`; without one a job only exports.")
              : outputs?.length === 0
                ? yield* invalid("Without a `script`, name at least one output.")
                : yield* blender
                    .runScene({
                      threadId,
                      path: input,
                      outputs: outputs ?? ["preview"],
                      timeoutSeconds,
                    })
                    .pipe(Effect.mapError(failure));
      return yield* view({ job });
    }),
  ),
  blender_job: McpToolAccess.readsAsCaller(({ jobId }) =>
    Effect.gen(function* () {
      const blender = yield* Blender.Blender;
      const threadId = yield* callerThread;
      const ref = { threadId, jobId };
      const finished = yield* blender
        .jobDetail(ref, { wait: true })
        .pipe(Effect.timeoutOption(JOB_WAIT), Effect.mapError(failure));
      const detail =
        finished._tag === "Some"
          ? finished.value
          : yield* blender.jobDetail(ref).pipe(Effect.mapError(failure));
      return yield* view(detail);
    }),
  ),
  blender_cancel: McpToolAccess.actsAsCaller(({ jobId }) =>
    Effect.gen(function* () {
      const blender = yield* Blender.Blender;
      const threadId = yield* callerThread;
      yield* blender.cancelJob({ threadId, jobId }).pipe(Effect.mapError(failure));
      return yield* view(
        yield* blender.jobDetail({ threadId, jobId }).pipe(Effect.mapError(failure)),
      );
    }),
  ),
});
