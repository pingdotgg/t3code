import * as Schema from "effect/Schema";

import {
  ForwardCompatibleArray,
  isNonBlank,
  ProjectId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";

export const PROMPT_LIBRARY_NAME_MAX_LENGTH = 80;
export const PROMPT_LIBRARY_TEXT_MAX_LENGTH = 20_000;

export const PromptLibraryItemId = TrimmedNonEmptyString.check(Schema.isMaxLength(128));
export type PromptLibraryItemId = typeof PromptLibraryItemId.Type;

const PromptLibraryName = TrimmedNonEmptyString.check(
  Schema.isMaxLength(PROMPT_LIBRARY_NAME_MAX_LENGTH),
);
const PromptLibraryText = Schema.String.check(
  isNonBlank,
  Schema.isMaxLength(PROMPT_LIBRARY_TEXT_MAX_LENGTH),
);

/** "all" is shared by every desktop profile on the machine; "profile" stays with this server. */
export const SavedPromptScope = Schema.Literals(["profile", "all"]);
export type SavedPromptScope = typeof SavedPromptScope.Type;

export const SavedPrompt = Schema.Struct({
  id: PromptLibraryItemId,
  name: PromptLibraryName,
  text: PromptLibraryText,
  scope: SavedPromptScope,
});
export type SavedPrompt = typeof SavedPrompt.Type;

export const MessageClosingScope = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("general") }),
  Schema.Struct({ kind: Schema.Literal("profile") }),
  Schema.Struct({ kind: Schema.Literal("project"), projectId: ProjectId }),
]);
export type MessageClosingScope = typeof MessageClosingScope.Type;

/** "auto" comes attached to every new message; "manual" waits for the user to add it. */
export const MessageClosingMode = Schema.Literals(["auto", "manual"]);
export type MessageClosingMode = typeof MessageClosingMode.Type;

export const MessageClosing = Schema.Struct({
  id: PromptLibraryItemId,
  name: PromptLibraryName,
  text: PromptLibraryText,
  scope: MessageClosingScope,
  mode: MessageClosingMode,
  enabled: Schema.Boolean,
});
export type MessageClosing = typeof MessageClosing.Type;

export const PromptLibrary = Schema.Struct({
  prompts: ForwardCompatibleArray(SavedPrompt),
  closings: ForwardCompatibleArray(MessageClosing),
});
export type PromptLibrary = typeof PromptLibrary.Type;

export const EMPTY_PROMPT_LIBRARY: PromptLibrary = { prompts: [], closings: [] };

export const PromptLibrarySubscribeInput = Schema.Struct({});
export type PromptLibrarySubscribeInput = typeof PromptLibrarySubscribeInput.Type;

export const PromptLibraryChange = Schema.Union([
  Schema.TaggedStruct("upsertPrompt", { prompt: SavedPrompt }),
  Schema.TaggedStruct("removePrompt", { id: PromptLibraryItemId }),
  Schema.TaggedStruct("upsertClosing", { closing: MessageClosing }),
  Schema.TaggedStruct("removeClosing", { id: PromptLibraryItemId }),
]);
export type PromptLibraryChange = typeof PromptLibraryChange.Type;

export const PromptLibraryUpdateInput = Schema.Struct({ change: PromptLibraryChange });
export type PromptLibraryUpdateInput = typeof PromptLibraryUpdateInput.Type;

export class PromptLibraryError extends Schema.TaggedError<PromptLibraryError>()(
  "PromptLibraryError",
  {
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

/** Whether a prompt or closing lives in the file every desktop profile shares. */
export const isSharedPromptLibraryItem = (
  item: { readonly scope: SavedPromptScope } | { readonly scope: MessageClosingScope },
): boolean =>
  typeof item.scope === "string" ? item.scope === "all" : item.scope.kind === "general";

/**
 * The closings that apply to a message in `projectId`, most specific first: the project's,
 * then the profile's, then the general ones.
 */
export function applicableMessageClosings(
  closings: ReadonlyArray<MessageClosing>,
  projectId: ProjectId | null,
): MessageClosing[] {
  const enabled = closings.filter((closing) => closing.enabled);
  return [
    ...enabled.filter(
      (closing) => closing.scope.kind === "project" && closing.scope.projectId === projectId,
    ),
    ...enabled.filter((closing) => closing.scope.kind === "profile"),
    ...enabled.filter((closing) => closing.scope.kind === "general"),
  ];
}

/** The closing a new message starts with: the most specific automatic one. */
export const defaultMessageClosing = (
  applicable: ReadonlyArray<MessageClosing>,
): MessageClosing | null => applicable.find((closing) => closing.mode === "auto") ?? null;

/** The text sent for a message with a closing: the message, a blank line, then the closing. */
export function appendMessageClosing(text: string, closing: string | null): string {
  const closingText = closing?.trim() ?? "";
  if (closingText.length === 0 || text.trim().length === 0) return text;
  return `${text.trimEnd()}\n\n${closingText}`;
}
