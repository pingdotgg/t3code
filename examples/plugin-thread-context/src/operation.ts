import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { defineFeatureOperation } from "@t3tools/plugin-api/feature";
import * as Schema from "effect/Schema";

export const threadContextOperation = defineFeatureOperation({
  localId: "thread-context",
  version: "1",
  scope: "thread",
  access: "read",
  input: Schema.Struct({}),
  output: Schema.Struct({
    environmentId: EnvironmentId,
    projectId: ProjectId,
    threadId: ThreadId,
    projectTitle: Schema.String,
    threadTitle: Schema.String,
    projectLabel: Schema.optionalKey(Schema.String),
    threadLabel: Schema.optionalKey(Schema.String),
  }),
  error: Schema.Never,
});
