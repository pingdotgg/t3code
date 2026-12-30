/** The live session's tools (docs/internals/26_tandem-turns-redesign.md). */
import { DesktopControlError } from "@t3tools/contracts/desktopControl";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { TandemAction, TandemIntentSlip } from "@t3tools/contracts/tandemSession";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as TandemSession from "../../../desktopControl/TandemSession.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

// Approvals are not carried out yet, so the model is not offered them.
const [Start, Add, Steer, Merge, Pop, , , Reply, Listen, Ignore, Keep] = TandemAction.members;

const TandemOrchestrateTool = Tool.make("tandem_orchestrate", {
  description:
    "Say what the words so far mean for the Tandem board. Give the actions in order, usually one; [{kind:'keep'}] when nothing changes. bubbleId, from and into are ids from the board. While a request is only partly said, send no actions and fill slip; a slip with action and target starts its bubble.",
  parameters: Schema.Struct({
    actions: Schema.Array(
      Schema.Union([Start, Add, Steer, Merge, Pop, Reply, Listen, Ignore, Keep]),
    ),
    slip: Schema.optionalKey(
      TandemIntentSlip.annotate({
        description: "The request being said right now; null for a part not said yet.",
      }),
    ),
  }),
  success: Schema.Struct({ ok: Schema.Boolean }),
  failure: Schema.Union([DesktopControlError, OrchestratorMcpFailure]),
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    TandemSession.TandemSession,
    ThreadManagementService.ThreadManagementService,
  ],
})
  .annotate(Tool.Title, "Decide what Tandem does")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.tandemOrchestratorOnly)
  .annotate(Tool.Meta, { "anthropic/alwaysLoad": true });

export const TandemSessionToolkit = Toolkit.make(TandemOrchestrateTool);
