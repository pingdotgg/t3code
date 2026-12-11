import * as Schema from "effect/Schema";

import { EnvironmentId, IsoDateTime, ProjectId, RunId, ThreadId } from "./baseSchemas.ts";
import { SpacePageId, StableId } from "./spacesCore.ts";
import { SpaceDataSourceId, SpacePropertyId } from "./spacesDatabases.ts";

export const SPACE_ROW_AGENT_RUNS_MAX = 200;

export const SpaceRowAgentRunInput = Schema.Struct({
  environmentId: EnvironmentId,
  /** Client-minted once per click; the same id is the same run. */
  requestId: StableId,
  dataSourceId: SpaceDataSourceId,
  /** The row's page. */
  pageId: SpacePageId,
  /** An agent_button property of that data source. */
  propertyId: SpacePropertyId,
  target: Schema.Union([
    Schema.Struct({ kind: Schema.Literal("thread"), threadId: ThreadId }),
    Schema.Struct({ kind: Schema.Literal("new"), projectId: ProjectId }),
  ]),
  creationSource: Schema.Literals(["web", "mobile"]),
});
export type SpaceRowAgentRunInput = typeof SpaceRowAgentRunInput.Type;

export const SpaceRowAgentRunResult = Schema.Struct({
  status: Schema.Literal("sent"),
  projectId: ProjectId,
  threadId: ThreadId,
  runId: RunId,
});
export type SpaceRowAgentRunResult = typeof SpaceRowAgentRunResult.Type;

export const SpaceRowAgentRunsInput = Schema.Struct({
  environmentId: EnvironmentId,
  dataSourceId: SpaceDataSourceId,
});
export type SpaceRowAgentRunsInput = typeof SpaceRowAgentRunsInput.Type;

export const SpaceRowAgentRun = Schema.Struct({
  pageId: SpacePageId,
  propertyId: SpacePropertyId,
  projectId: ProjectId,
  threadId: ThreadId,
  runId: RunId,
  createdAt: IsoDateTime,
});
export type SpaceRowAgentRun = typeof SpaceRowAgentRun.Type;

export const SpaceRowAgentRunsResult = Schema.Struct({
  dataSourceId: SpaceDataSourceId,
  /** Newest first; only the latest run per row and button; runs are kept 30 days. */
  items: Schema.Array(SpaceRowAgentRun).check(Schema.isMaxLength(SPACE_ROW_AGENT_RUNS_MAX)),
});
export type SpaceRowAgentRunsResult = typeof SpaceRowAgentRunsResult.Type;
