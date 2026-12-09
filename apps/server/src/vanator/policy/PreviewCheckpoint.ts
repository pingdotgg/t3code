import type { PreviewAutomationStatus, PreviewTabId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import type * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as PreviewAutomationBroker from "../../mcp/PreviewAutomationBroker.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as PolicyCheckpoint from "./PolicyCheckpoint.ts";
import { matchSensitiveOrigin } from "./sensitiveOrigins.ts";
import * as VanatorStore from "./VanatorStore.ts";

const STATUS_TIMEOUT_MS = 3_000;

export const PreviewCheckpointErrorCode = Schema.Literals([
  "origin_unknown",
  "parent_not_active",
  "policy_denied",
  "checkpoint_failed",
]);

export class PreviewCheckpointError extends Schema.TaggedError<PreviewCheckpointError>()(
  "PreviewCheckpointError",
  {
    code: PreviewCheckpointErrorCode,
    reason: Schema.String,
  },
) {
  override get message(): string {
    return this.reason;
  }
}

export type PreviewGatedTool =
  | "preview_act"
  | "preview_evaluate"
  | "preview_dialog"
  | "preview_snapshot"
  | "preview_recording_start";

export interface PreviewGateInput {
  readonly tool: PreviewGatedTool;
  /** The `preview_act` action, shown on the card. */
  readonly action?: string;
  readonly tabId?: PreviewTabId | undefined;
}

const isCapture = (tool: PreviewGatedTool) =>
  tool === "preview_snapshot" || tool === "preview_recording_start";

export class PreviewCheckpoint extends Context.Service<
  PreviewCheckpoint,
  {
    /** Succeeds when the call may run; asks on sensitive origins and fails when declined. */
    readonly gate: (
      scope: McpInvocationContext.McpThreadInvocationScope,
      input: PreviewGateInput,
    ) => Effect.Effect<void, PreviewCheckpointError>;
  }
>()("t3/vanator/policy/PreviewCheckpoint") {}

const make = Effect.gen(function* () {
  const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
  const store = yield* VanatorStore.VanatorStore;
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const checkpoint = yield* PolicyCheckpoint.PolicyCheckpoint;

  const gate: PreviewCheckpoint["Service"]["gate"] = Effect.fn("PreviewCheckpoint.gate")(
    function* (scope, input) {
      const capture = isCapture(input.tool);
      const page = yield* broker
        .invoke<PreviewAutomationStatus>({
          scope,
          operation: "status",
          input: {},
          timeoutMs: STATUS_TIMEOUT_MS,
          updateCurrentTab: false,
          ...(input.tabId === undefined ? {} : { tabId: input.tabId }),
        })
        .pipe(
          Effect.mapError(
            () =>
              new PreviewCheckpointError({
                code: "origin_unknown",
                reason:
                  "Could not read the preview page's address to check it against sensitive sites. Check preview_status and try again.",
              }),
          ),
        );

      const policy = yield* store.getPolicy.pipe(
        Effect.mapError(
          (error) =>
            new PreviewCheckpointError({ code: "checkpoint_failed", reason: error.message }),
        ),
      );
      const match = matchSensitiveOrigin(page.url, policy.sensitiveOrigins);
      if (match === undefined) return;

      if (capture) {
        const consent = yield* store
          .hasConsent(scope.thread.threadId, "screenshots")
          .pipe(Effect.orElseSucceed(() => false));
        if (consent) return;
      }

      const records = yield* threadManagement
        .getThreadRecords(scope.thread.threadId, ["runs"])
        .pipe(
          Effect.mapError(
            () =>
              new PreviewCheckpointError({
                code: "parent_not_active",
                reason: "Could not read the active run for this thread.",
              }),
          ),
        );
      const activeRun = ThreadManagementService.latestActiveRun(records);
      if (
        activeRun === undefined ||
        activeRun.rootNodeId === null ||
        activeRun.providerInstanceId !== scope.thread.providerInstanceId
      ) {
        return yield* new PreviewCheckpointError({
          code: "parent_not_active",
          reason: `${match.host} is a sensitive site, and asking for approval requires an active run owned by this MCP provider session.`,
        });
      }

      const auth = yield* checkpoint
        .authorize({
          threadId: scope.thread.threadId,
          runId: activeRun.id,
          nodeId: activeRun.rootNodeId,
          providerInstanceId: scope.thread.providerInstanceId,
          tool: input.tool,
          args: {
            site: match.host,
            ...(input.action === undefined ? {} : { action: input.action }),
          },
          target: { processName: match.host },
          forceAsk: capture
            ? {
                floorRule: "sensitive_origin_capture",
                reason: `Capturing ${match.host} needs approval because it is a sensitive site and this thread has no screenshot consent.`,
              }
            : {
                floorRule: "sensitive_origin",
                reason: `${match.host} is a sensitive site, so agent actions there need approval.`,
              },
        })
        .pipe(
          Effect.mapError(
            (error) =>
              new PreviewCheckpointError({ code: "checkpoint_failed", reason: error.message }),
          ),
        );
      if (!auth.allowed) {
        return yield* new PreviewCheckpointError({ code: "policy_denied", reason: auth.reason });
      }
    },
  );

  return PreviewCheckpoint.of({ gate });
});

export const layer = Layer.effect(PreviewCheckpoint, make);
