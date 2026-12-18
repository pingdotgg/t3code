import { parseScopedThreadKey } from "@t3tools/client-runtime/environment";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import {
  EnvironmentContextRecord,
  EnvironmentId,
  PastedTextAttachmentSource,
  PreviewAnnotationPayloadSchema,
  ProjectId,
  ResponseContextRecord,
  ThreadContextRecord,
  ThreadId,
  type ComposerContextKind,
} from "@t3tools/contracts";
import {
  collectComposerContextReferences,
  formatComposerContextReference,
  replaceComposerContextReferences,
  toKindScopedComposerContextId,
} from "@t3tools/shared/composerContextReferences";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { DraftModelPick, DraftPick } from "../../components/composer/draftPicks.ts";
import { ReviewCommentContext } from "../../components/panel/reviewCommentContext.ts";
import { previewAnnotationContextRecord } from "../../components/preview/previewAnnotation.ts";
import { terminalContextRecord } from "../../components/terminal/terminalContext.ts";
import { UploadedAttachment } from "../../model.ts";
import { attachmentReference, modelKey } from "./composerLogic.ts";
import {
  CitedContextRecord,
  type DraftContext,
  InteractionModeValue,
  ModelChoice,
  ModelOptionSelection,
  RuntimeModeValue,
  type StashEntry,
  type StoredDraft,
  type StoredDraftFile,
} from "./composerSchemas.ts";

// Converters from what apps/web keeps in localStorage to this app's own draft storage, for users
// switching apps on the same origin. Each entry decodes on its own, so a bad one is just dropped.

const Rows = Schema.Record(Schema.String, Schema.Unknown);
const decodeEntries = Schema.decodeUnknownOption(Schema.Array(Schema.Unknown));

const each = <A>(value: unknown, parse: (entry: unknown) => Option.Option<A>): Array<A> =>
  Option.match(decodeEntries(value), {
    onNone: () => [],
    onSome: (entries) => entries.flatMap((entry) => Option.toArray(parse(entry))),
  });

/** apps/web's PersistedComposerImageAttachment: an image not uploaded yet, as its bytes. */
const AppsWebImage = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  mimeType: Schema.String,
  sizeBytes: Schema.Number,
  dataUrl: Schema.String,
});
const decodeImage = Schema.decodeUnknownOption(AppsWebImage);

/** apps/web's PersistedComposerDraftFileAttachment: its upload, or a marker to attach again. */
const AppsWebFile = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  mimeType: Schema.String,
  sizeBytes: Schema.Number,
  attachmentId: Schema.optional(Schema.String),
  environmentId: Schema.optional(Schema.String),
  source: Schema.optional(PastedTextAttachmentSource),
});
const decodeFile = Schema.decodeUnknownOption(AppsWebFile);
const decodeUploaded = Schema.decodeUnknownOption(UploadedAttachment);
const decodeReviewComment = Schema.decodeUnknownOption(ReviewCommentContext);
const decodeRuntimeMode = Schema.decodeUnknownOption(RuntimeModeValue);
const decodeInteractionMode = Schema.decodeUnknownOption(InteractionModeValue);
const decodeModelChoice = Schema.decodeUnknownOption(ModelChoice);
const decodeOptionSelection = Schema.decodeUnknownOption(ModelOptionSelection);

/** apps/web's PersistedTerminalContextDraft. */
const AppsWebTerminalContext = Schema.Struct({
  id: Schema.String,
  terminalId: Schema.String,
  terminalLabel: Schema.String,
  lineStart: Schema.Number,
  lineEnd: Schema.Number,
  text: Schema.optional(Schema.String),
});
const decodeTerminalContext = Schema.decodeUnknownOption(AppsWebTerminalContext);
const decodePreviewAnnotation = Schema.decodeUnknownOption(PreviewAnnotationPayloadSchema);
const decodeThreadContext = Schema.decodeUnknownOption(ThreadContextRecord);
const decodeEnvironmentContext = Schema.decodeUnknownOption(EnvironmentContextRecord);
const decodeResponse = Schema.decodeUnknownOption(ResponseContextRecord);

/**
 * The context records apps/web keeps beside a draft or stash entry, as this app's composer
 * holds them: terminal excerpts, preview annotations and machines as records, threads as mentions.
 */
const contextOf = (input: {
  readonly terminalContexts?: unknown;
  readonly previewAnnotations?: unknown;
  readonly threadContexts?: unknown;
  readonly environmentContexts?: unknown;
  readonly replyTo?: unknown;
}): DraftContext => ({
  annotations: [
    ...each(input.terminalContexts, decodeTerminalContext).map((context) =>
      terminalContextRecord({ ...context, text: context.text ?? "" }),
    ),
    ...each(input.previewAnnotations, decodePreviewAnnotation).map(previewAnnotationContextRecord),
    ...each(input.environmentContexts, decodeEnvironmentContext),
  ],
  threadMentions: each(input.threadContexts, decodeThreadContext).map((record) => ({
    threadId: record.threadId,
    title: record.title,
    environmentId: record.environmentId,
  })),
  replyTo: Option.getOrNull(decodeResponse(input.replyTo)),
});

const decodeCited = Schema.decodeUnknownOption(CitedContextRecord);

/** apps/web's stash entry `records`, which hold the cited context as sent records. */
const stashContextOf = (records: unknown): DraftContext => {
  const list = each(records, (record) => Option.some(record));
  return {
    annotations: list.flatMap((record) => Option.toArray(decodeCited(record))),
    threadMentions: list.flatMap((record) =>
      Option.toArray(decodeThreadContext(record)).map((thread) => ({
        threadId: thread.threadId,
        title: thread.title,
        environmentId: thread.environmentId,
      })),
    ),
    replyTo: list.flatMap((record) => Option.toArray(decodeResponse(record))).at(-1) ?? null,
  };
};

const hasContext = (context: DraftContext) =>
  context.annotations.length > 0 || context.threadMentions.length > 0 || context.replyTo !== null;

/** apps/web's PersistedComposerThreadDraftState, each field checked where it is used. */
const AppsWebDraft = Schema.Struct({
  prompt: Schema.optional(Schema.Unknown),
  attachments: Schema.optional(Schema.Unknown),
  files: Schema.optional(Schema.Unknown),
  reviewComments: Schema.optional(Schema.Unknown),
  terminalContexts: Schema.optional(Schema.Unknown),
  previewAnnotations: Schema.optional(Schema.Unknown),
  threadContexts: Schema.optional(Schema.Unknown),
  environmentContexts: Schema.optional(Schema.Unknown),
  replyTo: Schema.optional(Schema.Unknown),
  runtimeMode: Schema.optional(Schema.Unknown),
  interactionMode: Schema.optional(Schema.Unknown),
  activeProvider: Schema.optional(Schema.Unknown),
  modelSelectionByProvider: Schema.optional(Schema.Unknown),
  modelSelectionExplicit: Schema.optional(Schema.Unknown),
});
type AppsWebDraft = typeof AppsWebDraft.Type;
const decodeDraft = Schema.decodeUnknownOption(AppsWebDraft);

/** apps/web's PersistedDraftThreadState: a new-thread draft session. */
const AppsWebDraftSession = Schema.Struct({
  threadId: ThreadId,
  environmentId: EnvironmentId,
  projectId: ProjectId,
  environmentSelection: Schema.optional(Schema.Literals(["auto", "manual"])),
  loadBalancedEnvironmentId: Schema.optional(Schema.NullOr(EnvironmentId)),
  runtimeMode: RuntimeModeValue,
  interactionMode: InteractionModeValue,
  branch: Schema.NullOr(Schema.String),
  worktreePath: Schema.NullOr(Schema.String),
  envMode: Schema.Literals(["local", "worktree"]),
  startFromOrigin: Schema.optional(Schema.Boolean),
  worktreeRepositories: Schema.optional(Schema.Array(Schema.String)),
  promotedTo: Schema.optional(Schema.NullOr(Schema.Unknown)),
});
const decodeSession = Schema.decodeUnknownOption(AppsWebDraftSession);

const AppsWebComposerDrafts = Schema.fromJsonString(
  Schema.Struct({
    state: Schema.Struct({
      draftsByThreadKey: Schema.optional(Rows),
      draftThreadsByThreadKey: Schema.optional(Rows),
      stickyActiveProvider: Schema.optional(Schema.Unknown),
      stickyModelSelectionByProvider: Schema.optional(Schema.Unknown),
      stickyOptionsByModelByProvider: Schema.optional(Rows),
    }),
  }),
);
const decodeComposerDrafts = Schema.decodeUnknownOption(AppsWebComposerDrafts);

const ModelSelection = Schema.Struct({ model: Schema.String });
const decodeSelections = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.Unknown));
const decodeSelection = Schema.decodeUnknownOption(ModelSelection);
const decodeSelectionOptions = Schema.decodeUnknownOption(
  Schema.Struct({ options: Schema.optional(Schema.Unknown) }),
);

/** apps/web's draft model: the active provider's selection. */
const modelOf = (activeProvider: unknown, selections: unknown): ModelChoice | null => {
  if (typeof activeProvider !== "string") return null;
  return Option.getOrNull(
    decodeSelections(selections).pipe(
      Option.flatMap((byProvider) => decodeSelection(byProvider[activeProvider])),
      Option.flatMap(({ model }) => decodeModelChoice({ provider: activeProvider, model })),
    ),
  );
};

/** apps/web's draft model pick with the traits picked for it. */
const pickOf = (activeProvider: unknown, selections: unknown): DraftModelPick | null => {
  const choice = modelOf(activeProvider, selections);
  if (choice === null) return null;
  const options = Option.match(decodeSelections(selections), {
    onNone: () => [],
    onSome: (byProvider) =>
      Option.match(decodeSelectionOptions(byProvider[choice.provider]), {
        onNone: () => [],
        onSome: (selection) => each(selection.options, decodeOptionSelection),
      }),
  });
  return options.length === 0 ? choice : { ...choice, options };
};

interface Staged {
  readonly kind: ComposerContextKind;
  readonly file: StoredDraftFile;
}

/**
 * apps/web's images upload only at send, so each becomes a staged file with its bytes, which the
 * composer uploads again when the draft loads. An uploaded file keeps its upload, its chip renamed
 * to the upload's id; a file apps/web lost the bytes of waits to be attached again.
 */
const convertPrompt = (
  prompt: string,
  imagesValue: unknown,
  filesValue: unknown,
): Pick<StoredDraft, "text" | "attachments" | "files"> => {
  const attachments: Array<UploadedAttachment> = [];
  const staged: Array<Staged> = [];
  const renamed = new Map<string, string>();
  for (const image of each(imagesValue, decodeImage)) {
    staged.push({
      kind: "image",
      file: {
        id: image.id,
        name: image.name,
        mimeType: image.mimeType,
        sizeBytes: image.sizeBytes,
        replaces: [toKindScopedComposerContextId("image", image.id)],
        dataUrl: image.dataUrl,
      },
    });
  }
  for (const file of each(filesValue, decodeFile)) {
    const chip = toKindScopedComposerContextId("file", file.id);
    const uploaded =
      file.attachmentId === undefined || file.environmentId === undefined
        ? Option.none()
        : decodeUploaded({
            type: "file",
            id: file.attachmentId,
            name: file.name,
            mimeType: file.mimeType,
            sizeBytes: file.sizeBytes,
            environmentId: file.environmentId,
            ...(file.source === undefined ? {} : { source: file.source }),
          });
    if (Option.isSome(uploaded)) {
      attachments.push(uploaded.value);
      renamed.set(chip, attachmentReference(uploaded.value));
      continue;
    }
    staged.push({
      kind: "file",
      file: {
        id: file.id,
        name: file.name,
        mimeType: file.mimeType,
        sizeBytes: file.sizeBytes,
        replaces: [chip],
      },
    });
  }
  const text =
    renamed.size === 0
      ? prompt
      : replaceComposerContextReferences(
          prompt,
          (occurrence) => renamed.get(occurrence.contextId) ?? occurrence.source,
        );
  // This app restores a staged file through its chip, where apps/web shows a chipless image as a
  // tile; such an image gets its chip after the text.
  const cited = new Set<string>(
    collectComposerContextReferences(text).map((reference) => reference.contextId),
  );
  const chips = staged.flatMap(({ kind, file }) =>
    file.replaces.some((id) => cited.has(id))
      ? []
      : [
          formatComposerContextReference({
            kind,
            contextId: toKindScopedComposerContextId(kind, file.id),
            label: file.name,
          }),
        ],
  );
  const trimmed = text.replace(/\s+$/, "");
  return {
    text:
      chips.length === 0 ? text : `${trimmed}${trimmed.length === 0 ? "" : " "}${chips.join(" ")} `,
    attachments,
    ...(staged.length === 0 ? {} : { files: staged.map(({ file }) => file) }),
  };
};

/** NewThreadView's stored DraftSession, encoded. */
export interface ImportedDraftSession {
  readonly environmentId: string;
  readonly projectId: string;
  readonly scratch: false;
  readonly pickedModel: ModelChoice | null;
  readonly extraModels: ReadonlyArray<ModelChoice>;
  readonly interactionMode: InteractionModeValue;
  readonly runtimeMode: RuntimeModeValue;
  readonly envMode: "local" | "worktree";
  readonly selectedBranch: string | null;
  readonly startFromOrigin: boolean;
  readonly worktreePath: string | null;
  readonly worktreeRepositories: ReadonlyArray<string> | null;
  readonly environmentSelection: "auto" | "manual" | null;
  readonly loadBalancedEnvironmentId: string | null;
  readonly threadId: string;
}

export interface ImportedComposerDrafts {
  /** Drafts by this app's composer key: a thread's `threadKey`, or `draft:<draftId>`. */
  readonly drafts: ReadonlyArray<readonly [string, StoredDraft]>;
  /** Draft sessions by draft id, which apps/web's `/draft/<id>` routes keep naming. */
  readonly sessions: ReadonlyArray<readonly [string, ImportedDraftSession]>;
  /** Cited context by composer key. */
  readonly contexts: ReadonlyArray<readonly [string, DraftContext]>;
  /** Review comments by composer key. */
  readonly reviewComments: ReadonlyArray<readonly [string, ReadonlyArray<ReviewCommentContext>]>;
  /** Thread composers' permission picks, by `threadKey`. */
  readonly runtimeModes: Readonly<Record<string, RuntimeModeValue>>;
  /** Thread composers' model picks and interaction modes, by `threadKey`. */
  readonly picks: Readonly<Record<string, DraftPick>>;
  readonly stickyModel: ModelChoice | null;
  /** apps/web's stickyOptionsByModelByProvider, by this app's `modelKey`. */
  readonly stickyOptions: Readonly<Record<string, ReadonlyArray<ModelOptionSelection>>>;
}

const EMPTY_IMPORT: ImportedComposerDrafts = {
  drafts: [],
  contexts: [],
  sessions: [],
  reviewComments: [],
  runtimeModes: {},
  picks: {},
  stickyModel: null,
  stickyOptions: {},
};

// apps/web's question attachment drafts and queued-message edits live in its composer store
// too; this app keeps neither across a reload.
const isTransientDraftKey = (key: string) =>
  key.startsWith("queued-edit:") || /^[^:]*:question-/.test(key);

const sessionOf = (
  session: typeof AppsWebDraftSession.Type,
  draft: AppsWebDraft | undefined,
): ImportedDraftSession => ({
  environmentId: session.environmentId,
  projectId: session.projectId,
  scratch: false,
  pickedModel: modelOf(draft?.activeProvider, draft?.modelSelectionByProvider),
  extraModels: [],
  interactionMode: Option.getOrElse(
    decodeInteractionMode(draft?.interactionMode),
    () => session.interactionMode,
  ),
  runtimeMode: Option.getOrElse(decodeRuntimeMode(draft?.runtimeMode), () => session.runtimeMode),
  envMode: session.envMode,
  selectedBranch: session.branch,
  startFromOrigin: session.startFromOrigin ?? false,
  worktreePath: session.worktreePath,
  worktreeRepositories: session.worktreeRepositories ?? null,
  environmentSelection: session.environmentSelection ?? null,
  loadBalancedEnvironmentId: session.loadBalancedEnvironmentId ?? null,
  threadId: session.threadId,
});

/**
 * apps/web's `t3code:composer-drafts:v1` (zustand persist, `{ state, version }`): unsent thread
 * drafts, new-thread draft sessions and their drafts, review comments, a thread draft's
 * permission pick, and the sticky model.
 */
export const convertAppsWebComposerDrafts = (raw: string): ImportedComposerDrafts => {
  const stored = decodeComposerDrafts(raw);
  if (Option.isNone(stored)) return EMPTY_IMPORT;
  const { state } = stored.value;
  const draftRows = new Map(
    Object.entries(state.draftsByThreadKey ?? {}).flatMap(([key, value]) =>
      Option.match(decodeDraft(value), { onNone: () => [], onSome: (draft) => [[key, draft]] }),
    ),
  );
  const sessionKeys = new Set(Object.keys(state.draftThreadsByThreadKey ?? {}));
  const sessions = Object.entries(state.draftThreadsByThreadKey ?? {}).flatMap(
    ([draftId, value]): Array<readonly [string, ImportedDraftSession]> =>
      Option.match(decodeSession(value), {
        onNone: () => [],
        // A promoted draft was sent: its thread holds it now.
        onSome: (session) =>
          session.promotedTo === undefined || session.promotedTo === null
            ? [[draftId, sessionOf(session, draftRows.get(draftId))]]
            : [],
      }),
  );
  const keptSessions = new Set(sessions.map(([draftId]) => draftId));
  const drafts: Array<readonly [string, StoredDraft]> = [];
  const reviewComments: Array<readonly [string, ReadonlyArray<ReviewCommentContext>]> = [];
  const contexts: Array<readonly [string, DraftContext]> = [];
  const runtimeModes: Record<string, RuntimeModeValue> = {};
  const picks: Record<string, DraftPick> = {};
  for (const [key, draft] of draftRows) {
    if (isTransientDraftKey(key)) continue;
    const ref = sessionKeys.has(key) ? null : parseScopedThreadKey(key);
    if (ref === null && !keptSessions.has(key)) continue;
    const composerKey = ref === null ? `draft:${key}` : threadKey(ref);
    if (typeof draft.prompt === "string") {
      const converted = convertPrompt(draft.prompt, draft.attachments, draft.files);
      if (converted.text.length > 0 || converted.attachments.length > 0) {
        drafts.push([composerKey, converted]);
      }
    }
    const context = contextOf(draft);
    if (hasContext(context)) contexts.push([composerKey, context]);
    const comments = each(draft.reviewComments, decodeReviewComment);
    if (comments.length > 0) reviewComments.push([composerKey, comments]);
    if (ref !== null) {
      const mode = decodeRuntimeMode(draft.runtimeMode);
      if (Option.isSome(mode)) runtimeModes[composerKey] = mode.value;
      // A seeded pick is kept marked as one: whether it applies depends on whether the thread
      // has started, which only the thread view knows (apps/web's draftModelSelectionApplies).
      const picked = pickOf(draft.activeProvider, draft.modelSelectionByProvider);
      const model =
        picked === null || draft.modelSelectionExplicit === true
          ? picked
          : { ...picked, seeded: true };
      const interactionMode = Option.getOrNull(decodeInteractionMode(draft.interactionMode));
      if (model !== null || interactionMode !== null) {
        picks[composerKey] = {
          ...(model === null ? {} : { model }),
          ...(interactionMode === null ? {} : { interactionMode }),
        };
      }
    }
  }
  return {
    drafts,
    contexts,
    sessions,
    reviewComments,
    runtimeModes,
    picks,
    stickyModel: modelOf(state.stickyActiveProvider, state.stickyModelSelectionByProvider),
    stickyOptions: Object.fromEntries(
      Object.entries(state.stickyOptionsByModelByProvider ?? {}).flatMap(([provider, byModel]) =>
        Option.match(decodeSelections(byModel), {
          onNone: () => [],
          onSome: (models) =>
            Object.entries(models).flatMap(([model, options]) => {
              const decoded = each(options, decodeOptionSelection);
              return decoded.length === 0 ? [] : [[modelKey(provider, model), decoded]];
            }),
        }),
      ),
    ),
  };
};

const AppsWebStashEntry = Schema.Struct({
  id: Schema.String,
  createdAt: Schema.String,
  prompt: Schema.String,
  attachments: Schema.optional(Schema.Unknown),
  files: Schema.optional(Schema.Unknown),
  records: Schema.optional(Schema.Unknown),
  secretEnvironmentId: Schema.optional(EnvironmentId),
});
const decodeStashEntry = Schema.decodeUnknownOption(AppsWebStashEntry);
const decodeStash = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({ state: Schema.Struct({ entries: Schema.Array(Schema.Unknown) }) }),
  ),
);

/**
 * apps/web's `t3code:prompt-stash:v2` (`{ version, state: { entries } }`); apps/web deletes its
 * v1 key unread. An entry's context records come along as the context its chips cite.
 */
export const convertAppsWebPromptStash = (raw: string): ReadonlyArray<StashEntry> =>
  Option.match(decodeStash(raw), {
    onNone: () => [],
    onSome: ({ state }) =>
      state.entries.flatMap((value) =>
        Option.match(decodeStashEntry(value), {
          onNone: () => [],
          onSome: (entry) => {
            const context = stashContextOf(entry.records);
            return [
              {
                id: entry.id,
                createdAt: entry.createdAt,
                ...convertPrompt(entry.prompt, entry.attachments, entry.files),
                ...(hasContext(context) ? { context } : {}),
                ...(entry.secretEnvironmentId === undefined
                  ? {}
                  : { secretEnvironmentId: entry.secretEnvironmentId }),
              },
            ];
          },
        }),
      ),
  });
