import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import {
  PipelineBacklink,
  PipelineReferenceCandidate,
  PipelineReferenceSearch,
  PipelineResolvedReference,
  ReferenceUri,
} from "@t3tools/contracts/pipelineKnowledge";
import * as Schema from "effect/Schema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as Threads from "../../../orchestration-v2/ThreadManagementService.ts";
import * as Registry from "../../../pipeline/references/registry.ts";
import * as Invocation from "../../McpInvocationContext.ts";

const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    Registry.ReferenceRegistry,
    Threads.ThreadManagementService,
    Invocation.McpInvocationContext,
  ],
};

const resolve = Tool.make("pipeline_ref_resolve", {
  ...shared,
  description:
    "Resolve a Pipeline reference URI to a card. Use full=true for the available source text. Bitwarden references return key names and notes only.",
  parameters: Schema.Struct({ uri: ReferenceUri, full: Schema.optionalKey(Schema.Boolean) }),
  success: PipelineResolvedReference,
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.OpenWorld, false);

const search = Tool.make("pipeline_ref_search", {
  ...shared,
  description:
    "Search Pipeline objects by title or text. Prefix a query with a kind, such as crystal: or snippet:.",
  parameters: PipelineReferenceSearch,
  success: Schema.Array(PipelineReferenceCandidate),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.OpenWorld, false);

const backlinks = Tool.make("pipeline_ref_backlinks", {
  ...shared,
  description:
    "Find incoming links for a Pipeline reference, including the matching excerpt and its thread or object.",
  parameters: Schema.Struct({ uri: ReferenceUri }),
  success: Schema.Array(PipelineBacklink),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.OpenWorld, false);

export const PipelineReferencesToolkit = Toolkit.make(resolve, search, backlinks);
