import {
  OrchestratorMcpFailure,
  RuntimeMissingError,
  type RuntimeError,
  type RuntimeProjectState,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as RuntimeService from "../../../projectRuntimes/RuntimeService.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { RuntimeToolkit } from "./tools.ts";

const failure = (code: "invalid_request" | "orchestration_error") => (error: { message: string }) =>
  Effect.fail(new OrchestratorMcpFailure({ code, message: error.message }));

const toFailure = <A, R>(effect: Effect.Effect<A, RuntimeError, R>) =>
  effect.pipe(
    Effect.catchTags({
      RuntimeNotConfiguredError: failure("invalid_request"),
      RuntimeMissingError: failure("invalid_request"),
      RuntimeCommandError: failure("orchestration_error"),
      RuntimeStartNotApprovedError: failure("orchestration_error"),
      RuntimeUnavailableError: failure("orchestration_error"),
      RuntimePathCheckError: failure("orchestration_error"),
    }),
  );

const stateFields = ({ state, source, message, pathCheck }: RuntimeProjectState) => ({
  state,
  source,
  ...(message === undefined ? {} : { message }),
  ...(pathCheck === undefined ? {} : { pathCheck }),
});

export const layer = McpToolAccess.toLayer(RuntimeToolkit, {
  // The path check runs the runtime's status command and writes check files into its folders.
  t3_runtime_read: McpToolAccess.either(
    ({ checkPaths }) => checkPaths === true,
    McpToolAccess.writesEnvironment(({ projectId }) =>
      Effect.gen(function* () {
        const runtimes = yield* RuntimeService.RuntimeService;
        return yield* runtimes.check(projectId).pipe(
          Effect.map((checked) => ({ runtimeId: checked.runtimeId, ...stateFields(checked) })),
          Effect.catchTags({
            RuntimeNotConfiguredError: () => Effect.succeed({ runtimeId: null }),
          }),
          toFailure,
        );
      }),
    ),
    McpToolAccess.reads(({ projectId }) =>
      Effect.gen(function* () {
        const runtimes = yield* RuntimeService.RuntimeService;
        const current = yield* runtimes.getProjectRuntime(projectId);
        if (current === null) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "That project does not exist.",
          });
        }
        const { resolution, state } = current;
        if (resolution.kind === "missing") {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: new RuntimeMissingError({ projectId, runtimeId: resolution.runtimeId })
              .message,
          });
        }
        if (resolution.kind === "host") return { runtimeId: null };
        return {
          runtimeId: resolution.runtimeId,
          ...(state === undefined ? {} : stateFields(state)),
        };
      }),
    ),
  ),
  t3_runtime_control: McpToolAccess.writesEnvironment(({ projectId, action }) =>
    Effect.gen(function* () {
      const runtimes = yield* RuntimeService.RuntimeService;
      const state = yield* (
        action === "start" ? runtimes.start(projectId) : runtimes.stop(projectId)
      ).pipe(toFailure);
      return { runtimeId: state.runtimeId, ...stateFields(state) };
    }),
  ),
});
