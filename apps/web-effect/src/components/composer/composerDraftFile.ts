import { createComposerDraftImageStorage } from "@t3tools/client-runtime/composer-draft-image-storage";
import { parseScopedProjectKey } from "@t3tools/client-runtime/environment";
import {
  EnvironmentContextRecord,
  ResponseContextRecord,
  ThreadContextRecord,
} from "@t3tools/contracts/composerContext";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import { PastedTextAttachmentSource, SnapShotSource } from "@t3tools/contracts/chatAttachment";
import { PreviewAnnotationPayloadSchema } from "@t3tools/contracts/ipc";
import {
  collectComposerContextReferences,
  formatComposerContextReference,
  replaceComposerContextReferences,
  threadContextRecord,
  toKindScopedComposerContextId,
} from "@t3tools/shared/composerContextReferences";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
  CitedContextRecord,
  type DraftContext,
  InteractionModeValue,
  ModelOptionSelection,
  RuntimeModeValue,
  type StashEntry,
  type StoredDraft,
  type StoredDraftFile,
  type ThreadMention,
} from "../../domain/composer/composerSchemas.ts";
import { readStoredText, storedKeys, writeStoredText } from "../../lib/storage.ts";
import { UploadedAttachment } from "../../model.ts";
import { ReviewCommentContext } from "../panel/reviewCommentContext.ts";
import { previewAnnotationContextRecord } from "../preview/previewAnnotation.ts";
import { terminalContextRecord } from "../terminal/terminalContext.ts";

// apps/web's composer drafts (`t3code:composer-drafts:v1`) and prompt stash
// (`t3code:prompt-stash:v2`), which both apps read and write, in apps/web's format. What apps/web
// has no concept for rides in optional slots it carries through unread (`uploadedImages`,
// `previews`, `contextRecords`, an image's `attachmentId`, a draft session's `extraModels`).

export const COMPOSER_DRAFTS_KEY = "t3code:composer-drafts:v1";
export const PROMPT_STASH_KEY = "t3code:prompt-stash:v2";
const COMPOSER_DRAFTS_VERSION = 9;
const PROMPT_STASH_VERSION = 2;
/** apps/web's MAX_STASH_ENTRIES. */
export const MAX_STASH_ENTRIES = 100;

type Json = Readonly<Record<string, unknown>>;

const isRecord = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const recordOf = (value: unknown): Json => (isRecord(value) ? value : {});
const arrayOf = (value: unknown): ReadonlyArray<unknown> => (Array.isArray(value) ? value : []);

const decodeFile = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);

/** Local storage as apps/web's picture entries need it: reads and writes throw when refused. */
const localArea = () => (typeof window === "undefined" ? null : window.localStorage);
const draftImages = createComposerDraftImageStorage(
  {
    getItem: (key) => localArea()?.getItem(key) ?? null,
    setItem: (key, value) => localArea()?.setItem(key, value),
    removeItem: (key) => localArea()?.removeItem(key),
    keys: storedKeys,
  },
  () => SecureRandom.uuidV4Unsafe(),
);

let cached: { readonly raw: string | null; readonly file: Json } | null = null;
let prunedImages = false;

/**
 * The drafts file as saved: `{ state, version }`, each picture read from the entry its draft
 * names; empty when there is none or it is unreadable.
 */
const readFile = (): Json => {
  const raw = readStoredText(COMPOSER_DRAFTS_KEY);
  if (cached !== null && cached.raw === raw) return cached.file;
  const file = raw === null ? {} : Option.getOrElse(decodeFile(raw), () => ({}));
  try {
    draftImages.restore(file);
  } catch {
    return {};
  }
  cached = { raw, file };
  if (raw !== null && !prunedImages) {
    prunedImages = true;
    try {
      draftImages.removeUnused();
    } catch {
      // Unused pictures only take space; the next page load tries again.
    }
  }
  return file;
};

/** The drafts file's `state`. */
export const readDraftsState = (): Json => recordOf(readFile().state);

/**
 * Rewrites the drafts file with `change` applied to its `state` as saved now, every field it
 * doesn't name kept, and each picture in an entry of its own as apps/web saves it; answers
 * whether storage took it.
 */
export const updateDraftsState = (change: (state: Json) => Json): boolean => {
  const file = readFile();
  const state = recordOf(file.state);
  const next = change(state);
  if (next === state) return true;
  const nextFile = {
    ...file,
    state: {
      draftsByThreadKey: {},
      draftThreadsByThreadKey: {},
      logicalProjectDraftThreadKeyByLogicalProjectKey: {},
      ...next,
    },
    version: file.version ?? COMPOSER_DRAFTS_VERSION,
  };
  const saved = draftImages.extract(nextFile.state);
  const text = JSON.stringify({ ...nextFile, state: saved.state });
  try {
    draftImages.write(COMPOSER_DRAFTS_KEY, text, saved.images);
  } catch {
    return false;
  }
  cached = { raw: text, file: nextFile };
  return true;
};

const DRAFT_PREFIX = "draft:";

/**
 * The key apps/web keeps a composer's draft under: a thread's scoped key, a draft session's id,
 * and others (a question's, a project's unsaved new thread) with their thread part scoped.
 */
export const storeKeyOf = (composerKey: string): string => {
  if (composerKey.startsWith(DRAFT_PREFIX)) return composerKey.slice(DRAFT_PREFIX.length);
  // This app's thread keys are `${environmentId}\u0000${threadId}`.
  return composerKey.replace(/^([^\u0000]+)\u0000([^:]+)/, "$1:$2");
};

/** The machine a composer's draft is on, which its thread mentions default to. */
const environmentOfKey = (composerKey: string, state: Json): string | null => {
  const separator = composerKey.indexOf("\u0000");
  if (separator > 0) return composerKey.slice(0, separator);
  if (composerKey.startsWith(DRAFT_PREFIX)) {
    const session = recordOf(recordOf(state.draftThreadsByThreadKey)[storeKeyOf(composerKey)]);
    return typeof session.environmentId === "string" ? session.environmentId : null;
  }
  if (composerKey.startsWith("new:")) {
    return parseScopedProjectKey(composerKey.slice("new:".length))?.environmentId ?? null;
  }
  return null;
};

/** The thread a composer's draft is for, which its terminal selections name. */
const threadOfKey = (composerKey: string, state: Json): string | null => {
  const separator = composerKey.indexOf("\u0000");
  if (separator > 0) return composerKey.slice(separator + 1).split(":")[0] ?? null;
  if (composerKey.startsWith(DRAFT_PREFIX)) {
    const session = recordOf(recordOf(state.draftThreadsByThreadKey)[storeKeyOf(composerKey)]);
    return typeof session.threadId === "string" ? session.threadId : null;
  }
  return null;
};

/** A composer's draft entry as saved, `{}` when there is none. */
export const draftEntryOf = (state: Json, composerKey: string): Json =>
  recordOf(recordOf(state.draftsByThreadKey)[storeKeyOf(composerKey)]);

const isEmptyArray = (value: unknown) => !Array.isArray(value) || value.length === 0;

/** apps/web drops a draft with nothing in it; so does this app. */
const isEmptyEntry = (entry: Json) =>
  (typeof entry.prompt !== "string" || entry.prompt.length === 0) &&
  ["attachments", "files", "terminalContexts", "previewAnnotations", "reviewComments"].every(
    (field) => isEmptyArray(entry[field]),
  ) &&
  ["threadContexts", "environmentContexts", "uploadedImages", "contextRecords"].every((field) =>
    isEmptyArray(entry[field]),
  ) &&
  entry.replyTo === undefined &&
  entry.activeProvider === undefined &&
  entry.modelSelectionByProvider === undefined &&
  entry.runtimeMode === undefined &&
  entry.interactionMode === undefined;

const without = (record: Json, keys: ReadonlyArray<string>): Json =>
  Object.fromEntries(Object.entries(record).filter(([key]) => !keys.includes(key)));

/** The state with the composer's entry changed; an emptied entry goes. */
export const withDraftEntry = (
  state: Json,
  composerKey: string,
  change: (entry: Json) => Json,
): Json => {
  const key = storeKeyOf(composerKey);
  const drafts = recordOf(state.draftsByThreadKey);
  const before = recordOf(drafts[key]);
  const after = change(before);
  if (after === before) return state;
  const { [key]: _previous, ...others } = drafts;
  return {
    ...state,
    draftsByThreadKey: isEmptyEntry(after)
      ? others
      : { ...others, [key]: { prompt: "", attachments: [], ...after } },
  };
};

/** Changes one composer's entry in the saved file; answers whether storage took it. */
export const updateDraftEntry = (composerKey: string, change: (entry: Json) => Json) =>
  updateDraftsState((state) => withDraftEntry(state, composerKey, change));

const SavedImage = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  mimeType: Schema.String,
  sizeBytes: Schema.Number,
  dataUrl: Schema.String,
  source: Schema.optional(SnapShotSource),
  attachmentId: Schema.optional(Schema.String),
  environmentId: Schema.optional(Schema.String),
});
const SavedFile = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  mimeType: Schema.String,
  sizeBytes: Schema.Number,
  attachmentId: Schema.optional(Schema.String),
  environmentId: Schema.optional(Schema.String),
  source: Schema.optional(PastedTextAttachmentSource),
});
const SavedUploadedImage = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  mimeType: Schema.String,
  sizeBytes: Schema.Number,
  source: Schema.optional(SnapShotSource),
  environmentId: Schema.optional(Schema.String),
});
const decodeImage = Schema.decodeUnknownOption(SavedImage);
const decodeFileEntry = Schema.decodeUnknownOption(SavedFile);
const decodeUploadedImage = Schema.decodeUnknownOption(SavedUploadedImage);
const decodeUploaded = Schema.decodeUnknownOption(UploadedAttachment);
const decodePreviews = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.String));

const each = <A>(value: unknown, parse: (entry: unknown) => Option.Option<A>): Array<A> =>
  arrayOf(value).flatMap((entry) => Option.toArray(parse(entry)));

const chipOf = (kind: "image" | "file", id: string) => toKindScopedComposerContextId(kind, id);

/** Every chip a staged file restores through: its own, as an image or a file. */
const stagedChips = (id: string) => [chipOf("image", id), chipOf("file", id)];

/**
 * The draft text, attachments and files of a saved entry or stash entry, as this app's composer
 * holds them. An upload keeps its upload, its chip renamed to the upload's id where apps/web named
 * it by its own; an image apps/web holds only as bytes is a staged file the composer uploads
 * again, and one without a chip gets one after the text.
 */
export const draftOfEntry = (entry: Json): StoredDraft => {
  const prompt = typeof entry.prompt === "string" ? entry.prompt : "";
  const attachments: Array<UploadedAttachment> = [];
  const imageBytes: Record<string, string> = {};
  const staged: Array<{ readonly kind: "image" | "file"; readonly file: StoredDraftFile }> = [];
  const renamed = new Map<string, ReturnType<typeof chipOf>>();
  const environment = (id: string | undefined) => (id === undefined ? {} : { environmentId: id });
  for (const image of each(entry.attachments, decodeImage)) {
    if (image.attachmentId !== undefined) {
      const uploaded = decodeUploaded({
        type: "image",
        id: image.attachmentId,
        name: image.name,
        mimeType: image.mimeType,
        sizeBytes: image.sizeBytes,
        ...(image.source === undefined ? {} : { source: image.source }),
        ...environment(image.environmentId),
      });
      if (Option.isSome(uploaded)) {
        attachments.push(uploaded.value);
        imageBytes[uploaded.value.id] = image.dataUrl;
        if (image.id !== image.attachmentId) {
          renamed.set(chipOf("image", image.id), chipOf("image", uploaded.value.id));
        }
        continue;
      }
    }
    staged.push({
      kind: "image",
      file: {
        id: image.id,
        name: image.name,
        mimeType: image.mimeType,
        sizeBytes: image.sizeBytes,
        replaces: stagedChips(image.id),
        dataUrl: image.dataUrl,
      },
    });
  }
  for (const image of each(entry.uploadedImages, decodeUploadedImage)) {
    Option.map(
      decodeUploaded({ type: "image", ...image }),
      (uploaded) => void attachments.push(uploaded),
    );
  }
  for (const file of each(entry.files, decodeFileEntry)) {
    const uploaded =
      file.attachmentId === undefined
        ? Option.none()
        : decodeUploaded({
            type: "file",
            id: file.attachmentId,
            name: file.name,
            mimeType: file.mimeType,
            sizeBytes: file.sizeBytes,
            ...(file.source === undefined ? {} : { source: file.source }),
            ...environment(file.environmentId),
          });
    if (Option.isSome(uploaded)) {
      attachments.push(uploaded.value);
      if (file.id !== uploaded.value.id) {
        renamed.set(chipOf("file", file.id), chipOf("file", uploaded.value.id));
      }
      continue;
    }
    staged.push({
      kind: "file",
      file: {
        id: file.id,
        name: file.name,
        mimeType: file.mimeType,
        sizeBytes: file.sizeBytes,
        replaces: stagedChips(file.id),
      },
    });
  }
  const text =
    renamed.size === 0
      ? prompt
      : replaceComposerContextReferences(prompt, (occurrence) => {
          const next = renamed.get(occurrence.contextId);
          return next === undefined
            ? occurrence.source
            : formatComposerContextReference({
                kind: occurrence.kind,
                contextId: next,
                label: occurrence.label,
              });
        });
  const cited = new Set<string>(
    collectComposerContextReferences(text).map((reference) => reference.contextId),
  );
  const kept = attachments;
  // This app restores a staged file through its chip, where apps/web shows a chipless image as a
  // tile; such an image gets its chip after the text.
  const chips = staged.flatMap(({ kind, file }) =>
    file.replaces.some((id) => cited.has(id))
      ? []
      : [
          formatComposerContextReference({
            kind,
            contextId: chipOf(kind, file.id),
            label: file.name,
          }),
        ],
  );
  const trimmed = text.replace(/\s+$/, "");
  const keptIds = new Set(kept.map((attachment) => attachment.id));
  const bytes = Object.fromEntries(Object.entries(imageBytes).filter(([id]) => keptIds.has(id)));
  const previews = Option.match(decodePreviews(entry.previews), {
    onNone: () => ({}),
    onSome: (all) => Object.fromEntries(Object.entries(all).filter(([id]) => keptIds.has(id))),
  });
  return {
    text:
      chips.length === 0 ? text : `${trimmed}${trimmed.length === 0 ? "" : " "}${chips.join(" ")} `,
    attachments: kept,
    ...(Object.keys(previews).length === 0 ? {} : { previews }),
    ...(Object.keys(bytes).length === 0 ? {} : { imageBytes: bytes }),
    ...(staged.length === 0 ? {} : { files: staged.map(({ file }) => file) }),
  };
};

/**
 * `draft` as apps/web saves a draft's text, images and files, with the slots that carry what it
 * has no concept for. A staged file's chips are renamed to its own, as apps/web names them.
 */
export const entryFieldsOfDraft = (draft: StoredDraft): Json => {
  const imageBytes = draft.imageBytes ?? {};
  const images: Array<Json> = [];
  const files: Array<Json> = [];
  const uploadedImages: Array<Json> = [];
  const renamed = new Map<string, string>();
  for (const attachment of draft.attachments) {
    const base = {
      id: attachment.id,
      name: attachment.name,
      mimeType: attachment.mimeType,
      sizeBytes: attachment.sizeBytes,
      ...(attachment.source === undefined ? {} : { source: attachment.source }),
    };
    const environment =
      attachment.environmentId === undefined ? {} : { environmentId: attachment.environmentId };
    if (attachment.type === "file") {
      files.push({ ...base, attachmentId: attachment.id, ...environment });
      continue;
    }
    const bytes = imageBytes[attachment.id];
    if (bytes === undefined) uploadedImages.push({ ...base, ...environment });
    else images.push({ ...base, dataUrl: bytes, attachmentId: attachment.id, ...environment });
  }
  for (const file of draft.files ?? []) {
    const kind = file.dataUrl === undefined ? "file" : "image";
    for (const chip of file.replaces) renamed.set(chip, file.id);
    const base = {
      id: file.id,
      name: file.name,
      mimeType: file.mimeType,
      sizeBytes: file.sizeBytes,
    };
    if (kind === "image") images.push({ ...base, dataUrl: file.dataUrl });
    else files.push(base);
  }
  const prompt =
    renamed.size === 0
      ? draft.text
      : replaceComposerContextReferences(draft.text, (occurrence) => {
          const id = renamed.get(occurrence.contextId);
          return id === undefined
            ? occurrence.source
            : formatComposerContextReference({
                kind: occurrence.kind,
                contextId: toKindScopedComposerContextId(occurrence.kind, id),
                label: occurrence.label,
              });
        });
  const previews = Object.fromEntries(
    Object.entries(draft.previews ?? {}).filter(([id]) =>
      draft.attachments.some((attachment) => attachment.id === id),
    ),
  );
  return {
    prompt,
    attachments: images,
    ...(files.length === 0 ? {} : { files }),
    ...(uploadedImages.length === 0 ? {} : { uploadedImages }),
    ...(Object.keys(previews).length === 0 ? {} : { previews }),
  };
};

const DRAFT_FIELDS = ["prompt", "attachments", "files", "uploadedImages", "previews"];

/** The entry with its text, images and files replaced by `draft`'s; null clears them. */
export const entryWithDraft = (entry: Json, draft: StoredDraft | null): Json => {
  const rest = without(entry, DRAFT_FIELDS);
  return draft === null ? rest : { ...rest, ...entryFieldsOfDraft(draft) };
};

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
const decodeCited = Schema.decodeUnknownOption(CitedContextRecord);
const encodeCited = Schema.encodeSync(CitedContextRecord);

const mentionOf = (record: ThreadContextRecord, home: string | null): ThreadMention => ({
  threadId: record.threadId,
  title: record.title,
  ...(record.environmentId === home ? {} : { environmentId: record.environmentId }),
});

/** The context records apps/web keeps natively beside a draft, as this app's composer holds them. */
const nativeAnnotations = (entry: Json): Array<CitedContextRecord> => [
  ...each(entry.terminalContexts, decodeTerminalContext).map((context) =>
    terminalContextRecord({ ...context, text: context.text ?? "" }),
  ),
  ...each(entry.previewAnnotations, decodePreviewAnnotation).map(previewAnnotationContextRecord),
  ...each(entry.environmentContexts, decodeEnvironmentContext),
];

const NATIVE_KINDS: ReadonlySet<string> = new Set([
  "terminal",
  "preview-annotation",
  "environment",
]);

/**
 * A draft's cited context. Where this app saved its records, they are read back exactly, less any
 * apps/web removed since (its own copy gone, or for a kind it keeps no copy of, its chip), with
 * what apps/web added after them.
 */
const contextOfEntry = (entry: Json, home: string | null): DraftContext => {
  const prompt = typeof entry.prompt === "string" ? entry.prompt : "";
  const cited = new Set<string>(collectComposerContextReferences(prompt).map((r) => r.contextId));
  const native = nativeAnnotations(entry);
  const nativeIds = new Set<string>(native.map((record) => record.contextId));
  const annotations = Array.isArray(entry.contextRecords)
    ? (() => {
        const saved = each(entry.contextRecords, decodeCited).filter((record) =>
          NATIVE_KINDS.has(record.kind)
            ? nativeIds.has(record.contextId)
            : cited.has(record.contextId),
        );
        const ids = new Set(saved.map((record) => record.contextId));
        return [...saved, ...native.filter((record) => !ids.has(record.contextId))];
      })()
    : native;
  return {
    annotations,
    threadMentions: each(entry.threadContexts, decodeThreadContext).map((record) =>
      mentionOf(record, home),
    ),
    replyTo: Option.getOrNull(decodeResponse(entry.replyTo)),
  };
};

const CONTEXT_FIELDS = [
  "terminalContexts",
  "previewAnnotations",
  "environmentContexts",
  "threadContexts",
  "replyTo",
  "contextRecords",
];

const producerIdOf = (contextId: string, kind: string) =>
  contextId.startsWith(`${kind}_`) ? contextId.slice(kind.length + 1) : contextId;

// apps/web stamps a selection when it is made; one made here before saving has no stamp.
const UNSTAMPED = "1970-01-01T00:00:00.000Z";

/** The entry with `context` saved as apps/web keeps it, and exactly in `contextRecords`. */
const entryWithContext = (
  entry: Json,
  context: DraftContext,
  home: string | null,
  thread: string | null,
): Json => {
  const rest = without(entry, CONTEXT_FIELDS);
  const savedTerminals = new Map(
    arrayOf(entry.terminalContexts).flatMap((value) =>
      isRecord(value) && typeof value.id === "string" ? [[value.id, value] as const] : [],
    ),
  );
  const savedAnnotations = new Map(
    each(entry.previewAnnotations, decodePreviewAnnotation).map((payload) => [payload.id, payload]),
  );
  const terminalContexts: Array<Json> = [];
  const previewAnnotations: Array<unknown> = [];
  const environmentContexts: Array<unknown> = [];
  for (const record of context.annotations) {
    if (record.kind === "terminal") {
      const id = producerIdOf(record.contextId, "terminal");
      const saved = savedTerminals.get(id);
      const threadId = typeof saved?.threadId === "string" ? saved.threadId : thread;
      // apps/web's selection names its thread; one this app holds without one stays in the slot.
      if (threadId === null) continue;
      terminalContexts.push({
        id,
        threadId,
        createdAt: typeof saved?.createdAt === "string" ? saved.createdAt : UNSTAMPED,
        terminalId: record.terminalId,
        terminalLabel: record.terminalLabel,
        lineStart: record.lineStart,
        lineEnd: record.lineEnd,
        text: record.text,
      });
    } else if (record.kind === "preview-annotation") {
      previewAnnotations.push(
        savedAnnotations.get(record.annotationId) ?? {
          id: record.annotationId,
          pageUrl: record.pageUrl,
          pageTitle: record.pageTitle,
          comment: record.comment,
          elements: [],
          regions: [],
          strokes: [],
          styleChanges: [],
          screenshot: null,
          createdAt: UNSTAMPED,
        },
      );
    } else if (record.kind === "environment") {
      environmentContexts.push(record);
    }
  }
  const threadContexts = context.threadMentions.flatMap((mention) => {
    const environmentId = mention.environmentId ?? home;
    return environmentId === null
      ? []
      : [
          threadContextRecord(
            { environmentId: EnvironmentId.make(environmentId), threadId: mention.threadId },
            mention.title,
          ),
        ];
  });
  return {
    ...rest,
    ...(terminalContexts.length === 0 ? {} : { terminalContexts }),
    ...(previewAnnotations.length === 0 ? {} : { previewAnnotations }),
    ...(environmentContexts.length === 0 ? {} : { environmentContexts }),
    ...(threadContexts.length === 0 ? {} : { threadContexts }),
    ...(context.replyTo === null ? {} : { replyTo: context.replyTo }),
    ...(context.annotations.length === 0
      ? {}
      : { contextRecords: context.annotations.map((record) => encodeCited(record)) }),
  };
};

/** A composer's saved context. */
export const readContext = (composerKey: string): DraftContext => {
  const state = readDraftsState();
  return contextOfEntry(draftEntryOf(state, composerKey), environmentOfKey(composerKey, state));
};

/** Saves a composer's context, as apps/web's persisted draft holds it. */
export const writeContext = (composerKey: string, context: DraftContext) =>
  updateDraftsState((state) =>
    withDraftEntry(state, composerKey, (entry) =>
      entryWithContext(
        entry,
        context,
        environmentOfKey(composerKey, state),
        threadOfKey(composerKey, state),
      ),
    ),
  );

const decodeReviewComment = Schema.decodeUnknownOption(ReviewCommentContext);

export const reviewCommentsOfEntry = (entry: Json): ReadonlyArray<ReviewCommentContext> =>
  each(entry.reviewComments, decodeReviewComment);

export const entryWithReviewComments = (
  entry: Json,
  comments: ReadonlyArray<ReviewCommentContext>,
): Json => {
  const rest = without(entry, ["reviewComments"]);
  return comments.length === 0 ? rest : { ...rest, reviewComments: comments };
};

const decodeRuntimeMode = Schema.decodeUnknownOption(RuntimeModeValue);
const decodeInteractionMode = Schema.decodeUnknownOption(InteractionModeValue);
const decodeSelection = Schema.decodeUnknownOption(ModelSelection);
const decodeOption = Schema.decodeUnknownOption(ModelOptionSelection);

export const runtimeModeOfEntry = (entry: Json): RuntimeModeValue | null =>
  Option.getOrNull(decodeRuntimeMode(entry.runtimeMode));

export const interactionModeOfEntry = (entry: Json): InteractionModeValue | null =>
  Option.getOrNull(decodeInteractionMode(entry.interactionMode));

/** The entry with its permission or interaction mode set; null removes it. */
export const entryWithMode = (
  entry: Json,
  field: "runtimeMode" | "interactionMode",
  mode: string | null,
): Json =>
  mode === null ? without(entry, [field]) : { ...without(entry, [field]), [field]: mode };

export interface SavedModelPick {
  readonly provider: string;
  readonly model: string;
  readonly options?: ReadonlyArray<ModelOptionSelection>;
  /** apps/web's `modelSelectionExplicit` false: seeded, not picked. */
  readonly seeded: boolean;
}

/** apps/web's draft model: the active provider's selection. */
export const modelPickOfEntry = (entry: Json): SavedModelPick | null => {
  if (typeof entry.activeProvider !== "string") return null;
  const selection = Option.getOrNull(
    decodeSelection(recordOf(entry.modelSelectionByProvider)[entry.activeProvider]),
  );
  if (selection === null) return null;
  const options = each(
    (recordOf(recordOf(entry.modelSelectionByProvider)[entry.activeProvider]) as Json).options,
    decodeOption,
  );
  return {
    provider: entry.activeProvider,
    model: selection.model,
    ...(options.length === 0 ? {} : { options }),
    seeded: entry.modelSelectionExplicit !== true,
  };
};

/** The entry with `pick` as its model; null drops the draft's model. */
export const entryWithModelPick = (entry: Json, pick: SavedModelPick | null): Json => {
  const rest = without(entry, [
    "activeProvider",
    "modelSelectionByProvider",
    "modelSelectionExplicit",
  ]);
  if (pick === null) return rest;
  return {
    ...rest,
    modelSelectionByProvider: {
      ...recordOf(entry.modelSelectionByProvider),
      [pick.provider]: {
        instanceId: pick.provider,
        model: pick.model,
        ...(pick.options === undefined || pick.options.length === 0
          ? {}
          : { options: pick.options }),
      },
    },
    activeProvider: pick.provider,
    ...(pick.seeded ? {} : { modelSelectionExplicit: true }),
  };
};

export interface StickyChoice {
  readonly provider: string;
  readonly model: string;
}

/** apps/web's sticky selection: the active provider's sticky model. */
export const readStickyModel = (): StickyChoice | null => {
  const state = readDraftsState();
  if (typeof state.stickyActiveProvider !== "string") return null;
  const selection = Option.getOrNull(
    decodeSelection(recordOf(state.stickyModelSelectionByProvider)[state.stickyActiveProvider]),
  );
  return selection === null
    ? null
    : { provider: state.stickyActiveProvider, model: selection.model };
};

export const writeStickyModel = (choice: StickyChoice) =>
  updateDraftsState((state) => {
    const byProvider = recordOf(state.stickyModelSelectionByProvider);
    const previous = recordOf(byProvider[choice.provider]);
    return {
      ...state,
      stickyActiveProvider: choice.provider,
      stickyModelSelectionByProvider: {
        ...byProvider,
        [choice.provider]: { ...previous, instanceId: choice.provider, model: choice.model },
      },
    };
  });

/** apps/web's stickyOptionsByModelByProvider, by this app's `modelKey` (`provider::model`). */
export const readStickyOptions = (): Record<string, ReadonlyArray<ModelOptionSelection>> =>
  Object.fromEntries(
    Object.entries(recordOf(readDraftsState().stickyOptionsByModelByProvider)).flatMap(
      ([provider, byModel]) =>
        Object.entries(recordOf(byModel)).flatMap(([model, options]) => {
          const decoded = each(options, decodeOption);
          return decoded.length === 0 ? [] : [[`${provider}::${model}`, decoded]];
        }),
    ),
  );

export const writeStickyOptions = (
  map: Readonly<Record<string, ReadonlyArray<ModelOptionSelection>>>,
) =>
  updateDraftsState((state) => {
    const byProvider: Record<string, Record<string, ReadonlyArray<ModelOptionSelection>>> = {};
    for (const [key, options] of Object.entries(map)) {
      const separator = key.indexOf("::");
      if (separator <= 0 || options.length === 0) continue;
      const provider = key.slice(0, separator);
      byProvider[provider] = { ...byProvider[provider], [key.slice(separator + 2)]: options };
    }
    return { ...state, stickyOptionsByModelByProvider: byProvider };
  });

/** A composer's saved text, attachments and files; null when it has none. */
export const readDraft = (composerKey: string): StoredDraft | null => {
  const entry = draftEntryOf(readDraftsState(), composerKey);
  if (entry.prompt === undefined) return null;
  const draft = draftOfEntry(entry);
  return draft.text.length === 0 &&
    draft.attachments.length === 0 &&
    (draft.files ?? []).length === 0
    ? null
    : draft;
};

/** The composer's saved text, attachments and files, or null when storage refuses the read. */
export const tryReadDraft = (composerKey: string): Option.Option<StoredDraft | null> => {
  try {
    window.localStorage.getItem(COMPOSER_DRAFTS_KEY);
  } catch {
    return Option.none();
  }
  return Option.some(readDraft(composerKey));
};

/** Every key a composer draft is saved under, as apps/web keys them. */
export const savedDraftKeys = (): ReadonlyArray<string> =>
  Object.keys(recordOf(readDraftsState().draftsByThreadKey));

/** Saves a composer's text, attachments and files; null clears them. */
export const writeDraft = (composerKey: string, draft: StoredDraft | null) =>
  updateDraftEntry(composerKey, (entry) => entryWithDraft(entry, draft));

/** Moves every part of a composer's draft to another key. */
export const moveDraftEntry = (from: string, to: string) =>
  updateDraftsState((state) => {
    const moved = draftEntryOf(state, from);
    if (Object.keys(moved).length === 0) return state;
    const home = environmentOfKey(to, state);
    const thread = threadOfKey(to, state);
    // Mentions and selections name the machine and thread they were made on.
    const context = contextOfEntry(moved, environmentOfKey(from, state));
    const cleared = withDraftEntry(state, from, () => ({}));
    return withDraftEntry(cleared, to, () => entryWithContext(moved, context, home, thread));
  });

/**
 * apps/web's clearComposerDraftsEnvironment: a removed machine's thread drafts, its draft
 * sessions and their drafts. Answers the composer keys that went, which this app keys as `draft:<id>`.
 */
export const clearDraftsOfEnvironment = (environmentId: string): ReadonlySet<string> => {
  const removed = new Set<string>();
  updateDraftsState((state) => {
    const sessions = recordOf(state.draftThreadsByThreadKey);
    const sessionIds = Object.keys(sessions).filter(
      (id) => recordOf(sessions[id]).environmentId === environmentId,
    );
    for (const id of sessionIds) removed.add(`${DRAFT_PREFIX}${id}`);
    const drafts = recordOf(state.draftsByThreadKey);
    const goes = (key: string) => sessionIds.includes(key) || key.startsWith(`${environmentId}:`);
    return {
      ...state,
      draftsByThreadKey: Object.fromEntries(Object.entries(drafts).filter(([key]) => !goes(key))),
      draftThreadsByThreadKey: without(sessions, sessionIds),
    };
  });
  return removed;
};

/** A new-thread draft session as NewThreadView keeps it, read by each reader's own schema. */
export interface SessionFields {
  readonly environmentId: string;
  readonly group?: unknown | undefined;
  readonly projectId: string | null;
  readonly scratch: boolean;
  readonly pickedModel: StickyChoice | null;
  readonly extraModels: ReadonlyArray<StickyChoice>;
  readonly interactionMode: string;
  readonly runtimeMode: string | null;
  /** Null follows the workspace default: apps/web's draft without `workspaceExplicit`. */
  readonly envMode: string | null;
  readonly selectedBranch: string | null;
  readonly startFromOrigin?: boolean | undefined;
  readonly worktreePath?: string | null | undefined;
  readonly worktreeRepositories?: ReadonlyArray<string> | null | undefined;
  readonly environmentSelection?: string | null | undefined;
  readonly loadBalancedEnvironmentId?: string | null | undefined;
  readonly threadId?: string | undefined;
  readonly checkoutPullRequest?: { readonly url: string | undefined; readonly branch: string };
}

// apps/web's draft session names its project; one waiting for its scratch project lives here for
// the page's life, until it has one.
const sessionsWithoutProject = new Map<string, SessionFields>();

const sessionOfEntries = (draftId: string, thread: Json, draft: Json): SessionFields | null => {
  if (
    typeof thread.environmentId !== "string" ||
    typeof thread.projectId !== "string" ||
    // A promoted draft was sent: its thread holds it now.
    isRecord(thread.promotedTo)
  ) {
    return null;
  }
  const pick = modelPickOfEntry(draft);
  const choiceOf = (value: unknown) =>
    Option.getOrNull(decodeSelection(value)) === null
      ? []
      : [
          {
            provider: String(recordOf(value).instanceId),
            model: String(recordOf(value).model),
          },
        ];
  const string = (value: unknown) => (typeof value === "string" ? value : null);
  return {
    environmentId: thread.environmentId,
    ...(thread.group === undefined ? {} : { group: thread.group }),
    projectId: thread.projectId,
    scratch: false,
    pickedModel: pick === null ? null : { provider: pick.provider, model: pick.model },
    extraModels: arrayOf(thread.extraModels).flatMap(choiceOf),
    interactionMode:
      interactionModeOfEntry(draft) ?? (thread.interactionMode === "plan" ? "plan" : "default"),
    runtimeMode: runtimeModeOfEntry(draft),
    // apps/web moves a draft onto a changed default unless its workspace was chosen.
    envMode:
      thread.workspaceExplicit === true || typeof thread.worktreePath === "string"
        ? thread.envMode === "worktree"
          ? "worktree"
          : "local"
        : null,
    selectedBranch: string(thread.branch),
    startFromOrigin: thread.startFromOrigin === true,
    worktreePath: string(thread.worktreePath),
    worktreeRepositories: Array.isArray(thread.worktreeRepositories)
      ? thread.worktreeRepositories.filter((path): path is string => typeof path === "string")
      : null,
    environmentSelection: string(thread.environmentSelection),
    loadBalancedEnvironmentId: string(thread.loadBalancedEnvironmentId),
    threadId: string(thread.threadId) ?? draftId,
    ...(isRecord(thread.checkoutPullRequest) &&
    typeof thread.checkoutPullRequest.url === "string" &&
    typeof thread.checkoutPullRequest.branch === "string"
      ? {
          checkoutPullRequest: {
            url: thread.checkoutPullRequest.url,
            branch: thread.checkoutPullRequest.branch,
          },
        }
      : {}),
  };
};

/** A draft session as saved; null when there is none. */
export const readSession = (draftId: string): SessionFields | null => {
  const pending = sessionsWithoutProject.get(draftId);
  if (pending !== undefined) return pending;
  const state = readDraftsState();
  return sessionOfEntries(
    draftId,
    recordOf(recordOf(state.draftThreadsByThreadKey)[draftId]),
    recordOf(recordOf(state.draftsByThreadKey)[draftId]),
  );
};

/** Every draft session saved, by draft id. */
export const listSessions = (): ReadonlyArray<readonly [string, SessionFields]> => {
  const state = readDraftsState();
  const drafts = recordOf(state.draftsByThreadKey);
  const saved = Object.entries(recordOf(state.draftThreadsByThreadKey)).flatMap(
    ([draftId, thread]) => {
      const session = sessionOfEntries(draftId, recordOf(thread), recordOf(drafts[draftId]));
      return session === null ? [] : [[draftId, session] as const];
    },
  );
  return [...saved, ...sessionsWithoutProject.entries()];
};

const nonNull = <K extends string, V>(key: K, value: V | null | undefined) =>
  value === null || value === undefined ? {} : ({ [key]: value } as Record<K, V>);

/** Saves a draft session as apps/web's draft thread and its draft's picks; null forgets it. */
export const writeSession = (draftId: string, session: SessionFields | null): boolean => {
  if (session !== null && session.projectId === null) {
    sessionsWithoutProject.set(draftId, session);
    return true;
  }
  sessionsWithoutProject.delete(draftId);
  return updateDraftsState((state) => {
    const threads = recordOf(state.draftThreadsByThreadKey);
    if (session === null) {
      if (threads[draftId] === undefined) return state;
      return { ...state, draftThreadsByThreadKey: without(threads, [draftId]) };
    }
    const previous = recordOf(threads[draftId]);
    const sameProject =
      previous.projectId === session.projectId && previous.environmentId === session.environmentId;
    const thread: Json = {
      ...without(previous, [
        "logicalProjectKey",
        "extraModels",
        "group",
        "checkoutPullRequest",
        "environmentSelection",
        "loadBalancedEnvironmentId",
        "worktreeRepositories",
        "workspaceExplicit",
      ]),
      ...(sameProject && typeof previous.logicalProjectKey === "string"
        ? { logicalProjectKey: previous.logicalProjectKey }
        : {}),
      threadId:
        session.threadId ?? (typeof previous.threadId === "string" ? previous.threadId : draftId),
      environmentId: session.environmentId,
      projectId: session.projectId,
      createdAt:
        typeof previous.createdAt === "string" ? previous.createdAt : new Date().toISOString(),
      runtimeMode:
        session.runtimeMode ??
        (typeof previous.runtimeMode === "string" ? previous.runtimeMode : "full-access"),
      interactionMode: session.interactionMode,
      branch: session.selectedBranch,
      worktreePath: session.worktreePath ?? null,
      // A draft following the default keeps the mode apps/web last resolved for it.
      envMode: (session.envMode ?? previous.envMode) === "worktree" ? "worktree" : "local",
      ...(session.envMode === null ? {} : { workspaceExplicit: true }),
      startFromOrigin: session.startFromOrigin === true,
      ...nonNull("environmentSelection", session.environmentSelection),
      ...nonNull("loadBalancedEnvironmentId", session.loadBalancedEnvironmentId),
      ...nonNull("worktreeRepositories", session.worktreeRepositories),
      ...nonNull("group", session.group),
      ...nonNull("checkoutPullRequest", session.checkoutPullRequest),
      ...(session.extraModels.length === 0
        ? {}
        : {
            extraModels: session.extraModels.map((choice) => ({
              instanceId: choice.provider,
              model: choice.model,
            })),
          }),
      promotedTo: isRecord(previous.promotedTo) ? previous.promotedTo : null,
    };
    const withThread = { ...state, draftThreadsByThreadKey: { ...threads, [draftId]: thread } };
    return withDraftEntry(withThread, `${DRAFT_PREFIX}${draftId}`, (entry) =>
      entryWithMode(
        entryWithMode(
          entryWithModelPick(
            entry,
            session.pickedModel === null ? null : { ...session.pickedModel, seeded: false },
          ),
          "runtimeMode",
          session.runtimeMode,
        ),
        "interactionMode",
        session.interactionMode,
      ),
    );
  });
};

/** A draft session's saved entries as text, so a discard's undo can put them back. */
export const readSessionText = (draftId: string): string | null => {
  const thread = recordOf(readDraftsState().draftThreadsByThreadKey)[draftId];
  return thread === undefined ? null : JSON.stringify(thread);
};

export const restoreSessionText = (draftId: string, text: string) =>
  updateDraftsState((state) =>
    Option.match(decodeFile(text), {
      onNone: () => state,
      onSome: (thread) => ({
        ...state,
        draftThreadsByThreadKey: { ...recordOf(state.draftThreadsByThreadKey), [draftId]: thread },
      }),
    }),
  );

const decodeStashFile = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);
const StashHead = Schema.Struct({
  id: Schema.String,
  createdAt: Schema.String,
  prompt: Schema.String,
  secretEnvironmentId: Schema.optional(EnvironmentId),
});
const decodeStashHead = Schema.decodeUnknownOption(StashHead);

/** apps/web's stash entry `records`: the cited context, as the message would send it. */
const stashContextOf = (records: unknown, prompt: string): DraftContext => {
  const list = arrayOf(records);
  const cited = new Set<string>(collectComposerContextReferences(prompt).map((r) => r.contextId));
  return {
    annotations: each(list, decodeCited).filter((record) => cited.has(record.contextId)),
    threadMentions: each(list, decodeThreadContext).map((record) => mentionOf(record, null)),
    replyTo: each(list, decodeResponse).at(-1) ?? null,
  };
};

const hasContext = (context: DraftContext) =>
  context.annotations.length > 0 || context.threadMentions.length > 0 || context.replyTo !== null;

const stashEntriesRaw = (): ReadonlyArray<unknown> | null => {
  const raw = readStoredText(PROMPT_STASH_KEY);
  if (raw === null) return [];
  return Option.match(decodeStashFile(raw), {
    onNone: () => null,
    onSome: (file) => arrayOf(recordOf(file.state).entries),
  });
};

/** A saved stash entry as this app holds it; null for one it can't read. */
export const stashEntryOf = (value: unknown): StashEntry | null =>
  Option.match(decodeStashHead(value), {
    onNone: () => null,
    onSome: (head) => {
      const entry = recordOf(value);
      const context = stashContextOf(entry.records, head.prompt);
      return {
        id: head.id,
        createdAt: head.createdAt,
        ...draftOfEntry(entry),
        ...(hasContext(context) ? { context } : {}),
        ...(head.secretEnvironmentId === undefined
          ? {}
          : { secretEnvironmentId: head.secretEnvironmentId }),
      };
    },
  });

/** The stash, newest first; entries this app can't read are left out. */
export const readStash = (): ReadonlyArray<StashEntry> =>
  (stashEntriesRaw() ?? []).flatMap((value) => {
    const entry = stashEntryOf(value);
    return entry === null ? [] : [entry];
  });

/** A stash entry as apps/web saves it. */
const stashFieldsOf = (entry: StashEntry): Json => {
  const context = entry.context;
  const records =
    context === undefined
      ? []
      : [
          ...context.annotations.map((record) => encodeCited(record)),
          ...context.threadMentions.flatMap((mention) =>
            mention.environmentId === undefined
              ? []
              : [
                  threadContextRecord(
                    { environmentId: mention.environmentId, threadId: mention.threadId },
                    mention.title,
                  ),
                ],
          ),
          ...(context.replyTo === null ? [] : [context.replyTo]),
        ];
  return {
    id: entry.id,
    createdAt: entry.createdAt,
    ...entryFieldsOfDraft(entry),
    ...(records.length === 0 ? {} : { records }),
    ...(entry.secretEnvironmentId === undefined
      ? {}
      : { secretEnvironmentId: entry.secretEnvironmentId }),
  };
};

/**
 * Saves the stash: entries this app holds as apps/web keeps them, and the ones apps/web keeps that
 * this app couldn't read left as they were.
 */
export const writeStash = (entries: ReadonlyArray<StashEntry>): boolean => {
  const saved = stashEntriesRaw() ?? [];
  const ours = new Set(entries.map((entry) => entry.id));
  const savedById = new Map(
    saved.flatMap((value) =>
      isRecord(value) && typeof value.id === "string" ? [[value.id, value] as const] : [],
    ),
  );
  const unread = saved.filter(
    (value) => stashEntryOf(value) === null && !ours.has(String(recordOf(value).id)),
  );
  const written = entries.map((entry) => ({
    droppedImageNames: [],
    // apps/web's own fields on an entry this app holds (dropped image names, pending counts) stay.
    ...without(recordOf(savedById.get(entry.id)), [...DRAFT_FIELDS, "records"]),
    ...stashFieldsOf(entry),
  }));
  return writeStoredText(
    PROMPT_STASH_KEY,
    JSON.stringify({
      version: PROMPT_STASH_VERSION,
      state: { entries: [...written, ...unread].slice(0, MAX_STASH_ENTRIES) },
    }),
  );
};
