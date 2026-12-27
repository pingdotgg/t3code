import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as Settings from "../serverSettings.ts";
import { callerLinkOrigin } from "./linkOrigin.ts";
import type { Caller } from "./threadAccess.ts";

// Enforces local full-access without linked-environment elevation (including full-access peer links).
export const assertLocalPrivilegedCaller = Effect.fn("mcp.assertLocalPrivilegedCaller")(function* (
  caller: Caller,
  action: string,
) {
  const settings = yield* Settings.ServerSettingsService;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  if (
    callerLinkOrigin(caller) !== undefined ||
    (caller.scope.runtimeModeCeiling ?? "full-access") !== "full-access" ||
    (settings.managedPolicy?.limits?.maxRuntimeMode ?? "full-access") !== "full-access" ||
    (yield* environment.getEnvironmentId) !== caller.scope.environmentId
  ) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: `${action} requires a local full-access caller on this environment.`,
    });
  }
});
