import * as Schema from "effect/Schema";

import { SnapShotSource } from "./chatAttachment.ts";

import { AssistantCitation } from "./assistantCitations.ts";
import {
  EnvironmentId,
  ForwardCompatibleArray,
  GuestMessageId,
  GuestShareId,
  NonNegativeInt,
  PositiveInt,
  ThreadId,
  TrimmedNonEmptyString,
  TurnItemId,
} from "./baseSchemas.ts";
import { SpaceId, SpacePageId, SpaceBlockId } from "./spaces.ts";
import { GUEST_MESSAGE_MAX_LENGTH, GUEST_NAME_MAX_LENGTH } from "./guestShare.ts";

/** Image and file records reference `ChatAttachment` ids, never bytes. */

export const COMPOSER_CONTEXT_KINDS = [
  "image",
  "file",
  "terminal",
  "element",
  "preview-annotation",
  "review-comment",
  "mention",
  "skill",
  "thread",
  "environment",
  "response",
  "page",
  "block",
] as const;
export type KnownComposerContextKind = (typeof COMPOSER_CONTEXT_KINDS)[number];

const CONTEXT_ID_MAX_CHARS = 128;
const CONTEXT_ID_PATTERN = /^[a-z0-9_-]+$/i;
const CONTEXT_KIND_PATTERN = /^[a-z][a-z0-9-]{0,39}$/;
const KNOWN_KIND_PATTERN = new RegExp(`^(?!(?:${COMPOSER_CONTEXT_KINDS.join("|")})$)`);

export const COMPOSER_CONTEXT_LABEL_MAX_CHARS = 200;
export const COMPOSER_CONTEXT_TERMINAL_TEXT_MAX_CHARS = 64_000;
const COMPOSER_CONTEXT_ELEMENT_HTML_MAX_CHARS = 8_000;
export const COMPOSER_CONTEXT_ELEMENT_STYLES_MAX_CHARS = 8_000;
export const COMPOSER_CONTEXT_REVIEW_TEXT_MAX_CHARS = 16_000;
export const COMPOSER_CONTEXT_REVIEW_DIFF_MAX_CHARS = 32_000;
export const COMPOSER_CONTEXT_PREVIEW_COMMENT_MAX_CHARS = 8_000;
export const COMPOSER_CONTEXT_PAGE_URL_MAX_CHARS = 2_048;
export const COMPOSER_CONTEXT_PAGE_TITLE_MAX_CHARS = 2_048;
export const COMPOSER_CONTEXT_SHORT_STRING_MAX_CHARS = 2_048;
export const COMPOSER_CONTEXT_TAG_NAME_MAX_CHARS = 255;
export const COMPOSER_CONTEXT_PREVIEW_ELEMENTS_MAX = 50;
export const COMPOSER_CONTEXT_PREVIEW_STYLE_CHANGES_MAX = 200;

export const ComposerContextId = TrimmedNonEmptyString.check(
  Schema.isMaxLength(CONTEXT_ID_MAX_CHARS),
  Schema.isPattern(CONTEXT_ID_PATTERN),
).pipe(Schema.brand("ComposerContextId"));
export type ComposerContextId = typeof ComposerContextId.Type;

export const ComposerContextReferenceId = TrimmedNonEmptyString.check(
  Schema.isMaxLength(CONTEXT_ID_MAX_CHARS),
  Schema.isPattern(CONTEXT_ID_PATTERN),
).pipe(Schema.brand("ComposerContextReferenceId"));
export type ComposerContextReferenceId = typeof ComposerContextReferenceId.Type;

export const ComposerContextKind = TrimmedNonEmptyString.check(
  Schema.isPattern(CONTEXT_KIND_PATTERN),
);
export type ComposerContextKind = typeof ComposerContextKind.Type;

// Duplicates the private ChatAttachmentId rules to avoid an orchestration.ts import cycle.
const ContextAttachmentId = TrimmedNonEmptyString.check(
  Schema.isMaxLength(CONTEXT_ID_MAX_CHARS),
  Schema.isPattern(CONTEXT_ID_PATTERN),
);
const ContextLabel = Schema.String.check(Schema.isMaxLength(COMPOSER_CONTEXT_LABEL_MAX_CHARS));
const BoundedString = (max: number) => Schema.String.check(Schema.isMaxLength(max));
const ShortString = BoundedString(COMPOSER_CONTEXT_SHORT_STRING_MAX_CHARS);
const NullableShortString = Schema.NullOr(ShortString);
const PageUrl = BoundedString(COMPOSER_CONTEXT_PAGE_URL_MAX_CHARS);
const PageTitle = Schema.NullOr(BoundedString(COMPOSER_CONTEXT_PAGE_TITLE_MAX_CHARS));

export const PullRequestContextMetadata = Schema.Struct({
  number: PositiveInt,
  title: ShortString,
  url: ShortString,
  headBranch: ShortString,
  baseBranch: ShortString,
  state: Schema.Literals(["open", "closed", "merged"]),
  isDraft: Schema.Boolean,
});
export type PullRequestContextMetadata = typeof PullRequestContextMetadata.Type;

const recordBase = {
  version: Schema.Literal(1),
  contextId: ComposerContextId,
  label: ContextLabel,
} as const;

const attachmentBinding = {
  attachmentId: ContextAttachmentId,
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(255)),
  mimeType: TrimmedNonEmptyString.check(Schema.isMaxLength(100)),
  sizeBytes: NonNegativeInt,
} as const;

export const ImageContextRecord = Schema.Struct({
  ...recordBase,
  kind: Schema.Literal("image"),
  ...attachmentBinding,
  source: Schema.optional(SnapShotSource),
});
export type ImageContextRecord = typeof ImageContextRecord.Type;

export const FileContextRecord = Schema.Struct({
  ...recordBase,
  kind: Schema.Literal("file"),
  ...attachmentBinding,
});
export type FileContextRecord = typeof FileContextRecord.Type;

export const TerminalContextRecord = Schema.Struct({
  ...recordBase,
  kind: Schema.Literal("terminal"),
  terminalId: TrimmedNonEmptyString.check(Schema.isMaxLength(255)),
  terminalLabel: TrimmedNonEmptyString.check(Schema.isMaxLength(255)),
  lineStart: NonNegativeInt,
  lineEnd: NonNegativeInt,
  text: BoundedString(COMPOSER_CONTEXT_TERMINAL_TEXT_MAX_CHARS),
}).check(Schema.makeFilter((record) => record.lineEnd >= record.lineStart));
export type TerminalContextRecord = typeof TerminalContextRecord.Type;

export const ElementContextSource = Schema.Struct({
  functionName: NullableShortString,
  fileName: NullableShortString,
  lineNumber: Schema.NullOr(NonNegativeInt),
  columnNumber: Schema.NullOr(NonNegativeInt),
});
export type ElementContextSource = typeof ElementContextSource.Type;

export const ElementContextDetails = Schema.Struct({
  pageUrl: PageUrl,
  pageTitle: PageTitle,
  tagName: TrimmedNonEmptyString.check(Schema.isMaxLength(COMPOSER_CONTEXT_TAG_NAME_MAX_CHARS)),
  selector: NullableShortString,
  htmlPreview: BoundedString(COMPOSER_CONTEXT_ELEMENT_HTML_MAX_CHARS),
  componentName: NullableShortString,
  source: Schema.NullOr(ElementContextSource),
  styles: BoundedString(COMPOSER_CONTEXT_ELEMENT_STYLES_MAX_CHARS),
});
export type ElementContextDetails = typeof ElementContextDetails.Type;

export const ElementContextRecord = Schema.Struct({
  ...recordBase,
  kind: Schema.Literal("element"),
  ...ElementContextDetails.fields,
});
export type ElementContextRecord = typeof ElementContextRecord.Type;

// `optionalKey` rejects explicit undefined within one record, so only that record is dropped.
export const PreviewAnnotationContextRecord = Schema.Struct({
  ...recordBase,
  kind: Schema.Literal("preview-annotation"),
  annotationId: ShortString,
  pageUrl: PageUrl,
  pageTitle: PageTitle,
  comment: BoundedString(COMPOSER_CONTEXT_PREVIEW_COMMENT_MAX_CHARS),
  targetSummary: ShortString,
  styleChanges: Schema.Array(ShortString).check(
    Schema.isMaxLength(COMPOSER_CONTEXT_PREVIEW_STYLE_CHANGES_MAX),
  ),
  elements: Schema.optionalKey(
    Schema.Array(ElementContextDetails).check(
      Schema.isMaxLength(COMPOSER_CONTEXT_PREVIEW_ELEMENTS_MAX),
    ),
  ),
  elementIds: Schema.optionalKey(
    Schema.Array(ShortString).check(Schema.isMaxLength(COMPOSER_CONTEXT_PREVIEW_ELEMENTS_MAX)),
  ),
  regionCount: Schema.optionalKey(NonNegativeInt),
  strokeCount: Schema.optionalKey(NonNegativeInt),
  styleChangeDetails: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        targetId: ShortString,
        selector: NullableShortString,
        property: ShortString,
        previousValue: BoundedString(COMPOSER_CONTEXT_ELEMENT_STYLES_MAX_CHARS),
        value: BoundedString(COMPOSER_CONTEXT_ELEMENT_STYLES_MAX_CHARS),
      }),
    ).check(Schema.isMaxLength(COMPOSER_CONTEXT_PREVIEW_STYLE_CHANGES_MAX)),
  ),
  screenshotContextId: Schema.optionalKey(ComposerContextId),
});
export type PreviewAnnotationContextRecord = typeof PreviewAnnotationContextRecord.Type;

export const ReviewCommentContextRecord = Schema.Struct({
  ...recordBase,
  kind: Schema.Literal("review-comment"),
  sectionId: Schema.NonEmptyString.check(Schema.isMaxLength(4_096)),
  sectionTitle: ShortString,
  filePath: Schema.NonEmptyString.check(Schema.isMaxLength(2_048)),
  startIndex: NonNegativeInt,
  endIndex: NonNegativeInt,
  rangeLabel: ShortString,
  text: BoundedString(COMPOSER_CONTEXT_REVIEW_TEXT_MAX_CHARS),
  diff: BoundedString(COMPOSER_CONTEXT_REVIEW_DIFF_MAX_CHARS),
  fenceLanguage: Schema.optionalKey(BoundedString(64)),
  pullRequest: Schema.optionalKey(PullRequestContextMetadata),
}).check(Schema.makeFilter((record) => record.endIndex >= record.startIndex));
export type ReviewCommentContextRecord = typeof ReviewCommentContextRecord.Type;

export const MentionContextRecord = Schema.Struct({
  ...recordBase,
  kind: Schema.Literal("mention"),
  path: Schema.NonEmptyString.check(Schema.isMaxLength(2_048)),
});
export type MentionContextRecord = typeof MentionContextRecord.Type;

export const SkillContextRecord = Schema.Struct({
  ...recordBase,
  kind: Schema.Literal("skill"),
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(255)),
});
export type SkillContextRecord = typeof SkillContextRecord.Type;

export const ThreadContextRecord = Schema.Struct({
  ...recordBase,
  kind: Schema.Literal("thread"),
  environmentId: EnvironmentId,
  threadId: ThreadId,
  title: ContextLabel,
});
export type ThreadContextRecord = typeof ThreadContextRecord.Type;

/**
 * One of the user's machines (a T2 Code environment), mentioned so the agent
 * links it or works there. Only identity travels: the agent links it by id,
 * and the user's client supplies its addresses.
 */
export const EnvironmentContextRecord = Schema.Struct({
  ...recordBase,
  kind: Schema.Literal("environment"),
  environmentId: EnvironmentId,
});
export type EnvironmentContextRecord = typeof EnvironmentContextRecord.Type;

/**
 * An earlier assistant response the user is replying to. Only its identity and opening travel:
 * the agent rereads the rest by item id, so a reply costs the same however long the response is.
 */
export const ResponseContextRecord = Schema.Struct({
  ...recordBase,
  kind: Schema.Literal("response"),
  /** Where the response is and how it starts, as the reader saw it. */
  citation: AssistantCitation,
  itemId: TurnItemId,
  /** The subagents whose results that response reported on. */
  subagents: Schema.optional(
    Schema.Array(
      Schema.Struct({
        threadId: ThreadId,
        title: ContextLabel,
        /** Set when the subagent's thread lives on a linked environment. */
        environmentId: Schema.optional(EnvironmentId),
      }),
    ).check(Schema.isMaxLength(20)),
  ),
});
export type ResponseContextRecord = typeof ResponseContextRecord.Type;

// Provisional wire ceilings; capture traversal budgets belong to SpacesService.
export const SPACE_CONTEXT_LIMITS = {
  maxRecords: 8,
  maxSourcePages: 8,
  maxBlockIds: 100,
  maxTextChars: 16_000,
  maxTextBytes: 32_768,
  maxRecordBytes: 65_536,
  maxEnvelopeBytes: 524_288,
  maxEnvelopeTextBytes: 262_144,
} as const;

const utf8 = new TextEncoder();
const utf8Length = (text: string) => utf8.encode(text).byteLength;
const spaceIdBounds = Schema.makeFilter((id: string) => utf8Length(id) <= 128);
const spaceContextBase = {
  ...recordBase,
  environmentId: EnvironmentId.check(spaceIdBounds),
  spaceId: SpaceId.check(spaceIdBounds),
  pageId: SpacePageId.check(spaceIdBounds),
  title: ContextLabel,
};

const spaceSelectorBase = {
  ...recordBase,
  selection: Schema.Literal("current"),
  environmentId: EnvironmentId.check(spaceIdBounds),
  includeChildPages: Schema.Boolean,
} as const;

export const SpaceContextSelector = Schema.Union([
  Schema.Struct({
    ...spaceSelectorBase,
    kind: Schema.Literal("page"),
    pageId: SpacePageId.check(spaceIdBounds),
  }),
  Schema.Struct({
    ...spaceSelectorBase,
    kind: Schema.Literal("block"),
    blockId: SpaceBlockId.check(spaceIdBounds),
  }),
]);
export type SpaceContextSelector = typeof SpaceContextSelector.Type;

const SpaceContextSource = Schema.Struct({
  environmentId: EnvironmentId.check(spaceIdBounds),
  spaceId: SpaceId.check(spaceIdBounds),
  pageId: SpacePageId.check(spaceIdBounds),
  revision: NonNegativeInt,
  blockIds: Schema.Array(SpaceBlockId.check(spaceIdBounds)).check(
    Schema.isMaxLength(SPACE_CONTEXT_LIMITS.maxBlockIds),
  ),
});

export const SpaceContextSnapshot = Schema.Struct({
  version: Schema.Literal(1),
  includeChildPages: Schema.Boolean,
  truncated: Schema.Boolean,
  text: BoundedString(SPACE_CONTEXT_LIMITS.maxTextChars).check(
    Schema.makeFilter((text) => utf8Length(text) <= SPACE_CONTEXT_LIMITS.maxTextBytes),
  ),
  contentHash: Schema.String.check(Schema.isPattern(/^sha256:[a-f0-9]{64}$/)),
  sources: Schema.Array(SpaceContextSource).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(SPACE_CONTEXT_LIMITS.maxSourcePages),
  ),
}).check(
  Schema.makeFilter((snapshot) => {
    const pages = new Set(snapshot.sources.map((source) => source.pageId));
    const blocks = snapshot.sources.flatMap((source) => source.blockIds);
    return (
      (snapshot.includeChildPages || snapshot.sources.length === 1) &&
      pages.size === snapshot.sources.length &&
      blocks.length <= SPACE_CONTEXT_LIMITS.maxBlockIds &&
      new Set(blocks).size === blocks.length
    );
  }),
);
export type SpaceContextSnapshot = typeof SpaceContextSnapshot.Type;

const validSpaceContext = Schema.makeFilter(
  (record: {
    environmentId: EnvironmentId;
    spaceId: SpaceId;
    pageId: SpacePageId;
    snapshot: SpaceContextSnapshot;
  }) => {
    const first = record.snapshot.sources[0]!;
    return (
      first.pageId === record.pageId &&
      first.spaceId === record.spaceId &&
      record.snapshot.sources.every((source) => source.environmentId === record.environmentId) &&
      utf8Length(JSON.stringify(record)) <= SPACE_CONTEXT_LIMITS.maxRecordBytes
    );
  },
);

export const PageContextRecord = Schema.Struct({
  ...spaceContextBase,
  kind: Schema.Literal("page"),
  snapshot: SpaceContextSnapshot,
}).check(validSpaceContext);
export type PageContextRecord = typeof PageContextRecord.Type;

export const BlockContextRecord = Schema.Struct({
  ...spaceContextBase,
  kind: Schema.Literal("block"),
  blockId: SpaceBlockId.check(spaceIdBounds),
  resolvedBlockId: SpaceBlockId.check(spaceIdBounds),
  snapshot: SpaceContextSnapshot,
}).check(
  validSpaceContext,
  Schema.makeFilter((record) =>
    record.snapshot.sources[0]!.blockIds.includes(record.resolvedBlockId),
  ),
);
export type BlockContextRecord = typeof BlockContextRecord.Type;

export const SpaceContextCaptureInput = Schema.Struct({
  environmentId: EnvironmentId.check(spaceIdBounds),
  contextId: ComposerContextId,
  target: Schema.Union([
    Schema.Struct({ kind: Schema.Literal("page"), pageId: SpacePageId.check(spaceIdBounds) }),
    Schema.Struct({ kind: Schema.Literal("block"), blockId: SpaceBlockId.check(spaceIdBounds) }),
  ]),
  includeChildPages: Schema.optionalKey(Schema.Boolean),
});
export type SpaceContextCaptureInput = typeof SpaceContextCaptureInput.Type;
export const SpaceContextCaptureResult = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("captured"),
    record: Schema.Union([PageContextRecord, BlockContextRecord]),
  }),
  Schema.Struct({ status: Schema.Literals(["deleted", "unavailable"]) }),
]);
export type SpaceContextCaptureResult = typeof SpaceContextCaptureResult.Type;

const spaceEnvelopeWithinLimits = (records: readonly unknown[]) => {
  const spaces = records.filter(
    (record): record is { readonly kind: "page" | "block" } =>
      typeof record === "object" &&
      record !== null &&
      "kind" in record &&
      (record.kind === "page" || record.kind === "block"),
  );
  if (spaces.length > SPACE_CONTEXT_LIMITS.maxRecords) return false;
  try {
    let textBytes = 0;
    for (const record of spaces) {
      const snapshot = "snapshot" in record ? record.snapshot : null;
      if (
        typeof snapshot === "object" &&
        snapshot !== null &&
        "text" in snapshot &&
        typeof snapshot.text === "string"
      ) {
        textBytes += utf8Length(snapshot.text);
      }
      if (
        textBytes > SPACE_CONTEXT_LIMITS.maxEnvelopeTextBytes ||
        utf8Length(JSON.stringify(record)) > SPACE_CONTEXT_LIMITS.maxRecordBytes
      )
        return false;
    }
    return utf8Length(JSON.stringify(spaces)) <= SPACE_CONTEXT_LIMITS.maxEnvelopeBytes;
  } catch {
    return false;
  }
};

const isJson = Schema.is(Schema.Json);

/** Excludes known discriminators so malformed known records fail their own schema. */
export const UnknownContextRecord = Schema.Struct({
  ...recordBase,
  kind: ComposerContextKind.check(Schema.isPattern(KNOWN_KIND_PATTERN)),
  payload: Schema.Unknown.check(
    Schema.makeFilter((payload) => {
      let encoded: string | undefined;
      try {
        encoded = JSON.stringify(payload);
      } catch {
        return false;
      }
      return encoded !== undefined && encoded.length <= 64_000 && isJson(payload);
    }),
  ),
});
export type UnknownContextRecord = typeof UnknownContextRecord.Type;

export const KnownComposerContextRecord = Schema.Union([
  ImageContextRecord,
  FileContextRecord,
  TerminalContextRecord,
  ElementContextRecord,
  PreviewAnnotationContextRecord,
  ReviewCommentContextRecord,
  MentionContextRecord,
  SkillContextRecord,
  ThreadContextRecord,
  EnvironmentContextRecord,
  ResponseContextRecord,
  PageContextRecord,
  BlockContextRecord,
]);
export type KnownComposerContextRecord = typeof KnownComposerContextRecord.Type;

export const ComposerContextRecord = Schema.Union([
  ...KnownComposerContextRecord.members,
  UnknownContextRecord,
]);
export type ComposerContextRecord = typeof ComposerContextRecord.Type;

export const COMPOSER_CONTEXT_MAX_RECORDS = 200;
const COMPOSER_CONTEXT_MAX_SERIALIZED_CHARS = 16_000_000;

/**
 * Marks a user message as a guest's, sent by the owner. The message `text` keeps the attributed
 * form the agent reads; clients show `text` here with `name` beside it. Only the server sets it.
 */
export const GuestMessageAttribution = Schema.Struct({
  guestMessageId: GuestMessageId,
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(GUEST_NAME_MAX_LENGTH)),
  text: Schema.String.check(Schema.isMaxLength(GUEST_MESSAGE_MAX_LENGTH)),
  /** The link the guest used. Only that link's guest may load the message's files. */
  shareId: Schema.optional(GuestShareId),
});
export type GuestMessageAttribution = typeof GuestMessageAttribution.Type;

/** Structured context riding on a user message. Undecodable records are dropped, not fatal. */
export const OrchestrationMessageContext = Schema.Struct({
  version: Schema.Literal(1),
  guest: Schema.optional(GuestMessageAttribution),
  records: Schema.Array(Schema.Unknown)
    .check(
      Schema.isMaxLength(COMPOSER_CONTEXT_MAX_RECORDS),
      Schema.makeFilter(spaceEnvelopeWithinLimits),
      Schema.makeFilter((records) => {
        try {
          return JSON.stringify(records).length <= COMPOSER_CONTEXT_MAX_SERIALIZED_CHARS;
        } catch {
          return false;
        }
      }),
    )
    .pipe(Schema.decodeTo(ForwardCompatibleArray(ComposerContextRecord)))
    .check(
      Schema.makeFilter(
        (records) =>
          records.reduce(
            (bytes, record) =>
              bytes +
              ((record.kind === "page" || record.kind === "block") && "snapshot" in record
                ? utf8Length(record.snapshot.text)
                : 0),
            0,
          ) <= SPACE_CONTEXT_LIMITS.maxEnvelopeTextBytes,
      ),
      Schema.makeFilter(
        (records) => new Set(records.map((record) => record.contextId)).size === records.length,
      ),
    ),
});
export type OrchestrationMessageContext = typeof OrchestrationMessageContext.Type;

// Selectors never enter message records; copied snapshots retain their completed representation.
export const ComposerContextDraft = Schema.Struct({
  selectors: Schema.Array(SpaceContextSelector).check(
    Schema.isMaxLength(COMPOSER_CONTEXT_MAX_RECORDS),
  ),
  records: OrchestrationMessageContext.fields.records,
});
export type ComposerContextDraft = typeof ComposerContextDraft.Type;
