import * as Schema from "effect/Schema";

import { ProjectId, RunId, ThreadId, TrimmedNonEmptyString, TurnItemId } from "./baseSchemas.ts";

const CollectionId = Schema.String.check(
  Schema.isMaxLength(48),
  Schema.isPattern(/^[a-z][a-z0-9-]*$/),
  Schema.makeFilter((id) => id !== "constructor"),
);
const Label = TrimmedNonEmptyString.check(Schema.isMaxLength(100));
const FieldBase = { id: CollectionId, label: Label, required: Schema.optionalKey(Schema.Boolean) };
const PluginCollectionField = Schema.Union([
  Schema.Struct({
    ...FieldBase,
    kind: Schema.Literals(["text", "multiline", "date", "url", "thread"]),
  }),
  Schema.Struct({
    ...FieldBase,
    kind: Schema.Literal("select"),
    options: Schema.Array(Label).check(
      Schema.isMinLength(2),
      Schema.isMaxLength(12),
      Schema.makeFilter((options) => new Set(options).size === options.length),
    ),
  }),
]);
export type PluginCollectionField = typeof PluginCollectionField.Type;

export const PluginCollection = Schema.Struct({
  id: CollectionId,
  name: Label,
  scope: Schema.Literals(["environment", "project", "thread"]),
  visibility: Schema.Literals(["workspace", "session"]),
  fields: Schema.Array(PluginCollectionField).check(
    Schema.isMaxLength(8),
    Schema.makeFilter((fields) => new Set(fields.map(({ id }) => id)).size === fields.length),
  ),
  agentWritable: Schema.optionalKey(Schema.Boolean),
  editPolicy: Schema.optionalKey(Schema.Literal("creator")),
  draftPromptField: Schema.optionalKey(CollectionId),
  source: Schema.optionalKey(Schema.Literals(["project-results", "project-viewers", "thread-qa"])),
  groupBy: Schema.optionalKey(CollectionId),
  orderBy: Schema.optionalKey(CollectionId),
}).check(
  Schema.makeFilter(
    ({
      fields,
      groupBy,
      orderBy,
      scope,
      visibility,
      agentWritable,
      source,
      editPolicy,
      draftPromptField,
    }) =>
      (source === "project-results" || fields.length > 0) &&
      (draftPromptField === undefined ||
        (scope === "project" &&
          fields.some(({ id, kind }) => id === draftPromptField && kind === "multiline"))) &&
      (source === undefined ||
        (source === "thread-qa"
          ? scope === "thread" && visibility === "workspace"
          : scope === "project" &&
            visibility === (source === "project-results" ? "session" : "workspace"))) &&
      (!agentWritable ||
        (scope === "thread" && visibility === "workspace" && editPolicy === undefined)) &&
      (groupBy === undefined ||
        fields.some(({ id, kind }) => id === groupBy && kind === "select")) &&
      (orderBy === undefined || fields.some(({ id, kind }) => id === orderBy && kind === "date")),
  ),
);
export type PluginCollection = typeof PluginCollection.Type;

export const pluginCollectionFields = {
  collections: Schema.optionalKey(
    Schema.Array(PluginCollection).check(
      Schema.isMaxLength(4),
      Schema.makeFilter(
        (collections) => new Set(collections.map(({ id }) => id)).size === collections.length,
      ),
    ),
  ),
};

const PluginCollectionScope = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("environment") }),
  Schema.Struct({ kind: Schema.Literal("project"), projectId: ProjectId }),
  Schema.Struct({ kind: Schema.Literal("thread"), threadId: ThreadId }),
]);
export type PluginCollectionScope = typeof PluginCollectionScope.Type;

export const PluginCollectionTarget = Schema.Struct({
  pluginId: Schema.String.check(Schema.isMaxLength(96), Schema.isPattern(/^[a-z0-9][a-z0-9._-]*$/)),
  collectionId: CollectionId,
  scope: PluginCollectionScope,
});
export type PluginCollectionTarget = typeof PluginCollectionTarget.Type;

const DocumentId = Schema.String.check(Schema.isUUID());
const Revision = Schema.Int.check(Schema.isGreaterThan(0));
const Values = Schema.Record(CollectionId, Schema.String.check(Schema.isMaxLength(2048))).check(
  Schema.makeFilter((values) => Object.keys(values).length <= 8),
);

export const PluginCollectionDocument = Schema.Struct({
  id: DocumentId,
  revision: Revision,
  values: Values,
  updatedAt: Schema.String,
  author: Schema.optionalKey(Schema.String),
  editable: Schema.optionalKey(Schema.Boolean),
});
export type PluginCollectionDocument = typeof PluginCollectionDocument.Type;

export const PluginInboxStatus = Schema.Literals(["Unread", "Read", "Archived"]);
export type PluginInboxStatus = typeof PluginInboxStatus.Type;

export const PluginInboxEntry = Schema.Struct({
  threadId: ThreadId,
  runId: RunId,
  title: Schema.String,
  outcome: Schema.Literals(["completed", "failed", "interrupted"]),
  summary: Schema.String,
  finishedAt: Schema.String,
  status: PluginInboxStatus,
});
export type PluginInboxEntry = typeof PluginInboxEntry.Type;

export const PluginQaEvidence = Schema.Struct({
  itemId: TurnItemId,
  runId: Schema.NullOr(RunId),
  command: Schema.String,
  outcome: Schema.Literals(["passed", "failed", "unknown"]),
  exitCode: Schema.NullOr(Schema.Int),
  output: Schema.String,
  updatedAt: Schema.String,
});
export type PluginQaEvidence = typeof PluginQaEvidence.Type;

export const PluginCollectionSnapshot = Schema.Struct({
  documents: Schema.Array(PluginCollectionDocument),
  inbox: Schema.optionalKey(Schema.Array(PluginInboxEntry)),
  qa: Schema.optionalKey(Schema.Array(PluginQaEvidence)),
  viewers: Schema.optionalKey(Schema.Array(Schema.String)),
  definition: Schema.optionalKey(PluginCollection),
});
export type PluginCollectionSnapshot = typeof PluginCollectionSnapshot.Type;

export const PluginCollectionSave = Schema.Struct({
  kind: Schema.Literal("save"),
  id: DocumentId,
  revision: Schema.NullOr(Revision),
  values: Values,
});

export const PluginCollectionMutation = Schema.Struct({
  ...PluginCollectionTarget.fields,
  command: Schema.Union([
    PluginCollectionSave,
    Schema.Struct({
      kind: Schema.Literal("inbox-status"),
      threadId: ThreadId,
      runId: RunId,
      status: PluginInboxStatus,
    }),
    Schema.Struct({ kind: Schema.Literal("delete"), id: DocumentId, revision: Revision }),
  ]),
});
export type PluginCollectionMutation = typeof PluginCollectionMutation.Type;

export class PluginCollectionError extends Schema.TaggedError<PluginCollectionError>()(
  "PluginCollectionError",
  {
    reason: Schema.Literals([
      "unavailable",
      "scope",
      "invalid-values",
      "conflict",
      "limit",
      "storage",
    ]),
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "unavailable":
        return "This plugin collection is disabled or unavailable.";
      case "scope":
        return "The collection is unavailable for this project or thread.";
      case "invalid-values":
        return "Check the collection fields and try again.";
      case "conflict":
        return "This entry changed. Reopen it before saving.";
      case "limit":
        return "This collection has reached its entry limit.";
      case "storage":
        return "Could not access the collection's stored entries.";
    }
  }
}
