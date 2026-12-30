import { DesktopControlUnavailableError } from "@t3tools/contracts/desktopControl";
import * as Effect from "effect/Effect";

import { isOrchestratorThread } from "../../../desktopControl/TandemRules.ts";
import * as TandemSession from "../../../desktopControl/TandemSession.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { TandemSessionToolkit } from "./sessionTools.ts";

export const layer = McpToolAccess.toLayer(TandemSessionToolkit, {
  tandem_orchestrate: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      if (!isOrchestratorThread(scope.thread?.threadId)) {
        return yield* new DesktopControlUnavailableError({
          reason: "Only Tandem's own orchestrator decides for its board.",
        });
      }
      yield* (yield* TandemSession.TandemSession).decide(input);
      return { ok: true };
    }),
  ),
});
