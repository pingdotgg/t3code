import { OrchestratorMcpFailure, TrimmedNonEmptyString } from "@t3tools/contracts";
import { McpSchema, Tool, Toolkit } from "effect/ai";
import * as Schema from "effect/Schema";

import * as BotInstructions from "../../../bots/BotInstructions.ts";
import * as BotMemory from "../../../bots/BotMemory.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const key = TrimmedNonEmptyString.check(Schema.isMaxLength(96));
// Preserve legacy keys on both sides of the recall → forget round trip.
const storedKey = Schema.String.pipe(
  Schema.decodeTo(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(96))),
);
const entry = Schema.Struct({ key, fact: TrimmedNonEmptyString.check(Schema.isMaxLength(1000)) });
const common = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    BotMemory.BotMemory,
  ],
};

export const BotMemoryToolkit = Toolkit.make(
  Tool.make("t3_bot_remember", {
    ...common,
    description:
      "Save a durable fact for this asker. Reusing a key replaces its fact. Never store secrets.",
    parameters: entry,
    success: Schema.Struct({ saved: Schema.Boolean }),
  })
    .annotate(Tool.Destructive, true)
    .annotate(McpSchema.EnabledWhen, McpInvocationContext.botThreadsOnly),
  Tool.make("t3_bot_recall", {
    ...common,
    description:
      "Find up to eight recent memories for this asker by a literal keyword in the key or fact.",
    parameters: Schema.Struct({ query: TrimmedNonEmptyString.check(Schema.isMaxLength(200)) }),
    success: Schema.Struct({
      memories: Schema.Array(Schema.Struct({ key: storedKey, fact: Schema.String })),
    }),
  })
    .annotate(Tool.Readonly, true)
    .annotate(McpSchema.EnabledWhen, McpInvocationContext.botThreadsOnly),
  Tool.make("t3_bot_forget", {
    ...common,
    description: "Delete this asker's memory by exact key.",
    parameters: Schema.Struct({ key: storedKey }),
    success: Schema.Struct({ deleted: Schema.Boolean }),
  })
    .annotate(Tool.Destructive, true)
    .annotate(McpSchema.EnabledWhen, McpInvocationContext.botThreadsOnly),
  Tool.make(BotInstructions.BOT_INSTRUCTIONS_READ_TOOL_NAME, {
    failure: OrchestratorMcpFailure,
    failureMode: "return",
    dependencies: [
      McpInvocationContext.McpInvocationContext,
      ThreadManagementService.ThreadManagementService,
      BotInstructions.BotInstructions,
    ],
    description:
      "Read your owner's current standing instructions for you, in full. Call it when your owner says they updated your instructions, or when a turn says they changed; the result replaces any earlier version in this conversation. `changed` is true when they differ from the version this thread last saw.",
    success: Schema.Struct({
      instructions: Schema.String,
      revision: Schema.String,
      rulesRev: Schema.Number,
      updatedAt: Schema.String,
      changed: Schema.Boolean,
      previousRevision: Schema.NullOr(Schema.String),
    }),
  })
    .annotate(Tool.Readonly, true)
    .annotate(McpSchema.EnabledWhen, McpInvocationContext.botThreadsOnly),
);
