import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";
import * as NativeApps from "../../../nativeApps/NativeApps.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { assertLiveCaller, readCaller } from "../../threadAccess.ts";
import { NativeAppsToolkit } from "./tools.ts";

const refused = (message: string) =>
  new OrchestratorMcpFailure({ code: "capability_denied", message });
const localCaller = Effect.fn("nativeApps.localCaller")(function* () {
  const context = yield* readCaller();
  yield* assertLiveCaller(context);
  const { caller, scope } = context;
  if (!caller || scope.client || caller.linkOrigin || caller.interactionMode !== "default") {
    return yield* refused("Native apps require a local, active thread outside plan mode.");
  }
  return caller;
});

export const layer = McpToolAccess.toLayer(NativeAppsToolkit, {
  t4_native_app: McpToolAccess.writesWithCapability((input) =>
    Effect.gen(function* () {
      const caller = yield* localCaller();
      const apps = yield* NativeApps.NativeApps;
      const recheck = localCaller().pipe(
        Effect.flatMap((current) =>
          current.projectId === caller.projectId && current.activeRunId === caller.activeRunId
            ? Effect.void
            : Effect.fail(refused("The calling thread changed.")),
        ),
      );
      yield* apps
        .request(
          {
            ...input,
            projectId: caller.projectId,
            threadId: caller.id,
            provider: caller.providerInstanceId,
          },
          recheck,
        )
        .pipe(Effect.catchTags({ NativeAppError: (error) => Effect.fail(refused(error.message)) }));
      return { closed: true };
    }),
  ),
});
