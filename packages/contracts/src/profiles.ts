import * as Schema from "effect/Schema";
import { ThreadId } from "./baseSchemas.ts";

const Name = Schema.String.check(
  Schema.isTrimmed(),
  Schema.isMinLength(1),
  Schema.isMaxLength(100),
);
const Text = Schema.String.check(Schema.isMaxLength(4096));
const Budget = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10000000 }));

export const ProfileSettings = Schema.Struct({
  provider: Text,
  model: Text,
  reasoning: Text,
  instructions: Schema.String.check(Schema.isMaxLength(65536)),
  memoryEnabled: Schema.Boolean,
  memoryTokenBudget: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 8192 })),
  ),
  obsidianEnabled: Schema.optionalKey(Schema.Boolean),
  autoCompact: Schema.Boolean,
  compactAt: Budget,
  keepRecent: Budget,
  summaryTokens: Budget,
  concurrency: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 64 })),
  ultracode: Schema.Boolean,
  ultracodeWorktree: Schema.optionalKey(Schema.Boolean),
  tokenBudget: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1_000_000_000 })),
  ),
  costBudgetUsd: Schema.optionalKey(
    Schema.Number.check(Schema.isBetween({ minimum: 0.000001, maximum: 1_000_000 })),
  ),
  reviewerProvider: Schema.optionalKey(Text),
  reviewerModel: Schema.optionalKey(Text),
  reviewRetries: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 3 }))),
});
export type ProfileSettings = typeof ProfileSettings.Type;

export const defaultProfileSettings: ProfileSettings = {
  provider: "",
  model: "",
  reasoning: "",
  instructions: "",
  memoryEnabled: false,
  autoCompact: true,
  compactAt: 40000,
  keepRecent: 12000,
  summaryTokens: 4000,
  concurrency: 1,
  ultracode: false,
};

const editable = {
  id: Name,
  name: Name,
  description: Text,
  icon: Text,
  color: Text,
  settings: ProfileSettings,
};
export const WorkspaceProfile = Schema.Struct({
  ...editable,
  archived: Schema.Boolean,
  createdAt: Schema.String,
  updatedAt: Schema.String,
  projectIds: Schema.Array(Schema.String),
});
export type WorkspaceProfile = typeof WorkspaceProfile.Type;

export const ProfileMutation = Schema.Union([
  Schema.Struct({ action: Schema.Literal("create"), name: Name }),
  Schema.Struct({ action: Schema.Literal("update"), ...editable }),
  Schema.Struct({ action: Schema.Literal("archive"), id: Name, archived: Schema.Boolean }),
  Schema.Struct({ action: Schema.Literal("duplicate"), id: Name }),
  Schema.Struct({ action: Schema.Literal("delete"), id: Name }),
  Schema.Struct({ action: Schema.Literal("reorder"), ids: Schema.Array(Name) }),
  Schema.Struct({ action: Schema.Literal("bindProject"), id: Name, projectId: Name }),
]);
export type ProfileMutation = typeof ProfileMutation.Type;

const memoryText = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096));
export const ProfileMemoryAction = Schema.Union([
  Schema.Struct({ threadId: ThreadId, action: Schema.Literal("search"), query: Text }),
  Schema.Struct({ threadId: ThreadId, action: Schema.Literal("add"), text: memoryText }),
  Schema.Struct({ threadId: ThreadId, action: Schema.Literal("edit"), id: Name, text: memoryText }),
  Schema.Struct({ threadId: ThreadId, action: Schema.Literal("delete"), id: Name }),
]);
export type ProfileMemoryAction = typeof ProfileMemoryAction.Type;
export const ProfileMemoryEntry = Schema.Struct({
  id: Schema.String,
  text: Schema.String,
  sourceThreadId: Schema.String,
  sourceMessageId: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
  updatedAt: Schema.String,
});
export type ProfileMemoryEntry = typeof ProfileMemoryEntry.Type;

const archivePage = {
  profileId: Name,
  offset: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 50000 })),
};
export const ProfileArchiveRequest = Schema.Union([
  Schema.Struct({ ...archivePage, view: Schema.Literals(["sessions", "tools"]) }),
  Schema.Struct({
    ...archivePage,
    view: Schema.Literal("messages"),
    sessionId: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)),
  }),
]);
export type ProfileArchiveRequest = typeof ProfileArchiveRequest.Type;
export const profileArchivePageSize = 8;
export const ProfileArchivePage = Schema.Struct({
  entries: Schema.Array(
    Schema.Struct({
      kind: Schema.Literals(["session", "user", "assistant", "summary", "mcp", "skill"]),
      id: Name,
      text: Schema.String.check(Schema.isMaxLength(16384)),
      recordedAt: Schema.NullOr(Schema.Number),
    }),
  ).check(Schema.isMaxLength(profileArchivePageSize)),
  more: Schema.Boolean,
});
export type ProfileArchivePage = typeof ProfileArchivePage.Type;

export class ProfileRequestError extends Schema.TaggedError<ProfileRequestError>()(
  "ProfileRequestError",
  { message: Schema.String },
) {}
