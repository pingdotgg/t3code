import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";
import { logAuditError } from "../../../guardrails/evidence.ts";
import * as BotThreads from "../../../bots/BotThreads.ts";
import * as GuardrailAuditService from "../../../guardrails/GuardrailAuditService.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { readCaller, unavailable } from "../../threadAccess.ts";
import { GuardrailsToolkit } from "./tools.ts";

const read = <P, A>(
  operation: (
    service: GuardrailAuditService.GuardrailAuditService["Service"],
  ) => GuardrailAuditService.Operation<P, A>,
) =>
  McpToolAccess.audited(
    McpToolAccess.readsAsCaller((params: P) =>
      Effect.gen(function* () {
        const { scope, caller } = yield* readCaller();
        const bots = yield* BotThreads.BotThreads;
        if (
          !caller ||
          scope.capabilities.has("bot") ||
          (yield* bots.forThread(caller.id).pipe(Effect.mapError(unavailable))) !== undefined
        ) {
          return yield* new OrchestratorMcpFailure({
            code: "capability_denied",
            message: "Guardrail audits require an owner's thread. Retry from a personal workspace.",
          });
        }
        return yield* operation(yield* GuardrailAuditService.GuardrailAuditService)(
          params,
          caller,
        ).pipe(
          Effect.tapError(logAuditError),
          Effect.mapError(
            (error) => new OrchestratorMcpFailure({ code: error.kind, message: error.message }),
          ),
        );
      }),
    ),
  );

export const layer = McpToolAccess.toLayer(GuardrailsToolkit, {
  guardrails_scan_changes: read((service) => service.scanChanges),
  guardrails_trace_causes: read((service) => service.traceCauses),
  guardrails_export_rules: read((service) => service.exportRules),
});
