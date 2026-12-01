import {
  OrchestratorMcpFailure,
  PluginCollectionSave,
  PluginCollectionSnapshot,
  PluginCollectionTarget,
} from "@t3tools/contracts";
import { McpSchema, Tool, Toolkit } from "effect/ai";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as PluginCatalog from "../../../plugins/PluginCatalog.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const dependencies = [
  ThreadManagement.ThreadManagementService,
  McpInvocationContext.McpInvocationContext,
  PluginCatalog.PluginCatalog,
  SqlClient.SqlClient,
];

const target = {
  pluginId: PluginCollectionTarget.fields.pluginId,
  collectionId: PluginCollectionTarget.fields.collectionId,
};
const Read = Tool.make("t3_thread_collection_read", {
  description:
    "Read records in an enabled plugin collection for this thread. Task goals use pluginId 'task-goal-tools'; QA evidence uses 'agent-qa-evidence'. Both use collectionId 'entries'. The result includes field definitions and each record's revision.",
  parameters: Schema.Struct(target),
  success: PluginCollectionSnapshot,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Read a thread plugin collection")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Idempotent, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWithoutAgentCollections);

const Save = Tool.make("t3_thread_collection_save", {
  description:
    "Save a record to an enabled plugin collection for this thread. Use its current revision and preserve other fields, or supply a new UUID and null revision to create. For task goals use fields title, status (Proposed, Active, Complete), criteria, and progress.",
  parameters: Schema.Struct({
    ...target,
    entry: Schema.Struct({
      id: PluginCollectionSave.fields.id,
      revision: PluginCollectionSave.fields.revision,
      values: PluginCollectionSave.fields.values,
    }),
  }),
  success: Schema.Struct({}),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Save a thread plugin collection entry")
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWithoutAgentCollections);

export const PluginCollectionsToolkit = Toolkit.make(Read, Save);
