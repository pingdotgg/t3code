import {
  composerFileAttachmentMimeType,
  composerImageDedupKey,
  rememberComposerImageBytes,
} from "./components/chat/composerAttachmentFiles";
import { elementContextToPreviewAnnotation } from "./lib/elementContext";
import {
  ResponseContextRecord,
  ElementContextDetails,
  DEFAULT_MODEL,
  DEFAULT_MODEL_BY_PROVIDER,
  defaultInstanceIdForDriver,
  type ComposerContextKind,
  EnvironmentId,
  ModelSelection,
  ProjectId,
  ProviderInstanceId,
  ProviderInteractionMode,
  ProviderDriverKind,
  ProviderOptionSelection,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  ProviderOptionSelections,
  PreviewAnnotationPayloadSchema,
  PastedTextAttachmentSource,
  type PreviewAnnotationPayload,
  RuntimeMode,
  RunId,
  ThreadContextRecord,
  EnvironmentContextRecord,
  type ServerProvider,
  type ScopedProjectRef,
  type ScopedThreadRef,
  ThreadId,
  SnapShotSource,
} from "@t3tools/contracts";
import {
  parseScopedProjectKey,
  parseScopedThreadKey,
  scopedProjectKey,
  scopeProjectRef,
  scopedThreadKey,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import * as Schema from "effect/Schema";
import * as Equal from "effect/Equal";
import * as Effect from "effect/Effect";
import { DeepMutable } from "effect/Types";
import {
  createModelSelection,
  draftModelPickMatchesThread,
  normalizeCustomModelSlug,
  normalizeModelSlug,
} from "@t3tools/shared/model";
import { AsyncResult, Atom, type AtomRegistry } from "effect/reactivity";
import * as Option from "effect/Option";
import type {
  EnvironmentShellState,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import { waitForDraftHeroTransition } from "./components/chat/draftHeroTransition";
import { readThreadPreviewState } from "./previewStateStore";
import {
  readInstanceCustomModels,
  resolveAppModelSelection,
  resolveAppModelSelectionForInstance,
} from "./modelSelection";
import {
  DEFAULT_INTERACTION_MODE,
  DEFAULT_RUNTIME_MODE,
  type ChatFileAttachment,
  type ChatImageAttachment,
  videoMimeType,
} from "./types";
import {
  type TerminalContextDraft,
  migrateLegacyTerminalContextPlaceholders,
  normalizeTerminalContextText,
} from "./lib/terminalContext";
import {
  appendInlineContextReference,
  collectInlineContextIds,
  type ComposerContextReference,
  ensureInlineContextReferences,
  formatInlineContextReference,
  removeInlineContextReference,
} from "./lib/composerContextReferences";
import {
  fileContextReference,
  previewAnnotationContextId,
  previewAnnotationContextReference,
  reviewCommentContextId,
  reviewCommentContextReference,
  terminalContextReference,
  threadContextReference,
  environmentContextReference,
} from "./lib/composerContextRecords";
import { create } from "zustand";
import { persist, type PersistStorage, type StorageValue } from "zustand/middleware";
import { useShallow } from "zustand/react/shallow";
import { draftModelSelectionApplies } from "./lib/chatThreadActions";
import { randomUUID } from "./lib/utils";
import {
  createDeferredStorage,
  createMemoryStorage,
  resolveStorage,
  type StateStorage,
} from "./lib/storage";
import { getDefaultServerModel } from "./providerModels";
import { carryDisplacedCustomAnswerIntoPrompt } from "./pendingUserInput";
import {
  collectComposerContextReferences,
  replaceComposerContextReferences,
  toComposerContextId,
  toKindScopedComposerContextId,
} from "@t3tools/shared/composerContextReferences";
import { UnifiedSettings } from "@t3tools/contracts/settings";

const isElementContextDetails = Schema.is(ElementContextDetails);
import { ReviewCommentContextSchema, type ReviewCommentContext } from "./reviewCommentContext";
const isRuntimeMode = Schema.is(RuntimeMode);
const isProviderDriverKind = Schema.is(ProviderDriverKind);
const isReviewCommentContext = Schema.is(ReviewCommentContextSchema);
const isThreadContextRecord = Schema.is(ThreadContextRecord);
const isEnvironmentContextRecord = Schema.is(EnvironmentContextRecord);
const isSnapShotSource = Schema.is(SnapShotSource);
const isPreviewAnnotationPayload = Schema.is(PreviewAnnotationPayloadSchema);
const isResponseContextRecord = Schema.is(ResponseContextRecord);

export const COMPOSER_DRAFT_STORAGE_KEY = "t3code:composer-drafts:v1";
const COMPOSER_DRAFT_STORAGE_VERSION = 9;
const DraftThreadEnvModeSchema = Schema.Literals(["local", "worktree"]);
export type DraftThreadEnvMode = typeof DraftThreadEnvModeSchema.Type;

export const DraftId = Schema.String.pipe(Schema.brand("DraftId"));
export type DraftId = typeof DraftId.Type;

const COMPOSER_PERSIST_DEBOUNCE_MS = 300;

type ComposerPersistState =
  | { capturedState: ComposerDraftStoreState }
  | PersistedComposerDraftStoreState;

function acquireComposerDraftStorage(): {
  readonly storage: StateStorage;
  readonly isDurable: boolean;
} {
  try {
    const candidate =
      typeof window !== "undefined" && "localStorage" in window
        ? window.localStorage
        : typeof localStorage !== "undefined"
          ? localStorage
          : undefined;
    const storage = resolveStorage(candidate);
    return {
      storage,
      isDurable: candidate !== null && candidate !== undefined && storage === candidate,
    };
  } catch {
    return { storage: createMemoryStorage(), isDurable: false };
  }
}

const { storage: composerDraftBaseStorage, isDurable: composerDraftStorageIsDurable } =
  acquireComposerDraftStorage();

const EMPTY_PERSISTED_THREAD_DRAFT: PersistedComposerThreadDraftState = {
  prompt: "",
  attachments: [],
};

interface ComposerDraftWrite {
  readonly text: string;
  readonly merged: PersistedComposerDraftStoreState;
}
interface PendingComposerDraftWrite extends ComposerDraftWrite {
  /** This tab's own state as of the write; entries it still matches were not edited here. */
  readonly local: PersistedComposerDraftStoreState;
  readonly protectedConflictKeys: ReadonlySet<string>;
}
let composerDraftMergeBaseline: PersistedComposerDraftStoreState | null = null;
let composerDraftLastWrite: ComposerDraftWrite | null = null;
let composerDraftPendingWrite: PendingComposerDraftWrite | null = null;

interface PendingDisplacedPromptDelta {
  readonly expectedPrompt: string;
  readonly localPromptBeforeDelta: string;
  readonly answers: ReadonlyArray<string>;
  readonly threadContexts: ReadonlyArray<ThreadContextRecord>;
}
const pendingDisplacedPromptDeltas = new Map<string, PendingDisplacedPromptDelta>();

interface ProtectedDeferredDraftSnapshot {
  readonly prompt: string;
  readonly terminalContexts: ReadonlyArray<PersistedTerminalContextDraft> | undefined;
  readonly previewAnnotations: ReadonlyArray<PreviewAnnotationPayload> | undefined;
  readonly reviewComments: ReadonlyArray<ReviewCommentContext> | undefined;
  readonly threadContexts: ReadonlyArray<ThreadContextRecord> | undefined;
  readonly environmentContexts: ReadonlyArray<EnvironmentContextRecord> | undefined;
  readonly replyTo: ResponseContextRecord | undefined;
}
const deferredPreferStoredOnConflictByKey = new Map<string, ProtectedDeferredDraftSnapshot>();
const unverifiedMoveDestinationByPair = new Map<string, PersistedComposerThreadDraftState>();

function toProtectedDeferredDraftSnapshot(
  draft: PersistedComposerThreadDraftState | undefined,
): ProtectedDeferredDraftSnapshot {
  const d = draft ?? EMPTY_PERSISTED_THREAD_DRAFT;
  return {
    prompt: d.prompt,
    terminalContexts: d.terminalContexts,
    previewAnnotations: d.previewAnnotations,
    reviewComments: d.reviewComments,
    threadContexts: d.threadContexts,
    environmentContexts: d.environmentContexts,
    replyTo: d.replyTo,
  };
}

function protectDeferredDraftConflict(
  threadKeys: string | ReadonlyArray<string>,
  state: ComposerDraftStoreState,
): void {
  const keys = typeof threadKeys === "string" ? [threadKeys] : threadKeys;
  if (keys.length === 0) return;
  const local = partializeComposerDraftStoreState(state);
  for (const threadKey of keys) {
    if (threadKey.length === 0) continue;
    const localSnapshot = toProtectedDeferredDraftSnapshot(local.draftsByThreadKey[threadKey]);
    const baseSnapshot = toProtectedDeferredDraftSnapshot(
      composerDraftMergeBaseline?.draftsByThreadKey[threadKey],
    );
    if (Equal.equals(localSnapshot, baseSnapshot)) continue;
    deferredPreferStoredOnConflictByKey.set(threadKey, localSnapshot);
  }
}

function clearCommittedDeferredConflictProtections(
  writtenLocal: PersistedComposerDraftStoreState,
  protectedConflictKeys: ReadonlySet<string>,
): void {
  if (deferredPreferStoredOnConflictByKey.size === 0) return;
  for (const [threadKey, snapshot] of deferredPreferStoredOnConflictByKey) {
    if (protectedConflictKeys.has(threadKey)) continue;
    if (
      Equal.equals(
        toProtectedDeferredDraftSnapshot(writtenLocal.draftsByThreadKey[threadKey]),
        snapshot,
      )
    ) {
      deferredPreferStoredOnConflictByKey.delete(threadKey);
    }
  }
}

function applyBaselinePromptFieldsToDraft(
  draft: PersistedComposerThreadDraftState | undefined,
  baseDraft: PersistedComposerThreadDraftState | undefined,
): PersistedComposerThreadDraftState | undefined {
  const base = baseDraft ?? EMPTY_PERSISTED_THREAD_DRAFT;
  const current = draft ?? EMPTY_PERSISTED_THREAD_DRAFT;
  const {
    terminalContexts: _t,
    previewAnnotations: _p,
    reviewComments: _r,
    threadContexts: _th,
    environmentContexts: _e,
    replyTo: _rep,
    ...restCurrent
  } = current;
  const next: PersistedComposerThreadDraftState = {
    ...restCurrent,
    prompt: base.prompt,
    ...(base.terminalContexts !== undefined ? { terminalContexts: base.terminalContexts } : {}),
    ...(base.previewAnnotations !== undefined
      ? { previewAnnotations: base.previewAnnotations }
      : {}),
    ...(base.reviewComments !== undefined ? { reviewComments: base.reviewComments } : {}),
    ...(base.threadContexts !== undefined ? { threadContexts: base.threadContexts } : {}),
    ...(base.environmentContexts !== undefined
      ? { environmentContexts: base.environmentContexts }
      : {}),
    ...(base.replyTo !== undefined ? { replyTo: base.replyTo } : {}),
  };
  return isPersistedThreadDraftEmpty(next) ? undefined : next;
}

function clearConsumedDisplacedPromptDeltas(
  writtenLocal: PersistedComposerDraftStoreState,
  extraKeys?: ReadonlySet<string>,
): void {
  if (pendingDisplacedPromptDeltas.size === 0) return;
  for (const [threadKey, delta] of pendingDisplacedPromptDeltas) {
    const writtenPrompt = writtenLocal.draftsByThreadKey[threadKey]?.prompt ?? "";
    if (writtenPrompt === delta.expectedPrompt || extraKeys?.has(threadKey)) {
      pendingDisplacedPromptDeltas.delete(threadKey);
    }
  }
}

function mergeConcurrentPromptText(
  storedPrompt: string,
  localPrompt: string,
  basePrompt: string,
): string {
  if (localPrompt === basePrompt) return storedPrompt;
  if (storedPrompt === basePrompt) return localPrompt;
  if (localPrompt === storedPrompt) return storedPrompt;
  if (localPrompt.trim().length === 0) return storedPrompt;
  if (storedPrompt.trim().length === 0) return localPrompt;
  const baseTrimmed = basePrompt.trimEnd();
  if (
    baseTrimmed.length > 0 &&
    localPrompt.startsWith(baseTrimmed) &&
    /^\s/.test(localPrompt.slice(baseTrimmed.length))
  ) {
    const localAddition = localPrompt.slice(baseTrimmed.length).trim();
    return localAddition.length === 0
      ? storedPrompt
      : carryDisplacedCustomAnswerIntoPrompt(storedPrompt, localAddition);
  }
  return carryDisplacedCustomAnswerIntoPrompt(storedPrompt, localPrompt);
}

function preserveReferencedContextRecords<T>(
  prompt: string,
  matchesKind: (kind: ComposerContextKind) => boolean,
  picked: ReadonlyArray<T> | undefined,
  getContextId: (record: T) => string,
  sources: ReadonlyArray<ReadonlyArray<T> | undefined>,
): T[] | undefined {
  const referencedIds = collectComposerContextReferences(prompt)
    .filter((occurrence) => matchesKind(occurrence.kind))
    .map((occurrence) => occurrence.contextId);
  if (referencedIds.length === 0) {
    return picked !== undefined && picked.length > 0 ? [...picked] : undefined;
  }
  const result: T[] = picked !== undefined ? [...picked] : [];
  const existingIds = new Set(result.map(getContextId));
  for (const contextId of referencedIds) {
    if (existingIds.has(contextId)) continue;
    for (const source of sources) {
      const match = source?.find((candidate) => getContextId(candidate) === contextId);
      if (match !== undefined) {
        result.push(match);
        existingIds.add(contextId);
        break;
      }
    }
  }
  return result.length > 0 ? result : undefined;
}

function mergeContextRecordsByKey<T>(
  stored: ReadonlyArray<T>,
  local: ReadonlyArray<T>,
  baseline: ReadonlyArray<T>,
  getKey: (record: T) => string,
  additions: ReadonlyArray<T> = [],
): T[] {
  const baseByKey = new Map(baseline.map((record) => [getKey(record), record]));
  const localByKey = new Map(local.map((record) => [getKey(record), record]));
  const merged: T[] = [];
  const seen = new Set<string>();
  for (const record of stored) {
    const key = getKey(record);
    const base = baseByKey.get(key);
    const next = localByKey.get(key);
    if (Equal.equals(next, base) || !Equal.equals(record, base)) {
      merged.push(record);
      seen.add(key);
    } else if (next !== undefined) {
      merged.push(next);
      seen.add(key);
    }
  }
  for (const record of local) {
    const key = getKey(record);
    if (seen.has(key)) continue;
    const base = baseByKey.get(key);
    if (!Equal.equals(record, base)) {
      merged.push(record);
      seen.add(key);
    }
  }
  for (const record of additions) {
    const key = getKey(record);
    if (seen.has(key)) continue;
    merged.push(record);
    seen.add(key);
  }
  return merged;
}

function hydratePersistedTerminalContexts(
  contexts: ReadonlyArray<PersistedTerminalContextDraft> | undefined,
): TerminalContextDraft[] {
  return (contexts ?? []).map((context) => ({
    ...context,
    text: context.text ?? "",
  }));
}

function mergeLiveInlineContextsWithStored(input: {
  readonly prompt: string;
  readonly local: Pick<
    ComposerThreadDraftState,
    | "terminalContexts"
    | "previewAnnotations"
    | "reviewComments"
    | "threadContexts"
    | "environmentContexts"
  >;
  readonly stored: PersistedComposerThreadDraftState | undefined;
  readonly baseline: PersistedComposerThreadDraftState | undefined;
  readonly addedThreadContexts?: ReadonlyArray<ThreadContextRecord>;
}): Pick<
  ComposerThreadDraftState,
  | "terminalContexts"
  | "previewAnnotations"
  | "reviewComments"
  | "threadContexts"
  | "environmentContexts"
> {
  const storedDraft = input.stored ?? EMPTY_PERSISTED_THREAD_DRAFT;
  const baseDraft = input.baseline ?? EMPTY_PERSISTED_THREAD_DRAFT;
  const storedTerminal = hydratePersistedTerminalContexts(storedDraft.terminalContexts);
  const baseTerminal = hydratePersistedTerminalContexts(baseDraft.terminalContexts);
  const storedPreview = storedDraft.previewAnnotations ?? [];
  const basePreview = baseDraft.previewAnnotations ?? [];
  const storedReview = storedDraft.reviewComments ?? [];
  const baseReview = baseDraft.reviewComments ?? [];
  const storedThread = storedDraft.threadContexts ?? [];
  const baseThread = baseDraft.threadContexts ?? [];
  const storedEnv = storedDraft.environmentContexts ?? [];
  const baseEnv = baseDraft.environmentContexts ?? [];

  const mergedTerminal = !Equal.equals(storedTerminal, baseTerminal)
    ? mergeContextRecordsByKey(
        storedTerminal,
        input.local.terminalContexts,
        baseTerminal,
        (c) => c.id,
      )
    : input.local.terminalContexts;
  const mergedPreview = !Equal.equals(storedPreview, basePreview)
    ? mergeContextRecordsByKey(
        storedPreview,
        input.local.previewAnnotations,
        basePreview,
        (e) => e.id,
      )
    : input.local.previewAnnotations;
  const mergedReview = !Equal.equals(storedReview, baseReview)
    ? mergeContextRecordsByKey(storedReview, input.local.reviewComments, baseReview, (c) => c.id)
    : input.local.reviewComments;
  const mergedThread = !Equal.equals(storedThread, baseThread)
    ? mergeContextRecordsByKey(
        storedThread,
        input.local.threadContexts,
        baseThread,
        (r) => r.contextId,
        input.addedThreadContexts ?? [],
      )
    : [
        ...input.local.threadContexts,
        ...(input.addedThreadContexts ?? []).filter(
          (record) =>
            !input.local.threadContexts.some((existing) => existing.contextId === record.contextId),
        ),
      ];
  const mergedEnv = !Equal.equals(storedEnv, baseEnv)
    ? mergeContextRecordsByKey(
        storedEnv,
        input.local.environmentContexts,
        baseEnv,
        (r) => r.contextId,
      )
    : input.local.environmentContexts;

  return {
    terminalContexts:
      preserveReferencedContextRecords(
        input.prompt,
        (kind) => kind === "terminal",
        mergedTerminal,
        (context) => toKindScopedComposerContextId("terminal", context.id),
        [input.local.terminalContexts, storedTerminal, baseTerminal],
      )?.map((context) => ({ ...context })) ?? [],
    previewAnnotations:
      preserveReferencedContextRecords(
        input.prompt,
        (kind) => kind === "preview-annotation" || kind === "element",
        mergedPreview,
        (entry) => previewAnnotationContextId(entry.id),
        [input.local.previewAnnotations, storedPreview, basePreview],
      )?.map((annotation) => ({ ...annotation })) ?? [],
    reviewComments:
      preserveReferencedContextRecords(
        input.prompt,
        (kind) => kind === "review-comment",
        mergedReview,
        (comment) => reviewCommentContextId(comment.id),
        [input.local.reviewComments, storedReview, baseReview],
      )?.map((comment) => ({ ...comment })) ?? [],
    threadContexts:
      preserveReferencedContextRecords(
        input.prompt,
        (kind) => kind === "thread",
        mergedThread,
        (record) => record.contextId,
        [input.local.threadContexts, storedThread, baseThread, input.addedThreadContexts],
      )?.map((record) => ({ ...record })) ?? [],
    environmentContexts:
      preserveReferencedContextRecords(
        input.prompt,
        (kind) => kind === "environment",
        mergedEnv,
        (record) => record.contextId,
        [input.local.environmentContexts, storedEnv, baseEnv],
      )?.map((record) => ({ ...record })) ?? [],
  };
}

function mergeThreadContextRecords(
  stored: ReadonlyArray<ThreadContextRecord>,
  local: ReadonlyArray<ThreadContextRecord>,
  baseline: ReadonlyArray<ThreadContextRecord>,
  additions: ReadonlyArray<ThreadContextRecord> = [],
): ThreadContextRecord[] {
  return mergeContextRecordsByKey(stored, local, baseline, (record) => record.contextId, additions);
}

function clearPendingComposerDraftWrite(): void {
  composerDebouncedStorage.cancel();
  composerDraftPendingWrite = null;
}

type StoredComposerDraftReadResult =
  | { readonly status: "ok"; readonly state: PersistedComposerDraftStoreState }
  | { readonly status: "missing" }
  | { readonly status: "error"; readonly error: unknown };

function readStoredComposerDraftState(): StoredComposerDraftReadResult {
  let text: string | null | Promise<string | null>;
  try {
    text = composerDraftBaseStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY);
  } catch (error) {
    return { status: "error", error };
  }
  if (typeof text !== "string") {
    return { status: "missing" };
  }
  if (text === composerDraftLastWrite?.text) {
    return { status: "ok", state: composerDraftLastWrite.merged };
  }
  try {
    const parsed = JSON.parse(text) as StorageValue<PersistedComposerDraftStoreState> | null;
    if (
      parsed &&
      typeof parsed === "object" &&
      parsed.version === COMPOSER_DRAFT_STORAGE_VERSION &&
      parsed.state &&
      typeof parsed.state === "object"
    ) {
      return {
        status: "ok",
        state: normalizeCurrentPersistedComposerDraftStoreState(parsed.state),
      };
    }
    return { status: "missing" };
  } catch {
    return { status: "missing" };
  }
}

function persistedThreadDraftHasUserContent(
  draft: PersistedComposerThreadDraftState | undefined,
): boolean {
  if (!draft) {
    return false;
  }
  return (
    draft.prompt.trim().length > 0 ||
    draft.attachments.length > 0 ||
    (draft.files?.length ?? 0) > 0 ||
    (draft.terminalContexts?.length ?? 0) > 0 ||
    (draft.previewAnnotations?.length ?? 0) > 0 ||
    (draft.reviewComments?.length ?? 0) > 0 ||
    (draft.threadContexts?.length ?? 0) > 0 ||
    (draft.environmentContexts?.length ?? 0) > 0 ||
    draft.replyTo !== undefined
  );
}

function isPersistedThreadDraftEmpty(draft: PersistedComposerThreadDraftState): boolean {
  return (
    draft.prompt.length === 0 &&
    draft.attachments.length === 0 &&
    (draft.files === undefined || draft.files.length === 0) &&
    (draft.terminalContexts === undefined || draft.terminalContexts.length === 0) &&
    (draft.previewAnnotations === undefined || draft.previewAnnotations.length === 0) &&
    (draft.reviewComments === undefined || draft.reviewComments.length === 0) &&
    (draft.threadContexts === undefined || draft.threadContexts.length === 0) &&
    (draft.environmentContexts === undefined || draft.environmentContexts.length === 0) &&
    draft.replyTo === undefined &&
    draft.modelSelectionByProvider === undefined &&
    draft.activeProvider === undefined &&
    draft.modelSelectionExplicit === undefined &&
    draft.runtimeMode === undefined &&
    draft.interactionMode === undefined
  );
}

function sameOptionalPersistedAttachment(
  left: PersistedComposerImageAttachment | undefined,
  right: PersistedComposerImageAttachment | undefined,
): boolean {
  if (left === right) return true;
  if (left === undefined || right === undefined) return false;
  return samePersistedComposerAttachment(left, right);
}

function samePersistedComposerFile(
  left: PersistedComposerDraftFileAttachment,
  right: PersistedComposerDraftFileAttachment,
): boolean {
  return (
    left.id === right.id &&
    left.name === right.name &&
    left.mimeType === right.mimeType &&
    left.sizeBytes === right.sizeBytes &&
    left.attachmentId === right.attachmentId &&
    left.environmentId === right.environmentId &&
    Equal.equals(left.source, right.source)
  );
}

function sameOptionalPersistedFile(
  left: PersistedComposerDraftFileAttachment | undefined,
  right: PersistedComposerDraftFileAttachment | undefined,
): boolean {
  if (left === right) return true;
  if (left === undefined || right === undefined) return false;
  return samePersistedComposerFile(left, right);
}

function mergePersistedFiles(
  stored: ReadonlyArray<PersistedComposerDraftFileAttachment>,
  local: ReadonlyArray<PersistedComposerDraftFileAttachment>,
  baseline: ReadonlyArray<PersistedComposerDraftFileAttachment>,
): PersistedComposerDraftFileAttachment[] {
  if (Equal.equals(local, baseline)) {
    return [...stored];
  }
  const baselineById = new Map(baseline.map((file) => [file.id, file]));
  const localById = new Map(local.map((file) => [file.id, file]));
  const merged: PersistedComposerDraftFileAttachment[] = [];
  const seen = new Set<string>();
  for (const file of stored) {
    const base = baselineById.get(file.id);
    const next = localById.get(file.id);
    if (sameOptionalPersistedFile(next, base) || !sameOptionalPersistedFile(file, base)) {
      merged.push(file);
      seen.add(file.id);
    } else if (next !== undefined) {
      merged.push(next);
      seen.add(file.id);
    }
  }
  for (const file of local) {
    if (seen.has(file.id)) continue;
    const base = baselineById.get(file.id);
    if (!sameOptionalPersistedFile(file, base)) {
      merged.push(file);
      seen.add(file.id);
    }
  }
  return merged;
}

function mergePersistedAttachments(
  stored: ReadonlyArray<PersistedComposerImageAttachment>,
  local: ReadonlyArray<PersistedComposerImageAttachment>,
  baseline: ReadonlyArray<PersistedComposerImageAttachment>,
): PersistedComposerImageAttachment[] {
  if (Equal.equals(local, baseline)) {
    return [...stored];
  }
  const baselineById = new Map(baseline.map((attachment) => [attachment.id, attachment]));
  const localById = new Map(local.map((attachment) => [attachment.id, attachment]));
  const merged: PersistedComposerImageAttachment[] = [];
  const seen = new Set<string>();
  for (const attachment of stored) {
    const base = baselineById.get(attachment.id);
    const next = localById.get(attachment.id);
    if (
      sameOptionalPersistedAttachment(next, base) ||
      !sameOptionalPersistedAttachment(attachment, base)
    ) {
      merged.push(attachment);
      seen.add(attachment.id);
    } else if (next !== undefined) {
      merged.push(next);
      seen.add(attachment.id);
    }
  }
  for (const attachment of local) {
    if (seen.has(attachment.id)) continue;
    const base = baselineById.get(attachment.id);
    if (!sameOptionalPersistedAttachment(attachment, base)) {
      merged.push(attachment);
      seen.add(attachment.id);
    }
  }
  return merged;
}

function capMergedPersistedAttachments(
  storedAttachments: ReadonlyArray<PersistedComposerImageAttachment>,
  storedFiles: ReadonlyArray<PersistedComposerDraftFileAttachment>,
  mergedAttachments: ReadonlyArray<PersistedComposerImageAttachment>,
  mergedFiles: ReadonlyArray<PersistedComposerDraftFileAttachment>,
): {
  readonly attachments: PersistedComposerImageAttachment[];
  readonly files: PersistedComposerDraftFileAttachment[];
} {
  if (mergedAttachments.length + mergedFiles.length <= PROVIDER_SEND_TURN_MAX_ATTACHMENTS) {
    return {
      attachments: [...mergedAttachments],
      files: [...mergedFiles],
    };
  }
  const storedAttachmentIds = new Set(storedAttachments.map((attachment) => attachment.id));
  const storedFileIds = new Set(storedFiles.map((file) => file.id));
  let keptStoredCount = 0;
  for (const attachment of mergedAttachments) {
    if (storedAttachmentIds.has(attachment.id)) keptStoredCount += 1;
  }
  for (const file of mergedFiles) {
    if (storedFileIds.has(file.id)) keptStoredCount += 1;
  }
  let remainingNewSlots = Math.max(0, PROVIDER_SEND_TURN_MAX_ATTACHMENTS - keptStoredCount);
  const attachments: PersistedComposerImageAttachment[] = [];
  for (const attachment of mergedAttachments) {
    if (storedAttachmentIds.has(attachment.id)) {
      attachments.push(attachment);
    } else if (remainingNewSlots > 0) {
      attachments.push(attachment);
      remainingNewSlots -= 1;
    }
  }
  const files: PersistedComposerDraftFileAttachment[] = [];
  for (const file of mergedFiles) {
    if (storedFileIds.has(file.id)) {
      files.push(file);
    } else if (remainingNewSlots > 0) {
      files.push(file);
      remainingNewSlots -= 1;
    }
  }
  return { attachments, files };
}

function mergePersistedThreadDraft(
  stored: PersistedComposerThreadDraftState | undefined,
  local: PersistedComposerThreadDraftState | undefined,
  baseline: PersistedComposerThreadDraftState | undefined,
  preferStoredOnConflict = false,
  preserveAllStoredPromptFields = false,
): PersistedComposerThreadDraftState | undefined {
  if (Equal.equals(local, baseline)) {
    return stored;
  }
  if (stored === undefined && baseline === undefined) {
    return local;
  }
  const s = stored ?? EMPTY_PERSISTED_THREAD_DRAFT;
  const l = local ?? EMPTY_PERSISTED_THREAD_DRAFT;
  const b = baseline ?? EMPTY_PERSISTED_THREAD_DRAFT;
  const pick = <K extends keyof PersistedComposerThreadDraftState>(key: K) => {
    const value =
      Equal.equals(l[key], b[key]) || (preferStoredOnConflict && !Equal.equals(s[key], b[key]))
        ? s[key]
        : l[key];
    return value === undefined ? {} : { [key]: value };
  };
  const { attachments, files } = capMergedPersistedAttachments(
    s.attachments,
    s.files ?? [],
    mergePersistedAttachments(s.attachments, l.attachments, b.attachments),
    mergePersistedFiles(s.files ?? [], l.files ?? [], b.files ?? []),
  );
  const modelChanged =
    !Equal.equals(l.modelSelectionByProvider, b.modelSelectionByProvider) ||
    !Equal.equals(l.activeProvider, b.activeProvider) ||
    !Equal.equals(l.modelSelectionExplicit, b.modelSelectionExplicit);
  const storedModelChanged =
    !Equal.equals(s.modelSelectionByProvider, b.modelSelectionByProvider) ||
    !Equal.equals(s.activeProvider, b.activeProvider) ||
    !Equal.equals(s.modelSelectionExplicit, b.modelSelectionExplicit);
  const modelSource = modelChanged && !(preferStoredOnConflict && storedModelChanged) ? l : s;
  const promptFromStored =
    preserveAllStoredPromptFields ||
    Equal.equals(l.prompt, b.prompt) ||
    (preferStoredOnConflict && !Equal.equals(s.prompt, b.prompt));
  const mergedPrompt = promptFromStored ? s.prompt : l.prompt;
  const pickValue = <K extends keyof PersistedComposerThreadDraftState>(key: K) =>
    preserveAllStoredPromptFields ||
    Equal.equals(l[key], b[key]) ||
    (preferStoredOnConflict && !Equal.equals(s[key], b[key]))
      ? s[key]
      : l[key];
  const promptSources = <T>(
    localList: ReadonlyArray<T> | undefined,
    storedList: ReadonlyArray<T> | undefined,
    baseList: ReadonlyArray<T> | undefined,
  ) => (promptFromStored ? [storedList, localList, baseList] : [localList, storedList, baseList]);
  const terminalContexts = preserveReferencedContextRecords(
    mergedPrompt,
    (kind) => kind === "terminal",
    pickValue("terminalContexts"),
    (context) => toKindScopedComposerContextId("terminal", context.id),
    promptSources(l.terminalContexts, s.terminalContexts, b.terminalContexts),
  );
  const previewAnnotations = preserveReferencedContextRecords(
    mergedPrompt,
    (kind) => kind === "preview-annotation" || kind === "element",
    pickValue("previewAnnotations"),
    (entry) => previewAnnotationContextId(entry.id),
    promptSources(l.previewAnnotations, s.previewAnnotations, b.previewAnnotations),
  );
  const reviewComments = preserveReferencedContextRecords(
    mergedPrompt,
    (kind) => kind === "review-comment",
    pickValue("reviewComments"),
    (comment) => reviewCommentContextId(comment.id),
    promptSources(l.reviewComments, s.reviewComments, b.reviewComments),
  );
  const threadContexts = preserveReferencedContextRecords(
    mergedPrompt,
    (kind) => kind === "thread",
    pickValue("threadContexts"),
    (record) => record.contextId,
    promptSources(l.threadContexts, s.threadContexts, b.threadContexts),
  );
  const environmentContexts = preserveReferencedContextRecords(
    mergedPrompt,
    (kind) => kind === "environment",
    pickValue("environmentContexts"),
    (record) => record.contextId,
    promptSources(l.environmentContexts, s.environmentContexts, b.environmentContexts),
  );
  const replyTo = preserveAllStoredPromptFields ? s.replyTo : pickValue("replyTo");
  const merged: PersistedComposerThreadDraftState = {
    prompt: mergedPrompt,
    attachments,
    ...(files.length > 0 ? { files } : {}),
    ...(terminalContexts !== undefined ? { terminalContexts } : {}),
    ...(previewAnnotations !== undefined ? { previewAnnotations } : {}),
    ...(reviewComments !== undefined ? { reviewComments } : {}),
    ...(threadContexts !== undefined ? { threadContexts } : {}),
    ...(environmentContexts !== undefined ? { environmentContexts } : {}),
    ...(replyTo !== undefined ? { replyTo } : {}),
    ...(modelSource.modelSelectionByProvider !== undefined
      ? { modelSelectionByProvider: modelSource.modelSelectionByProvider }
      : {}),
    ...(modelSource.activeProvider !== undefined
      ? { activeProvider: modelSource.activeProvider }
      : {}),
    ...(modelSource.modelSelectionExplicit !== undefined
      ? { modelSelectionExplicit: modelSource.modelSelectionExplicit }
      : {}),
    ...pick("runtimeMode"),
    ...pick("interactionMode"),
  };
  return isPersistedThreadDraftEmpty(merged) ? undefined : merged;
}

function mergePersistedThreadDraftRecord(
  stored: Readonly<Record<string, PersistedComposerThreadDraftState>> | undefined,
  local: Readonly<Record<string, PersistedComposerThreadDraftState>>,
  baseline: Readonly<Record<string, PersistedComposerThreadDraftState>>,
  preferStoredOnConflict = false,
  protectedConflictKeys?: ReadonlySet<string>,
): Record<string, PersistedComposerThreadDraftState> {
  const merged = { ...stored };
  for (const key of new Set([...Object.keys(local), ...Object.keys(baseline)])) {
    const protectedKey = protectedConflictKeys?.has(key) === true;
    const next = mergePersistedThreadDraft(
      stored?.[key],
      local[key],
      baseline[key],
      preferStoredOnConflict || protectedKey,
      protectedKey,
    );
    if (next === undefined) delete merged[key];
    else merged[key] = next;
  }
  return merged;
}

function mergeDraftRecord<V>(
  stored: Readonly<Record<string, V>> | undefined,
  local: Readonly<Record<string, V>>,
  baseline: Readonly<Record<string, V>>,
  preferStoredOnConflict = false,
): Record<string, V> {
  const merged = { ...stored };
  for (const key of new Set([...Object.keys(local), ...Object.keys(baseline)])) {
    if (Equal.equals(local[key], baseline[key])) continue;
    if (preferStoredOnConflict && !Equal.equals(stored?.[key], baseline[key])) continue;
    const value = local[key];
    if (value === undefined) delete merged[key];
    else merged[key] = value;
  }
  return merged;
}

/** Writes only what this tab changed since its last write over what other tabs saved since. */
function mergeComposerDraftStates(
  stored: PersistedComposerDraftStoreState,
  local: PersistedComposerDraftStoreState,
  baseline: PersistedComposerDraftStoreState,
  preferStoredOnConflict = false,
  protectedConflictKeys?: ReadonlySet<string>,
): PersistedComposerDraftStoreState {
  const pick = <K extends keyof PersistedComposerDraftStoreState>(key: K) => {
    const value =
      Equal.equals(local[key], baseline[key]) ||
      (preferStoredOnConflict && !Equal.equals(stored[key], baseline[key]))
        ? stored[key]
        : local[key];
    return value === undefined ? {} : { [key]: value };
  };
  return {
    draftsByThreadKey: mergePersistedThreadDraftRecord(
      stored.draftsByThreadKey,
      local.draftsByThreadKey,
      baseline.draftsByThreadKey,
      preferStoredOnConflict,
      protectedConflictKeys,
    ),
    draftThreadsByThreadKey: mergeDraftRecord(
      stored.draftThreadsByThreadKey,
      local.draftThreadsByThreadKey,
      baseline.draftThreadsByThreadKey,
      preferStoredOnConflict,
    ),
    logicalProjectDraftThreadKeyByLogicalProjectKey: mergeDraftRecord(
      stored.logicalProjectDraftThreadKeyByLogicalProjectKey,
      local.logicalProjectDraftThreadKeyByLogicalProjectKey,
      baseline.logicalProjectDraftThreadKeyByLogicalProjectKey,
      preferStoredOnConflict,
    ),
    ...pick("stickyModelSelectionByProvider"),
    ...pick("stickyOptionsByModelByProvider"),
    ...pick("stickyActiveProvider"),
  };
}

interface RequiredTransferAttachment {
  readonly sourceKey: string;
  readonly sourceRecord: PersistedComposerImageAttachment;
  readonly record: PersistedComposerImageAttachment;
}

interface TransferCapacityLimit {
  readonly scopeKeys: ReadonlyArray<string>;
  readonly reservedCount: number;
  readonly maxAttachments: number;
}

interface TransferPromptOverrideCheck {
  readonly threadKey: string;
  readonly checkPrompt: boolean;
  readonly checkThreadContexts: boolean;
}

interface TransferFilePromptDelta {
  readonly threadKey: string;
  readonly localPromptBeforeDelta?: string;
  readonly addedFileReferences?: ReadonlyArray<ComposerContextReference>;
  readonly removedFileContextIds?: ReadonlyArray<string>;
  readonly displacedPromptDelta?: PendingDisplacedPromptDelta;
}

interface DirectComposerDraftPersistOptions {
  readonly baselineOverride?: PersistedComposerDraftStoreState;
  readonly storedStateOverride?: PersistedComposerDraftStoreState | null;
  readonly skipFlush?: boolean;
  readonly preferStoredOnConflict?: boolean;
  readonly emptyDestinationCheck?: {
    readonly threadKey: string;
    readonly preMoveLocalDest: PersistedComposerThreadDraftState | undefined;
  };
  readonly capacityLimit?: TransferCapacityLimit;
  readonly promptOverrideChecks?: ReadonlyArray<TransferPromptOverrideCheck>;
  readonly filePromptDeltas?: ReadonlyArray<TransferFilePromptDelta>;
  readonly consumedDisplacedPromptDeltaKeys?: ReadonlySet<string>;
  readonly requiredAttachments?: {
    readonly threadKey: string;
    readonly transfers: ReadonlyArray<RequiredTransferAttachment>;
  };
}

function hasTransferPromptConflict(
  stored: PersistedComposerDraftStoreState | null,
  baseline: PersistedComposerDraftStoreState | null,
  checks: ReadonlyArray<TransferPromptOverrideCheck>,
): boolean {
  for (const check of checks) {
    const storedDraft = stored?.draftsByThreadKey[check.threadKey] ?? EMPTY_PERSISTED_THREAD_DRAFT;
    const baseDraft = baseline?.draftsByThreadKey[check.threadKey] ?? EMPTY_PERSISTED_THREAD_DRAFT;
    if (check.checkPrompt && storedDraft.prompt !== baseDraft.prompt) {
      return true;
    }
    if (
      check.checkThreadContexts &&
      !Equal.equals(storedDraft.threadContexts ?? [], baseDraft.threadContexts ?? [])
    ) {
      return true;
    }
  }
  return false;
}

function applyFilePromptDeltasToMergedState(
  merged: PersistedComposerDraftStoreState,
  stored: PersistedComposerDraftStoreState,
  local: PersistedComposerDraftStoreState,
  baseline: PersistedComposerDraftStoreState,
  deltas: ReadonlyArray<TransferFilePromptDelta>,
): PersistedComposerDraftStoreState {
  let nextDraftsByThreadKey: Record<string, PersistedComposerThreadDraftState> | null = null;
  for (const delta of deltas) {
    const storedDraft = stored.draftsByThreadKey[delta.threadKey] ?? EMPTY_PERSISTED_THREAD_DRAFT;
    const localDraft = local.draftsByThreadKey[delta.threadKey] ?? EMPTY_PERSISTED_THREAD_DRAFT;
    const baseDraft = baseline.draftsByThreadKey[delta.threadKey] ?? EMPTY_PERSISTED_THREAD_DRAFT;
    const storedPromptChanged = storedDraft.prompt !== baseDraft.prompt;
    const storedThreadContextsChanged = !Equal.equals(
      storedDraft.threadContexts ?? [],
      baseDraft.threadContexts ?? [],
    );
    const storedTerminalContextsChanged = !Equal.equals(
      storedDraft.terminalContexts ?? [],
      baseDraft.terminalContexts ?? [],
    );
    const storedPreviewAnnotationsChanged = !Equal.equals(
      storedDraft.previewAnnotations ?? [],
      baseDraft.previewAnnotations ?? [],
    );
    const storedReviewCommentsChanged = !Equal.equals(
      storedDraft.reviewComments ?? [],
      baseDraft.reviewComments ?? [],
    );
    const storedEnvironmentContextsChanged = !Equal.equals(
      storedDraft.environmentContexts ?? [],
      baseDraft.environmentContexts ?? [],
    );
    if (
      !storedPromptChanged &&
      !storedThreadContextsChanged &&
      !storedTerminalContextsChanged &&
      !storedPreviewAnnotationsChanged &&
      !storedReviewCommentsChanged &&
      !storedEnvironmentContextsChanged
    ) {
      continue;
    }
    const currentMerged =
      (nextDraftsByThreadKey ?? merged.draftsByThreadKey)[delta.threadKey] ??
      EMPTY_PERSISTED_THREAD_DRAFT;
    let prompt = currentMerged.prompt;
    if (storedPromptChanged) {
      prompt = mergeConcurrentPromptText(
        storedDraft.prompt,
        delta.localPromptBeforeDelta ?? baseDraft.prompt,
        baseDraft.prompt,
      );
      if (delta.displacedPromptDelta !== undefined) {
        for (const answer of delta.displacedPromptDelta.answers) {
          prompt = carryDisplacedCustomAnswerIntoPrompt(prompt, answer);
        }
      }
      if (delta.removedFileContextIds !== undefined) {
        for (const contextId of delta.removedFileContextIds) {
          prompt = removeInlineContextReference(prompt, contextId).prompt;
        }
      }
      if (delta.addedFileReferences !== undefined && delta.addedFileReferences.length > 0) {
        prompt = ensureInlineContextReferences(prompt, delta.addedFileReferences);
      }
    }
    const baseThreadContexts = storedThreadContextsChanged
      ? mergeThreadContextRecords(
          storedDraft.threadContexts ?? [],
          localDraft.threadContexts ?? [],
          baseDraft.threadContexts ?? [],
          delta.displacedPromptDelta?.threadContexts ?? [],
        )
      : currentMerged.threadContexts;
    const baseTerminalContexts = storedTerminalContextsChanged
      ? mergeContextRecordsByKey(
          storedDraft.terminalContexts ?? [],
          localDraft.terminalContexts ?? [],
          baseDraft.terminalContexts ?? [],
          (context) => context.id,
        )
      : currentMerged.terminalContexts;
    const basePreviewAnnotations = storedPreviewAnnotationsChanged
      ? mergeContextRecordsByKey(
          storedDraft.previewAnnotations ?? [],
          localDraft.previewAnnotations ?? [],
          baseDraft.previewAnnotations ?? [],
          (entry) => entry.id,
        )
      : currentMerged.previewAnnotations;
    const baseReviewComments = storedReviewCommentsChanged
      ? mergeContextRecordsByKey(
          storedDraft.reviewComments ?? [],
          localDraft.reviewComments ?? [],
          baseDraft.reviewComments ?? [],
          (comment) => comment.id,
        )
      : currentMerged.reviewComments;
    const baseEnvironmentContexts = storedEnvironmentContextsChanged
      ? mergeContextRecordsByKey(
          storedDraft.environmentContexts ?? [],
          localDraft.environmentContexts ?? [],
          baseDraft.environmentContexts ?? [],
          (record) => record.contextId,
        )
      : currentMerged.environmentContexts;
    const nextThreadContexts = preserveReferencedContextRecords(
      prompt,
      (kind) => kind === "thread",
      baseThreadContexts,
      (record) => record.contextId,
      [
        localDraft.threadContexts,
        storedDraft.threadContexts,
        baseDraft.threadContexts,
        delta.displacedPromptDelta?.threadContexts,
      ],
    );
    const nextTerminalContexts = preserveReferencedContextRecords(
      prompt,
      (kind) => kind === "terminal",
      baseTerminalContexts,
      (context) => toKindScopedComposerContextId("terminal", context.id),
      [localDraft.terminalContexts, storedDraft.terminalContexts, baseDraft.terminalContexts],
    );
    const nextPreviewAnnotations = preserveReferencedContextRecords(
      prompt,
      (kind) => kind === "preview-annotation" || kind === "element",
      basePreviewAnnotations,
      (entry) => previewAnnotationContextId(entry.id),
      [localDraft.previewAnnotations, storedDraft.previewAnnotations, baseDraft.previewAnnotations],
    );
    const nextReviewComments = preserveReferencedContextRecords(
      prompt,
      (kind) => kind === "review-comment",
      baseReviewComments,
      (comment) => reviewCommentContextId(comment.id),
      [localDraft.reviewComments, storedDraft.reviewComments, baseDraft.reviewComments],
    );
    const nextEnvironmentContexts = preserveReferencedContextRecords(
      prompt,
      (kind) => kind === "environment",
      baseEnvironmentContexts,
      (record) => record.contextId,
      [
        localDraft.environmentContexts,
        storedDraft.environmentContexts,
        baseDraft.environmentContexts,
      ],
    );
    if (
      currentMerged.prompt === prompt &&
      Equal.equals(currentMerged.threadContexts, nextThreadContexts) &&
      Equal.equals(currentMerged.terminalContexts, nextTerminalContexts) &&
      Equal.equals(currentMerged.previewAnnotations, nextPreviewAnnotations) &&
      Equal.equals(currentMerged.reviewComments, nextReviewComments) &&
      Equal.equals(currentMerged.environmentContexts, nextEnvironmentContexts)
    ) {
      continue;
    }
    nextDraftsByThreadKey ??= { ...merged.draftsByThreadKey };
    const {
      threadContexts: _omittedContexts,
      terminalContexts: _omittedTerminalContexts,
      previewAnnotations: _omittedPreviewAnnotations,
      reviewComments: _omittedReviewComments,
      environmentContexts: _omittedEnvironmentContexts,
      ...restMerged
    } = currentMerged;
    const updated: PersistedComposerThreadDraftState = {
      ...restMerged,
      prompt,
      ...(nextTerminalContexts !== undefined ? { terminalContexts: nextTerminalContexts } : {}),
      ...(nextPreviewAnnotations !== undefined
        ? { previewAnnotations: nextPreviewAnnotations }
        : {}),
      ...(nextReviewComments !== undefined ? { reviewComments: nextReviewComments } : {}),
      ...(nextThreadContexts !== undefined && nextThreadContexts.length > 0
        ? { threadContexts: nextThreadContexts }
        : {}),
      ...(nextEnvironmentContexts !== undefined
        ? { environmentContexts: nextEnvironmentContexts }
        : {}),
    };
    if (isPersistedThreadDraftEmpty(updated)) {
      delete nextDraftsByThreadKey[delta.threadKey];
    } else {
      nextDraftsByThreadKey[delta.threadKey] = updated;
    }
  }
  return nextDraftsByThreadKey === null
    ? merged
    : { ...merged, draftsByThreadKey: nextDraftsByThreadKey };
}

function applyPendingDisplacedPromptDeltasToMergedState(
  merged: PersistedComposerDraftStoreState,
  stored: PersistedComposerDraftStoreState,
  local: PersistedComposerDraftStoreState,
  baseline: PersistedComposerDraftStoreState,
  skipThreadKeys: ReadonlySet<string>,
): PersistedComposerDraftStoreState {
  if (pendingDisplacedPromptDeltas.size === 0) {
    return merged;
  }
  let nextDraftsByThreadKey: Record<string, PersistedComposerThreadDraftState> | null = null;
  for (const [threadKey, delta] of pendingDisplacedPromptDeltas) {
    if (skipThreadKeys.has(threadKey)) continue;
    const localDraft = local.draftsByThreadKey[threadKey] ?? EMPTY_PERSISTED_THREAD_DRAFT;
    if (localDraft.prompt !== delta.expectedPrompt) continue;
    const storedDraft = stored.draftsByThreadKey[threadKey] ?? EMPTY_PERSISTED_THREAD_DRAFT;
    const baseDraft = baseline.draftsByThreadKey[threadKey] ?? EMPTY_PERSISTED_THREAD_DRAFT;
    const storedPromptChanged = storedDraft.prompt !== baseDraft.prompt;
    const storedThreadContextsChanged = !Equal.equals(
      storedDraft.threadContexts ?? [],
      baseDraft.threadContexts ?? [],
    );
    const storedTerminalContextsChanged = !Equal.equals(
      storedDraft.terminalContexts ?? [],
      baseDraft.terminalContexts ?? [],
    );
    const storedPreviewAnnotationsChanged = !Equal.equals(
      storedDraft.previewAnnotations ?? [],
      baseDraft.previewAnnotations ?? [],
    );
    const storedReviewCommentsChanged = !Equal.equals(
      storedDraft.reviewComments ?? [],
      baseDraft.reviewComments ?? [],
    );
    const storedEnvironmentContextsChanged = !Equal.equals(
      storedDraft.environmentContexts ?? [],
      baseDraft.environmentContexts ?? [],
    );
    if (
      !storedPromptChanged &&
      !storedThreadContextsChanged &&
      !storedTerminalContextsChanged &&
      !storedPreviewAnnotationsChanged &&
      !storedReviewCommentsChanged &&
      !storedEnvironmentContextsChanged
    ) {
      continue;
    }
    const currentMerged =
      (nextDraftsByThreadKey ?? merged.draftsByThreadKey)[threadKey] ??
      EMPTY_PERSISTED_THREAD_DRAFT;
    let prompt = currentMerged.prompt;
    if (storedPromptChanged) {
      prompt = mergeConcurrentPromptText(
        storedDraft.prompt,
        delta.localPromptBeforeDelta,
        baseDraft.prompt,
      );
      for (const answer of delta.answers) {
        prompt = carryDisplacedCustomAnswerIntoPrompt(prompt, answer);
      }
    }
    const baseThreadContexts = storedThreadContextsChanged
      ? mergeThreadContextRecords(
          storedDraft.threadContexts ?? [],
          localDraft.threadContexts ?? [],
          baseDraft.threadContexts ?? [],
          delta.threadContexts,
        )
      : currentMerged.threadContexts;
    const baseTerminalContexts = storedTerminalContextsChanged
      ? mergeContextRecordsByKey(
          storedDraft.terminalContexts ?? [],
          localDraft.terminalContexts ?? [],
          baseDraft.terminalContexts ?? [],
          (context) => context.id,
        )
      : currentMerged.terminalContexts;
    const basePreviewAnnotations = storedPreviewAnnotationsChanged
      ? mergeContextRecordsByKey(
          storedDraft.previewAnnotations ?? [],
          localDraft.previewAnnotations ?? [],
          baseDraft.previewAnnotations ?? [],
          (entry) => entry.id,
        )
      : currentMerged.previewAnnotations;
    const baseReviewComments = storedReviewCommentsChanged
      ? mergeContextRecordsByKey(
          storedDraft.reviewComments ?? [],
          localDraft.reviewComments ?? [],
          baseDraft.reviewComments ?? [],
          (comment) => comment.id,
        )
      : currentMerged.reviewComments;
    const baseEnvironmentContexts = storedEnvironmentContextsChanged
      ? mergeContextRecordsByKey(
          storedDraft.environmentContexts ?? [],
          localDraft.environmentContexts ?? [],
          baseDraft.environmentContexts ?? [],
          (record) => record.contextId,
        )
      : currentMerged.environmentContexts;
    const nextThreadContexts = preserveReferencedContextRecords(
      prompt,
      (kind) => kind === "thread",
      baseThreadContexts,
      (record) => record.contextId,
      [
        localDraft.threadContexts,
        storedDraft.threadContexts,
        baseDraft.threadContexts,
        delta.threadContexts,
      ],
    );
    const nextTerminalContexts = preserveReferencedContextRecords(
      prompt,
      (kind) => kind === "terminal",
      baseTerminalContexts,
      (context) => toKindScopedComposerContextId("terminal", context.id),
      [localDraft.terminalContexts, storedDraft.terminalContexts, baseDraft.terminalContexts],
    );
    const nextPreviewAnnotations = preserveReferencedContextRecords(
      prompt,
      (kind) => kind === "preview-annotation" || kind === "element",
      basePreviewAnnotations,
      (entry) => previewAnnotationContextId(entry.id),
      [localDraft.previewAnnotations, storedDraft.previewAnnotations, baseDraft.previewAnnotations],
    );
    const nextReviewComments = preserveReferencedContextRecords(
      prompt,
      (kind) => kind === "review-comment",
      baseReviewComments,
      (comment) => reviewCommentContextId(comment.id),
      [localDraft.reviewComments, storedDraft.reviewComments, baseDraft.reviewComments],
    );
    const nextEnvironmentContexts = preserveReferencedContextRecords(
      prompt,
      (kind) => kind === "environment",
      baseEnvironmentContexts,
      (record) => record.contextId,
      [
        localDraft.environmentContexts,
        storedDraft.environmentContexts,
        baseDraft.environmentContexts,
      ],
    );
    if (
      currentMerged.prompt === prompt &&
      Equal.equals(currentMerged.threadContexts, nextThreadContexts) &&
      Equal.equals(currentMerged.terminalContexts, nextTerminalContexts) &&
      Equal.equals(currentMerged.previewAnnotations, nextPreviewAnnotations) &&
      Equal.equals(currentMerged.reviewComments, nextReviewComments) &&
      Equal.equals(currentMerged.environmentContexts, nextEnvironmentContexts)
    ) {
      continue;
    }
    nextDraftsByThreadKey ??= { ...merged.draftsByThreadKey };
    const {
      threadContexts: _omittedContexts,
      terminalContexts: _omittedTerminalContexts,
      previewAnnotations: _omittedPreviewAnnotations,
      reviewComments: _omittedReviewComments,
      environmentContexts: _omittedEnvironmentContexts,
      ...restMerged
    } = currentMerged;
    const updated: PersistedComposerThreadDraftState = {
      ...restMerged,
      prompt,
      ...(nextTerminalContexts !== undefined ? { terminalContexts: nextTerminalContexts } : {}),
      ...(nextPreviewAnnotations !== undefined
        ? { previewAnnotations: nextPreviewAnnotations }
        : {}),
      ...(nextReviewComments !== undefined ? { reviewComments: nextReviewComments } : {}),
      ...(nextThreadContexts !== undefined && nextThreadContexts.length > 0
        ? { threadContexts: nextThreadContexts }
        : {}),
      ...(nextEnvironmentContexts !== undefined
        ? { environmentContexts: nextEnvironmentContexts }
        : {}),
    };
    if (isPersistedThreadDraftEmpty(updated)) {
      delete nextDraftsByThreadKey[threadKey];
    } else {
      nextDraftsByThreadKey[threadKey] = updated;
    }
  }
  return nextDraftsByThreadKey === null
    ? merged
    : { ...merged, draftsByThreadKey: nextDraftsByThreadKey };
}

function suppressConflictingPendingDraftFields(
  currentState: ComposerDraftStoreState,
  storedState: PersistedComposerDraftStoreState | null,
  checks: ReadonlyArray<TransferPromptOverrideCheck>,
): void {
  if (checks.length === 0) return;
  const baseline = composerDraftMergeBaseline;
  if (baseline === null) return;
  const currentLocal = partializeComposerDraftStoreState(currentState);
  let nextDraftsByThreadKey: Record<string, PersistedComposerThreadDraftState> | null = null;
  for (const check of checks) {
    const baseDraft = baseline.draftsByThreadKey[check.threadKey] ?? EMPTY_PERSISTED_THREAD_DRAFT;
    const storedDraft =
      storedState?.draftsByThreadKey[check.threadKey] ?? EMPTY_PERSISTED_THREAD_DRAFT;
    const localDraft =
      currentLocal.draftsByThreadKey[check.threadKey] ?? EMPTY_PERSISTED_THREAD_DRAFT;
    const promptConflicted = check.checkPrompt && storedDraft.prompt !== baseDraft.prompt;
    const contextsConflicted = !Equal.equals(
      storedDraft.threadContexts ?? [],
      baseDraft.threadContexts ?? [],
    );
    if (!promptConflicted && !(check.checkThreadContexts && contextsConflicted)) {
      continue;
    }
    pendingDisplacedPromptDeltas.delete(check.threadKey);
    const currentBase = nextDraftsByThreadKey?.[check.threadKey] ?? baseDraft;
    // Prompt and inline contexts hydrate together; suppressing one must suppress all so a
    // rejected undo's mention or imported context cannot leak into another tab's prompt on reload.
    const nextPrompt = localDraft.prompt;
    const nextThreadContexts = localDraft.threadContexts;
    const nextTerminalContexts = localDraft.terminalContexts;
    const nextPreviewAnnotations = localDraft.previewAnnotations;
    const nextReviewComments = localDraft.reviewComments;
    const nextEnvironmentContexts = localDraft.environmentContexts;
    if (
      nextPrompt === currentBase.prompt &&
      Equal.equals(nextThreadContexts, currentBase.threadContexts) &&
      Equal.equals(nextTerminalContexts, currentBase.terminalContexts) &&
      Equal.equals(nextPreviewAnnotations, currentBase.previewAnnotations) &&
      Equal.equals(nextReviewComments, currentBase.reviewComments) &&
      Equal.equals(nextEnvironmentContexts, currentBase.environmentContexts)
    ) {
      continue;
    }
    const {
      threadContexts: _omittedContexts,
      terminalContexts: _omittedTerminalContexts,
      previewAnnotations: _omittedPreviewAnnotations,
      reviewComments: _omittedReviewComments,
      environmentContexts: _omittedEnvironmentContexts,
      ...restBase
    } = currentBase;
    const workingDraft: PersistedComposerThreadDraftState = {
      ...restBase,
      prompt: nextPrompt,
      ...(nextTerminalContexts !== undefined && nextTerminalContexts.length > 0
        ? { terminalContexts: nextTerminalContexts }
        : {}),
      ...(nextPreviewAnnotations !== undefined && nextPreviewAnnotations.length > 0
        ? { previewAnnotations: nextPreviewAnnotations }
        : {}),
      ...(nextReviewComments !== undefined && nextReviewComments.length > 0
        ? { reviewComments: nextReviewComments }
        : {}),
      ...(nextThreadContexts !== undefined && nextThreadContexts.length > 0
        ? { threadContexts: nextThreadContexts }
        : {}),
      ...(nextEnvironmentContexts !== undefined && nextEnvironmentContexts.length > 0
        ? { environmentContexts: nextEnvironmentContexts }
        : {}),
    };
    nextDraftsByThreadKey ??= { ...baseline.draftsByThreadKey };
    if (isPersistedThreadDraftEmpty(workingDraft)) {
      delete nextDraftsByThreadKey[check.threadKey];
    } else {
      nextDraftsByThreadKey[check.threadKey] = workingDraft;
    }
  }
  if (nextDraftsByThreadKey !== null) {
    composerDraftMergeBaseline = {
      ...baseline,
      draftsByThreadKey: nextDraftsByThreadKey,
    };
  }
  cancelRedundantDebouncedDraftWrite(currentState);
}

function questionRequestScopeKey(key: string): string | null {
  if (!isQuestionAttachmentDraftKey(key)) return null;
  const marker = "%22:question-%22";
  const markerIndex = key.indexOf(marker);
  if (markerIndex === -1) return null;
  const afterQuestion = markerIndex + "%22:question-".length;
  const tupleIndex = key.indexOf("%22-%5B%22", afterQuestion);
  if (tupleIndex === -1) return null;
  try {
    const parsed: unknown = JSON.parse(decodeURIComponent(key.slice(tupleIndex + 4)));
    if (!Array.isArray(parsed) || typeof parsed[0] !== "string") return null;
    return `${key.slice(0, tupleIndex + 4)}${encodeURIComponent(JSON.stringify(parsed[0]))}`;
  } catch {
    return null;
  }
}

function expandCapacityScopeKeys(
  scopeKeys: ReadonlyArray<string>,
  mergedDraftsByThreadKey: Readonly<Record<string, PersistedComposerThreadDraftState>>,
  liveDraftsByThreadKey: Readonly<Record<string, ComposerThreadDraftState>>,
): string[] {
  const expanded = new Set(scopeKeys);
  const requestScopes = new Set<string>();
  for (const key of scopeKeys) {
    const requestScope = questionRequestScopeKey(key);
    if (requestScope !== null) requestScopes.add(requestScope);
  }
  if (requestScopes.size > 0) {
    for (const key of Object.keys(mergedDraftsByThreadKey)) {
      const requestScope = questionRequestScopeKey(key);
      if (requestScope !== null && requestScopes.has(requestScope)) expanded.add(key);
    }
    for (const key of Object.keys(liveDraftsByThreadKey)) {
      const requestScope = questionRequestScopeKey(key);
      if (requestScope !== null && requestScopes.has(requestScope)) expanded.add(key);
    }
  }
  return [...expanded];
}

function countMergedAttachmentsInScope(
  merged: PersistedComposerDraftStoreState,
  liveDraftsByThreadKey: Readonly<Record<string, ComposerThreadDraftState>>,
  scopeKeys: ReadonlyArray<string>,
): number {
  let total = 0;
  for (const key of expandCapacityScopeKeys(
    scopeKeys,
    merged.draftsByThreadKey,
    liveDraftsByThreadKey,
  )) {
    const persisted = merged.draftsByThreadKey[key];
    const live = liveDraftsByThreadKey[key];
    const imageIds = new Set((persisted?.attachments ?? []).map((attachment) => attachment.id));
    for (const image of live?.images ?? []) {
      imageIds.add(image.id);
    }
    const fileIds = new Set((persisted?.files ?? []).map((file) => file.id));
    for (const file of live?.files ?? []) {
      fileIds.add(file.id);
    }
    total += imageIds.size + fileIds.size;
  }
  return total;
}

function hasTransferAttachmentConflict(
  stored: PersistedComposerDraftStoreState | null,
  baseline: PersistedComposerDraftStoreState | null,
  required: {
    readonly threadKey: string;
    readonly transfers: ReadonlyArray<RequiredTransferAttachment>;
  },
): boolean {
  const storedDestAttachments = stored?.draftsByThreadKey[required.threadKey]?.attachments ?? [];
  for (const { sourceKey, sourceRecord, record } of required.transfers) {
    const storedDest = storedDestAttachments.find((candidate) => candidate.id === record.id);
    if (storedDest !== undefined && !samePersistedComposerAttachment(storedDest, record)) {
      return true;
    }
    const storedSource = stored?.draftsByThreadKey[sourceKey]?.attachments.find(
      (candidate) => candidate.id === sourceRecord.id,
    );
    if (
      storedSource !== undefined &&
      !samePersistedComposerAttachment(storedSource, sourceRecord)
    ) {
      return true;
    }
    if (storedSource === undefined) {
      const baseSource = baseline?.draftsByThreadKey[sourceKey]?.attachments.find(
        (candidate) => candidate.id === sourceRecord.id,
      );
      if (
        baseSource !== undefined &&
        (storedDest === undefined || !samePersistedComposerAttachment(storedDest, record))
      ) {
        return true;
      }
    }
  }
  return false;
}

function applyRequiredAttachmentsToMergedState(
  merged: PersistedComposerDraftStoreState,
  required: {
    readonly threadKey: string;
    readonly attachments: ReadonlyArray<PersistedComposerImageAttachment>;
  },
): PersistedComposerDraftStoreState | null {
  if (required.attachments.length === 0) {
    return merged;
  }
  const existingDraft = merged.draftsByThreadKey[required.threadKey];
  const nextAttachments = [...(existingDraft?.attachments ?? [])];
  let changed = false;
  for (const record of required.attachments) {
    const existing = nextAttachments.find((candidate) => candidate.id === record.id);
    if (existing !== undefined) {
      if (!samePersistedComposerAttachment(existing, record)) {
        return null;
      }
      continue;
    }
    nextAttachments.push(record);
    changed = true;
  }
  if (!changed) {
    return merged;
  }
  return {
    ...merged,
    draftsByThreadKey: {
      ...merged.draftsByThreadKey,
      [required.threadKey]: {
        ...(existingDraft ?? EMPTY_PERSISTED_THREAD_DRAFT),
        attachments: nextAttachments,
      },
    },
  };
}

type ComposerDraftPersistPayloadResult =
  | { readonly status: "ok"; readonly write: PendingComposerDraftWrite }
  | {
      readonly status: "conflict";
      readonly storedState: PersistedComposerDraftStoreState | null;
    }
  | { readonly status: "occupied" }
  | { readonly status: "limit" }
  | { readonly status: "read" };

function capMergedQuestionRequestAttachments(
  storedDrafts: Readonly<Record<string, PersistedComposerThreadDraftState>> | undefined,
  merged: PersistedComposerDraftStoreState,
): PersistedComposerDraftStoreState {
  const keysByScope = new Map<string, string[]>();
  for (const key of Object.keys(merged.draftsByThreadKey)) {
    const scope = questionRequestScopeKey(key);
    if (scope === null) continue;
    const list = keysByScope.get(scope);
    if (list) list.push(key);
    else keysByScope.set(scope, [key]);
  }
  let nextDraftsByThreadKey: Record<string, PersistedComposerThreadDraftState> | null = null;
  for (const groupKeys of keysByScope.values()) {
    let total = 0;
    for (const key of groupKeys) {
      const draft = merged.draftsByThreadKey[key];
      if (!draft) continue;
      total += draft.attachments.length + (draft.files?.length ?? 0);
    }
    if (total <= PROVIDER_SEND_TURN_MAX_ATTACHMENTS) continue;
    const storedAttachmentIdsByKey = new Map<string, Set<string>>();
    const storedFileIdsByKey = new Map<string, Set<string>>();
    let keptStoredCount = 0;
    for (const key of groupKeys) {
      const draft = merged.draftsByThreadKey[key];
      if (!draft) continue;
      const storedAttachmentIds = new Set(
        (storedDrafts?.[key]?.attachments ?? []).map((attachment) => attachment.id),
      );
      const storedFileIds = new Set((storedDrafts?.[key]?.files ?? []).map((file) => file.id));
      storedAttachmentIdsByKey.set(key, storedAttachmentIds);
      storedFileIdsByKey.set(key, storedFileIds);
      for (const attachment of draft.attachments) {
        if (storedAttachmentIds.has(attachment.id)) keptStoredCount += 1;
      }
      for (const file of draft.files ?? []) {
        if (storedFileIds.has(file.id)) keptStoredCount += 1;
      }
    }
    let remainingNewSlots = Math.max(0, PROVIDER_SEND_TURN_MAX_ATTACHMENTS - keptStoredCount);
    for (const key of groupKeys) {
      const draft = merged.draftsByThreadKey[key];
      if (!draft) continue;
      const storedAttachmentIds = storedAttachmentIdsByKey.get(key) ?? new Set<string>();
      const storedFileIds = storedFileIdsByKey.get(key) ?? new Set<string>();
      const nextAttachments: PersistedComposerImageAttachment[] = [];
      for (const attachment of draft.attachments) {
        if (storedAttachmentIds.has(attachment.id)) {
          nextAttachments.push(attachment);
        } else if (remainingNewSlots > 0) {
          nextAttachments.push(attachment);
          remainingNewSlots -= 1;
        }
      }
      const nextFiles: PersistedComposerDraftFileAttachment[] = [];
      for (const file of draft.files ?? []) {
        if (storedFileIds.has(file.id)) {
          nextFiles.push(file);
        } else if (remainingNewSlots > 0) {
          nextFiles.push(file);
          remainingNewSlots -= 1;
        }
      }
      if (
        nextAttachments.length === draft.attachments.length &&
        nextFiles.length === (draft.files?.length ?? 0)
      ) {
        continue;
      }
      nextDraftsByThreadKey ??= { ...merged.draftsByThreadKey };
      const { files: _omittedFiles, ...restDraft } = draft;
      const updated: PersistedComposerThreadDraftState = {
        ...restDraft,
        attachments: nextAttachments,
        ...(nextFiles.length > 0 ? { files: nextFiles } : {}),
      };
      if (isPersistedThreadDraftEmpty(updated)) {
        delete nextDraftsByThreadKey[key];
      } else {
        nextDraftsByThreadKey[key] = updated;
      }
    }
  }
  return nextDraftsByThreadKey === null
    ? merged
    : { ...merged, draftsByThreadKey: nextDraftsByThreadKey };
}

function buildComposerDraftPersistPayload(
  state: ComposerDraftStoreState,
  version: number | undefined,
  options?: DirectComposerDraftPersistOptions,
): ComposerDraftPersistPayloadResult {
  const local = partializeComposerDraftStoreState(state);
  const baseline = options?.baselineOverride ?? composerDraftMergeBaseline;
  const effectiveBaseline = baseline ?? EMPTY_PERSISTED_DRAFT_STORE_STATE;
  let storedState: PersistedComposerDraftStoreState | null = null;
  if (options !== undefined && "storedStateOverride" in options) {
    storedState = options.storedStateOverride ?? null;
  } else if (
    baseline !== null ||
    Object.keys(local.draftsByThreadKey).length > 0 ||
    options?.emptyDestinationCheck !== undefined ||
    options?.requiredAttachments !== undefined ||
    options?.capacityLimit !== undefined ||
    (options?.promptOverrideChecks !== undefined && options.promptOverrideChecks.length > 0) ||
    (options?.filePromptDeltas !== undefined && options.filePromptDeltas.length > 0) ||
    pendingDisplacedPromptDeltas.size > 0 ||
    deferredPreferStoredOnConflictByKey.size > 0
  ) {
    const stored = readStoredComposerDraftState();
    if (stored.status === "error") {
      return { status: "read" };
    }
    if (stored.status === "ok") {
      storedState = stored.state;
    }
  }
  if (options?.emptyDestinationCheck !== undefined && storedState !== null) {
    const { threadKey, preMoveLocalDest } = options.emptyDestinationCheck;
    const mergedDestBeforeMove = mergePersistedThreadDraft(
      storedState.draftsByThreadKey[threadKey],
      preMoveLocalDest,
      effectiveBaseline.draftsByThreadKey[threadKey],
      true,
    );
    if (persistedThreadDraftHasUserContent(mergedDestBeforeMove)) {
      return { status: "occupied" };
    }
  }
  if (
    options?.requiredAttachments !== undefined &&
    hasTransferAttachmentConflict(storedState, baseline, options.requiredAttachments)
  ) {
    return { status: "conflict", storedState };
  }
  if (
    options?.promptOverrideChecks !== undefined &&
    options.promptOverrideChecks.length > 0 &&
    hasTransferPromptConflict(storedState, baseline, options.promptOverrideChecks)
  ) {
    return { status: "conflict", storedState };
  }
  const protectedConflictKeys = new Set<string>();
  if (storedState !== null && deferredPreferStoredOnConflictByKey.size > 0) {
    for (const [key, protectedSnapshot] of deferredPreferStoredOnConflictByKey) {
      if (
        !Equal.equals(
          toProtectedDeferredDraftSnapshot(local.draftsByThreadKey[key]),
          protectedSnapshot,
        )
      ) {
        continue;
      }
      if (
        !Equal.equals(
          toProtectedDeferredDraftSnapshot(storedState.draftsByThreadKey[key]),
          toProtectedDeferredDraftSnapshot(effectiveBaseline.draftsByThreadKey[key]),
        )
      ) {
        protectedConflictKeys.add(key);
      }
    }
  }
  let merged =
    storedState !== null
      ? mergeComposerDraftStates(
          storedState,
          local,
          effectiveBaseline,
          options?.preferStoredOnConflict === true,
          protectedConflictKeys,
        )
      : local;
  if (storedState !== null) {
    const skipDisplacedDeltaKeys = new Set<string>([
      ...protectedConflictKeys,
      ...(options?.promptOverrideChecks?.map((check) => check.threadKey) ?? []),
      ...(options?.filePromptDeltas?.map((delta) => delta.threadKey) ?? []),
    ]);
    merged = applyPendingDisplacedPromptDeltasToMergedState(
      merged,
      storedState,
      local,
      effectiveBaseline,
      skipDisplacedDeltaKeys,
    );
    if (options?.filePromptDeltas !== undefined && options.filePromptDeltas.length > 0) {
      merged = applyFilePromptDeltasToMergedState(
        merged,
        storedState,
        local,
        effectiveBaseline,
        options.filePromptDeltas,
      );
    }
  }
  if (options?.requiredAttachments !== undefined) {
    const requiredRecords = [
      ...new Map(
        options.requiredAttachments.transfers.map(({ record }) => [record.id, record]),
      ).values(),
    ];
    const ensured = applyRequiredAttachmentsToMergedState(merged, {
      threadKey: options.requiredAttachments.threadKey,
      attachments: requiredRecords,
    });
    if (ensured === null) {
      return { status: "conflict", storedState };
    }
    merged = ensured;
  }
  if (
    options?.capacityLimit !== undefined &&
    countMergedAttachmentsInScope(
      merged,
      state.draftsByThreadKey,
      options.capacityLimit.scopeKeys,
    ) +
      options.capacityLimit.reservedCount >
      options.capacityLimit.maxAttachments
  ) {
    return { status: "limit" };
  }
  merged = capMergedQuestionRequestAttachments(storedState?.draftsByThreadKey, merged);
  let writtenLocal = local;
  if (protectedConflictKeys.size > 0) {
    const nextLocalDrafts = { ...local.draftsByThreadKey };
    for (const key of protectedConflictKeys) {
      const adjusted = applyBaselinePromptFieldsToDraft(
        nextLocalDrafts[key],
        effectiveBaseline.draftsByThreadKey[key],
      );
      if (adjusted === undefined) {
        delete nextLocalDrafts[key];
      } else {
        nextLocalDrafts[key] = adjusted;
      }
    }
    writtenLocal = { ...local, draftsByThreadKey: nextLocalDrafts };
  }
  const text = JSON.stringify({ state: merged, version });
  return { status: "ok", write: { text, local: writtenLocal, merged, protectedConflictKeys } };
}

function serializeComposerDraftState(value: StorageValue<ComposerPersistState>): string {
  composerDraftPendingWrite = null;
  if (!("capturedState" in value.state)) {
    return JSON.stringify({ state: value.state, version: value.version });
  }
  const payload = buildComposerDraftPersistPayload(value.state.capturedState, value.version);
  if (payload.status !== "ok") {
    throw new Error(`Composer draft persistence rejected: ${payload.status}`);
  }
  composerDraftPendingWrite = payload.write;
  return payload.write.text;
}

const composerDebouncedStorage = createDeferredStorage<StorageValue<ComposerPersistState>>(
  {
    getItem: (name) => composerDraftBaseStorage.getItem(name),
    setItem: (name, text) => {
      try {
        composerDraftBaseStorage.setItem(name, text);
        if (composerDraftPendingWrite?.text === text) {
          composerDraftMergeBaseline = composerDraftPendingWrite.local;
          composerDraftLastWrite = {
            text: composerDraftPendingWrite.text,
            merged: composerDraftPendingWrite.merged,
          };
          clearConsumedDisplacedPromptDeltas(composerDraftPendingWrite.local);
          clearCommittedDeferredConflictProtections(
            composerDraftPendingWrite.local,
            composerDraftPendingWrite.protectedConflictKeys,
          );
        }
      } catch {
        // Quota or read-only storage failures must not escape debounced timers or beforeunload.
      } finally {
        composerDraftPendingWrite = null;
      }
    },
    removeItem: (name) => {
      composerDraftBaseStorage.removeItem(name);
      composerDraftMergeBaseline = null;
      composerDraftLastWrite = null;
      composerDraftPendingWrite = null;
      pendingDisplacedPromptDeltas.clear();
      deferredPreferStoredOnConflictByKey.clear();
      unverifiedMoveDestinationByPair.clear();
    },
  },
  serializeComposerDraftState,
  COMPOSER_PERSIST_DEBOUNCE_MS,
);

const composerPersistStorage: PersistStorage<ComposerPersistState> = {
  getItem: (name) => {
    try {
      const raw = composerDebouncedStorage.getItem(name);
      if (typeof raw !== "string") {
        return null;
      }
      return JSON.parse(raw) as StorageValue<ComposerPersistState>;
    } catch {
      return null;
    }
  },
  setItem: (name, value) => composerDebouncedStorage.setItem(name, value),
  removeItem: (name) => composerDebouncedStorage.removeItem(name),
};

if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  window.addEventListener("beforeunload", () => {
    composerDebouncedStorage.flush();
  });
}

export const PersistedComposerImageAttachment = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  mimeType: Schema.String,
  sizeBytes: Schema.Number,
  source: Schema.optional(SnapShotSource),
  dataUrl: Schema.String,
});
export type PersistedComposerImageAttachment = typeof PersistedComposerImageAttachment.Type;

export interface ComposerImageAttachment extends Omit<ChatImageAttachment, "previewUrl"> {
  previewUrl: string;
  file: File;
}

export interface ComposerFileAttachment extends Omit<ChatFileAttachment, "previewUrl"> {
  file: File | null;
  uploadedAttachmentId?: string;
  uploadEnvironmentId?: EnvironmentId;
}

export function composerFileNeedsReattach(file: ComposerFileAttachment): boolean {
  return file.file === null && file.uploadedAttachmentId === undefined;
}

/** Strips upload ids another environment owns; local bytes re-upload, byte-less files need reattaching. */
function clearStaleFileUploadMetadata(
  draft: ComposerThreadDraftState,
  environmentId: EnvironmentId | null,
): ComposerThreadDraftState {
  let changed = false;
  const files = draft.files.map((file) => {
    if (
      (file.uploadedAttachmentId === undefined && file.uploadEnvironmentId === undefined) ||
      file.uploadEnvironmentId === environmentId
    ) {
      return file;
    }

    changed = true;
    const nextFile = { ...file };
    delete nextFile.uploadedAttachmentId;
    delete nextFile.uploadEnvironmentId;
    return nextFile;
  });

  return changed ? { ...draft, files } : draft;
}

export const PersistedComposerFileAttachment = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  mimeType: Schema.String,
  sizeBytes: Schema.Number,
  attachmentId: Schema.String,
  environmentId: EnvironmentId,
  source: Schema.optional(PastedTextAttachmentSource),
});
export type PersistedComposerFileAttachment = typeof PersistedComposerFileAttachment.Type;

/** File handles cannot serialize; metadata-only markers hydrate as needs-reattach rows. */
export const PersistedComposerDraftFileAttachment = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  mimeType: Schema.String,
  sizeBytes: Schema.Number,
  attachmentId: Schema.optionalKey(Schema.String),
  environmentId: Schema.optionalKey(EnvironmentId),
  source: Schema.optional(PastedTextAttachmentSource),
});
export type PersistedComposerDraftFileAttachment = typeof PersistedComposerDraftFileAttachment.Type;
const isPersistedComposerDraftFileAttachment = Schema.is(PersistedComposerDraftFileAttachment);

const PersistedTerminalContextDraft = Schema.Struct({
  id: Schema.String,
  threadId: ThreadId,
  createdAt: Schema.String,
  terminalId: Schema.String,
  terminalLabel: Schema.String,
  lineStart: Schema.Number,
  lineEnd: Schema.Number,
  text: Schema.optionalKey(Schema.String),
});
type PersistedTerminalContextDraft = typeof PersistedTerminalContextDraft.Type;

const PersistedComposerThreadDraftState = Schema.Struct({
  prompt: Schema.String,
  attachments: Schema.Array(PersistedComposerImageAttachment),
  files: Schema.optionalKey(Schema.Array(PersistedComposerDraftFileAttachment)),
  terminalContexts: Schema.optionalKey(Schema.Array(PersistedTerminalContextDraft)),
  previewAnnotations: Schema.optionalKey(Schema.Array(PreviewAnnotationPayloadSchema)),
  reviewComments: Schema.optionalKey(Schema.Array(ReviewCommentContextSchema)),
  threadContexts: Schema.optionalKey(Schema.Array(ThreadContextRecord)),
  environmentContexts: Schema.optionalKey(Schema.Array(EnvironmentContextRecord)),
  replyTo: Schema.optionalKey(ResponseContextRecord),
  modelSelectionByProvider: Schema.optionalKey(Schema.Record(ProviderInstanceId, ModelSelection)),
  activeProvider: Schema.optionalKey(Schema.NullOr(ProviderInstanceId)),
  modelSelectionExplicit: Schema.optionalKey(Schema.Boolean),
  runtimeMode: Schema.optionalKey(RuntimeMode),
  interactionMode: Schema.optionalKey(ProviderInteractionMode),
});
type PersistedComposerThreadDraftState = typeof PersistedComposerThreadDraftState.Type;

type ProviderOptionSelectionsByProvider = Partial<
  Record<string, ReadonlyArray<ProviderOptionSelection>>
>;

type LegacyCodexFields = {
  effort?: unknown;
  codexFastMode?: unknown;
  serviceTier?: unknown;
};

type LegacyThreadModelFields = {
  provider?: unknown;
  model?: unknown;
  modelOptions?: unknown;
};

type LegacyV2ThreadDraftFields = {
  modelSelection?: ModelSelection | null;
  modelOptions?: unknown;
};

type LegacyPersistedComposerThreadDraftState = PersistedComposerThreadDraftState &
  LegacyCodexFields &
  LegacyThreadModelFields &
  LegacyV2ThreadDraftFields;

type LegacyStickyModelFields = {
  stickyProvider?: unknown;
  stickyModel?: unknown;
  stickyModelOptions?: unknown;
};

type LegacyV2StoreFields = {
  stickyModelSelection?: ModelSelection | null;
  stickyModelOptions?: unknown;
  projectDraftThreadIdByProjectId?: Record<string, string> | null;
  draftsByThreadId?: Record<string, PersistedComposerThreadDraftState> | null;
  draftThreadsByThreadId?: Record<string, PersistedDraftThreadState> | null;
  projectDraftThreadIdByProjectKey?: Record<string, string> | null;
  draftsByThreadKey?: Record<string, PersistedComposerThreadDraftState> | null;
  draftThreadsByThreadKey?: Record<string, PersistedDraftThreadState> | null;
  projectDraftThreadKeyByProjectKey?: Record<string, string> | null;
  logicalProjectDraftThreadKeyByLogicalProjectKey?: Record<string, string> | null;
};

type LegacyPersistedComposerDraftStoreState = PersistedComposerDraftStoreState &
  LegacyStickyModelFields &
  LegacyV2StoreFields;

const PersistedDraftThreadState = Schema.Struct({
  threadId: ThreadId,
  environmentId: Schema.String,
  projectId: ProjectId,
  logicalProjectKey: Schema.optionalKey(Schema.String),
  environmentSelection: Schema.optionalKey(Schema.Literals(["auto", "manual"])),
  loadBalancedEnvironmentId: Schema.optionalKey(Schema.NullOr(Schema.String)),
  createdAt: Schema.String,
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
  branch: Schema.NullOr(Schema.String),
  worktreePath: Schema.NullOr(Schema.String),
  envMode: DraftThreadEnvModeSchema,
  startFromOrigin: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  workspaceExplicit: Schema.optionalKey(Schema.Boolean),
  checkoutPullRequest: Schema.optionalKey(
    Schema.Struct({ url: Schema.String, branch: Schema.String }),
  ),
  worktreeRepositories: Schema.optionalKey(Schema.Array(Schema.String)),
  promotedTo: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({
        environmentId: Schema.String,
        threadId: Schema.String,
      }),
    ),
  ),
});
type PersistedDraftThreadState = typeof PersistedDraftThreadState.Type;

const PersistedComposerDraftStoreState = Schema.Struct({
  draftsByThreadKey: Schema.Record(Schema.String, PersistedComposerThreadDraftState),
  draftThreadsByThreadKey: Schema.Record(Schema.String, PersistedDraftThreadState),
  logicalProjectDraftThreadKeyByLogicalProjectKey: Schema.Record(Schema.String, Schema.String),
  stickyModelSelectionByProvider: Schema.optionalKey(
    Schema.Record(ProviderInstanceId, ModelSelection),
  ),
  stickyOptionsByModelByProvider: Schema.optionalKey(
    Schema.Record(ProviderInstanceId, Schema.Record(Schema.String, ProviderOptionSelections)),
  ),
  stickyActiveProvider: Schema.optionalKey(Schema.NullOr(ProviderInstanceId)),
});
type PersistedComposerDraftStoreState = typeof PersistedComposerDraftStoreState.Type;

export interface ComposerContextAddOptions {
  appendReference?: boolean;
  allowDuplicateReference?: boolean;
  /** `false` to append synchronously instead of asking a mounted editor for its current caret. */
  insertAtCaret?: boolean;
}

export type ComposerContextInsertionHandler = (
  references: ReadonlyArray<ComposerContextReference>,
) => boolean;
const contextInsertionHandlers = new Map<string, ComposerContextInsertionHandler>();

export interface ComposerThreadDraftState {
  prompt: string;
  images: ComposerImageAttachment[];
  files: ComposerFileAttachment[];
  nonPersistedImageIds: string[];
  persistedAttachments: PersistedComposerImageAttachment[];
  terminalContexts: TerminalContextDraft[];
  previewAnnotations: PreviewAnnotationPayload[];
  reviewComments: ReviewCommentContext[];
  threadContexts: ThreadContextRecord[];
  environmentContexts: EnvironmentContextRecord[];
  /** The response this message replies to. It becomes a context record when the message is sent. */
  replyTo: ResponseContextRecord | null;
  modelSelectionByProvider: Partial<Record<ProviderInstanceId, ModelSelection>>;
  activeProvider: ProviderInstanceId | null;
  modelSelectionExplicit?: boolean;
  runtimeMode: RuntimeMode | null;
  interactionMode: ProviderInteractionMode | null;
}

export function composerDraftHasUserContent(
  draft: ComposerThreadDraftState | null | undefined,
): boolean {
  if (!draft) {
    return false;
  }
  return (
    draft.prompt.trim().length > 0 ||
    draft.images.length > 0 ||
    draft.files.length > 0 ||
    draft.persistedAttachments.length > 0 ||
    draft.terminalContexts.length > 0 ||
    draft.previewAnnotations.length > 0 ||
    draft.reviewComments.length > 0 ||
    draft.threadContexts.length > 0 ||
    draft.environmentContexts.length > 0 ||
    draft.replyTo !== null
  );
}

export interface DraftSessionState {
  threadId: ThreadId;
  environmentId: EnvironmentId;
  projectId: ProjectId;
  logicalProjectKey: string;
  environmentSelection?: "auto" | "manual";
  loadBalancedEnvironmentId?: EnvironmentId | null;
  createdAt: string;
  runtimeMode: RuntimeMode;
  interactionMode: ProviderInteractionMode;
  branch: string | null;
  worktreePath: string | null;
  envMode: DraftThreadEnvMode;
  startFromOrigin: boolean;
  /** The user chose the workspace; without it a draft moving machine takes the new project's default. */
  workspaceExplicit?: true;
  /** Linked to the thread when the draft is sent on this branch. */
  checkoutPullRequest?: DraftCheckoutPullRequest;
  /**
   * Tracked repositories a new worktree thread gets a worktree for, by tracked path. Absent
   * until the user chooses, which leaves the choice to the server's default.
   */
  worktreeRepositories?: ReadonlyArray<string>;
  promotedTo?: ScopedThreadRef | null;
}

export type DraftThreadState = DraftSessionState;

export interface DraftCheckoutPullRequest {
  readonly url: string;
  readonly branch: string;
}

/**
 * The pull request to link when this draft becomes a thread. Matching the branch at send time,
 * rather than clearing on every branch write, matters: right after a local checkout the live
 * branch sync briefly writes the stale pre-checkout branch back onto the draft before the fresh
 * git status lands.
 */
export function checkoutPullRequestUrlToLink(
  draft: Pick<DraftSessionState, "branch" | "checkoutPullRequest"> | null | undefined,
): string | null {
  const checkout = draft?.checkoutPullRequest;
  return checkout && draft.branch === checkout.branch ? checkout.url : null;
}

interface ProjectDraftSession extends DraftSessionState {
  draftId: DraftId;
}

export type ComposerThreadTarget = ScopedThreadRef | DraftId;

interface ComposerDraftStoreState {
  draftsByThreadKey: Record<string, ComposerThreadDraftState>;
  draftThreadsByThreadKey: Record<string, DraftThreadState>;
  logicalProjectDraftThreadKeyByLogicalProjectKey: Record<string, string>;
  backgroundSubmissionThreadKeys: Record<string, true>;
  /**
   * Where each finalized draft went, so `/draft/<id>` keeps leading to its thread (Back, an
   * "Open draft" toast) after the draft is gone. In memory only, one small entry per sent draft.
   */
  promotedDraftRedirects: Record<string, ScopedThreadRef>;
  rewindingThreadKeys: ReadonlySet<string>;
  stickyModelSelectionByProvider: Partial<Record<ProviderInstanceId, ModelSelection>>;
  stickyOptionsByModelByProvider: Partial<
    Record<ProviderInstanceId, Partial<Record<string, ReadonlyArray<ProviderOptionSelection>>>>
  >;
  stickyActiveProvider: ProviderInstanceId | null;
  getComposerDraft: (target: ComposerThreadTarget) => ComposerThreadDraftState | null;
  getDraftSessionByLogicalProjectKey: (logicalProjectKey: string) => ProjectDraftSession | null;
  getDraftThreadByProjectRef: (projectRef: ScopedProjectRef) => ProjectDraftSession | null;
  getDraftSessionByProjectRef: (projectRef: ScopedProjectRef) => ProjectDraftSession | null;
  getDraftSession: (draftId: DraftId) => DraftSessionState | null;
  getDraftSessionByRef: (threadRef: ScopedThreadRef) => DraftSessionState | null;
  getDraftIdByRef: (threadRef: ScopedThreadRef) => DraftId | null;
  getPromotedDraftRedirect: (draftId: DraftId) => ScopedThreadRef | null;
  getDraftThreadByRef: (threadRef: ScopedThreadRef) => DraftThreadState | null;
  getDraftThread: (threadRef: ComposerThreadTarget) => DraftThreadState | null;
  listDraftThreadKeys: () => string[];
  hasDraftThreadsInEnvironment: (environmentId: EnvironmentId) => boolean;
  setLogicalProjectDraftThreadId: (
    logicalProjectKey: string,
    projectRef: ScopedProjectRef,
    draftId: DraftId,
    options?: {
      threadId?: ThreadId;
      branch?: string | null;
      worktreePath?: string | null;
      createdAt?: string;
      envMode?: DraftThreadEnvMode;
      startFromOrigin?: boolean;
      workspaceExplicit?: boolean;
      runtimeMode?: RuntimeMode;
      interactionMode?: ProviderInteractionMode;
      environmentSelection?: "auto" | "manual";
      loadBalancedEnvironmentId?: EnvironmentId | null;
      checkoutPullRequest?: DraftCheckoutPullRequest | null;
    },
  ) => void;
  setProjectDraftThreadId: (
    projectRef: ScopedProjectRef,
    draftId: DraftId,
    options?: {
      threadId?: ThreadId;
      branch?: string | null;
      worktreePath?: string | null;
      createdAt?: string;
      envMode?: DraftThreadEnvMode;
      startFromOrigin?: boolean;
      workspaceExplicit?: boolean;
      runtimeMode?: RuntimeMode;
      interactionMode?: ProviderInteractionMode;
      environmentSelection?: "auto" | "manual";
      loadBalancedEnvironmentId?: EnvironmentId | null;
      checkoutPullRequest?: DraftCheckoutPullRequest | null;
    },
  ) => void;
  setDraftThreadContext: (
    threadRef: ComposerThreadTarget,
    options: {
      branch?: string | null;
      worktreePath?: string | null;
      projectRef?: ScopedProjectRef;
      createdAt?: string;
      envMode?: DraftThreadEnvMode;
      startFromOrigin?: boolean;
      workspaceExplicit?: boolean;
      runtimeMode?: RuntimeMode;
      interactionMode?: ProviderInteractionMode;
      environmentSelection?: "auto" | "manual";
      loadBalancedEnvironmentId?: EnvironmentId | null;
      checkoutPullRequest?: DraftCheckoutPullRequest | null;
      worktreeRepositories?: ReadonlyArray<string> | null;
    },
  ) => void;
  clearProjectDraftThreadId: (projectRef: ScopedProjectRef) => void;
  clearProjectDraftThreadById: (
    projectRef: ScopedProjectRef,
    threadRef: ComposerThreadTarget,
  ) => void;
  markDraftThreadPromoting: (threadRef: ComposerThreadTarget, promotedTo?: ScopedThreadRef) => void;
  finalizePromotedDraftThread: (threadRef: ComposerThreadTarget) => void;
  clearDraftThread: (threadRef: ComposerThreadTarget) => void;
  setStickyModelSelection: (modelSelection: ModelSelection | null | undefined) => void;
  setPrompt: (threadRef: ComposerThreadTarget, prompt: string) => void;
  /**
   * Appends displaced custom answers and referenced thread contexts onto the current/merged
   * prompt without clobbering concurrent edits saved by another tab.
   */
  carryDisplacedAnswers: (
    threadRef: ComposerThreadTarget,
    answers: ReadonlyArray<string>,
    options?: {
      readonly threadContexts?: ReadonlyArray<ThreadContextRecord>;
    },
  ) => {
    readonly changed: boolean;
    readonly prompt: string;
    readonly addedThreadContextIds: string[];
  };
  /**
   * Updates prompt and optionally removes thread contexts only if durable storage has not
   * diverged from this tab's baseline; on conflict, suppresses stale pending overwrites.
   */
  updatePromptWithoutConflict: (
    threadRef: ComposerThreadTarget,
    prompt: string,
    options?: {
      readonly removeThreadContextIds?: ReadonlySet<string>;
    },
  ) => "ok" | "conflict" | "storage";
  setTerminalContexts: (threadRef: ComposerThreadTarget, contexts: TerminalContextDraft[]) => void;
  setModelSelection: (
    threadRef: ComposerThreadTarget,
    modelSelection: ModelSelection | null | undefined,
    opts?: {
      explicit?: boolean;
      /** Replace existing options even when the incoming selection has none. */
      replaceOptions?: boolean;
    },
  ) => void;
  /** Lets the thread's model show again once the server accepted this exact pick. */
  releaseModelSelection: (threadRef: ScopedThreadRef, modelSelection: ModelSelection) => void;
  applyStickyState: (threadRef: ComposerThreadTarget) => void;
  setProviderModelOptions: (
    threadRef: ComposerThreadTarget,
    provider: ProviderDriverKind,
    nextProviderOptions: ReadonlyArray<ProviderOptionSelection> | null | undefined,
    options?: {
      instanceId?: ProviderInstanceId | null | undefined;
      model?: string | null | undefined;
      persistSticky?: boolean;
    },
  ) => void;
  setRuntimeMode: (
    threadRef: ComposerThreadTarget,
    runtimeMode: RuntimeMode | null | undefined,
  ) => void;
  setInteractionMode: (
    threadRef: ComposerThreadTarget,
    interactionMode: ProviderInteractionMode | null | undefined,
  ) => void;
  addImage: (threadRef: ComposerThreadTarget, image: ComposerImageAttachment) => boolean;
  addImages: (
    threadRef: ComposerThreadTarget,
    images: ComposerImageAttachment[],
    options?: {
      allowDuplicates?: boolean;
      capacityScopeTargets?: ReadonlyArray<ComposerThreadTarget>;
      reservedAttachments?: number;
      failClosedOnStorageError?: boolean;
      onCapacityExceeded?: (image: ComposerImageAttachment) => void;
      onStorageError?: (image: ComposerImageAttachment) => void;
    },
  ) => string[];
  removeImage: (threadRef: ComposerThreadTarget, imageId: string) => void;
  /** Swaps an image's bytes in place, keeping its id so references and position hold. */
  replaceImageFile: (
    threadRef: ComposerThreadTarget,
    imageId: string,
    file: File,
    options?: {
      readonly persisted?: PersistedComposerImageAttachment;
      readonly expectedFile?: File;
      readonly capacityScopeTargets?: ReadonlyArray<ComposerThreadTarget>;
      readonly reservedAttachments?: number;
    },
  ) => boolean;
  /** `addedIds` lists appended files; `committedIds` also lists re-picks that replaced a marker. */
  addFiles: (
    threadRef: ComposerThreadTarget,
    files: ComposerFileAttachment[],
    options?: {
      allowDuplicates?: boolean;
      appendReference?: boolean;
      capacityScopeTargets?: ReadonlyArray<ComposerThreadTarget>;
      reservedAttachments?: number;
      failClosedOnStorageError?: boolean;
      onCapacityExceeded?: (file: ComposerFileAttachment) => void;
      onStorageError?: (file: ComposerFileAttachment) => void;
    },
  ) => { addedIds: string[]; committedIds: string[] };
  removeFile: (threadRef: ComposerThreadTarget, fileId: string) => void;
  /** Drops attachments another draft now holds: previews stay live, text and contexts stay put. */
  removeMovedAttachments: (threadRef: ComposerThreadTarget, ids: ReadonlySet<string>) => void;
  /**
   * Moves attachments from `from` to `to`, persisting saved photos and clearing moved sources in
   * one write. Without `commitOnStorageFailure`, storage or capacity failure leaves every draft
   * and preview URL untouched; with it, fitting attachments move while unverified saved records
   * and capacity-overflow items remain recoverable on their source.
   */
  transferAttachments: (input: {
    readonly from: ReadonlyArray<ComposerThreadTarget>;
    readonly to: ComposerThreadTarget;
    readonly ids?: ReadonlySet<string>;
    readonly clearSources?: boolean;
    readonly commitOnStorageFailure?: boolean;
    readonly maxDestinationAttachments?: number;
    readonly capacityScopeTargets?: ReadonlyArray<ComposerThreadTarget>;
    readonly reservedAttachments?: number;
    readonly promptByTarget?: ReadonlyArray<{
      readonly target: ComposerThreadTarget;
      readonly prompt: string;
      readonly removeThreadContextIds?: ReadonlySet<string>;
    }>;
  }) => {
    readonly ok: boolean;
    readonly failureReason?: "storage" | "limit" | "conflict";
    readonly movedIds: string[];
    readonly unmovedAttachments: Array<ComposerImageAttachment | ComposerFileAttachment>;
  };
  setFileUpload: (
    threadRef: ComposerThreadTarget,
    fileId: string,
    environmentId: EnvironmentId,
    attachmentId: string,
  ) => void;
  markFileUploadMissing: (
    threadRef: ComposerThreadTarget,
    fileId: string,
    environmentId: EnvironmentId,
    attachmentId: string,
  ) => boolean;
  insertTerminalContext: (
    threadRef: ComposerThreadTarget,
    prompt: string,
    context: TerminalContextDraft,
    index: number,
  ) => boolean;
  addTerminalContexts: (
    threadRef: ComposerThreadTarget,
    contexts: TerminalContextDraft[],
    options?: ComposerContextAddOptions,
  ) => void;
  removeTerminalContext: (threadRef: ComposerThreadTarget, contextId: string) => void;
  clearTerminalContexts: (threadRef: ComposerThreadTarget) => void;
  addPreviewAnnotation: (
    threadRef: ComposerThreadTarget,
    annotation: PreviewAnnotationPayload,
    options?: ComposerContextAddOptions,
  ) => void;
  setPreviewAnnotations: (
    threadRef: ComposerThreadTarget,
    annotations: ReadonlyArray<PreviewAnnotationPayload>,
  ) => void;
  removePreviewAnnotation: (threadRef: ComposerThreadTarget, annotationId: string) => void;
  setReplyTo: (threadRef: ComposerThreadTarget, response: ResponseContextRecord | null) => void;
  addReviewComment: (
    threadRef: ComposerThreadTarget,
    comment: ReviewCommentContext,
    options?: ComposerContextAddOptions,
  ) => void;
  setContextInsertionHandler: (
    threadRef: ComposerThreadTarget,
    handler: ComposerContextInsertionHandler | null,
  ) => (() => void) | undefined;
  setReviewComments: (
    threadRef: ComposerThreadTarget,
    comments: ReadonlyArray<ReviewCommentContext>,
  ) => void;
  removeReviewComment: (threadRef: ComposerThreadTarget, commentId: string) => void;
  addThreadContexts: (
    threadRef: ComposerThreadTarget,
    records: ReadonlyArray<ThreadContextRecord>,
    options?: ComposerContextAddOptions,
  ) => void;
  setThreadContexts: (
    threadRef: ComposerThreadTarget,
    records: ReadonlyArray<ThreadContextRecord>,
  ) => void;
  removeThreadContexts: (threadRef: ComposerThreadTarget, contextIds: ReadonlySet<string>) => void;
  /** Mentions machines as context; already-mentioned machines are skipped. */
  addEnvironmentContexts: (
    threadRef: ComposerThreadTarget,
    records: ReadonlyArray<EnvironmentContextRecord>,
    options?: ComposerContextAddOptions,
  ) => void;
  setEnvironmentContexts: (
    threadRef: ComposerThreadTarget,
    records: ReadonlyArray<EnvironmentContextRecord>,
  ) => void;
  clearPersistedAttachments: (threadRef: ComposerThreadTarget) => void;
  syncPersistedAttachments: (
    threadRef: ComposerThreadTarget,
    attachments: PersistedComposerImageAttachment[],
    options?: {
      readonly enforceCapacityLimit?: boolean;
      readonly capacityScopeTargets?: ReadonlyArray<ComposerThreadTarget>;
      readonly reservedAttachments?: number;
      readonly removeOnCapacityExceededIds?: ReadonlySet<string>;
    },
  ) => Promise<"ok" | "limit" | "storage">;
  /** Saves records for the supplied images that the draft still owns after serialization. */
  appendPersistedAttachments: (
    threadRef: ComposerThreadTarget,
    images: ReadonlyArray<ComposerImageAttachment>,
    attachments: ReadonlyArray<PersistedComposerImageAttachment>,
    options?: {
      readonly capacityScopeTargets?: ReadonlyArray<ComposerThreadTarget>;
      readonly reservedAttachments?: number;
      readonly removeOnCapacityExceeded?: boolean;
    },
  ) => Promise<"ok" | "limit" | "storage">;
  clearComposerContent: (threadRef: ComposerThreadTarget) => void;
  /** Clears text and attachments, preserving terminal/element contexts, preview annotations, and review comments. */
  clearComposerPromptAndImages: (threadRef: ComposerThreadTarget) => void;
  /** Moves all user content into a destination that has none; otherwise leaves both drafts alone. */
  moveComposerContent: (
    from: ComposerThreadTarget,
    to: ComposerThreadTarget,
    options?: {
      readonly promptOverride?: string;
      readonly explicitModelSelection?: ModelSelection;
    },
  ) => "ok" | "occupied" | "limit" | "storage";
  /**
   * Atomically merges, persists, and verifies a restored stash draft (prompt, contexts,
   * replyTo, files, and images) against the latest stored draft before updating live state.
   */
  commitStashRestore: (input: {
    readonly threadRef: ComposerThreadTarget;
    readonly draftBeforeRestore: ComposerThreadDraftState | undefined;
    readonly localPromptBeforeRestore: string;
    readonly restoredPrompt: string;
    readonly candidateReplyTo: ResponseContextRecord | null;
    readonly restoredContextIds?: ReadonlyArray<string>;
    readonly stashedFiles: ReadonlyArray<{
      readonly file: ComposerFileAttachment;
      readonly expired: boolean;
    }>;
    readonly stashedImages: ReadonlyArray<{
      readonly image: ComposerImageAttachment;
      readonly persisted: PersistedComposerImageAttachment;
    }>;
    readonly reservedAttachments: number;
  }) =>
    | {
        readonly status: "ok";
        readonly prompt: string;
        readonly redundantUploadsToRelease: ReadonlyArray<{
          readonly id: string;
          readonly attachmentId: string;
        }>;
      }
    | {
        readonly status: "limit";
        readonly rejectedFiles: ComposerFileAttachment[];
        readonly rejectedImages: ComposerImageAttachment[];
      }
    | { readonly status: "storage"; readonly writeFailed: boolean };
}

export interface EffectiveComposerModelState {
  selectedModel: string;
  modelOptions: ProviderOptionSelectionsByProvider | null;
}

interface ComposerDraftModelState {
  activeProvider: ProviderInstanceId | null;
  modelSelectionByProvider: Partial<Record<ProviderInstanceId, ModelSelection>>;
  modelSelectionExplicit: boolean;
}

function selectionsByInstance(
  modelSelection: ModelSelection | null | undefined,
): Partial<Record<string, ModelSelection>> | null {
  return modelSelection ? { [modelSelection.instanceId]: modelSelection } : null;
}

function modelSelectionByProviderToOptions(
  map: Partial<Record<string, ModelSelection>> | null | undefined,
): ProviderOptionSelectionsByProvider | null {
  if (!map) return null;
  const result: ProviderOptionSelectionsByProvider = {};
  for (const [provider, selection] of Object.entries(map)) {
    if (selection?.options && selection.options.length > 0) {
      result[provider] = selection.options;
    }
  }
  return Object.keys(result).length > 0 ? result : null;
}

function cloneModelSelection(selection: ModelSelection): DeepMutable<ModelSelection> {
  return {
    ...selection,
    ...(selection.options ? { options: selection.options.map((option) => ({ ...option })) } : {}),
  } as DeepMutable<ModelSelection>;
}

function compactModelSelectionByProvider(
  selections: Partial<Record<ProviderInstanceId, ModelSelection>>,
): DeepMutable<Record<ProviderInstanceId, ModelSelection>> {
  const entries: Array<[string, DeepMutable<ModelSelection>]> = [];
  for (const [provider, selection] of Object.entries(selections)) {
    if (selection !== undefined) {
      entries.push([provider, cloneModelSelection(selection)]);
    }
  }
  return Object.fromEntries(entries) as DeepMutable<Record<ProviderInstanceId, ModelSelection>>;
}

function compactStickyOptionsByModel(
  optionsByModelByProvider: ComposerDraftStoreState["stickyOptionsByModelByProvider"],
): NonNullable<PersistedComposerDraftStoreState["stickyOptionsByModelByProvider"]> {
  if (!optionsByModelByProvider || typeof optionsByModelByProvider !== "object") {
    return {} as NonNullable<PersistedComposerDraftStoreState["stickyOptionsByModelByProvider"]>;
  }
  const result: Record<string, Record<string, ReadonlyArray<ProviderOptionSelection>>> = {};
  for (const [instanceId, optionsByModel] of Object.entries(optionsByModelByProvider)) {
    if (!optionsByModel || typeof optionsByModel !== "object") continue;
    for (const [modelSlug, options] of Object.entries(optionsByModel)) {
      if (!Array.isArray(options) || options.length === 0) continue;
      result[instanceId] ??= {};
      result[instanceId][modelSlug] = options;
    }
  }
  return result as NonNullable<PersistedComposerDraftStoreState["stickyOptionsByModelByProvider"]>;
}

function seedStickyOptionsByModel(
  stickySelections: Partial<Record<ProviderInstanceId, ModelSelection>>,
): NonNullable<PersistedComposerDraftStoreState["stickyOptionsByModelByProvider"]> {
  const result: Record<string, Record<string, ReadonlyArray<ProviderOptionSelection>>> = {};
  for (const [instanceId, selection] of Object.entries(stickySelections)) {
    if (
      selection === undefined ||
      selection.options === undefined ||
      selection.options.length === 0
    ) {
      continue;
    }
    result[instanceId] = { [selection.model]: selection.options };
  }
  return result as NonNullable<PersistedComposerDraftStoreState["stickyOptionsByModelByProvider"]>;
}

const EMPTY_PERSISTED_DRAFT_STORE_STATE = Object.freeze<PersistedComposerDraftStoreState>({
  draftsByThreadKey: {},
  draftThreadsByThreadKey: {},
  logicalProjectDraftThreadKeyByLogicalProjectKey: {},
  stickyModelSelectionByProvider: {},
  stickyOptionsByModelByProvider: {},
  stickyActiveProvider: null,
});

const EMPTY_IMAGES: ComposerImageAttachment[] = [];
const EMPTY_FILES: ComposerFileAttachment[] = [];
const EMPTY_IDS: string[] = [];
const EMPTY_PERSISTED_ATTACHMENTS: PersistedComposerImageAttachment[] = [];
const EMPTY_TERMINAL_CONTEXTS: TerminalContextDraft[] = [];
const EMPTY_PREVIEW_ANNOTATIONS: PreviewAnnotationPayload[] = [];
const EMPTY_REVIEW_COMMENTS: ReviewCommentContext[] = [];
const EMPTY_THREAD_CONTEXTS: ThreadContextRecord[] = [];
const EMPTY_ENVIRONMENT_CONTEXTS: EnvironmentContextRecord[] = [];
Object.freeze(EMPTY_IMAGES);
Object.freeze(EMPTY_FILES);
Object.freeze(EMPTY_IDS);
Object.freeze(EMPTY_PERSISTED_ATTACHMENTS);
Object.freeze(EMPTY_PREVIEW_ANNOTATIONS);
Object.freeze(EMPTY_REVIEW_COMMENTS);
Object.freeze(EMPTY_THREAD_CONTEXTS);
Object.freeze(EMPTY_ENVIRONMENT_CONTEXTS);
const EMPTY_MODEL_SELECTION_BY_PROVIDER: Partial<Record<ProviderDriverKind, ModelSelection>> =
  Object.freeze({});
const EMPTY_COMPOSER_DRAFT_MODEL_STATE = Object.freeze<ComposerDraftModelState>({
  activeProvider: null,
  modelSelectionByProvider: EMPTY_MODEL_SELECTION_BY_PROVIDER,
  modelSelectionExplicit: false,
});

const EMPTY_THREAD_DRAFT = Object.freeze<ComposerThreadDraftState>({
  prompt: "",
  images: EMPTY_IMAGES,
  files: EMPTY_FILES,
  nonPersistedImageIds: EMPTY_IDS,
  persistedAttachments: EMPTY_PERSISTED_ATTACHMENTS,
  terminalContexts: EMPTY_TERMINAL_CONTEXTS,
  previewAnnotations: EMPTY_PREVIEW_ANNOTATIONS,
  reviewComments: EMPTY_REVIEW_COMMENTS,
  threadContexts: EMPTY_THREAD_CONTEXTS,
  environmentContexts: EMPTY_ENVIRONMENT_CONTEXTS,
  replyTo: null,
  modelSelectionByProvider: EMPTY_MODEL_SELECTION_BY_PROVIDER,
  activeProvider: null,
  runtimeMode: null,
  interactionMode: null,
});

function createEmptyThreadDraft(): ComposerThreadDraftState {
  return {
    prompt: "",
    images: [],
    files: [],
    nonPersistedImageIds: [],
    persistedAttachments: [],
    terminalContexts: [],
    previewAnnotations: [],
    reviewComments: [],
    threadContexts: [],
    environmentContexts: [],
    replyTo: null,
    modelSelectionByProvider: {},
    activeProvider: null,
    runtimeMode: null,
    interactionMode: null,
  };
}

/** Keep these content fields aligned with composerDraftHasUserContent. */
function composerDraftContent({
  modelSelectionByProvider: _modelSelectionByProvider,
  activeProvider: _activeProvider,
  modelSelectionExplicit: _modelSelectionExplicit,
  runtimeMode: _runtimeMode,
  interactionMode: _interactionMode,
  ...content
}: ComposerThreadDraftState) {
  return content;
}

export function composerFileDedupKey(
  file: Pick<ComposerFileAttachment, "mimeType" | "sizeBytes" | "name">,
): string {
  return `${file.mimeType}\u0000${file.sizeBytes}\u0000${file.name}`;
}

export function composerFileMatchesReattachMarker(
  marker: Pick<ComposerFileAttachment, "mimeType" | "sizeBytes" | "name">,
  file: Pick<ComposerFileAttachment, "mimeType" | "sizeBytes" | "name">,
): boolean {
  if (marker.name !== file.name || marker.sizeBytes !== file.sizeBytes) return false;
  if (marker.mimeType === file.mimeType) return true;
  const normalizedMarkerMimeType = composerFileAttachmentMimeType({
    name: marker.name,
    type: marker.mimeType,
  });
  if (
    normalizedMarkerMimeType === "image/x-adobe-dng" &&
    normalizedMarkerMimeType ===
      composerFileAttachmentMimeType({ name: file.name, type: file.mimeType })
  ) {
    return true;
  }
  const markerMimeType = marker.mimeType.toLowerCase();
  return (
    (markerMimeType === "" || markerMimeType === "application/octet-stream") &&
    videoMimeType(marker) !== null &&
    videoMimeType(file) !== null
  );
}

export function terminalContextDedupKey(context: TerminalContextDraft): string {
  return `${context.terminalId}\u0000${context.lineStart}\u0000${context.lineEnd}\u0000${normalizeTerminalContextText(context.text)}`;
}

function normalizeTerminalContextForThread(
  threadId: ThreadId,
  context: TerminalContextDraft,
): TerminalContextDraft | null {
  const terminalId = context.terminalId.trim();
  const terminalLabel = context.terminalLabel.trim();
  if (terminalId.length === 0 || terminalLabel.length === 0) {
    return null;
  }
  const lineStart = Math.max(1, Math.floor(context.lineStart));
  const lineEnd = Math.max(lineStart, Math.floor(context.lineEnd));
  return {
    ...context,
    id: toComposerContextId(context.id),
    threadId,
    terminalId,
    terminalLabel,
    lineStart,
    lineEnd,
    text: normalizeTerminalContextText(context.text),
  };
}

function normalizeTerminalContextsForThread(
  threadId: ThreadId,
  contexts: ReadonlyArray<TerminalContextDraft>,
): TerminalContextDraft[] {
  const existingIds = new Set<string>();
  const existingDedupKeys = new Set<string>();
  const normalizedContexts: TerminalContextDraft[] = [];

  for (const context of contexts) {
    const normalizedContext = normalizeTerminalContextForThread(threadId, context);
    if (!normalizedContext) {
      continue;
    }
    const dedupKey = terminalContextDedupKey(normalizedContext);
    if (existingIds.has(normalizedContext.id) || existingDedupKeys.has(dedupKey)) {
      continue;
    }
    normalizedContexts.push(normalizedContext);
    existingIds.add(normalizedContext.id);
    existingDedupKeys.add(dedupKey);
  }

  return normalizedContexts;
}

function shouldRemoveDraft(draft: ComposerThreadDraftState): boolean {
  return (
    draft.prompt.length === 0 &&
    draft.images.length === 0 &&
    draft.files.length === 0 &&
    draft.persistedAttachments.length === 0 &&
    draft.terminalContexts.length === 0 &&
    draft.previewAnnotations.length === 0 &&
    draft.reviewComments.length === 0 &&
    draft.threadContexts.length === 0 &&
    draft.environmentContexts.length === 0 &&
    draft.replyTo === null &&
    Object.keys(draft.modelSelectionByProvider).length === 0 &&
    draft.activeProvider === null &&
    draft.runtimeMode === null &&
    draft.interactionMode === null
  );
}

function normalizeProviderDriverKind(value: unknown): ProviderDriverKind | null {
  return isProviderDriverKind(value) ? value : null;
}

/** The schema owns validation; this permissive pattern keeps Effect Schema off the hot path. */
const PROVIDER_INSTANCE_ID_PATTERN = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/;

function normalizeProviderInstanceId(value: unknown): ProviderInstanceId | null {
  if (typeof value !== "string") return null;
  if (!PROVIDER_INSTANCE_ID_PATTERN.test(value)) return null;
  return value as ProviderInstanceId;
}

function coerceProviderOptionSelections(
  value: unknown,
): ReadonlyArray<ProviderOptionSelection> | undefined {
  if (Array.isArray(value)) {
    const out: ProviderOptionSelection[] = [];
    for (const entry of value) {
      if (!entry || typeof entry !== "object") continue;
      const record = entry as Record<string, unknown>;
      const id = record.id;
      const optionValue = record.value;
      if (typeof id !== "string" || id.length === 0) continue;
      if (typeof optionValue === "string" || typeof optionValue === "boolean") {
        out.push({ id, value: optionValue });
      }
    }
    return out.length > 0 ? out : undefined;
  }
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const out: ProviderOptionSelection[] = [];
    for (const [id, raw] of Object.entries(record)) {
      if (typeof raw === "string" || typeof raw === "boolean") {
        out.push({ id, value: raw });
      }
    }
    return out.length > 0 ? out : undefined;
  }
  return undefined;
}

function normalizeProviderModelOptions(
  value: unknown,
  provider?: ProviderDriverKind | null,
  legacy?: LegacyCodexFields,
): ProviderOptionSelectionsByProvider | null {
  const candidate = value && typeof value === "object" ? (value as Record<string, unknown>) : null;
  const result: ProviderOptionSelectionsByProvider = {};
  for (const providerKey of ["codex", "claudeAgent", "cursor", "opencode"] as const) {
    const selections = coerceProviderOptionSelections(candidate?.[providerKey]);
    if (selections) {
      result[providerKey] = selections;
    }
  }

  if (provider === "codex" && legacy) {
    const codexExtras: ProviderOptionSelection[] = [];
    if (typeof legacy.effort === "string" && legacy.effort.length > 0) {
      codexExtras.push({ id: "reasoningEffort", value: legacy.effort });
    }
    const fastMode =
      legacy.codexFastMode === true ||
      (typeof legacy.serviceTier === "string" && legacy.serviceTier === "fast");
    if (fastMode) {
      codexExtras.push({ id: "fastMode", value: true });
    }
    if (codexExtras.length > 0) {
      const existing = result.codex ?? [];
      const existingIds = new Set(existing.map((entry) => entry.id));
      const merged = [...existing];
      for (const extra of codexExtras) {
        if (!existingIds.has(extra.id)) merged.push(extra);
      }
      result.codex = merged;
    }
  }

  return Object.keys(result).length > 0 ? result : null;
}

function normalizeModelSelection(
  value: unknown,
  legacy?: {
    provider?: unknown;
    model?: unknown;
    modelOptions?: unknown;
    legacyCodex?: LegacyCodexFields;
  },
): NormalizedModelSelection | null {
  const candidate = value && typeof value === "object" ? (value as Record<string, unknown>) : null;
  const instanceId = normalizeProviderInstanceId(
    candidate?.instanceId ?? candidate?.provider ?? legacy?.provider,
  );
  if (instanceId === null) {
    return null;
  }
  const rawModel = candidate?.model ?? legacy?.model;
  if (typeof rawModel !== "string") {
    return null;
  }
  const driverKindHint =
    normalizeProviderDriverKind(candidate?.provider ?? legacy?.provider) ??
    ProviderDriverKind.make("codex");
  // Instance-scoped picks are already resolved slugs; a custom slug can match a static alias.
  const model =
    candidate?.instanceId === undefined
      ? normalizeModelSlug(rawModel, driverKindHint)
      : normalizeCustomModelSlug(rawModel);
  if (!model) {
    return null;
  }
  if (Array.isArray(candidate?.options)) {
    const selections = coerceProviderOptionSelections(candidate.options);
    return createModelSelection(instanceId, model, selections) as NormalizedModelSelection;
  }
  const kindForLegacyOptions = normalizeProviderDriverKind(instanceId);
  const modelOptions = kindForLegacyOptions
    ? normalizeProviderModelOptions(
        candidate?.options ? { [kindForLegacyOptions]: candidate.options } : legacy?.modelOptions,
        kindForLegacyOptions,
        kindForLegacyOptions === "codex" ? legacy?.legacyCodex : undefined,
      )
    : null;
  const options = kindForLegacyOptions ? modelOptions?.[kindForLegacyOptions] : undefined;
  return createModelSelection(instanceId, model, options) as NormalizedModelSelection;
}

type NormalizedModelSelection = Omit<ModelSelection, "instanceId"> & {
  readonly instanceId: ProviderInstanceId;
};

function legacySyncModelSelectionOptions(
  modelSelection: NormalizedModelSelection | null,
  modelOptions: ProviderOptionSelectionsByProvider | null | undefined,
): NormalizedModelSelection | null {
  if (modelSelection === null) {
    return null;
  }
  const kind = normalizeProviderDriverKind(modelSelection.instanceId);
  const options = kind ? modelOptions?.[kind] : undefined;
  return createModelSelection(
    modelSelection.instanceId,
    modelSelection.model,
    options,
  ) as NormalizedModelSelection;
}

function legacyMergeModelSelectionIntoProviderModelOptions(
  modelSelection: NormalizedModelSelection | null,
  currentModelOptions: ProviderOptionSelectionsByProvider | null | undefined,
): ProviderOptionSelectionsByProvider | null {
  if (!modelSelection?.options || modelSelection.options.length === 0) {
    return normalizeProviderModelOptions(currentModelOptions);
  }
  const kind = normalizeProviderDriverKind(modelSelection.instanceId);
  if (!kind) {
    return normalizeProviderModelOptions(currentModelOptions);
  }
  return legacyReplaceProviderModelOptions(
    normalizeProviderModelOptions(currentModelOptions),
    kind,
    modelSelection.options,
  );
}

function legacyReplaceProviderModelOptions(
  currentModelOptions: ProviderOptionSelectionsByProvider | null | undefined,
  provider: ProviderDriverKind,
  nextProviderOptions: ReadonlyArray<ProviderOptionSelection> | null | undefined,
): ProviderOptionSelectionsByProvider | null {
  const { [provider]: _discardedProviderModelOptions, ...otherProviderModelOptions } =
    currentModelOptions ?? {};
  const merged: ProviderOptionSelectionsByProvider = { ...otherProviderModelOptions };
  if (nextProviderOptions && nextProviderOptions.length > 0) {
    merged[provider] = nextProviderOptions;
  }
  return Object.keys(merged).length > 0 ? merged : null;
}

function legacyToModelSelectionByProvider(
  modelSelection: NormalizedModelSelection | null,
  modelOptions: ProviderOptionSelectionsByProvider | null | undefined,
): Partial<Record<ProviderInstanceId, ModelSelection>> {
  const result: Partial<Record<ProviderInstanceId, ModelSelection>> = {};
  if (modelOptions) {
    for (const provider of ["codex", "claudeAgent", "cursor", "opencode"] as const) {
      const options = modelOptions[provider];
      if (options && options.length > 0) {
        const driverKind = ProviderDriverKind.make(provider);
        const instanceKey = defaultInstanceIdForDriver(driverKind);
        result[instanceKey] = createModelSelection(
          instanceKey,
          modelSelection?.instanceId === instanceKey
            ? modelSelection.model
            : (DEFAULT_MODEL_BY_PROVIDER[driverKind] ?? DEFAULT_MODEL),
          options,
        );
      }
    }
  }
  if (modelSelection) {
    result[modelSelection.instanceId] = modelSelection as ModelSelection;
  }
  return result;
}

// Static aliases are shared across instances; exact custom slugs and catalog aliases are not.
function composerModelIdentity(
  input: {
    providers: ReadonlyArray<ServerProvider>;
    settings: UnifiedSettings;
    selectedProvider: ProviderDriverKind;
  },
  instanceId: ProviderInstanceId,
  model: string | undefined,
) {
  const isCustom =
    input.providers
      .find((provider) => provider.instanceId === instanceId)
      ?.models.some((entry) => entry.slug === model && entry.isCustom) ||
    readInstanceCustomModels(input.settings, instanceId, input.selectedProvider).some(
      (entry) => entry.slug === model,
    );
  return isCustom ? model : normalizeModelSlug(model, input.selectedProvider);
}

export function deriveEffectiveComposerModelState(input: {
  draft:
    | Pick<
        ComposerThreadDraftState,
        "modelSelectionByProvider" | "activeProvider" | "modelSelectionExplicit"
      >
    | null
    | undefined;
  threadStarted: boolean;
  providers: ReadonlyArray<ServerProvider>;
  selectedProvider: ProviderDriverKind;
  selectedInstanceId?: ProviderInstanceId | null | undefined;
  /** The instance the draft, thread or project asked for; differs from the selection on fallback. */
  requestedInstanceId?: ProviderInstanceId | null | undefined;
  threadModelSelection: ModelSelection | null | undefined;
  projectModelSelection: ModelSelection | null | undefined;
  settings: UnifiedSettings;
}): EffectiveComposerModelState {
  const draft = draftModelSelectionApplies(input.draft, input.threadStarted) ? input.draft : null;
  const baseSelection = input.threadModelSelection ?? input.projectModelSelection;
  const baseModelCandidate = baseSelection?.model ?? null;
  const preserveThreadModel =
    input.selectedInstanceId !== null &&
    input.selectedInstanceId !== undefined &&
    input.threadModelSelection?.instanceId === input.selectedInstanceId;
  const baseModel =
    (input.selectedInstanceId
      ? resolveAppModelSelectionForInstance(
          input.selectedInstanceId,
          input.settings,
          input.providers,
          baseModelCandidate,
          { preserveUnavailableSelection: preserveThreadModel },
        )
      : null) ??
    // Antigravity has no static model or cross-account catalog fallback.
    (input.selectedProvider === "antigravity" && input.selectedInstanceId ? "" : null) ??
    resolveAppModelSelection(
      input.selectedProvider,
      input.settings,
      input.providers,
      baseModelCandidate,
    ) ??
    normalizeModelSlug(baseModelCandidate, input.selectedProvider) ??
    getDefaultServerModel(input.providers, input.selectedProvider);
  const instanceSelection = input.selectedInstanceId
    ? draft?.modelSelectionByProvider?.[input.selectedInstanceId]
    : undefined;
  // Legacy driver-keyed drafts belong to the default instance.
  const legacySelection =
    input.selectedInstanceId &&
    input.selectedInstanceId !== defaultInstanceIdForDriver(input.selectedProvider)
      ? undefined
      : draft?.modelSelectionByProvider?.[ProviderInstanceId.make(input.selectedProvider)];
  const activeSelection = instanceSelection ?? legacySelection;
  const activeSelectionInstanceId = instanceSelection
    ? (input.selectedInstanceId ?? ProviderInstanceId.make(input.selectedProvider))
    : ProviderInstanceId.make(input.selectedProvider);
  const selectedModel = activeSelection?.model
    ? (resolveAppModelSelectionForInstance(
        activeSelectionInstanceId,
        input.settings,
        input.providers,
        activeSelection.model,
        { preserveUnavailableSelection: true },
      ) ??
      (input.selectedProvider === "antigravity" ? "" : null) ??
      resolveAppModelSelection(
        input.selectedProvider,
        input.settings,
        input.providers,
        activeSelection.model,
      ))
    : baseModel;
  // Base options belong to the base model, so a draft pick of another model gets none of them.
  const draftPicksOtherModel =
    !!activeSelection?.model &&
    composerModelIdentity(input, activeSelectionInstanceId, activeSelection.model) !==
      composerModelIdentity(
        input,
        baseSelection?.instanceId ?? activeSelectionInstanceId,
        baseSelection?.model,
      );
  // An existing thread's options, even none, outrank the project's. Next to draft options, they
  // fill in only for the model they were stored with. Each source keeps its selections so a
  // fallback instance can check which model its options belong to.
  const optionsFrom = (optionSelections: Partial<Record<string, ModelSelection>> | null) =>
    withFallbackInstanceOptions({
      ...input,
      modelOptions: modelSelectionByProviderToOptions(optionSelections),
      optionSelections,
      selectedModel,
    });
  const draftOptions = optionsFrom(draft?.modelSelectionByProvider ?? null);
  const storedIsShownModel =
    baseSelection != null &&
    isSameModel(input, baseSelection, {
      instanceId: input.selectedInstanceId ?? baseSelection.instanceId,
      model: selectedModel,
    });
  const storedOptions = optionsFrom(
    !draftPicksOtherModel && (draftOptions === null || storedIsShownModel)
      ? selectionsByInstance(baseSelection)
      : null,
  );

  return {
    selectedModel,
    modelOptions: draftOptions || storedOptions ? { ...storedOptions, ...draftOptions } : null,
  };
}

/**
 * When the requested instance is disabled or unavailable, the composer shows another instance of
 * the same driver. When that instance has no options of its own and shows the model the requested
 * instance's options were picked with, it takes those options instead of the model's defaults.
 */
function withFallbackInstanceOptions(input: {
  readonly modelOptions: ProviderOptionSelectionsByProvider | null;
  readonly optionSelections: Partial<Record<string, ModelSelection>> | null;
  readonly selectedModel: string;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly selectedProvider: ProviderDriverKind;
  readonly selectedInstanceId?: ProviderInstanceId | null | undefined;
  readonly requestedInstanceId?: ProviderInstanceId | null | undefined;
  readonly settings: UnifiedSettings;
}): ProviderOptionSelectionsByProvider | null {
  const { modelOptions, selectedInstanceId, requestedInstanceId } = input;
  if (
    !modelOptions ||
    !selectedInstanceId ||
    !requestedInstanceId ||
    selectedInstanceId === requestedInstanceId ||
    modelOptions[selectedInstanceId] !== undefined
  ) {
    return modelOptions;
  }
  const requestedOptions = modelOptions[requestedInstanceId];
  const requestedProvider = input.providers.find(
    (provider) => provider.instanceId === requestedInstanceId,
  );
  const sameModel = isSameModel(
    input,
    {
      instanceId: requestedInstanceId,
      model: input.optionSelections?.[requestedInstanceId]?.model,
    },
    { instanceId: selectedInstanceId, model: input.selectedModel },
  );
  if (!requestedOptions || requestedProvider?.driver !== input.selectedProvider || !sameModel) {
    return modelOptions;
  }
  return { ...modelOptions, [selectedInstanceId]: requestedOptions };
}

interface InstanceModel {
  readonly instanceId: ProviderInstanceId;
  readonly model: string | undefined;
}

export function isSameModel(
  input: {
    readonly providers: ReadonlyArray<ServerProvider>;
    readonly selectedProvider: ProviderDriverKind;
    readonly settings: UnifiedSettings;
  },
  a: InstanceModel,
  b: InstanceModel,
): boolean {
  return (
    a.model === b.model ||
    composerModelIdentity(input, a.instanceId, a.model) ===
      composerModelIdentity(input, b.instanceId, b.model)
  );
}

function revokeObjectPreviewUrl(previewUrl: string): void {
  if (typeof URL === "undefined") {
    return;
  }
  if (!previewUrl.startsWith("blob:")) {
    return;
  }
  URL.revokeObjectURL(previewUrl);
}

function revokeDraftThreadPreviewUrls(draft: ComposerThreadDraftState | undefined): void {
  if (!draft) {
    return;
  }
  for (const image of draft.images) {
    revokeObjectPreviewUrl(image.previewUrl);
  }
}

function normalizePersistedAttachment(value: unknown): PersistedComposerImageAttachment | null {
  if (!value || typeof value !== "object") {
    return null;
  }
  const candidate = value as Record<string, unknown>;
  const id = candidate.id;
  const name = candidate.name;
  const mimeType = candidate.mimeType;
  const sizeBytes = candidate.sizeBytes;
  const dataUrl = candidate.dataUrl;
  if (
    typeof id !== "string" ||
    typeof name !== "string" ||
    typeof mimeType !== "string" ||
    typeof sizeBytes !== "number" ||
    !Number.isFinite(sizeBytes) ||
    typeof dataUrl !== "string" ||
    id.length === 0 ||
    dataUrl.length === 0
  ) {
    return null;
  }
  return {
    id,
    name,
    mimeType,
    sizeBytes,
    dataUrl,
    ...(isSnapShotSource(candidate.source) ? { source: candidate.source } : {}),
  };
}

function normalizePersistedTerminalContextDraft(
  value: unknown,
): PersistedTerminalContextDraft | null {
  if (!value || typeof value !== "object") {
    return null;
  }
  const candidate = value as Record<string, unknown>;
  const id = candidate.id;
  const threadId = candidate.threadId;
  const createdAt = candidate.createdAt;
  const lineStart = candidate.lineStart;
  const lineEnd = candidate.lineEnd;
  if (
    typeof id !== "string" ||
    id.length === 0 ||
    typeof threadId !== "string" ||
    threadId.length === 0 ||
    typeof createdAt !== "string" ||
    createdAt.length === 0 ||
    typeof lineStart !== "number" ||
    !Number.isFinite(lineStart) ||
    typeof lineEnd !== "number" ||
    !Number.isFinite(lineEnd)
  ) {
    return null;
  }
  const terminalId = typeof candidate.terminalId === "string" ? candidate.terminalId.trim() : "";
  const terminalLabel =
    typeof candidate.terminalLabel === "string" ? candidate.terminalLabel.trim() : "";
  if (terminalId.length === 0 || terminalLabel.length === 0) {
    return null;
  }
  const normalizedLineStart = Math.max(1, Math.floor(lineStart));
  const normalizedLineEnd = Math.max(normalizedLineStart, Math.floor(lineEnd));
  return {
    id: toComposerContextId(id),
    threadId: threadId as ThreadId,
    createdAt,
    terminalId,
    terminalLabel,
    lineStart: normalizedLineStart,
    lineEnd: normalizedLineEnd,
    ...(typeof candidate.text === "string" ? { text: candidate.text } : {}),
  };
}

function normalizeDraftThreadEnvMode(
  value: unknown,
  fallbackWorktreePath: string | null,
): DraftThreadEnvMode {
  if (value === "local" || value === "worktree") {
    return value;
  }
  return fallbackWorktreePath ? "worktree" : "local";
}

function projectDraftKey(projectRef: ScopedProjectRef): string {
  return scopedProjectKey(projectRef);
}

function logicalProjectDraftKey(logicalProjectKey: string): string {
  return logicalProjectKey.trim();
}

export function composerTargetKey(target: ScopedThreadRef | DraftId): string {
  if (typeof target === "string") {
    return target.trim();
  }
  return scopedThreadKey(target);
}

function normalizeLegacyComposerStorageKey(
  threadKeyOrId: string,
  options?: {
    environmentId?: EnvironmentId;
  },
): string {
  const parsedThreadRef = parseScopedThreadKey(threadKeyOrId);
  if (parsedThreadRef) {
    return composerTargetKey(parsedThreadRef);
  }
  if (options?.environmentId) {
    return composerTargetKey(scopeThreadRef(options.environmentId, threadKeyOrId as ThreadId));
  }
  return threadKeyOrId;
}

function composerThreadRefFromKey(threadKey: string): ScopedThreadRef | null {
  return parseScopedThreadKey(threadKey);
}

type ComposerThreadLookupState = Pick<
  ComposerDraftStoreState,
  "draftsByThreadKey" | "draftThreadsByThreadKey"
>;

function normalizeComposerTarget(
  state: ComposerThreadLookupState,
  target: ComposerThreadTarget,
): ComposerThreadTarget | null {
  if (typeof target === "string") {
    const draftId = target.trim();
    return draftId.length > 0 ? DraftId.make(draftId) : null;
  }
  return target;
}

export function resolveComposerDraftKey(
  state: ComposerThreadLookupState,
  target: ComposerThreadTarget,
): string | null {
  const normalizedTarget = normalizeComposerTarget(state, target);
  if (!normalizedTarget) {
    return null;
  }
  if (typeof normalizedTarget !== "string") {
    const scopedKey = composerTargetKey(normalizedTarget);
    if (state.draftsByThreadKey[scopedKey]) {
      return scopedKey;
    }
    for (const [draftId, draftSession] of Object.entries(state.draftThreadsByThreadKey)) {
      if (
        draftSession.environmentId === normalizedTarget.environmentId &&
        draftSession.threadId === normalizedTarget.threadId
      ) {
        return draftId;
      }
    }
    return scopedKey;
  }
  const threadKey = composerTargetKey(normalizedTarget);
  return threadKey.length > 0 ? threadKey : null;
}

const QUEUED_RUN_EDIT_DRAFT_PREFIX = "queued-edit:";

export function questionAttachmentDraftPrefix(
  environmentId: EnvironmentId,
  threadId: ThreadId,
): string {
  return `${encodeURIComponent(JSON.stringify(environmentId))}:question-${encodeURIComponent(JSON.stringify(threadId))}-`;
}

function isQuestionAttachmentDraftKey(key: string): boolean {
  return key.startsWith("%22") && key.includes("%22:question-%22");
}

function hasRetainedBackupRecords(draft: ComposerThreadDraftState): boolean {
  if (draft.persistedAttachments.length === 0) {
    return false;
  }
  const liveImageIds = new Set(draft.images.map((image) => image.id));
  return draft.persistedAttachments.some((attachment) => !liveImageIds.has(attachment.id));
}

function questionBackupPrefixForTarget(
  state: Pick<ComposerDraftStoreState, "draftThreadsByThreadKey">,
  target: ComposerThreadTarget | null,
  threadKey: string,
): string | null {
  if (target !== null && typeof target !== "string") {
    return questionAttachmentDraftPrefix(target.environmentId, target.threadId);
  }
  if (
    threadKey.length === 0 ||
    queuedRunEditThreadRef(threadKey) !== null ||
    isQuestionAttachmentDraftKey(threadKey)
  ) {
    return null;
  }
  const draftThread = state.draftThreadsByThreadKey[threadKey];
  if (draftThread) {
    return questionAttachmentDraftPrefix(draftThread.environmentId, draftThread.threadId);
  }
  const ref = parseScopedThreadKey(threadKey);
  return ref ? questionAttachmentDraftPrefix(ref.environmentId, ref.threadId) : null;
}

function hasRetainedBackupDraftForThread(
  draftsByThreadKey: Readonly<Record<string, ComposerThreadDraftState>>,
  threadKey: string,
  questionPrefix: string | null,
): boolean {
  if (questionPrefix === null) {
    return false;
  }
  for (const [sourceKey, sourceDraft] of Object.entries(draftsByThreadKey)) {
    if (
      sourceKey !== threadKey &&
      sourceKey.startsWith(questionPrefix) &&
      hasRetainedBackupRecords(sourceDraft)
    ) {
      return true;
    }
  }
  return false;
}

function pruneRetainedBackupDrafts(
  draftsByThreadKey: Record<string, ComposerThreadDraftState>,
  threadKey: string,
  questionPrefix: string | null,
  imageIds?: ReadonlySet<string>,
): boolean {
  if (questionPrefix === null) {
    return false;
  }
  let changed = false;
  for (const [sourceKey, sourceDraft] of Object.entries(draftsByThreadKey)) {
    if (
      sourceKey === threadKey ||
      !sourceKey.startsWith(questionPrefix) ||
      sourceDraft.persistedAttachments.length === 0
    ) {
      continue;
    }
    const liveImageIds = new Set(sourceDraft.images.map((image) => image.id));
    const remainingPersisted = sourceDraft.persistedAttachments.filter((attachment) => {
      if (liveImageIds.has(attachment.id)) {
        return true;
      }
      return imageIds !== undefined && !imageIds.has(attachment.id);
    });
    if (remainingPersisted.length === sourceDraft.persistedAttachments.length) {
      continue;
    }
    changed = true;
    const nextSource: ComposerThreadDraftState = {
      ...sourceDraft,
      persistedAttachments: remainingPersisted,
    };
    if (shouldRemoveDraft(nextSource)) {
      delete draftsByThreadKey[sourceKey];
    } else {
      draftsByThreadKey[sourceKey] = nextSource;
    }
  }
  return changed;
}

// Thread and run ids both contain colons, so the run id is encoded to keep the thread key parseable.
export function queuedRunEditDraftPrefix(threadRef: ScopedThreadRef): string {
  return `${QUEUED_RUN_EDIT_DRAFT_PREFIX}${scopedThreadKey(threadRef)}:`;
}

export function queuedRunEditDraftId(threadRef: ScopedThreadRef, runId: string): DraftId {
  return DraftId.make(`${queuedRunEditDraftPrefix(threadRef)}${encodeURIComponent(runId)}`);
}

export function parseQueuedRunEditDraftKey(
  draftId: string,
): { readonly threadRef: ScopedThreadRef; readonly runId: RunId } | null {
  if (!draftId.startsWith(QUEUED_RUN_EDIT_DRAFT_PREFIX)) return null;
  const rest = draftId.slice(QUEUED_RUN_EDIT_DRAFT_PREFIX.length);
  const separatorIndex = rest.lastIndexOf(":");
  if (separatorIndex <= 0 || separatorIndex >= rest.length - 1) return null;
  const scopePart = rest.slice(0, separatorIndex);
  const threadRef = parseScopedThreadKey(scopePart);
  if (threadRef === null || scopedThreadKey(threadRef) !== scopePart) return null;
  try {
    const runId = decodeURIComponent(rest.slice(separatorIndex + 1));
    if (runId.length === 0) return null;
    return { threadRef, runId: RunId.make(runId) };
  } catch {
    return null;
  }
}

function queuedRunEditThreadRef(draftId: string): ScopedThreadRef | null {
  return parseQueuedRunEditDraftKey(draftId)?.threadRef ?? null;
}

function resolveComposerThreadId(
  state: ComposerThreadLookupState,
  target: ComposerThreadTarget,
): ThreadId | null {
  const normalizedTarget = normalizeComposerTarget(state, target);
  if (!normalizedTarget) {
    return null;
  }
  if (typeof normalizedTarget !== "string") {
    return normalizedTarget.threadId;
  }
  return (
    state.draftThreadsByThreadKey[normalizedTarget]?.threadId ??
    queuedRunEditThreadRef(normalizedTarget)?.threadId ??
    null
  );
}

function getComposerDraftState(
  state: Pick<ComposerDraftStoreState, "draftsByThreadKey" | "draftThreadsByThreadKey">,
  target: ComposerThreadTarget,
): ComposerThreadDraftState | null {
  const threadKey = resolveComposerDraftKey(state, target);
  if (!threadKey) {
    return null;
  }
  return state.draftsByThreadKey[threadKey] ?? null;
}

/** Where a draft lives now: its thread once promoted, or null once it was discarded. */
export function resolveLiveComposerDraftTarget(
  target: ComposerThreadTarget,
): ComposerThreadTarget | null {
  if (typeof target !== "string") return target;
  const state = composerDraftStore.getState();
  const promoted = state.promotedDraftRedirects[target];
  if (promoted) return promoted;
  return state.draftThreadsByThreadKey[target] || state.draftsByThreadKey[target] ? target : null;
}

/** The stored prompt for a target, empty when it has no draft, or null when the target is gone. */
export function readComposerDraftPrompt(target: ComposerThreadTarget): string | null {
  const live = resolveLiveComposerDraftTarget(target);
  if (live === null) return null;
  const state = composerDraftStore.getState();
  const threadKey = resolveComposerDraftKey(state, live);
  if (!threadKey) return null;
  return state.draftsByThreadKey[threadKey]?.prompt ?? "";
}

function draftThreadHasOpenPreview(draftThread: DraftThreadState | undefined): boolean {
  if (draftThread === undefined) return false;
  const ref = scopeThreadRef(draftThread.environmentId, draftThread.threadId);
  return Object.keys(readThreadPreviewState(ref).sessions).length > 0;
}

function isComposerThreadKeyInUse(mappings: Record<string, string>, threadKey: string): boolean {
  return Object.values(mappings).includes(threadKey);
}

function toProjectDraftSession(
  draftId: DraftId,
  draftSession: DraftSessionState,
): ProjectDraftSession {
  return {
    draftId,
    ...draftSession,
  };
}

function createDraftThreadState(
  projectRef: ScopedProjectRef,
  threadId: ThreadId,
  logicalProjectKey: string,
  existingThread: DraftThreadState | undefined,
  options?: {
    threadId?: ThreadId;
    branch?: string | null;
    worktreePath?: string | null;
    createdAt?: string;
    envMode?: DraftThreadEnvMode;
    startFromOrigin?: boolean;
    workspaceExplicit?: boolean;
    runtimeMode?: RuntimeMode;
    interactionMode?: ProviderInteractionMode;
    environmentSelection?: "auto" | "manual";
    loadBalancedEnvironmentId?: EnvironmentId | null;
    checkoutPullRequest?: DraftCheckoutPullRequest | null;
  },
): DraftThreadState {
  const projectChanged =
    existingThread !== undefined &&
    (existingThread.environmentId !== projectRef.environmentId ||
      existingThread.projectId !== projectRef.projectId);
  const nextWorktreePath =
    options?.worktreePath === undefined
      ? projectChanged
        ? null
        : (existingThread?.worktreePath ?? null)
      : (options.worktreePath ?? null);
  const nextBranch =
    options?.branch === undefined
      ? projectChanged
        ? null
        : (existingThread?.branch ?? null)
      : (options.branch ?? null);
  const nextStartFromOrigin =
    options?.startFromOrigin === undefined
      ? (existingThread?.startFromOrigin ?? false)
      : options.startFromOrigin;
  const environmentSelection =
    options?.environmentSelection ?? existingThread?.environmentSelection;
  const checkoutPullRequest = resolveCheckoutPullRequest(
    existingThread,
    options?.checkoutPullRequest,
    projectChanged,
  );
  return {
    threadId,
    environmentId: projectRef.environmentId,
    projectId: projectRef.projectId,
    logicalProjectKey,
    ...(environmentSelection ? { environmentSelection } : {}),
    ...(options?.loadBalancedEnvironmentId !== undefined
      ? { loadBalancedEnvironmentId: options.loadBalancedEnvironmentId }
      : existingThread?.loadBalancedEnvironmentId !== undefined
        ? {
            loadBalancedEnvironmentId: projectChanged
              ? null
              : existingThread.loadBalancedEnvironmentId,
          }
        : {}),
    createdAt: options?.createdAt ?? existingThread?.createdAt ?? new Date().toISOString(),
    runtimeMode: options?.runtimeMode ?? existingThread?.runtimeMode ?? DEFAULT_RUNTIME_MODE,
    interactionMode:
      options?.interactionMode ?? existingThread?.interactionMode ?? DEFAULT_INTERACTION_MODE,
    branch: nextBranch,
    worktreePath: nextWorktreePath,
    envMode:
      options?.envMode ?? (nextWorktreePath ? "worktree" : (existingThread?.envMode ?? "local")),
    startFromOrigin: nextStartFromOrigin,
    ...((options?.workspaceExplicit ?? existingThread?.workspaceExplicit)
      ? { workspaceExplicit: true as const }
      : {}),
    ...(checkoutPullRequest ? { checkoutPullRequest } : {}),
    ...(!projectChanged && existingThread?.worktreeRepositories !== undefined
      ? { worktreeRepositories: existingThread.worktreeRepositories }
      : {}),
    promotedTo: null,
  };
}

function worktreeRepositoriesEqual(
  left: ReadonlyArray<string> | undefined,
  right: ReadonlyArray<string> | undefined,
): boolean {
  if (left === right) return true;
  if (left === undefined || right === undefined || left.length !== right.length) return false;
  return left.every((path, index) => path === right[index]);
}

/** An explicit value wins; otherwise a checkout's pull request stays with its project. */
function resolveCheckoutPullRequest(
  existing: DraftThreadState | undefined,
  explicit: DraftCheckoutPullRequest | null | undefined,
  projectChanged: boolean,
): DraftCheckoutPullRequest | undefined {
  if (explicit !== undefined) return explicit ?? undefined;
  return projectChanged ? undefined : existing?.checkoutPullRequest;
}

function checkoutPullRequestsEqual(
  left: DraftCheckoutPullRequest | undefined,
  right: DraftCheckoutPullRequest | undefined,
): boolean {
  return left === right || (left?.url === right?.url && left?.branch === right?.branch);
}

function scopedThreadRefsEqual(
  left: ScopedThreadRef | null | undefined,
  right: ScopedThreadRef | null | undefined,
): boolean {
  if (!left || !right) {
    return left === right;
  }
  return left.environmentId === right.environmentId && left.threadId === right.threadId;
}

function isDraftThreadPromoting(draftThread: DraftThreadState | null | undefined): boolean {
  return draftThread?.promotedTo !== null && draftThread?.promotedTo !== undefined;
}

function draftThreadsEqual(left: DraftThreadState | undefined, right: DraftThreadState): boolean {
  return (
    !!left &&
    left.threadId === right.threadId &&
    left.environmentId === right.environmentId &&
    left.projectId === right.projectId &&
    left.logicalProjectKey === right.logicalProjectKey &&
    left.environmentSelection === right.environmentSelection &&
    left.loadBalancedEnvironmentId === right.loadBalancedEnvironmentId &&
    left.createdAt === right.createdAt &&
    left.runtimeMode === right.runtimeMode &&
    left.interactionMode === right.interactionMode &&
    left.branch === right.branch &&
    left.worktreePath === right.worktreePath &&
    left.envMode === right.envMode &&
    left.startFromOrigin === right.startFromOrigin &&
    left.workspaceExplicit === right.workspaceExplicit &&
    checkoutPullRequestsEqual(left.checkoutPullRequest, right.checkoutPullRequest) &&
    worktreeRepositoriesEqual(left.worktreeRepositories, right.worktreeRepositories) &&
    scopedThreadRefsEqual(left.promotedTo, right.promotedTo)
  );
}

function removeDraftThreadReferences(
  state: Pick<
    ComposerDraftStoreState,
    | "draftThreadsByThreadKey"
    | "draftsByThreadKey"
    | "logicalProjectDraftThreadKeyByLogicalProjectKey"
  >,
  threadKey: string,
  composerDestination?: ScopedThreadRef,
): Pick<
  ComposerDraftStoreState,
  | "draftThreadsByThreadKey"
  | "draftsByThreadKey"
  | "logicalProjectDraftThreadKeyByLogicalProjectKey"
> {
  const nextLogicalMappings = Object.fromEntries(
    Object.entries(state.logicalProjectDraftThreadKeyByLogicalProjectKey).filter(
      ([, draftThreadKey]) => draftThreadKey !== threadKey,
    ),
  ) as Record<string, string>;
  const { [threadKey]: _removedDraftThread, ...restDraftThreadsByThreadKey } =
    state.draftThreadsByThreadKey;
  const { [threadKey]: removedComposerDraft, ...restDraftsByThreadKey } = state.draftsByThreadKey;
  if (composerDestination && removedComposerDraft) {
    restDraftsByThreadKey[composerTargetKey(composerDestination)] = removedComposerDraft;
  } else {
    revokeDraftThreadPreviewUrls(removedComposerDraft);
    pruneRetainedBackupDrafts(
      restDraftsByThreadKey,
      threadKey,
      questionBackupPrefixForTarget(state, null, threadKey),
    );
  }
  return {
    draftsByThreadKey: restDraftsByThreadKey,
    draftThreadsByThreadKey: restDraftThreadsByThreadKey,
    logicalProjectDraftThreadKeyByLogicalProjectKey: nextLogicalMappings,
  };
}

function normalizePersistedCheckoutPullRequest(value: unknown): DraftCheckoutPullRequest | null {
  if (!value || typeof value !== "object") return null;
  const { url, branch } = value as Record<string, unknown>;
  return typeof url === "string" &&
    url.length > 0 &&
    typeof branch === "string" &&
    branch.length > 0
    ? { url, branch }
    : null;
}

function normalizePersistedDraftThreads(
  rawDraftThreadsByThreadId: unknown,
  rawProjectDraftThreadIdByProjectKey: unknown,
): Pick<
  PersistedComposerDraftStoreState,
  "draftThreadsByThreadKey" | "logicalProjectDraftThreadKeyByLogicalProjectKey"
> {
  const draftThreadsByThreadKey: Record<string, PersistedDraftThreadState> = {};
  const environmentIdByThreadId = new Map<ThreadId, EnvironmentId>();
  if (
    rawProjectDraftThreadIdByProjectKey &&
    typeof rawProjectDraftThreadIdByProjectKey === "object"
  ) {
    for (const [projectKey, threadId] of Object.entries(
      rawProjectDraftThreadIdByProjectKey as Record<string, unknown>,
    )) {
      if (typeof threadId !== "string" || threadId.length === 0) {
        continue;
      }
      const projectRef = parseScopedProjectKey(projectKey);
      if (!projectRef) {
        continue;
      }
      const parsedThreadRef = parseScopedThreadKey(threadId);
      if (parsedThreadRef) {
        environmentIdByThreadId.set(parsedThreadRef.threadId, parsedThreadRef.environmentId);
        continue;
      }
      environmentIdByThreadId.set(threadId as ThreadId, projectRef.environmentId);
    }
  }
  if (rawDraftThreadsByThreadId && typeof rawDraftThreadsByThreadId === "object") {
    for (const [threadKeyOrId, rawDraftThread] of Object.entries(
      rawDraftThreadsByThreadId as Record<string, unknown>,
    )) {
      if (typeof threadKeyOrId !== "string" || threadKeyOrId.length === 0) {
        continue;
      }
      if (!rawDraftThread || typeof rawDraftThread !== "object") {
        continue;
      }
      const candidateDraftThread = rawDraftThread as Record<string, unknown>;
      const parsedThreadRef = parseScopedThreadKey(threadKeyOrId);
      const threadKey = normalizeLegacyComposerStorageKey(threadKeyOrId);
      const threadId =
        parsedThreadRef?.threadId ??
        (typeof candidateDraftThread.threadId === "string" &&
        candidateDraftThread.threadId.length > 0
          ? (candidateDraftThread.threadId as ThreadId)
          : (threadKeyOrId as ThreadId));
      const environmentId =
        parsedThreadRef?.environmentId ??
        (typeof candidateDraftThread.environmentId === "string" &&
        candidateDraftThread.environmentId.length > 0
          ? (candidateDraftThread.environmentId as EnvironmentId)
          : environmentIdByThreadId.get(threadKeyOrId as ThreadId));
      const projectId = candidateDraftThread.projectId;
      const createdAt = candidateDraftThread.createdAt;
      const branch = candidateDraftThread.branch;
      const worktreePath = candidateDraftThread.worktreePath;
      const startFromOrigin = candidateDraftThread.startFromOrigin === true;
      const normalizedWorktreePath = typeof worktreePath === "string" ? worktreePath : null;
      const checkoutPullRequest = normalizePersistedCheckoutPullRequest(
        candidateDraftThread.checkoutPullRequest,
      );
      const promotedToCandidate = candidateDraftThread.promotedTo;
      const promotedToRecord =
        promotedToCandidate && typeof promotedToCandidate === "object"
          ? (promotedToCandidate as Record<string, unknown>)
          : null;
      const promotedTo =
        promotedToRecord &&
        typeof promotedToRecord.environmentId === "string" &&
        promotedToRecord.environmentId.length > 0 &&
        typeof promotedToRecord.threadId === "string" &&
        promotedToRecord.threadId.length > 0
          ? scopeThreadRef(
              promotedToRecord.environmentId as EnvironmentId,
              promotedToRecord.threadId as ThreadId,
            )
          : null;
      if (typeof projectId !== "string" || projectId.length === 0 || environmentId === undefined) {
        continue;
      }
      const normalizedEnvironmentId = environmentId as EnvironmentId;
      draftThreadsByThreadKey[threadKey] = {
        threadId,
        environmentId: normalizedEnvironmentId,
        projectId: projectId as ProjectId,
        logicalProjectKey:
          typeof candidateDraftThread.logicalProjectKey === "string" &&
          candidateDraftThread.logicalProjectKey.length > 0
            ? candidateDraftThread.logicalProjectKey
            : parsedThreadRef
              ? projectDraftKey(scopeProjectRef(normalizedEnvironmentId, projectId as ProjectId))
              : threadKeyOrId,
        createdAt:
          typeof createdAt === "string" && createdAt.length > 0
            ? createdAt
            : new Date().toISOString(),
        runtimeMode: isRuntimeMode(candidateDraftThread.runtimeMode)
          ? candidateDraftThread.runtimeMode
          : DEFAULT_RUNTIME_MODE,
        interactionMode:
          candidateDraftThread.interactionMode === "plan" ||
          candidateDraftThread.interactionMode === "default"
            ? candidateDraftThread.interactionMode
            : DEFAULT_INTERACTION_MODE,
        branch: typeof branch === "string" ? branch : null,
        worktreePath: normalizedWorktreePath,
        envMode: normalizeDraftThreadEnvMode(candidateDraftThread.envMode, normalizedWorktreePath),
        startFromOrigin,
        ...(candidateDraftThread.workspaceExplicit === true ? { workspaceExplicit: true } : {}),
        ...(candidateDraftThread.environmentSelection === "manual" ||
        candidateDraftThread.environmentSelection === "auto"
          ? { environmentSelection: candidateDraftThread.environmentSelection }
          : {}),
        ...(typeof candidateDraftThread.loadBalancedEnvironmentId === "string" &&
        candidateDraftThread.loadBalancedEnvironmentId.length > 0
          ? { loadBalancedEnvironmentId: candidateDraftThread.loadBalancedEnvironmentId }
          : candidateDraftThread.loadBalancedEnvironmentId === null
            ? { loadBalancedEnvironmentId: null }
            : {}),
        ...(checkoutPullRequest ? { checkoutPullRequest } : {}),
        ...(Array.isArray(candidateDraftThread.worktreeRepositories)
          ? {
              worktreeRepositories: candidateDraftThread.worktreeRepositories.filter(
                (path): path is string => typeof path === "string",
              ),
            }
          : {}),
        promotedTo,
      };
    }
  }

  const logicalProjectDraftThreadKeyByLogicalProjectKey: Record<string, string> = {};
  if (
    rawProjectDraftThreadIdByProjectKey &&
    typeof rawProjectDraftThreadIdByProjectKey === "object"
  ) {
    for (const [logicalProjectKey, threadKeyOrId] of Object.entries(
      rawProjectDraftThreadIdByProjectKey as Record<string, unknown>,
    )) {
      if (typeof threadKeyOrId !== "string" || threadKeyOrId.length === 0) {
        continue;
      }
      const projectRef = parseScopedProjectKey(logicalProjectKey);
      const parsedThreadRef = parseScopedThreadKey(threadKeyOrId);
      const threadKey = normalizeLegacyComposerStorageKey(threadKeyOrId);
      logicalProjectDraftThreadKeyByLogicalProjectKey[logicalProjectKey] = threadKey;
      const existingDraftThread = draftThreadsByThreadKey[threadKey];
      if (parsedThreadRef) {
        environmentIdByThreadId.set(parsedThreadRef.threadId, parsedThreadRef.environmentId);
      }
      // Logical keys may contain workspace paths; a matching draft's concrete project id wins.
      if (existingDraftThread?.logicalProjectKey === logicalProjectKey) {
        continue;
      }
      if (!projectRef) {
        if (existingDraftThread) {
          draftThreadsByThreadKey[threadKey] = {
            ...existingDraftThread,
            logicalProjectKey,
          };
        }
        continue;
      }
      if (!existingDraftThread) {
        draftThreadsByThreadKey[threadKey] = {
          threadId: parsedThreadRef?.threadId ?? (threadKey as ThreadId),
          environmentId: projectRef.environmentId,
          projectId: projectRef.projectId,
          logicalProjectKey,
          createdAt: new Date().toISOString(),
          runtimeMode: DEFAULT_RUNTIME_MODE,
          interactionMode: DEFAULT_INTERACTION_MODE,
          branch: null,
          worktreePath: null,
          envMode: "local",
          startFromOrigin: false,
          promotedTo: null,
        };
      } else if (
        existingDraftThread.projectId !== projectRef.projectId ||
        existingDraftThread.environmentId !== projectRef.environmentId
      ) {
        draftThreadsByThreadKey[threadKey] = {
          ...existingDraftThread,
          threadId: existingDraftThread.threadId,
          environmentId: projectRef.environmentId,
          projectId: projectRef.projectId,
          logicalProjectKey,
        };
      }
    }
  }

  return { draftThreadsByThreadKey, logicalProjectDraftThreadKeyByLogicalProjectKey };
}

const decodePersistedModelSelection = Schema.decodeUnknownOption(ModelSelection);

/** Storage v3-v5 wrote `provider` and object-shaped options; the schema upgrades both. */
function normalizePersistedModelSelectionByProvider(
  value: object,
): Partial<Record<ProviderInstanceId, ModelSelection>> {
  return Object.fromEntries(
    Object.entries(value).flatMap(([instanceId, selection]) =>
      Option.match(decodePersistedModelSelection(selection), {
        onNone: () => [],
        onSome: (decoded) => [[instanceId, decoded] as const],
      }),
    ),
  );
}

function normalizePersistedDraftsByThreadId(
  rawDraftMap: unknown,
  draftThreadsByThreadKey: PersistedComposerDraftStoreState["draftThreadsByThreadKey"],
): PersistedComposerDraftStoreState["draftsByThreadKey"] {
  if (!rawDraftMap || typeof rawDraftMap !== "object") {
    return {};
  }

  const environmentIdByThreadId = new Map<ThreadId, EnvironmentId>();
  for (const [threadKey, draftThread] of Object.entries(draftThreadsByThreadKey)) {
    const parsedThreadRef = composerThreadRefFromKey(threadKey);
    if (!parsedThreadRef) {
      continue;
    }
    environmentIdByThreadId.set(
      parsedThreadRef.threadId,
      draftThread.environmentId as EnvironmentId,
    );
  }

  const nextDraftsByThreadKey: DeepMutable<PersistedComposerDraftStoreState["draftsByThreadKey"]> =
    {};
  for (const [threadKeyOrId, draftValue] of Object.entries(
    rawDraftMap as Record<string, unknown>,
  )) {
    if (typeof threadKeyOrId !== "string" || threadKeyOrId.length === 0) {
      continue;
    }
    if (!draftValue || typeof draftValue !== "object") {
      continue;
    }
    const draftCandidate = draftValue as PersistedComposerThreadDraftState;
    const promptCandidate = typeof draftCandidate.prompt === "string" ? draftCandidate.prompt : "";
    const attachments = Array.isArray(draftCandidate.attachments)
      ? draftCandidate.attachments.flatMap((entry) => {
          const normalized = normalizePersistedAttachment(entry);
          return normalized ? [normalized] : [];
        })
      : [];
    const files = Array.isArray(draftCandidate.files)
      ? draftCandidate.files.filter(isPersistedComposerDraftFileAttachment)
      : [];
    const terminalContexts = Array.isArray(draftCandidate.terminalContexts)
      ? draftCandidate.terminalContexts.flatMap((entry) => {
          const normalized = normalizePersistedTerminalContextDraft(entry);
          return normalized ? [normalized] : [];
        })
      : [];
    const reviewComments = Array.isArray(draftCandidate.reviewComments)
      ? draftCandidate.reviewComments.filter(isReviewCommentContext)
      : [];
    const threadContexts = Array.isArray(draftCandidate.threadContexts)
      ? draftCandidate.threadContexts.filter(isThreadContextRecord)
      : [];
    const environmentContexts = Array.isArray(draftCandidate.environmentContexts)
      ? draftCandidate.environmentContexts.filter(isEnvironmentContextRecord)
      : [];
    const previewAnnotations = Array.isArray(draftCandidate.previewAnnotations)
      ? draftCandidate.previewAnnotations.filter(isPreviewAnnotationPayload)
      : [];
    const replyTo = isResponseContextRecord(draftCandidate.replyTo) ? draftCandidate.replyTo : null;
    const legacyElements =
      "elementContexts" in draftValue && Array.isArray(draftValue.elementContexts)
        ? draftValue.elementContexts
        : [];
    for (const element of legacyElements) {
      if (
        !isElementContextDetails(element) ||
        !("id" in element) ||
        typeof element.id !== "string" ||
        !("pickedAt" in element) ||
        typeof element.pickedAt !== "string"
      )
        continue;
      if (!previewAnnotations.some((annotation) => annotation.id === element.id)) {
        previewAnnotations.push(
          elementContextToPreviewAnnotation(element, element.id, element.pickedAt),
        );
      }
    }
    const runtimeMode = isRuntimeMode(draftCandidate.runtimeMode)
      ? draftCandidate.runtimeMode
      : null;
    const interactionMode =
      draftCandidate.interactionMode === "plan" || draftCandidate.interactionMode === "default"
        ? draftCandidate.interactionMode
        : null;
    const contextIds = new Map<string, string>();
    for (const [kind, entries] of [
      ["image", attachments],
      ["file", files],
      ["terminal", terminalContexts],
      ["review-comment", reviewComments],
      ["preview-annotation", previewAnnotations],
    ] as const) {
      for (const entry of entries) {
        const contextId = toKindScopedComposerContextId(kind, entry.id);
        contextIds.set(`${kind}/${entry.id}`, contextId);
        contextIds.set(`${kind}/${toComposerContextId(entry.id)}`, contextId);
        if (kind === "preview-annotation") {
          contextIds.set(`${kind}/${toComposerContextId(`annotation-${entry.id}`)}`, contextId);
        }
      }
      for (const entry of entries) {
        const contextId = toKindScopedComposerContextId(kind, entry.id);
        contextIds.set(`${kind}/${contextId}`, contextId);
      }
    }
    const migratedPrompt = promptCandidate.replace(
      /!?\[([^\]\r\n]*)\]\(t3-context:\/\/v1\/([a-z-]+)\/([^/()\r\n]+)\)/g,
      (source, label: string, kind: string, id: string) => {
        const contextId = contextIds.get(`${kind}/${id}`);
        return contextId ? formatInlineContextReference({ kind, contextId, label }) : source;
      },
    );
    const prompt = ensureInlineContextReferences(
      migrateLegacyTerminalContextPlaceholders(migratedPrompt, terminalContexts),
      terminalContexts.map((context) => terminalContextReference({ ...context, text: "" })),
    );
    const legacyDraftCandidate = draftValue as LegacyPersistedComposerThreadDraftState;
    let modelSelectionByProvider: Partial<Record<ProviderInstanceId, ModelSelection>> = {};
    let activeProvider: ProviderInstanceId | null = null;
    let modelSelectionExplicit: true | undefined = undefined;

    if (
      draftCandidate.modelSelectionByProvider &&
      typeof draftCandidate.modelSelectionByProvider === "object"
    ) {
      modelSelectionByProvider = normalizePersistedModelSelectionByProvider(
        draftCandidate.modelSelectionByProvider,
      );
      activeProvider = normalizeProviderInstanceId(draftCandidate.activeProvider);
      modelSelectionExplicit = draftCandidate.modelSelectionExplicit === true ? true : undefined;
    } else {
      const normalizedModelOptions =
        normalizeProviderModelOptions(
          legacyDraftCandidate.modelOptions,
          undefined,
          legacyDraftCandidate,
        ) ?? null;
      const normalizedModelSelection = normalizeModelSelection(
        legacyDraftCandidate.modelSelection,
        {
          provider: legacyDraftCandidate.provider,
          model: legacyDraftCandidate.model,
          modelOptions: normalizedModelOptions ?? (legacyDraftCandidate.modelOptions as unknown),
          legacyCodex: legacyDraftCandidate,
        },
      );
      const mergedModelOptions = legacyMergeModelSelectionIntoProviderModelOptions(
        normalizedModelSelection,
        normalizedModelOptions,
      );
      const modelSelection = legacySyncModelSelectionOptions(
        normalizedModelSelection,
        mergedModelOptions,
      );
      modelSelectionByProvider = legacyToModelSelectionByProvider(
        modelSelection,
        mergedModelOptions,
      );
      activeProvider = modelSelection?.instanceId ?? null;
    }

    const hasModelData =
      Object.keys(modelSelectionByProvider).length > 0 || activeProvider !== null;
    if (
      promptCandidate.length === 0 &&
      attachments.length === 0 &&
      files.length === 0 &&
      terminalContexts.length === 0 &&
      previewAnnotations.length === 0 &&
      reviewComments.length === 0 &&
      threadContexts.length === 0 &&
      environmentContexts.length === 0 &&
      replyTo === null &&
      !hasModelData &&
      !runtimeMode &&
      !interactionMode
    ) {
      continue;
    }
    const parsedThreadRef = parseScopedThreadKey(threadKeyOrId);
    const normalizedThreadKey =
      parsedThreadRef !== null
        ? normalizeLegacyComposerStorageKey(threadKeyOrId)
        : draftThreadsByThreadKey[threadKeyOrId] !== undefined
          ? threadKeyOrId
          : (() => {
              const environmentId = environmentIdByThreadId.get(threadKeyOrId as ThreadId);
              return environmentId
                ? normalizeLegacyComposerStorageKey(threadKeyOrId, { environmentId })
                : threadKeyOrId;
            })();
    nextDraftsByThreadKey[normalizedThreadKey] = {
      prompt,
      attachments,
      ...(files.length > 0 ? { files } : {}),
      ...(terminalContexts.length > 0 ? { terminalContexts } : {}),
      ...(previewAnnotations.length > 0 ? { previewAnnotations } : {}),
      ...(reviewComments.length > 0 ? { reviewComments } : {}),
      ...(threadContexts.length > 0 ? { threadContexts } : {}),
      ...(environmentContexts.length > 0 ? { environmentContexts } : {}),
      ...(replyTo ? { replyTo: replyTo as DeepMutable<ResponseContextRecord> } : {}),
      ...(hasModelData
        ? {
            modelSelectionByProvider: compactModelSelectionByProvider(modelSelectionByProvider),
            activeProvider,
            ...(modelSelectionExplicit ? { modelSelectionExplicit: true } : {}),
          }
        : {}),
      ...(runtimeMode ? { runtimeMode } : {}),
      ...(interactionMode ? { interactionMode } : {}),
    };
  }

  return nextDraftsByThreadKey;
}

function persistedComposerDraftHasUserContent(draft: PersistedComposerThreadDraftState): boolean {
  return (
    draft.prompt.trim().length > 0 ||
    draft.attachments.length > 0 ||
    (draft.files?.length ?? 0) > 0 ||
    (draft.terminalContexts?.length ?? 0) > 0 ||
    (draft.previewAnnotations?.length ?? 0) > 0 ||
    (draft.reviewComments?.length ?? 0) > 0 ||
    (draft.threadContexts?.length ?? 0) > 0 ||
    (draft.environmentContexts?.length ?? 0) > 0 ||
    draft.replyTo !== undefined
  );
}

function stripLegacyModelSeedsFromEmptyDraftSessions(
  draftsByThreadKey: PersistedComposerDraftStoreState["draftsByThreadKey"],
  draftThreadsByThreadKey: PersistedComposerDraftStoreState["draftThreadsByThreadKey"],
): PersistedComposerDraftStoreState["draftsByThreadKey"] {
  return Object.fromEntries(
    Object.entries(draftsByThreadKey).flatMap(([threadKey, draft]) => {
      if (
        draftThreadsByThreadKey[threadKey] === undefined ||
        draft.modelSelectionExplicit === true ||
        persistedComposerDraftHasUserContent(draft)
      ) {
        return [[threadKey, draft]];
      }

      const {
        activeProvider: _activeProvider,
        modelSelectionByProvider: _modelSelectionByProvider,
        modelSelectionExplicit: _modelSelectionExplicit,
        ...retained
      } = draft;
      return retained.runtimeMode || retained.interactionMode ? [[threadKey, retained]] : [];
    }),
  );
}

function migratePersistedComposerDraftStoreState(
  persistedState: unknown,
): PersistedComposerDraftStoreState {
  const normalized = normalizeCurrentPersistedComposerDraftStoreState(persistedState);
  return {
    ...normalized,
    draftsByThreadKey: stripLegacyModelSeedsFromEmptyDraftSessions(
      normalized.draftsByThreadKey,
      normalized.draftThreadsByThreadKey,
    ),
  };
}

export function partializeComposerDraftStoreState(
  state: ComposerDraftStoreState,
): PersistedComposerDraftStoreState {
  const mappedDraftKeys = new Set(
    Object.values(state.logicalProjectDraftThreadKeyByLogicalProjectKey),
  );
  const keptSessionKeys = new Set(
    Object.entries(state.draftThreadsByThreadKey)
      .filter(
        ([threadKey, draftThread]) =>
          mappedDraftKeys.has(threadKey) ||
          isDraftThreadPromoting(draftThread) ||
          composerDraftHasUserContent(state.draftsByThreadKey[threadKey]) ||
          draftThreadHasOpenPreview(draftThread),
      )
      .map(([threadKey]) => threadKey),
  );
  const persistedDraftsByThreadKey: DeepMutable<
    PersistedComposerDraftStoreState["draftsByThreadKey"]
  > = {};
  for (const [threadKey, draft] of Object.entries(state.draftsByThreadKey)) {
    if (typeof threadKey !== "string" || threadKey.length === 0) {
      continue;
    }
    if (state.draftThreadsByThreadKey[threadKey] !== undefined && !keptSessionKeys.has(threadKey)) {
      continue;
    }
    const hasModelData =
      Object.keys(draft.modelSelectionByProvider).length > 0 || draft.activeProvider !== null;
    if (
      draft.prompt.length === 0 &&
      draft.persistedAttachments.length === 0 &&
      draft.files.length === 0 &&
      draft.terminalContexts.length === 0 &&
      draft.previewAnnotations.length === 0 &&
      draft.reviewComments.length === 0 &&
      draft.threadContexts.length === 0 &&
      draft.environmentContexts.length === 0 &&
      draft.replyTo === null &&
      !hasModelData &&
      draft.runtimeMode === null &&
      draft.interactionMode === null
    ) {
      continue;
    }
    const persistedDraft: DeepMutable<PersistedComposerThreadDraftState> = {
      prompt: draft.prompt,
      attachments: draft.persistedAttachments,
      ...(draft.files.length > 0
        ? {
            files: draft.files.map((file) => ({
              id: file.id,
              name: file.name,
              mimeType: file.mimeType,
              sizeBytes: file.sizeBytes,
              ...(file.source ? { source: file.source } : {}),
              ...(file.uploadedAttachmentId && file.uploadEnvironmentId
                ? {
                    attachmentId: file.uploadedAttachmentId,
                    environmentId: file.uploadEnvironmentId,
                  }
                : {}),
            })),
          }
        : {}),
      ...(draft.terminalContexts.length > 0
        ? {
            terminalContexts: draft.terminalContexts.map((context) => ({
              id: context.id,
              threadId: context.threadId,
              createdAt: context.createdAt,
              terminalId: context.terminalId,
              terminalLabel: context.terminalLabel,
              lineStart: context.lineStart,
              lineEnd: context.lineEnd,
              text: context.text,
            })),
          }
        : {}),
      ...(draft.previewAnnotations.length > 0
        ? {
            previewAnnotations: draft.previewAnnotations.map(
              (annotation) => ({ ...annotation }) as DeepMutable<PreviewAnnotationPayload>,
            ),
          }
        : {}),
      ...(draft.reviewComments.length > 0
        ? {
            reviewComments: draft.reviewComments.map((comment) => ({ ...comment })),
          }
        : {}),
      ...(draft.threadContexts.length > 0
        ? { threadContexts: draft.threadContexts.map((record) => ({ ...record })) }
        : {}),
      ...(draft.environmentContexts.length > 0
        ? { environmentContexts: draft.environmentContexts.map((record) => ({ ...record })) }
        : {}),
      ...(draft.replyTo
        ? { replyTo: { ...draft.replyTo } as DeepMutable<ResponseContextRecord> }
        : {}),
      ...(hasModelData
        ? {
            modelSelectionByProvider: compactModelSelectionByProvider(
              draft.modelSelectionByProvider,
            ),
            activeProvider: draft.activeProvider,
            ...(draft.modelSelectionExplicit ? { modelSelectionExplicit: true } : {}),
          }
        : {}),
      ...(draft.runtimeMode ? { runtimeMode: draft.runtimeMode } : {}),
      ...(draft.interactionMode ? { interactionMode: draft.interactionMode } : {}),
    };
    persistedDraftsByThreadKey[threadKey] = persistedDraft;
  }
  const persistedDraftThreadsByThreadKey: DeepMutable<
    PersistedComposerDraftStoreState["draftThreadsByThreadKey"]
  > = {};
  for (const [threadKey, draftThread] of Object.entries(state.draftThreadsByThreadKey)) {
    if (!keptSessionKeys.has(threadKey)) {
      continue;
    }
    const { worktreeRepositories, ...persistedDraftThread } = draftThread;
    persistedDraftThreadsByThreadKey[threadKey] = {
      ...persistedDraftThread,
      ...(worktreeRepositories ? { worktreeRepositories: [...worktreeRepositories] } : {}),
    };
  }
  return {
    draftsByThreadKey: persistedDraftsByThreadKey,
    draftThreadsByThreadKey: persistedDraftThreadsByThreadKey,
    logicalProjectDraftThreadKeyByLogicalProjectKey:
      state.logicalProjectDraftThreadKeyByLogicalProjectKey,
    stickyModelSelectionByProvider: compactModelSelectionByProvider(
      state.stickyModelSelectionByProvider,
    ),
    stickyOptionsByModelByProvider: compactStickyOptionsByModel(
      state.stickyOptionsByModelByProvider,
    ),
    stickyActiveProvider: state.stickyActiveProvider,
  };
}

function normalizeCurrentPersistedComposerDraftStoreState(
  persistedState: unknown,
): PersistedComposerDraftStoreState {
  if (!persistedState || typeof persistedState !== "object") {
    return EMPTY_PERSISTED_DRAFT_STORE_STATE;
  }
  const normalizedPersistedState = persistedState as LegacyPersistedComposerDraftStoreState;
  const { draftThreadsByThreadKey, logicalProjectDraftThreadKeyByLogicalProjectKey } =
    normalizePersistedDraftThreads(
      normalizedPersistedState.draftThreadsByThreadKey ??
        normalizedPersistedState.draftThreadsByThreadId,
      normalizedPersistedState.logicalProjectDraftThreadKeyByLogicalProjectKey ??
        normalizedPersistedState.projectDraftThreadKeyByProjectKey ??
        normalizedPersistedState.projectDraftThreadIdByProjectKey ??
        normalizedPersistedState.projectDraftThreadIdByProjectId,
    );

  let stickyModelSelectionByProvider: Partial<Record<ProviderInstanceId, ModelSelection>> = {};
  let stickyActiveProvider: ProviderInstanceId | null = null;
  if (
    normalizedPersistedState.stickyModelSelectionByProvider &&
    typeof normalizedPersistedState.stickyModelSelectionByProvider === "object"
  ) {
    stickyModelSelectionByProvider = normalizePersistedModelSelectionByProvider(
      normalizedPersistedState.stickyModelSelectionByProvider,
    );
    stickyActiveProvider = normalizeProviderInstanceId(
      normalizedPersistedState.stickyActiveProvider,
    );
  } else {
    const stickyModelOptions =
      normalizeProviderModelOptions(normalizedPersistedState.stickyModelOptions) ?? {};
    const normalizedStickyModelSelection = normalizeModelSelection(
      normalizedPersistedState.stickyModelSelection,
      {
        provider: normalizedPersistedState.stickyProvider ?? "codex",
        model: normalizedPersistedState.stickyModel,
        modelOptions: stickyModelOptions,
      },
    );
    const nextStickyModelOptions = legacyMergeModelSelectionIntoProviderModelOptions(
      normalizedStickyModelSelection,
      stickyModelOptions,
    );
    const stickyModelSelection = legacySyncModelSelectionOptions(
      normalizedStickyModelSelection,
      nextStickyModelOptions,
    );
    stickyModelSelectionByProvider = legacyToModelSelectionByProvider(
      stickyModelSelection,
      nextStickyModelOptions,
    );
    stickyActiveProvider = normalizeProviderInstanceId(normalizedPersistedState.stickyProvider);
  }

  return {
    draftsByThreadKey: normalizePersistedDraftsByThreadId(
      normalizedPersistedState.draftsByThreadKey ?? normalizedPersistedState.draftsByThreadId,
      draftThreadsByThreadKey,
    ),
    draftThreadsByThreadKey,
    logicalProjectDraftThreadKeyByLogicalProjectKey,
    stickyModelSelectionByProvider: compactModelSelectionByProvider(stickyModelSelectionByProvider),
    stickyOptionsByModelByProvider:
      !normalizedPersistedState.stickyOptionsByModelByProvider ||
      typeof normalizedPersistedState.stickyOptionsByModelByProvider !== "object"
        ? seedStickyOptionsByModel(stickyModelSelectionByProvider)
        : compactStickyOptionsByModel(normalizedPersistedState.stickyOptionsByModelByProvider),
    stickyActiveProvider,
  };
}

function samePersistedImageContent(
  left: PersistedComposerImageAttachment,
  right: PersistedComposerImageAttachment,
): boolean {
  return (
    left.name === right.name &&
    left.mimeType === right.mimeType &&
    left.sizeBytes === right.sizeBytes &&
    left.dataUrl === right.dataUrl &&
    Equal.equals(left.source, right.source)
  );
}

function samePersistedComposerAttachment(
  left: PersistedComposerImageAttachment,
  right: PersistedComposerImageAttachment,
): boolean {
  return left.id === right.id && samePersistedImageContent(left, right);
}

function allocateDistinctAttachmentId(takenIds: ReadonlySet<string>): string {
  let candidate = randomUUID();
  while (takenIds.has(candidate)) {
    candidate = randomUUID();
  }
  return candidate;
}

type PersistedAttachmentsReadResult =
  | { readonly ok: true; readonly attachments: ReadonlyArray<PersistedComposerImageAttachment> }
  | { readonly ok: false };

function readPersistedAttachmentsFromStorage(threadKey: string): PersistedAttachmentsReadResult {
  if (threadKey.length === 0 || !composerDraftStorageIsDurable) {
    return { ok: true, attachments: [] };
  }
  const stored = readStoredComposerDraftState();
  if (stored.status === "error") {
    return { ok: false };
  }
  if (stored.status === "missing") {
    return { ok: true, attachments: [] };
  }
  return {
    ok: true,
    attachments: stored.state.draftsByThreadKey[threadKey]?.attachments ?? [],
  };
}

function resolveMergedAttachmentCapacity(
  state: ComposerDraftStoreState,
  threadKey: string,
  existingLocalCount: number,
  options?: {
    readonly capacityScopeTargets?: ReadonlyArray<ComposerThreadTarget>;
    readonly reservedAttachments?: number;
    readonly failClosedOnStorageError?: boolean;
  },
): {
  readonly effectiveMaxAttachments: number;
  readonly storageReadFailed: boolean;
  readonly scopeKeys: ReadonlyArray<string>;
} {
  const scopeKeys = expandCapacityScopeKeys(
    [
      threadKey,
      ...(options?.capacityScopeTargets ?? [])
        .map((target) => resolveComposerDraftKey(state, target))
        .filter((key): key is string => key !== null && key.length > 0),
    ],
    {},
    state.draftsByThreadKey,
  );
  const otherScopeLiveCount = scopeKeys.reduce((total, key) => {
    if (key === threadKey) return total;
    const draft = state.draftsByThreadKey[key];
    return total + (draft?.images.length ?? 0) + (draft?.files.length ?? 0);
  }, 0);
  const reservedCount = Math.max(0, options?.reservedAttachments ?? 0);
  let effectiveMaxAttachments =
    existingLocalCount +
    Math.max(
      0,
      PROVIDER_SEND_TURN_MAX_ATTACHMENTS -
        (existingLocalCount + otherScopeLiveCount) -
        reservedCount,
    );
  let storageReadFailed = false;
  if (composerDraftStorageIsDurable) {
    const stored = readStoredComposerDraftState();
    if (stored.status === "error") {
      if (options?.failClosedOnStorageError !== false) {
        storageReadFailed = true;
        effectiveMaxAttachments = existingLocalCount;
      }
    } else if (stored.status === "ok") {
      const local = partializeComposerDraftStoreState(state);
      const merged = mergeComposerDraftStates(
        stored.state,
        local,
        composerDraftMergeBaseline ?? EMPTY_PERSISTED_DRAFT_STORE_STATE,
      );
      const mergedCount = countMergedAttachmentsInScope(merged, state.draftsByThreadKey, scopeKeys);
      const availableNewSlots = Math.max(
        0,
        PROVIDER_SEND_TURN_MAX_ATTACHMENTS - mergedCount - reservedCount,
      );
      effectiveMaxAttachments = existingLocalCount + availableNewSlots;
    }
  }
  return { effectiveMaxAttachments, storageReadFailed, scopeKeys };
}

function planDraftImageAdditions(
  existing: ComposerThreadDraftState,
  images: ReadonlyArray<ComposerImageAttachment>,
  options?: {
    readonly allowDuplicates?: boolean;
    readonly maxAttachments?: number;
    readonly allocateDistinctIdOnCollision?: boolean;
    readonly persistedMatchCheck?: (
      incoming: ComposerImageAttachment,
      existingImage: ComposerImageAttachment,
    ) => boolean;
    readonly isCandidateSaved?: (candidate: ComposerImageAttachment) => boolean;
    readonly onAccepted?: (
      incoming: ComposerImageAttachment,
      acceptedImage: ComposerImageAttachment,
    ) => void;
  },
) {
  const maxAttachments = Math.max(0, options?.maxAttachments ?? PROVIDER_SEND_TURN_MAX_ATTACHMENTS);
  const existingById = new Map(existing.images.map((image) => [image.id, image]));
  const existingByDedupKey = new Map<string, ComposerImageAttachment[]>();
  for (const image of existing.images) {
    const key = composerImageDedupKey(image);
    const list = existingByDedupKey.get(key);
    if (list) list.push(image);
    else existingByDedupKey.set(key, [image]);
  }
  const existingNonPersistedIds = new Set(existing.nonPersistedImageIds);
  const existingSavedIds = new Set(
    existing.persistedAttachments
      .map((attachment) => attachment.id)
      .filter((id) => !existingNonPersistedIds.has(id)),
  );
  const isCandidateSaved =
    options?.isCandidateSaved ??
    ((candidate: ComposerImageAttachment) => existingSavedIds.has(candidate.id));
  const takenIds = new Set<string>([
    ...existing.images.map((image) => image.id),
    ...existing.files.map((file) => file.id),
    ...existing.persistedAttachments.map((attachment) => attachment.id),
  ]);
  const acceptedPreviewUrls = new Set(existing.images.map((image) => image.previewUrl));
  const accepted: ComposerImageAttachment[] = [];
  const rejected: ComposerImageAttachment[] = [];
  const duplicates: ComposerImageAttachment[] = [];
  const capacityRejections: ComposerImageAttachment[] = [];
  const duplicateMatches = new Map<ComposerImageAttachment, ComposerImageAttachment>();
  const acceptedBySource = new Map<ComposerImageAttachment, ComposerImageAttachment>();
  const sourceByAccepted = new Map<ComposerImageAttachment, ComposerImageAttachment>();
  for (const image of images) {
    const dedupKey = composerImageDedupKey(image);
    const matchesExisting = (candidate: ComposerImageAttachment | undefined) =>
      candidate !== undefined &&
      composerImageDedupKey(candidate) === dedupKey &&
      (options?.persistedMatchCheck?.(image, candidate) ?? true);
    const sameId = existingById.get(image.id);
    const dedupCandidates = !options?.allowDuplicates
      ? (existingByDedupKey.get(dedupKey) ?? []).filter(matchesExisting)
      : [];
    const preferredDedupCandidate = dedupCandidates.find(isCandidateSaved) ?? dedupCandidates[0];
    const sameIdMatches = matchesExisting(sameId);
    const duplicate =
      sameIdMatches &&
      (isCandidateSaved(sameId!) ||
        preferredDedupCandidate === undefined ||
        !isCandidateSaved(preferredDedupCandidate))
        ? sameId
        : preferredDedupCandidate;
    if (duplicate !== undefined) {
      rejected.push(image);
      duplicates.push(image);
      duplicateMatches.set(image, duplicate);
      continue;
    }
    if (takenIds.has(image.id) && !options?.allocateDistinctIdOnCollision) {
      rejected.push(image);
      continue;
    }
    if (existing.images.length + existing.files.length + accepted.length >= maxAttachments) {
      rejected.push(image);
      capacityRejections.push(image);
      continue;
    }
    const acceptedImage = takenIds.has(image.id)
      ? { ...image, id: allocateDistinctAttachmentId(takenIds) }
      : image;
    accepted.push(acceptedImage);
    acceptedBySource.set(image, acceptedImage);
    sourceByAccepted.set(acceptedImage, image);
    takenIds.add(acceptedImage.id);
    existingById.set(acceptedImage.id, acceptedImage);
    const list = existingByDedupKey.get(dedupKey);
    if (list) list.push(acceptedImage);
    else existingByDedupKey.set(dedupKey, [acceptedImage]);
    acceptedPreviewUrls.add(acceptedImage.previewUrl);
    options?.onAccepted?.(image, acceptedImage);
  }
  const nextDraft: ComposerThreadDraftState =
    accepted.length === 0 ? existing : { ...existing, images: [...existing.images, ...accepted] };
  return {
    accepted,
    rejected,
    duplicates,
    capacityRejections,
    duplicateMatches,
    acceptedBySource,
    sourceByAccepted,
    acceptedPreviewUrls,
    nextDraft,
  };
}

export function sameComposerFileIdentity(
  left: ComposerFileAttachment,
  right: ComposerFileAttachment,
): boolean {
  if (
    left.name !== right.name ||
    left.mimeType !== right.mimeType ||
    left.sizeBytes !== right.sizeBytes ||
    !Equal.equals(left.source, right.source)
  ) {
    return false;
  }
  if (left.file !== null && left.file === right.file) {
    return true;
  }
  if (
    left.uploadedAttachmentId !== undefined &&
    left.uploadedAttachmentId === right.uploadedAttachmentId &&
    left.uploadEnvironmentId === right.uploadEnvironmentId
  ) {
    return true;
  }
  return (
    left.id === right.id && composerFileNeedsReattach(left) && composerFileNeedsReattach(right)
  );
}

function planDraftFileAdditions(
  existing: ComposerThreadDraftState,
  files: ReadonlyArray<ComposerFileAttachment>,
  options?: {
    readonly allowDuplicates?: boolean;
    readonly appendReference?: boolean;
    readonly maxAttachments?: number;
    readonly allocateDistinctIdOnCollision?: boolean;
    readonly replaceReattachMarkers?: boolean;
  },
) {
  const maxAttachments = Math.max(0, options?.maxAttachments ?? PROVIDER_SEND_TURN_MAX_ATTACHMENTS);
  const existingById = new Map(existing.files.map((file) => [file.id, file]));
  const takenIds = new Set<string>([
    ...existing.images.map((image) => image.id),
    ...existing.files.map((file) => file.id),
    ...existing.persistedAttachments.map((attachment) => attachment.id),
  ]);
  const liveFiles: ComposerFileAttachment[] = [...existing.files];
  const accepted: ComposerFileAttachment[] = [];
  const duplicates: ComposerFileAttachment[] = [];
  const capacityRejections: ComposerFileAttachment[] = [];
  const replacements = new Map<string, ComposerFileAttachment>();
  const duplicateMatches = new Map<ComposerFileAttachment, ComposerFileAttachment>();
  const acceptedBySource = new Map<ComposerFileAttachment, ComposerFileAttachment>();
  const replaceReattachMarkers = options?.replaceReattachMarkers !== false;
  for (const file of files) {
    const sameId = existingById.get(file.id);
    const matchedDuplicate =
      sameId !== undefined && sameComposerFileIdentity(sameId, file)
        ? sameId
        : !options?.allowDuplicates
          ? liveFiles.find((candidate) => sameComposerFileIdentity(candidate, file))
          : undefined;
    if (matchedDuplicate !== undefined) {
      duplicates.push(file);
      duplicateMatches.set(file, matchedDuplicate);
      continue;
    }
    const reattachTarget =
      !options?.allowDuplicates && replaceReattachMarkers && !composerFileNeedsReattach(file)
        ? existing.files.find(
            (candidate) =>
              composerFileNeedsReattach(candidate) &&
              !replacements.has(candidate.id) &&
              composerFileMatchesReattachMarker(candidate, file),
          )
        : undefined;
    if (reattachTarget !== undefined) {
      if (
        takenIds.has(file.id) &&
        file.id !== reattachTarget.id &&
        !options?.allocateDistinctIdOnCollision
      ) {
        duplicates.push(file);
        continue;
      }
      const replacementFile =
        takenIds.has(file.id) && file.id !== reattachTarget.id
          ? { ...file, id: allocateDistinctAttachmentId(takenIds) }
          : file;
      replacements.set(reattachTarget.id, replacementFile);
      acceptedBySource.set(file, replacementFile);
      takenIds.add(replacementFile.id);
      existingById.set(replacementFile.id, replacementFile);
      const replaceIndex = liveFiles.indexOf(reattachTarget);
      if (replaceIndex !== -1) liveFiles[replaceIndex] = replacementFile;
      continue;
    }
    if (takenIds.has(file.id) && !options?.allocateDistinctIdOnCollision) {
      duplicates.push(file);
      continue;
    }
    if (existing.images.length + existing.files.length + accepted.length >= maxAttachments) {
      capacityRejections.push(file);
      continue;
    }
    const acceptedFile = takenIds.has(file.id)
      ? { ...file, id: allocateDistinctAttachmentId(takenIds) }
      : file;
    accepted.push(acceptedFile);
    acceptedBySource.set(file, acceptedFile);
    takenIds.add(acceptedFile.id);
    existingById.set(acceptedFile.id, acceptedFile);
    liveFiles.push(acceptedFile);
  }
  if (accepted.length === 0 && replacements.size === 0) {
    return {
      accepted,
      replacements,
      addedIds: [] as string[],
      committedIds: [] as string[],
      duplicates,
      capacityRejections,
      duplicateMatches,
      acceptedBySource,
      nextDraft: existing,
    };
  }
  const addedIds = accepted.map((file) => file.id);
  const committedIds = files.flatMap((file) => {
    const committedFile = acceptedBySource.get(file);
    return committedFile ? [committedFile.id] : [];
  });
  const retained = existing.files.map((file) => replacements.get(file.id) ?? file);
  const prompt =
    replacements.size === 0
      ? existing.prompt
      : replaceComposerContextReferences(existing.prompt, (occurrence) => {
          const original = existing.files.find(
            (file) => fileContextReference(file).contextId === occurrence.contextId,
          );
          const replacement = original ? replacements.get(original.id) : undefined;
          return replacement
            ? formatInlineContextReference(fileContextReference(replacement))
            : occurrence.source;
        });
  const nextDraft: ComposerThreadDraftState = {
    ...existing,
    prompt: options?.appendReference
      ? ensureInlineContextReferences(
          prompt,
          [...accepted, ...replacements.values()].map(fileContextReference),
        )
      : prompt,
    files: [...retained, ...accepted],
  };
  return {
    accepted,
    replacements,
    addedIds,
    committedIds,
    duplicates,
    capacityRejections,
    duplicateMatches,
    acceptedBySource,
    nextDraft,
  };
}

function reconcilePersistedAttachments(
  images: ReadonlyArray<ComposerImageAttachment>,
  priorPersisted: ReadonlyArray<PersistedComposerImageAttachment>,
  proposedById: ReadonlyMap<string, PersistedComposerImageAttachment>,
  storedById: ReadonlyMap<string, PersistedComposerImageAttachment>,
) {
  const priorById = new Map(priorPersisted.map((attachment) => [attachment.id, attachment]));
  const persistedAttachments: PersistedComposerImageAttachment[] = [];
  const nonPersistedImageIds: string[] = [];
  const verifiedProposedIds = new Set<string>();
  for (const image of images) {
    const stored = storedById.get(image.id);
    const proposed = proposedById.get(image.id);
    const prior = priorById.get(image.id);
    const expected = proposed ?? prior;
    const verified =
      stored !== undefined &&
      expected !== undefined &&
      samePersistedComposerAttachment(stored, expected);
    if (verified) {
      persistedAttachments.push(stored);
      if (proposed !== undefined) verifiedProposedIds.add(image.id);
    } else {
      // Keep the prior record on mismatch so another tab's edits never alter our merge baseline.
      if (prior !== undefined) {
        persistedAttachments.push(prior);
      }
      nonPersistedImageIds.push(image.id);
    }
  }
  return { persistedAttachments, nonPersistedImageIds, verifiedProposedIds };
}

type DirectComposerDraftPersistResult =
  | {
      readonly ok: true;
      readonly state: PersistedComposerDraftStoreState;
      readonly local: PersistedComposerDraftStoreState;
    }
  | {
      readonly ok: false;
      readonly reason: "storage" | "read" | "conflict" | "limit" | "occupied";
      readonly storedState?: PersistedComposerDraftStoreState | null;
    };

function rollbackBaselineForTransfer(
  writtenLocal: PersistedComposerDraftStoreState,
  targetLocal: PersistedComposerDraftStoreState,
  preservedKey: string,
  options?: {
    readonly revertPreservedKey?: boolean;
    readonly revertedDestAttachments?: ReadonlyArray<PersistedComposerImageAttachment>;
  },
): PersistedComposerDraftStoreState {
  const draftsByThreadKey = { ...writtenLocal.draftsByThreadKey };
  const targetDraft = targetLocal.draftsByThreadKey[preservedKey];
  if (!options?.revertPreservedKey) {
    if (targetDraft === undefined) {
      delete draftsByThreadKey[preservedKey];
    } else {
      draftsByThreadKey[preservedKey] = targetDraft;
    }
  } else if (options.revertedDestAttachments !== undefined) {
    const writtenDraft = writtenLocal.draftsByThreadKey[preservedKey];
    const existingAttachments = targetDraft?.attachments ?? [];
    const existingIds = new Set(existingAttachments.map((attachment) => attachment.id));
    const additions = options.revertedDestAttachments.filter(
      (attachment) => !existingIds.has(attachment.id),
    );
    const nextPreserved: PersistedComposerThreadDraftState = {
      ...(writtenDraft ?? targetDraft ?? EMPTY_PERSISTED_THREAD_DRAFT),
      attachments: [...existingAttachments, ...additions],
    };
    if (isPersistedThreadDraftEmpty(nextPreserved)) {
      delete draftsByThreadKey[preservedKey];
    } else {
      draftsByThreadKey[preservedKey] = nextPreserved;
    }
  }
  return {
    ...writtenLocal,
    draftsByThreadKey,
  };
}

function tryPersistComposerDraftStateDirectly(
  state: ComposerDraftStoreState,
  options?: DirectComposerDraftPersistOptions,
): DirectComposerDraftPersistResult {
  if (!composerDraftStorageIsDurable) {
    return { ok: false, reason: "storage" };
  }
  if (!options?.skipFlush) {
    try {
      composerDebouncedStorage.flush();
    } catch {
      clearPendingComposerDraftWrite();
    }
  }
  try {
    const payload = buildComposerDraftPersistPayload(
      state,
      COMPOSER_DRAFT_STORAGE_VERSION,
      options,
    );
    if (payload.status !== "ok") {
      return payload.status === "conflict"
        ? { ok: false, reason: "conflict", storedState: payload.storedState }
        : { ok: false, reason: payload.status };
    }
    composerDraftBaseStorage.setItem(COMPOSER_DRAFT_STORAGE_KEY, payload.write.text);
    composerDraftMergeBaseline = payload.write.local;
    composerDraftLastWrite = { text: payload.write.text, merged: payload.write.merged };
    clearConsumedDisplacedPromptDeltas(
      payload.write.local,
      options?.consumedDisplacedPromptDeltaKeys,
    );
    clearCommittedDeferredConflictProtections(
      payload.write.local,
      payload.write.protectedConflictKeys,
    );
    clearPendingComposerDraftWrite();
    return {
      ok: true,
      state: payload.write.merged,
      local: payload.write.local,
    };
  } catch {
    return { ok: false, reason: "storage" };
  } finally {
    composerDraftPendingWrite = null;
  }
}

function cancelRedundantDebouncedDraftWrite(state: ComposerDraftStoreState): void {
  if (
    composerDraftMergeBaseline !== null &&
    Equal.equals(partializeComposerDraftStoreState(state), composerDraftMergeBaseline)
  ) {
    clearPendingComposerDraftWrite();
  }
}

function hydratePersistedComposerDraftFile(
  file: PersistedComposerDraftFileAttachment,
): ComposerFileAttachment {
  return {
    type: "file" as const,
    id: file.id,
    name: file.name,
    mimeType: file.mimeType,
    sizeBytes: file.sizeBytes,
    file: null,
    ...(file.source ? { source: file.source } : {}),
    ...(file.attachmentId !== undefined && file.environmentId !== undefined
      ? { uploadedAttachmentId: file.attachmentId, uploadEnvironmentId: file.environmentId }
      : {}),
  };
}

function toPersistedComposerDraftFile(
  file: ComposerFileAttachment,
): PersistedComposerDraftFileAttachment {
  return {
    id: file.id,
    name: file.name,
    mimeType: file.mimeType,
    sizeBytes: file.sizeBytes,
    ...(file.source ? { source: file.source } : {}),
    ...(file.uploadedAttachmentId && file.uploadEnvironmentId
      ? {
          attachmentId: file.uploadedAttachmentId,
          environmentId: file.uploadEnvironmentId,
        }
      : {}),
  };
}

function reconcileLiveFilesWithPersisted(
  liveFiles: ReadonlyArray<ComposerFileAttachment>,
  persistedFiles: ReadonlyArray<PersistedComposerDraftFileAttachment>,
): ComposerFileAttachment[] {
  const liveFileById = new Map(liveFiles.map((file) => [file.id, file]));
  return persistedFiles.map((pf) => {
    const live = liveFileById.get(pf.id);
    if (!live) {
      return hydratePersistedComposerDraftFile(pf);
    }
    if (
      live.name !== pf.name ||
      live.mimeType !== pf.mimeType ||
      live.sizeBytes !== pf.sizeBytes ||
      !Equal.equals(live.source, pf.source)
    ) {
      return hydratePersistedComposerDraftFile(pf);
    }
    if (
      live.uploadedAttachmentId !== pf.attachmentId ||
      live.uploadEnvironmentId !== pf.environmentId
    ) {
      if (pf.attachmentId !== undefined && pf.environmentId !== undefined) {
        if (live.uploadedAttachmentId !== undefined) {
          return hydratePersistedComposerDraftFile(pf);
        }
        return {
          ...live,
          uploadedAttachmentId: pf.attachmentId,
          uploadEnvironmentId: pf.environmentId,
        };
      }
      if (live.file === null) {
        return hydratePersistedComposerDraftFile(pf);
      }
    }
    return live;
  });
}

function reconcileLiveImagesWithPersisted(
  liveImages: ReadonlyArray<ComposerImageAttachment>,
  livePersistedAttachments: ReadonlyArray<PersistedComposerImageAttachment>,
  liveNonPersistedImageIds: ReadonlyArray<string>,
  persistedAttachments: ReadonlyArray<PersistedComposerImageAttachment>,
  options?: { readonly revokeReplacedBlobUrls?: boolean },
): {
  readonly images: ComposerImageAttachment[];
  readonly persistedAttachments: PersistedComposerImageAttachment[];
  readonly nonPersistedImageIds: string[];
} {
  const livePersistedById = new Map(
    livePersistedAttachments.map((attachment) => [attachment.id, attachment]),
  );
  const nonPersistedSet = new Set(liveNonPersistedImageIds);
  const persistedById = new Map(persistedAttachments.map((pa) => [pa.id, pa]));
  const nextImages: ComposerImageAttachment[] = [];
  const nextNonPersistedImageIds: string[] = [];
  const handledPersistedIds = new Set<string>();

  for (const live of liveImages) {
    const pa = persistedById.get(live.id);
    if (pa !== undefined) {
      handledPersistedIds.add(pa.id);
      const existingPersisted = livePersistedById.get(pa.id);
      const liveMatchesPersisted =
        existingPersisted !== undefined &&
        samePersistedComposerAttachment(existingPersisted, pa) &&
        live.name === pa.name &&
        live.mimeType === pa.mimeType &&
        live.sizeBytes === pa.sizeBytes &&
        Equal.equals(live.source, pa.source);
      if (liveMatchesPersisted) {
        nextImages.push(live);
        continue;
      }
      const [hydrated] = hydrateImagesFromPersisted([pa]);
      if (hydrated !== undefined) {
        if (
          composerImageDedupKey(live) === composerImageDedupKey(hydrated) &&
          Equal.equals(live.source, hydrated.source)
        ) {
          nextImages.push(live);
        } else {
          if (options?.revokeReplacedBlobUrls && live.previewUrl !== hydrated.previewUrl) {
            revokeObjectPreviewUrl(live.previewUrl);
          }
          nextImages.push(hydrated);
        }
      } else {
        nextImages.push(live);
      }
      continue;
    }
    // Keep only local images that have never been persisted yet; previously persisted images absent
    // from authoritative storage were removed by another tab.
    if (!livePersistedById.has(live.id)) {
      nextImages.push(live);
      if (nonPersistedSet.has(live.id)) {
        nextNonPersistedImageIds.push(live.id);
      }
    } else if (options?.revokeReplacedBlobUrls) {
      revokeObjectPreviewUrl(live.previewUrl);
    }
  }

  for (const pa of persistedAttachments) {
    if (handledPersistedIds.has(pa.id)) continue;
    const [hydrated] = hydrateImagesFromPersisted([pa]);
    if (hydrated !== undefined) {
      nextImages.push(hydrated);
    }
  }

  return {
    images: nextImages,
    persistedAttachments: [...persistedAttachments],
    nonPersistedImageIds: nextNonPersistedImageIds,
  };
}

function reconcileLiveDraftWithPersisted(
  liveDraft: ComposerThreadDraftState,
  persisted: PersistedComposerThreadDraftState | undefined,
): ComposerThreadDraftState {
  const effectivePersisted = persisted ?? EMPTY_PERSISTED_THREAD_DRAFT;
  const nextFiles = reconcileLiveFilesWithPersisted(
    liveDraft.files,
    effectivePersisted.files ?? [],
  );
  const reconciledImages = reconcileLiveImagesWithPersisted(
    liveDraft.images,
    liveDraft.persistedAttachments,
    liveDraft.nonPersistedImageIds,
    effectivePersisted.attachments,
    { revokeReplacedBlobUrls: true },
  );

  return {
    ...liveDraft,
    prompt: effectivePersisted.prompt,
    files: nextFiles,
    images: reconciledImages.images,
    persistedAttachments: reconciledImages.persistedAttachments,
    nonPersistedImageIds: reconciledImages.nonPersistedImageIds,
    terminalContexts: hydratePersistedTerminalContexts(effectivePersisted.terminalContexts),
    previewAnnotations: effectivePersisted.previewAnnotations?.map((entry) => ({ ...entry })) ?? [],
    reviewComments: effectivePersisted.reviewComments?.map((comment) => ({ ...comment })) ?? [],
    threadContexts: effectivePersisted.threadContexts?.map((record) => ({ ...record })) ?? [],
    environmentContexts:
      effectivePersisted.environmentContexts?.map((record) => ({ ...record })) ?? [],
    replyTo: effectivePersisted.replyTo ?? null,
  };
}

function syncComposerDraftMergeBaselineForKeys(
  state: ComposerDraftStoreState,
  keys: ReadonlyArray<string>,
): void {
  if (composerDraftMergeBaseline === null || keys.length === 0) return;
  const local = partializeComposerDraftStoreState(state);
  let nextDraftsByThreadKey: Record<string, PersistedComposerThreadDraftState> | null = null;
  for (const key of keys) {
    const localDraft = local.draftsByThreadKey[key];
    const baseDraft = composerDraftMergeBaseline.draftsByThreadKey[key];
    if (Equal.equals(localDraft, baseDraft)) continue;
    nextDraftsByThreadKey ??= { ...composerDraftMergeBaseline.draftsByThreadKey };
    if (localDraft === undefined) {
      delete nextDraftsByThreadKey[key];
    } else {
      nextDraftsByThreadKey[key] = localDraft;
    }
  }
  if (nextDraftsByThreadKey !== null) {
    composerDraftMergeBaseline = {
      ...composerDraftMergeBaseline,
      draftsByThreadKey: nextDraftsByThreadKey,
    };
  }
}

function hydratePersistedComposerImageAttachment(
  attachment: PersistedComposerImageAttachment,
): File | null {
  const commaIndex = attachment.dataUrl.indexOf(",");
  const header = commaIndex === -1 ? attachment.dataUrl : attachment.dataUrl.slice(0, commaIndex);
  const payload = commaIndex === -1 ? "" : attachment.dataUrl.slice(commaIndex + 1);
  if (payload.length === 0) {
    return null;
  }
  try {
    const isBase64 = header.includes(";base64");
    if (!isBase64) {
      const decodedText = decodeURIComponent(payload);
      const inferredMimeType =
        header.startsWith("data:") && header.includes(";")
          ? header.slice("data:".length, header.indexOf(";"))
          : attachment.mimeType;
      const textBytes = new TextEncoder().encode(decodedText);
      const textFile = new File([textBytes], attachment.name, {
        type: inferredMimeType || attachment.mimeType,
      });
      rememberComposerImageBytes(textFile, textBytes);
      return textFile;
    }
    const binary = atob(payload);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index);
    }
    const file = new File([bytes], attachment.name, { type: attachment.mimeType });
    rememberComposerImageBytes(file, bytes);
    return file;
  } catch {
    return null;
  }
}

export function hydrateImagesFromPersisted(
  attachments: ReadonlyArray<PersistedComposerImageAttachment>,
): ComposerImageAttachment[] {
  return attachments.flatMap((attachment) => {
    const file = hydratePersistedComposerImageAttachment(attachment);
    if (!file) return [];

    return [
      {
        type: "image" as const,
        id: attachment.id,
        name: attachment.name,
        mimeType: attachment.mimeType,
        sizeBytes: attachment.sizeBytes,
        previewUrl: attachment.dataUrl,
        file,
        ...(attachment.source ? { source: attachment.source } : {}),
      } satisfies ComposerImageAttachment,
    ];
  });
}

function toHydratedThreadDraft(
  persistedDraft: PersistedComposerThreadDraftState,
): ComposerThreadDraftState {
  const modelSelectionByProvider: Partial<Record<ProviderInstanceId, ModelSelection>> =
    persistedDraft.modelSelectionByProvider ?? {};
  const activeProvider = normalizeProviderInstanceId(persistedDraft.activeProvider) ?? null;
  const files: ComposerFileAttachment[] =
    persistedDraft.files?.map((file) => ({
      type: "file" as const,
      id: file.id,
      name: file.name,
      mimeType: file.mimeType,
      sizeBytes: file.sizeBytes,
      file: null,
      ...(file.source ? { source: file.source } : {}),
      ...(file.attachmentId !== undefined && file.environmentId !== undefined
        ? { uploadedAttachmentId: file.attachmentId, uploadEnvironmentId: file.environmentId }
        : {}),
    })) ?? [];

  return {
    prompt: ensureInlineContextReferences(persistedDraft.prompt, [
      ...(persistedDraft.reviewComments ?? []).map(reviewCommentContextReference),
      ...(persistedDraft.previewAnnotations ?? []).map(previewAnnotationContextReference),
      ...(persistedDraft.threadContexts ?? []).map(threadContextReference),
      ...(persistedDraft.environmentContexts ?? []).map(environmentContextReference),
      ...files.map(fileContextReference),
    ]),
    images: hydrateImagesFromPersisted(persistedDraft.attachments),
    files,
    nonPersistedImageIds: [],
    persistedAttachments: [...persistedDraft.attachments],
    terminalContexts:
      persistedDraft.terminalContexts?.map((context) => ({
        ...context,
        text: context.text ?? "",
      })) ?? [],
    previewAnnotations:
      persistedDraft.previewAnnotations?.map((annotation) => ({ ...annotation })) ?? [],
    reviewComments: persistedDraft.reviewComments?.map((comment) => ({ ...comment })) ?? [],
    threadContexts: persistedDraft.threadContexts?.map((record) => ({ ...record })) ?? [],
    environmentContexts: persistedDraft.environmentContexts?.map((record) => ({ ...record })) ?? [],
    replyTo: persistedDraft.replyTo ?? null,
    modelSelectionByProvider,
    activeProvider,
    ...(persistedDraft.modelSelectionExplicit ? { modelSelectionExplicit: true } : {}),
    runtimeMode: persistedDraft.runtimeMode ?? null,
    interactionMode: persistedDraft.interactionMode ?? null,
  };
}

function toHydratedDraftThreadState(
  persistedDraftThread: PersistedDraftThreadState,
): DraftThreadState {
  return {
    threadId: persistedDraftThread.threadId,
    environmentId: persistedDraftThread.environmentId as EnvironmentId,
    projectId: persistedDraftThread.projectId,
    logicalProjectKey:
      persistedDraftThread.logicalProjectKey ??
      projectDraftKey(
        scopeProjectRef(
          persistedDraftThread.environmentId as EnvironmentId,
          persistedDraftThread.projectId,
        ),
      ),
    createdAt: persistedDraftThread.createdAt,
    runtimeMode: persistedDraftThread.runtimeMode,
    interactionMode: persistedDraftThread.interactionMode,
    branch: persistedDraftThread.branch,
    worktreePath: persistedDraftThread.worktreePath,
    envMode: persistedDraftThread.envMode,
    startFromOrigin: persistedDraftThread.startFromOrigin,
    ...(persistedDraftThread.workspaceExplicit ? { workspaceExplicit: true } : {}),
    ...(persistedDraftThread.environmentSelection
      ? { environmentSelection: persistedDraftThread.environmentSelection }
      : {}),
    ...(persistedDraftThread.loadBalancedEnvironmentId !== undefined
      ? {
          loadBalancedEnvironmentId:
            persistedDraftThread.loadBalancedEnvironmentId as EnvironmentId | null,
        }
      : {}),
    ...(persistedDraftThread.checkoutPullRequest
      ? { checkoutPullRequest: persistedDraftThread.checkoutPullRequest }
      : {}),
    ...(persistedDraftThread.worktreeRepositories
      ? { worktreeRepositories: persistedDraftThread.worktreeRepositories }
      : {}),
    promotedTo: persistedDraftThread.promotedTo
      ? scopeThreadRef(
          persistedDraftThread.promotedTo.environmentId as EnvironmentId,
          persistedDraftThread.promotedTo.threadId as ThreadId,
        )
      : null,
  };
}

const composerDraftStore = create<ComposerDraftStoreState>()(
  persist(
    (setBase, get) => {
      const set = setBase;

      return {
        draftsByThreadKey: {},
        draftThreadsByThreadKey: {},
        logicalProjectDraftThreadKeyByLogicalProjectKey: {},
        backgroundSubmissionThreadKeys: {},
        promotedDraftRedirects: {},
        rewindingThreadKeys: new Set<string>(),
        stickyModelSelectionByProvider: {},
        stickyOptionsByModelByProvider: {},
        stickyActiveProvider: null,
        getComposerDraft: (target) => getComposerDraftState(get(), target),
        getDraftSessionByLogicalProjectKey: (logicalProjectKey) => {
          const normalizedLogicalProjectKey = logicalProjectDraftKey(logicalProjectKey);
          if (normalizedLogicalProjectKey.length === 0) {
            return null;
          }
          const draftId =
            get().logicalProjectDraftThreadKeyByLogicalProjectKey[normalizedLogicalProjectKey];
          if (!draftId) {
            return null;
          }
          const draftThread = get().draftThreadsByThreadKey[draftId];
          if (!draftThread || isDraftThreadPromoting(draftThread)) {
            return null;
          }
          return toProjectDraftSession(DraftId.make(draftId), draftThread);
        },
        getDraftThreadByProjectRef: (projectRef) => {
          return get().getDraftSessionByProjectRef(projectRef);
        },
        getDraftSessionByProjectRef: (projectRef) => {
          const state = get();
          for (const draftId of Object.values(
            state.logicalProjectDraftThreadKeyByLogicalProjectKey,
          )) {
            const draftThread = state.draftThreadsByThreadKey[draftId];
            if (!draftThread || isDraftThreadPromoting(draftThread)) {
              continue;
            }
            if (
              draftThread.projectId === projectRef.projectId &&
              draftThread.environmentId === projectRef.environmentId
            ) {
              return toProjectDraftSession(DraftId.make(draftId), draftThread);
            }
          }
          for (const [draftId, draftThread] of Object.entries(state.draftThreadsByThreadKey)) {
            if (isDraftThreadPromoting(draftThread)) {
              continue;
            }
            if (
              draftThread.projectId === projectRef.projectId &&
              draftThread.environmentId === projectRef.environmentId
            ) {
              return toProjectDraftSession(DraftId.make(draftId), draftThread);
            }
          }
          return null;
        },
        getDraftSession: (draftId) => get().draftThreadsByThreadKey[draftId] ?? null,
        getDraftSessionByRef: (threadRef) => {
          for (const draftSession of Object.values(get().draftThreadsByThreadKey)) {
            if (
              draftSession.environmentId === threadRef.environmentId &&
              draftSession.threadId === threadRef.threadId
            ) {
              return draftSession;
            }
          }
          return null;
        },
        getDraftIdByRef: (threadRef) => {
          for (const [draftId, draftSession] of Object.entries(get().draftThreadsByThreadKey)) {
            if (
              draftSession.environmentId === threadRef.environmentId &&
              draftSession.threadId === threadRef.threadId
            ) {
              return DraftId.make(draftId);
            }
          }
          return null;
        },
        getPromotedDraftRedirect: (draftId) => get().promotedDraftRedirects[draftId] ?? null,
        getDraftThread: (threadRef) => {
          if (typeof threadRef === "string") {
            return get().getDraftSession(DraftId.make(threadRef));
          }
          return get().getDraftSessionByRef(threadRef);
        },
        getDraftThreadByRef: (threadRef) => {
          return get().getDraftSessionByRef(threadRef);
        },
        listDraftThreadKeys: () =>
          Object.values(get().draftThreadsByThreadKey).map((draftThread) =>
            scopedThreadKey(scopeThreadRef(draftThread.environmentId, draftThread.threadId)),
          ),
        hasDraftThreadsInEnvironment: (environmentId) =>
          Object.values(get().draftThreadsByThreadKey).some(
            (draftThread) => draftThread.environmentId === environmentId,
          ),
        setLogicalProjectDraftThreadId: (logicalProjectKey, projectRef, draftId, options) => {
          const normalizedLogicalProjectKey = logicalProjectDraftKey(logicalProjectKey);
          if (normalizedLogicalProjectKey.length === 0 || draftId.length === 0) {
            return;
          }
          set((state) => {
            const existingThread = state.draftThreadsByThreadKey[draftId];
            const previousThreadKeyForLogicalProject =
              state.logicalProjectDraftThreadKeyByLogicalProjectKey[normalizedLogicalProjectKey];
            const nextDraftThread = createDraftThreadState(
              projectRef,
              options?.threadId ?? existingThread?.threadId ?? ThreadId.make(draftId),
              normalizedLogicalProjectKey,
              existingThread,
              options,
            );
            const hasSameLogicalMapping = previousThreadKeyForLogicalProject === draftId;
            const hasNoStaleMappingsForDraft = Object.entries(
              state.logicalProjectDraftThreadKeyByLogicalProjectKey,
            ).every(
              ([logicalKey, mappedDraftId]) =>
                mappedDraftId !== draftId || logicalKey === normalizedLogicalProjectKey,
            );
            if (
              hasSameLogicalMapping &&
              hasNoStaleMappingsForDraft &&
              draftThreadsEqual(existingThread, nextDraftThread)
            ) {
              return state;
            }
            const nextLogicalProjectDraftThreadKeyByLogicalProjectKey: Record<string, string> =
              Object.fromEntries(
                Object.entries(state.logicalProjectDraftThreadKeyByLogicalProjectKey).filter(
                  ([logicalKey, mappedDraftId]) =>
                    mappedDraftId !== draftId || logicalKey === normalizedLogicalProjectKey,
                ),
              );
            nextLogicalProjectDraftThreadKeyByLogicalProjectKey[normalizedLogicalProjectKey] =
              draftId;
            const nextDraftThreadsByThreadKey: Record<string, DraftThreadState> = {
              ...state.draftThreadsByThreadKey,
              [draftId]: nextDraftThread,
            };
            const existingDraft = state.draftsByThreadKey[draftId];
            let nextDraftsByThreadKey = state.draftsByThreadKey;
            if (
              existingThread &&
              existingThread.environmentId !== projectRef.environmentId &&
              existingDraft !== undefined
            ) {
              const nextDraft = clearStaleFileUploadMetadata(
                existingDraft,
                projectRef.environmentId,
              );
              if (nextDraft !== existingDraft) {
                nextDraftsByThreadKey = {
                  ...state.draftsByThreadKey,
                  [draftId]: nextDraft,
                };
              }
            }
            const previousDraftThread =
              previousThreadKeyForLogicalProject === undefined
                ? undefined
                : nextDraftThreadsByThreadKey[previousThreadKeyForLogicalProject];
            // Keep populated drafts unmapped: sidebar rows still expose them when a new draft is opened.
            if (
              previousThreadKeyForLogicalProject &&
              previousThreadKeyForLogicalProject !== draftId &&
              !isComposerThreadKeyInUse(
                nextLogicalProjectDraftThreadKeyByLogicalProjectKey,
                previousThreadKeyForLogicalProject,
              ) &&
              !isDraftThreadPromoting(previousDraftThread) &&
              !composerDraftHasUserContent(
                state.draftsByThreadKey[previousThreadKeyForLogicalProject],
              ) &&
              !draftThreadHasOpenPreview(previousDraftThread)
            ) {
              delete nextDraftThreadsByThreadKey[previousThreadKeyForLogicalProject];
              if (state.draftsByThreadKey[previousThreadKeyForLogicalProject] !== undefined) {
                nextDraftsByThreadKey = { ...nextDraftsByThreadKey };
                delete nextDraftsByThreadKey[previousThreadKeyForLogicalProject];
              }
            }
            return {
              draftsByThreadKey: nextDraftsByThreadKey,
              draftThreadsByThreadKey: nextDraftThreadsByThreadKey,
              logicalProjectDraftThreadKeyByLogicalProjectKey:
                nextLogicalProjectDraftThreadKeyByLogicalProjectKey,
            };
          });
        },
        setProjectDraftThreadId: (projectRef, draftId, options) => {
          get().setLogicalProjectDraftThreadId(
            projectDraftKey(projectRef),
            projectRef,
            draftId,
            options,
          );
        },
        setDraftThreadContext: (threadRef, options) => {
          const threadKey = resolveComposerDraftKey(get(), threadRef) ?? "";
          if (threadKey.length === 0) {
            return;
          }
          set((state) => {
            const existing = state.draftThreadsByThreadKey[threadKey];
            if (!existing) {
              return state;
            }
            const nextProjectRef = options.projectRef ?? {
              environmentId: existing.environmentId,
              projectId: existing.projectId,
            };
            if (
              nextProjectRef.projectId.length === 0 ||
              nextProjectRef.environmentId.length === 0
            ) {
              return state;
            }
            const projectChanged =
              nextProjectRef.environmentId !== existing.environmentId ||
              nextProjectRef.projectId !== existing.projectId;
            const nextWorktreePath =
              options.worktreePath === undefined
                ? projectChanged
                  ? null
                  : existing.worktreePath
                : (options.worktreePath ?? null);
            const nextBranch =
              options.branch === undefined
                ? projectChanged
                  ? null
                  : existing.branch
                : (options.branch ?? null);
            const nextStartFromOrigin =
              options.startFromOrigin === undefined
                ? existing.startFromOrigin
                : options.startFromOrigin;
            const environmentSelection =
              options.environmentSelection ??
              (options.branch != null || options.worktreePath != null
                ? "manual"
                : existing.environmentSelection);
            const checkoutPullRequest = resolveCheckoutPullRequest(
              existing,
              options.checkoutPullRequest,
              projectChanged,
            );
            const worktreeRepositories =
              options.worktreeRepositories === undefined
                ? projectChanged
                  ? undefined
                  : existing.worktreeRepositories
                : (options.worktreeRepositories ?? undefined);
            const nextDraftThread: DraftThreadState = {
              threadId: existing.threadId,
              environmentId: nextProjectRef.environmentId,
              projectId: nextProjectRef.projectId,
              logicalProjectKey: existing.logicalProjectKey,
              ...(environmentSelection ? { environmentSelection } : {}),
              loadBalancedEnvironmentId:
                options.loadBalancedEnvironmentId === undefined
                  ? projectChanged
                    ? null
                    : (existing.loadBalancedEnvironmentId ?? null)
                  : options.loadBalancedEnvironmentId,
              createdAt:
                options.createdAt === undefined
                  ? existing.createdAt
                  : options.createdAt || existing.createdAt,
              runtimeMode: options.runtimeMode ?? existing.runtimeMode,
              interactionMode: options.interactionMode ?? existing.interactionMode,
              branch: nextBranch,
              worktreePath: nextWorktreePath,
              envMode:
                options.envMode ?? (nextWorktreePath ? "worktree" : (existing.envMode ?? "local")),
              startFromOrigin: nextStartFromOrigin,
              ...((options.workspaceExplicit ?? existing.workspaceExplicit)
                ? { workspaceExplicit: true as const }
                : {}),
              ...(checkoutPullRequest ? { checkoutPullRequest } : {}),
              ...(worktreeRepositories ? { worktreeRepositories } : {}),
              promotedTo: existing.promotedTo ?? null,
            };
            const isUnchanged =
              nextDraftThread.environmentId === existing.environmentId &&
              nextDraftThread.projectId === existing.projectId &&
              nextDraftThread.logicalProjectKey === existing.logicalProjectKey &&
              nextDraftThread.environmentSelection === existing.environmentSelection &&
              nextDraftThread.loadBalancedEnvironmentId === existing.loadBalancedEnvironmentId &&
              nextDraftThread.createdAt === existing.createdAt &&
              nextDraftThread.runtimeMode === existing.runtimeMode &&
              nextDraftThread.interactionMode === existing.interactionMode &&
              nextDraftThread.branch === existing.branch &&
              nextDraftThread.worktreePath === existing.worktreePath &&
              nextDraftThread.envMode === existing.envMode &&
              nextDraftThread.startFromOrigin === existing.startFromOrigin &&
              nextDraftThread.workspaceExplicit === existing.workspaceExplicit &&
              checkoutPullRequestsEqual(
                nextDraftThread.checkoutPullRequest,
                existing.checkoutPullRequest,
              ) &&
              worktreeRepositoriesEqual(
                nextDraftThread.worktreeRepositories,
                existing.worktreeRepositories,
              ) &&
              scopedThreadRefsEqual(nextDraftThread.promotedTo, existing.promotedTo);
            if (isUnchanged) {
              return state;
            }
            const existingDraft = state.draftsByThreadKey[threadKey];
            const nextDraft =
              existing.environmentId !== nextProjectRef.environmentId && existingDraft !== undefined
                ? clearStaleFileUploadMetadata(existingDraft, nextProjectRef.environmentId)
                : undefined;
            return {
              draftThreadsByThreadKey: {
                ...state.draftThreadsByThreadKey,
                [threadKey]: nextDraftThread,
              },
              ...(nextDraft !== undefined && nextDraft !== existingDraft
                ? {
                    draftsByThreadKey: {
                      ...state.draftsByThreadKey,
                      [threadKey]: nextDraft,
                    },
                  }
                : {}),
            };
          });
        },
        clearProjectDraftThreadId: (projectRef) => {
          set((state) => {
            const matchingThreadKeys = Object.entries(state.draftThreadsByThreadKey)
              .filter(
                ([, draftThread]) =>
                  draftThread.projectId === projectRef.projectId &&
                  draftThread.environmentId === projectRef.environmentId,
              )
              .map(([threadKey]) => threadKey);
            if (matchingThreadKeys.length === 0) {
              return state;
            }
            let nextState = {
              draftsByThreadKey: state.draftsByThreadKey,
              draftThreadsByThreadKey: state.draftThreadsByThreadKey,
              logicalProjectDraftThreadKeyByLogicalProjectKey:
                state.logicalProjectDraftThreadKeyByLogicalProjectKey,
            };
            for (const threadKey of matchingThreadKeys) {
              nextState = removeDraftThreadReferences(nextState, threadKey);
            }
            return nextState;
          });
        },
        clearProjectDraftThreadById: (projectRef, threadRef) => {
          const threadKey = resolveComposerDraftKey(get(), threadRef) ?? "";
          if (threadKey.length === 0) {
            return;
          }
          set((state) => {
            const draftThread = state.draftThreadsByThreadKey[threadKey];
            if (
              !draftThread ||
              draftThread.projectId !== projectRef.projectId ||
              draftThread.environmentId !== projectRef.environmentId
            ) {
              return state;
            }
            return removeDraftThreadReferences(state, threadKey);
          });
        },
        markDraftThreadPromoting: (threadRef, promotedTo) => {
          const threadKey = resolveComposerDraftKey(get(), threadRef);
          if (!threadKey) {
            return;
          }
          set((state) => {
            const existing = state.draftThreadsByThreadKey[threadKey];
            if (!existing) {
              return state;
            }
            const nextPromotedTo =
              promotedTo ?? scopeThreadRef(existing.environmentId, existing.threadId);
            if (scopedThreadRefsEqual(existing.promotedTo, nextPromotedTo)) {
              return state;
            }
            return {
              draftThreadsByThreadKey: {
                ...state.draftThreadsByThreadKey,
                [threadKey]: {
                  ...existing,
                  promotedTo: nextPromotedTo,
                },
              },
            };
          });
        },
        finalizePromotedDraftThread: (threadRef) => {
          const threadKey = resolveComposerDraftKey(get(), threadRef) ?? "";
          if (threadKey.length === 0) {
            return;
          }
          set((state) => {
            const existing = state.draftThreadsByThreadKey[threadKey];
            if (!existing?.promotedTo) {
              return state;
            }
            return {
              ...removeDraftThreadReferences(state, threadKey, existing.promotedTo),
              promotedDraftRedirects: {
                ...state.promotedDraftRedirects,
                [threadKey]: existing.promotedTo,
              },
            };
          });
        },
        clearDraftThread: (threadRef) => {
          const threadKey = resolveComposerDraftKey(get(), threadRef) ?? "";
          if (threadKey.length === 0) {
            return;
          }
          set((state) => {
            const hasDraftThread = state.draftThreadsByThreadKey[threadKey] !== undefined;
            const hasLogicalProjectMapping = Object.values(
              state.logicalProjectDraftThreadKeyByLogicalProjectKey,
            ).includes(threadKey);
            const hasComposerDraft = state.draftsByThreadKey[threadKey] !== undefined;
            const hasRetainedBackup = hasRetainedBackupDraftForThread(
              state.draftsByThreadKey,
              threadKey,
              questionBackupPrefixForTarget(state, threadRef, threadKey),
            );
            if (
              !hasDraftThread &&
              !hasLogicalProjectMapping &&
              !hasComposerDraft &&
              !hasRetainedBackup
            ) {
              return state;
            }
            return removeDraftThreadReferences(state, threadKey);
          });
        },
        setStickyModelSelection: (modelSelection) => {
          const normalized = normalizeModelSelection(modelSelection);
          set((state) => {
            if (!normalized) {
              return state;
            }
            const current = state.stickyModelSelectionByProvider[normalized.instanceId];
            // Model-only updates omit options; preserve sticky traits across model switches and new chats.
            const nextSelection =
              normalized.options !== undefined
                ? normalized
                : createModelSelection(normalized.instanceId, normalized.model, current?.options);
            const nextMap: Partial<Record<ProviderInstanceId, ModelSelection>> = {
              ...state.stickyModelSelectionByProvider,
              [normalized.instanceId]: nextSelection,
            };
            if (Equal.equals(state.stickyModelSelectionByProvider, nextMap)) {
              return state.stickyActiveProvider === normalized.instanceId
                ? state
                : { stickyActiveProvider: normalized.instanceId };
            }
            return {
              stickyModelSelectionByProvider: nextMap,
              stickyActiveProvider: normalized.instanceId,
            };
          });
        },
        applyStickyState: (threadRef) => {
          const threadKey = resolveComposerDraftKey(get(), threadRef) ?? "";
          if (threadKey.length === 0) {
            return;
          }
          set((state) => {
            const stickyMap = state.stickyModelSelectionByProvider;
            const stickyActiveProvider = state.stickyActiveProvider;
            const existing = state.draftsByThreadKey[threadKey];
            const base = existing ?? createEmptyThreadDraft();
            const nextMap = compactModelSelectionByProvider(stickyMap);
            if (
              Equal.equals(base.modelSelectionByProvider, nextMap) &&
              base.activeProvider === stickyActiveProvider &&
              base.modelSelectionExplicit === undefined
            ) {
              return state;
            }
            const { modelSelectionExplicit: _modelSelectionExplicit, ...retained } = base;
            const nextDraft: ComposerThreadDraftState = {
              ...retained,
              modelSelectionByProvider: nextMap,
              activeProvider: stickyActiveProvider,
            };
            const nextDraftsByThreadKey = { ...state.draftsByThreadKey };
            if (shouldRemoveDraft(nextDraft)) {
              delete nextDraftsByThreadKey[threadKey];
            } else {
              nextDraftsByThreadKey[threadKey] = nextDraft;
            }
            return { draftsByThreadKey: nextDraftsByThreadKey };
          });
        },
        setPrompt: (threadRef, prompt) => {
          const threadKey = resolveComposerDraftKey(get(), threadRef) ?? "";
          if (threadKey.length === 0) {
            return;
          }
          pendingDisplacedPromptDeltas.delete(threadKey);
          deferredPreferStoredOnConflictByKey.delete(threadKey);
          set((state) => {
            const existing = state.draftsByThreadKey[threadKey] ?? createEmptyThreadDraft();
            const nextDraft: ComposerThreadDraftState = {
              ...existing,
              prompt,
            };
            const nextDraftsByThreadKey = { ...state.draftsByThreadKey };
            if (shouldRemoveDraft(nextDraft)) {
              delete nextDraftsByThreadKey[threadKey];
            } else {
              nextDraftsByThreadKey[threadKey] = nextDraft;
            }
            return { draftsByThreadKey: nextDraftsByThreadKey };
          });
        },
        carryDisplacedAnswers: (threadRef, answers, options) => {
          const initialState = get();
          const threadKey = resolveComposerDraftKey(initialState, threadRef) ?? "";
          if (threadKey.length === 0) {
            return { changed: false, prompt: "", addedThreadContextIds: [] };
          }
          const trimmedAnswers = answers
            .map((answer) => answer.trim())
            .filter((answer) => answer.length > 0);
          const existing = initialState.draftsByThreadKey[threadKey] ?? createEmptyThreadDraft();
          if (trimmedAnswers.length === 0) {
            return { changed: false, prompt: existing.prompt, addedThreadContextIds: [] };
          }
          const incomingContexts = (options?.threadContexts ?? []).filter(isThreadContextRecord);
          const priorDelta = pendingDisplacedPromptDeltas.get(threadKey);
          const hasMatchingPriorDelta =
            priorDelta !== undefined && priorDelta.expectedPrompt === existing.prompt;
          const localPromptBeforeDelta = hasMatchingPriorDelta
            ? priorDelta.localPromptBeforeDelta
            : existing.prompt;
          const combinedAnswers = hasMatchingPriorDelta
            ? [...priorDelta.answers, ...trimmedAnswers]
            : trimmedAnswers;
          const combinedDeltaContexts = hasMatchingPriorDelta
            ? [
                ...priorDelta.threadContexts,
                ...incomingContexts.filter(
                  (record) =>
                    !priorDelta.threadContexts.some((prev) => prev.contextId === record.contextId),
                ),
              ]
            : incomingContexts;

          let basePrompt = existing.prompt;
          let storedDraftForMerge: PersistedComposerThreadDraftState | undefined;
          let baseDraftForMerge: PersistedComposerThreadDraftState | undefined;
          if (composerDraftStorageIsDurable) {
            const stored = readStoredComposerDraftState();
            if (
              stored.status === "ok" ||
              (stored.status === "missing" && composerDraftMergeBaseline !== null)
            ) {
              const baseDraft =
                composerDraftMergeBaseline?.draftsByThreadKey[threadKey] ??
                EMPTY_PERSISTED_THREAD_DRAFT;
              const storedDraft =
                stored.status === "ok"
                  ? (stored.state.draftsByThreadKey[threadKey] ?? EMPTY_PERSISTED_THREAD_DRAFT)
                  : EMPTY_PERSISTED_THREAD_DRAFT;
              storedDraftForMerge = storedDraft;
              baseDraftForMerge = baseDraft;
              if (storedDraft.prompt !== baseDraft.prompt) {
                const mergedBasePrompt = mergeConcurrentPromptText(
                  storedDraft.prompt,
                  localPromptBeforeDelta,
                  baseDraft.prompt,
                );
                basePrompt = hasMatchingPriorDelta
                  ? priorDelta.answers.reduce(
                      (prompt, answer) => carryDisplacedCustomAnswerIntoPrompt(prompt, answer),
                      mergedBasePrompt,
                    )
                  : mergedBasePrompt;
              }
            }
          }

          let nextPrompt = basePrompt;
          for (const answer of trimmedAnswers) {
            nextPrompt = carryDisplacedCustomAnswerIntoPrompt(nextPrompt, answer);
          }
          const baseContextIds = new Set(
            [...existing.threadContexts, ...(storedDraftForMerge?.threadContexts ?? [])].map(
              (record) => record.contextId,
            ),
          );
          const addedContexts: ThreadContextRecord[] = [];
          for (const record of incomingContexts) {
            if (baseContextIds.has(record.contextId)) continue;
            baseContextIds.add(record.contextId);
            addedContexts.push({ ...record });
          }
          const mergedInlineContexts = mergeLiveInlineContextsWithStored({
            prompt: nextPrompt,
            local: existing,
            stored: storedDraftForMerge,
            baseline: baseDraftForMerge,
            addedThreadContexts: incomingContexts,
          });
          const nextReplyTo =
            storedDraftForMerge !== undefined &&
            !Equal.equals(storedDraftForMerge.replyTo, baseDraftForMerge?.replyTo) &&
            Equal.equals(existing.replyTo, baseDraftForMerge?.replyTo ?? null)
              ? (storedDraftForMerge.replyTo ?? null)
              : existing.replyTo;
          let nextFiles = existing.files;
          let nextImages = existing.images;
          let nextPersistedAttachments = existing.persistedAttachments;
          let nextNonPersistedImageIds = existing.nonPersistedImageIds;
          if (storedDraftForMerge !== undefined) {
            const localPersisted =
              partializeComposerDraftStoreState(initialState).draftsByThreadKey[threadKey] ??
              EMPTY_PERSISTED_THREAD_DRAFT;
            const cappedAttachments = capMergedPersistedAttachments(
              storedDraftForMerge.attachments,
              storedDraftForMerge.files ?? [],
              mergePersistedAttachments(
                storedDraftForMerge.attachments,
                localPersisted.attachments,
                baseDraftForMerge?.attachments ?? [],
              ),
              mergePersistedFiles(
                storedDraftForMerge.files ?? [],
                localPersisted.files ?? [],
                baseDraftForMerge?.files ?? [],
              ),
            );
            nextFiles = reconcileLiveFilesWithPersisted(existing.files, cappedAttachments.files);
            const reconciledImages = reconcileLiveImagesWithPersisted(
              existing.images,
              existing.persistedAttachments,
              existing.nonPersistedImageIds,
              cappedAttachments.attachments,
              { revokeReplacedBlobUrls: false },
            );
            nextImages = reconciledImages.images;
            nextPersistedAttachments = reconciledImages.persistedAttachments;
            nextNonPersistedImageIds = reconciledImages.nonPersistedImageIds;
          }

          if (
            nextPrompt === existing.prompt &&
            Equal.equals(nextFiles, existing.files) &&
            Equal.equals(nextImages, existing.images) &&
            Equal.equals(nextPersistedAttachments, existing.persistedAttachments) &&
            Equal.equals(nextNonPersistedImageIds, existing.nonPersistedImageIds) &&
            Equal.equals(mergedInlineContexts.terminalContexts, existing.terminalContexts) &&
            Equal.equals(mergedInlineContexts.previewAnnotations, existing.previewAnnotations) &&
            Equal.equals(mergedInlineContexts.reviewComments, existing.reviewComments) &&
            Equal.equals(mergedInlineContexts.threadContexts, existing.threadContexts) &&
            Equal.equals(mergedInlineContexts.environmentContexts, existing.environmentContexts) &&
            Equal.equals(nextReplyTo, existing.replyTo)
          ) {
            return { changed: false, prompt: existing.prompt, addedThreadContextIds: [] };
          }

          const nextImagePreviewUrls = new Set(nextImages.map((image) => image.previewUrl));
          for (const previousImage of existing.images) {
            if (!nextImagePreviewUrls.has(previousImage.previewUrl)) {
              revokeObjectPreviewUrl(previousImage.previewUrl);
            }
          }

          set((state) => {
            const current = state.draftsByThreadKey[threadKey] ?? createEmptyThreadDraft();
            const nextDraft: ComposerThreadDraftState = {
              ...current,
              prompt: nextPrompt,
              files: nextFiles,
              images: nextImages,
              persistedAttachments: nextPersistedAttachments,
              nonPersistedImageIds: nextNonPersistedImageIds,
              ...mergedInlineContexts,
              replyTo: nextReplyTo,
            };
            const nextDraftsByThreadKey = { ...state.draftsByThreadKey };
            if (shouldRemoveDraft(nextDraft)) {
              delete nextDraftsByThreadKey[threadKey];
            } else {
              nextDraftsByThreadKey[threadKey] = nextDraft;
            }
            return { draftsByThreadKey: nextDraftsByThreadKey };
          });

          pendingDisplacedPromptDeltas.set(threadKey, {
            expectedPrompt: nextPrompt,
            localPromptBeforeDelta,
            answers: combinedAnswers,
            threadContexts: combinedDeltaContexts,
          });
          deferredPreferStoredOnConflictByKey.delete(threadKey);

          return {
            changed: true,
            prompt: nextPrompt,
            addedThreadContextIds: addedContexts.map((record) => record.contextId),
          };
        },
        updatePromptWithoutConflict: (threadRef, prompt, options) => {
          const initialState = get();
          const threadKey = resolveComposerDraftKey(initialState, threadRef) ?? "";
          if (threadKey.length === 0) {
            return "ok";
          }
          const existing = initialState.draftsByThreadKey[threadKey] ?? createEmptyThreadDraft();
          const removeIds = options?.removeThreadContextIds;
          const nextThreadContexts =
            removeIds && removeIds.size > 0
              ? existing.threadContexts.filter((record) => !removeIds.has(record.contextId))
              : existing.threadContexts;
          const changesPrompt = prompt !== existing.prompt;
          const changesContexts = nextThreadContexts.length !== existing.threadContexts.length;
          if (!changesPrompt && !changesContexts) {
            return "ok";
          }
          const proposedDraft: ComposerThreadDraftState = {
            ...existing,
            prompt,
            threadContexts: nextThreadContexts,
          };
          const proposedDraftsByThreadKey = { ...initialState.draftsByThreadKey };
          if (shouldRemoveDraft(proposedDraft)) {
            delete proposedDraftsByThreadKey[threadKey];
          } else {
            proposedDraftsByThreadKey[threadKey] = proposedDraft;
          }
          const proposedState: ComposerDraftStoreState = {
            ...initialState,
            draftsByThreadKey: proposedDraftsByThreadKey,
          };
          const check: TransferPromptOverrideCheck = {
            threadKey,
            checkPrompt: true,
            checkThreadContexts: changesContexts,
          };
          if (composerDraftStorageIsDurable) {
            const proposedLocal = partializeComposerDraftStoreState(proposedState);
            if (
              composerDraftMergeBaseline !== null &&
              Equal.equals(proposedLocal, composerDraftMergeBaseline)
            ) {
              const stored = readStoredComposerDraftState();
              if (stored.status === "error") {
                protectDeferredDraftConflict(threadKey, initialState);
                return "storage";
              }
              const storedState = stored.status === "ok" ? stored.state : null;
              if (hasTransferPromptConflict(storedState, composerDraftMergeBaseline, [check])) {
                suppressConflictingPendingDraftFields(initialState, storedState, [check]);
                return "conflict";
              }
            } else {
              const persistResult = tryPersistComposerDraftStateDirectly(proposedState, {
                skipFlush: true,
                promptOverrideChecks: [check],
                consumedDisplacedPromptDeltaKeys: new Set([threadKey]),
              });
              if (!persistResult.ok) {
                if (persistResult.reason === "conflict") {
                  suppressConflictingPendingDraftFields(
                    initialState,
                    persistResult.storedState ?? null,
                    [check],
                  );
                  return "conflict";
                }
                protectDeferredDraftConflict(threadKey, initialState);
                return "storage";
              }
            }
          }
          pendingDisplacedPromptDeltas.delete(threadKey);
          deferredPreferStoredOnConflictByKey.delete(threadKey);
          set((state) => {
            const current = state.draftsByThreadKey[threadKey] ?? createEmptyThreadDraft();
            const filteredContexts =
              removeIds && removeIds.size > 0
                ? current.threadContexts.filter((record) => !removeIds.has(record.contextId))
                : current.threadContexts;
            const nextDraft: ComposerThreadDraftState = {
              ...current,
              prompt,
              threadContexts: filteredContexts,
            };
            const nextDraftsByThreadKey = { ...state.draftsByThreadKey };
            if (shouldRemoveDraft(nextDraft)) {
              delete nextDraftsByThreadKey[threadKey];
            } else {
              nextDraftsByThreadKey[threadKey] = nextDraft;
            }
            return { draftsByThreadKey: nextDraftsByThreadKey };
          });
          cancelRedundantDebouncedDraftWrite(get());
          return "ok";
        },
        setTerminalContexts: (threadRef, contexts) => {
          const threadKey = resolveComposerDraftKey(get(), threadRef);
          const threadId = resolveComposerThreadId(get(), threadRef);
          if (!threadKey || !threadId) {
            return;
          }
          const normalizedContexts = normalizeTerminalContextsForThread(threadId, contexts);
          set((state) => {
            const existing = state.draftsByThreadKey[threadKey] ?? createEmptyThreadDraft();
            const nextDraft: ComposerThreadDraftState = {
              ...existing,
              prompt: ensureInlineContextReferences(
                existing.terminalContexts
                  .filter((context) => !normalizedContexts.some((next) => next.id === context.id))
                  .reduce(
                    (prompt, context) =>
                      removeInlineContextReference(
                        prompt,
                        terminalContextReference(context).contextId,
                      ).prompt,
                    existing.prompt,
                  ),
                normalizedContexts.map(terminalContextReference),
              ),
              terminalContexts: normalizedContexts,
            };
            const nextDraftsByThreadKey = { ...state.draftsByThreadKey };
            if (shouldRemoveDraft(nextDraft)) {
              delete nextDraftsByThreadKey[threadKey];
            } else {
              nextDraftsByThreadKey[threadKey] = nextDraft;
            }
            return { draftsByThreadKey: nextDraftsByThreadKey };
          });
        },
        setModelSelection: (threadRef, modelSelection, opts) => {
          const threadKey = resolveComposerDraftKey(get(), threadRef) ?? "";
          if (threadKey.length === 0) {
            return;
          }
          const normalized = normalizeModelSelection(modelSelection);
          set((state) => {
            const existing = state.draftsByThreadKey[threadKey];
            if (!existing && normalized === null) {
              return state;
            }
            const base = existing ?? createEmptyThreadDraft();
            const nextMap = { ...base.modelSelectionByProvider };
            if (normalized) {
              const current = nextMap[normalized.instanceId];
              if (normalized.options !== undefined || opts?.replaceOptions) {
                nextMap[normalized.instanceId] = normalized as ModelSelection;
              } else {
                nextMap[normalized.instanceId] = createModelSelection(
                  normalized.instanceId,
                  normalized.model,
                  current?.options,
                );
              }
            }
            const nextActiveProvider = normalized?.instanceId ?? base.activeProvider;
            if (
              opts?.explicit !== true &&
              Equal.equals(base.modelSelectionByProvider, nextMap) &&
              base.activeProvider === nextActiveProvider &&
              !base.modelSelectionExplicit
            ) {
              return state;
            }
            const { modelSelectionExplicit: _previousExplicit, ...restBase } = base;
            const nextDraft: ComposerThreadDraftState = {
              ...restBase,
              modelSelectionByProvider: nextMap,
              activeProvider: nextActiveProvider,
              ...(opts?.explicit === true ? { modelSelectionExplicit: true as const } : {}),
            };
            const nextDraftsByThreadKey = { ...state.draftsByThreadKey };
            if (shouldRemoveDraft(nextDraft)) {
              delete nextDraftsByThreadKey[threadKey];
            } else {
              nextDraftsByThreadKey[threadKey] = nextDraft;
            }
            return { draftsByThreadKey: nextDraftsByThreadKey };
          });
        },
        releaseModelSelection: (threadRef, modelSelection) => {
          const threadKey = scopedThreadKey(threadRef);
          set((state) => {
            const draft = state.draftsByThreadKey[threadKey];
            // A newer pick, even of the same model, is still waiting for its own reply.
            if (
              !draft?.activeProvider ||
              draft.modelSelectionByProvider[draft.activeProvider] !== modelSelection
            ) {
              return state;
            }
            const { modelSelectionExplicit: _explicit, ...retained } = draft;
            const next = { ...retained, activeProvider: null, modelSelectionByProvider: {} };
            const draftsByThreadKey = { ...state.draftsByThreadKey };
            if (shouldRemoveDraft(next)) delete draftsByThreadKey[threadKey];
            else draftsByThreadKey[threadKey] = next;
            return { draftsByThreadKey };
          });
        },
        setProviderModelOptions: (threadRef, provider, nextProviderOptions, options) => {
          const threadKey = resolveComposerDraftKey(get(), threadRef) ?? "";
          if (threadKey.length === 0) {
            return;
          }
          const normalizedProvider = normalizeProviderDriverKind(provider);
          if (normalizedProvider === null) {
            return;
          }
          const instanceKey = options?.instanceId ?? defaultInstanceIdForDriver(normalizedProvider);
          const fallbackModel =
            normalizeCustomModelSlug(options?.model) ??
            DEFAULT_MODEL_BY_PROVIDER[normalizedProvider] ??
            DEFAULT_MODEL;
          const providerOpts =
            nextProviderOptions && nextProviderOptions.length > 0 ? nextProviderOptions : undefined;

          set((state) => {
            const existing = state.draftsByThreadKey[threadKey];
            const base = existing ?? createEmptyThreadDraft();

            const nextMap = { ...base.modelSelectionByProvider };
            // Traits apply to the model the composer shows, which on a started
            // thread is the thread's model rather than a stored seed.
            nextMap[instanceKey] = createModelSelection(
              instanceKey,
              normalizeCustomModelSlug(options?.model) ??
                nextMap[instanceKey]?.model ??
                fallbackModel,
              providerOpts,
            );

            let nextStickyMap = state.stickyModelSelectionByProvider;
            let nextOptionsByModel = state.stickyOptionsByModelByProvider;
            let nextStickyActiveProvider = state.stickyActiveProvider;
            if (options?.persistSticky === true) {
              nextStickyMap = { ...state.stickyModelSelectionByProvider };
              const stickyBase =
                nextStickyMap[instanceKey] ??
                base.modelSelectionByProvider[instanceKey] ??
                createModelSelection(instanceKey, fallbackModel);
              const rememberedModel = normalizeCustomModelSlug(options?.model) ?? stickyBase.model;
              // Traits for another shown model belong in per-model memory only;
              // the sticky selection keeps its own model's traits.
              const appliesToSticky = rememberedModel === stickyBase.model;
              if (providerOpts) {
                if (appliesToSticky) {
                  nextStickyMap[instanceKey] = createModelSelection(
                    instanceKey,
                    stickyBase.model,
                    providerOpts,
                  );
                }
                nextOptionsByModel = {
                  ...state.stickyOptionsByModelByProvider,
                  [instanceKey]: {
                    ...state.stickyOptionsByModelByProvider[instanceKey],
                    [rememberedModel]: providerOpts,
                  },
                };
              } else {
                if (appliesToSticky && (stickyBase.options?.length ?? 0) > 0) {
                  const { options: _, ...rest } = stickyBase;
                  nextStickyMap[instanceKey] = rest as ModelSelection;
                }
                const rememberedByModel = {
                  ...state.stickyOptionsByModelByProvider[instanceKey],
                };
                delete rememberedByModel[rememberedModel];
                nextOptionsByModel = {
                  ...state.stickyOptionsByModelByProvider,
                  [instanceKey]: rememberedByModel,
                };
              }
              nextStickyActiveProvider = options.instanceId
                ? instanceKey
                : (base.activeProvider ?? instanceKey);
            }

            const { modelSelectionExplicit: _previousExplicit, ...restBase } = base;
            const nextDraft: ComposerThreadDraftState = {
              ...restBase,
              ...(options?.instanceId ? { activeProvider: instanceKey } : {}),
              modelSelectionByProvider: nextMap,
              modelSelectionExplicit: true,
            };
            const nextDraftsByThreadKey = { ...state.draftsByThreadKey };
            if (shouldRemoveDraft(nextDraft)) {
              delete nextDraftsByThreadKey[threadKey];
            } else {
              nextDraftsByThreadKey[threadKey] = nextDraft;
            }

            return {
              draftsByThreadKey: nextDraftsByThreadKey,
              ...(options?.persistSticky === true
                ? {
                    stickyModelSelectionByProvider: nextStickyMap,
                    stickyOptionsByModelByProvider: nextOptionsByModel,
                    stickyActiveProvider: nextStickyActiveProvider,
                  }
                : {}),
            };
          });
        },
        setRuntimeMode: (threadRef, runtimeMode) => {
          const threadKey = resolveComposerDraftKey(get(), threadRef) ?? "";
          if (threadKey.length === 0) {
            return;
          }
          const nextRuntimeMode = isRuntimeMode(runtimeMode) ? runtimeMode : null;
          set((state) => {
            const existing = state.draftsByThreadKey[threadKey];
            if (!existing && nextRuntimeMode === null) {
              return state;
            }
            const base = existing ?? createEmptyThreadDraft();
            if (base.runtimeMode === nextRuntimeMode) {
              return state;
            }
            const nextDraft: ComposerThreadDraftState = {
              ...base,
              runtimeMode: nextRuntimeMode,
            };
            const nextDraftsByThreadKey = { ...state.draftsByThreadKey };
            if (shouldRemoveDraft(nextDraft)) {
              delete nextDraftsByThreadKey[threadKey];
            } else {
              nextDraftsByThreadKey[threadKey] = nextDraft;
            }
            return { draftsByThreadKey: nextDraftsByThreadKey };
          });
        },
        setInteractionMode: (threadRef, interactionMode) => {
          const threadKey = resolveComposerDraftKey(get(), threadRef) ?? "";
          if (threadKey.length === 0) {
            return;
          }
          const nextInteractionMode =
            interactionMode === "plan" || interactionMode === "default" ? interactionMode : null;
          set((state) => {
            const existing = state.draftsByThreadKey[threadKey];
            if (!existing && nextInteractionMode === null) {
              return state;
            }
            const base = existing ?? createEmptyThreadDraft();
            if (base.interactionMode === nextInteractionMode) {
              return state;
            }
            const nextDraft: ComposerThreadDraftState = {
              ...base,
              interactionMode: nextInteractionMode,
            };
            const nextDraftsByThreadKey = { ...state.draftsByThreadKey };
            if (shouldRemoveDraft(nextDraft)) {
              delete nextDraftsByThreadKey[threadKey];
            } else {
              nextDraftsByThreadKey[threadKey] = nextDraft;
            }
            return { draftsByThreadKey: nextDraftsByThreadKey };
          });
        },
        addImage: (threadRef, image) => {
          const threadKey = resolveComposerDraftKey(get(), threadRef);
          const threadId = resolveComposerThreadId(get(), threadRef);
          if (!threadKey || !threadId) {
            return false;
          }
          const acceptedIds = get().addImages(
            typeof threadRef === "string" ? DraftId.make(threadKey) : threadRef,
            [image],
          );
          return acceptedIds.includes(image.id);
        },
        addImages: (threadRef, images, options) => {
          const threadKey = resolveComposerDraftKey(get(), threadRef) ?? "";
          if (threadKey.length === 0 || images.length === 0) {
            return [];
          }
          let acceptedIds: string[] = [];
          let rejectedPreviewUrls: string[] = [];
          let capacityRejections: ComposerImageAttachment[] = [];
          let storageErrorRejections: ComposerImageAttachment[] = [];
          set((state) => {
            const existing = state.draftsByThreadKey[threadKey] ?? createEmptyThreadDraft();
            const existingLocalCount = existing.images.length + existing.files.length;
            const { effectiveMaxAttachments, storageReadFailed } = resolveMergedAttachmentCapacity(
              state,
              threadKey,
              existingLocalCount,
              options,
            );
            const plan = planDraftImageAdditions(existing, images, {
              ...options,
              maxAttachments: effectiveMaxAttachments,
            });
            if (storageReadFailed) {
              storageErrorRejections = plan.capacityRejections;
            } else {
              capacityRejections = plan.capacityRejections;
            }
            rejectedPreviewUrls = plan.rejected
              .map((image) => image.previewUrl)
              .filter((previewUrl) => !plan.acceptedPreviewUrls.has(previewUrl));
            if (plan.accepted.length === 0) {
              return state;
            }
            acceptedIds = plan.accepted.map((image) => image.id);
            return {
              draftsByThreadKey: {
                ...state.draftsByThreadKey,
                [threadKey]: plan.nextDraft,
              },
            };
          });
          for (const previewUrl of new Set(rejectedPreviewUrls)) {
            revokeObjectPreviewUrl(previewUrl);
          }
          capacityRejections.forEach((image) => options?.onCapacityExceeded?.(image));
          storageErrorRejections.forEach((image) =>
            (options?.onStorageError ?? options?.onCapacityExceeded)?.(image),
          );
          return acceptedIds;
        },
        removeImage: (threadRef, imageId) => {
          const threadKey = resolveComposerDraftKey(get(), threadRef) ?? "";
          if (threadKey.length === 0) {
            return;
          }
          const existing = get().draftsByThreadKey[threadKey];
          if (!existing) {
            return;
          }
          const removedImage = existing.images.find((image) => image.id === imageId);
          if (removedImage) {
            revokeObjectPreviewUrl(removedImage.previewUrl);
          }
          set((state) => {
            const current = state.draftsByThreadKey[threadKey];
            if (!current) {
              return state;
            }
            const nextDraft: ComposerThreadDraftState = {
              ...current,
              prompt: removeInlineContextReference(
                current.prompt,
                toKindScopedComposerContextId("image", imageId),
              ).prompt,
              images: current.images.filter((image) => image.id !== imageId),
              nonPersistedImageIds: current.nonPersistedImageIds.filter((id) => id !== imageId),
              persistedAttachments: current.persistedAttachments.filter(
                (attachment) => attachment.id !== imageId,
              ),
            };
            const nextDraftsByThreadKey = { ...state.draftsByThreadKey };
            if (shouldRemoveDraft(nextDraft)) {
              delete nextDraftsByThreadKey[threadKey];
            } else {
              nextDraftsByThreadKey[threadKey] = nextDraft;
            }
            pruneRetainedBackupDrafts(
              nextDraftsByThreadKey,
              threadKey,
              questionBackupPrefixForTarget(state, threadRef, threadKey),
              new Set([imageId]),
            );
            return { draftsByThreadKey: nextDraftsByThreadKey };
          });
        },
        replaceImageFile: (threadRef, imageId, file, options) => {
          const state = get();
          const threadKey = resolveComposerDraftKey(state, threadRef) ?? "";
          const existing = state.draftsByThreadKey[threadKey];
          const previous = existing?.images.find((image) => image.id === imageId);
          if (!existing || !previous) return false;
          if (options?.expectedFile !== undefined && previous.file !== options.expectedFile) {
            return false;
          }
          const questionPrefix = questionBackupPrefixForTarget(state, threadRef, threadKey);
          const persisted = options?.persisted;
          if (persisted !== undefined) {
            const nextPersistedAttachments = [
              ...existing.persistedAttachments.filter((attachment) => attachment.id !== imageId),
              persisted,
            ];
            const proposedDraft: ComposerThreadDraftState = {
              ...existing,
              persistedAttachments: nextPersistedAttachments,
              nonPersistedImageIds: existing.nonPersistedImageIds.filter((id) => id !== imageId),
            };
            const proposedDraftsByThreadKey = {
              ...state.draftsByThreadKey,
              [threadKey]: proposedDraft,
            };
            pruneRetainedBackupDrafts(
              proposedDraftsByThreadKey,
              threadKey,
              questionPrefix,
              new Set([imageId]),
            );
            const proposedState: ComposerDraftStoreState = {
              ...state,
              draftsByThreadKey: proposedDraftsByThreadKey,
            };
            const scopeKeys = [
              ...new Set([
                threadKey,
                ...(options?.capacityScopeTargets ?? [])
                  .map((target) => resolveComposerDraftKey(state, target))
                  .filter((key): key is string => key !== null && key.length > 0),
              ]),
            ];
            const persistResult = tryPersistComposerDraftStateDirectly(proposedState, {
              skipFlush: true,
              capacityLimit: {
                scopeKeys,
                reservedCount: Math.max(0, options?.reservedAttachments ?? 0),
                maxAttachments: PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
              },
            });
            if (!persistResult.ok) {
              protectDeferredDraftConflict(threadKey, state);
              return false;
            }
            const readback = readPersistedAttachmentsFromStorage(threadKey);
            if (
              !readback.ok ||
              !readback.attachments.some((attachment) =>
                samePersistedComposerAttachment(attachment, persisted),
              )
            ) {
              clearPendingComposerDraftWrite();
              const initialLocal = partializeComposerDraftStoreState(state);
              const rollbackBaseline = rollbackBaselineForTransfer(
                persistResult.local,
                initialLocal,
                threadKey,
              );
              composerDraftMergeBaseline = rollbackBaseline;
              if (!Equal.equals(initialLocal, rollbackBaseline)) {
                tryPersistComposerDraftStateDirectly(state, {
                  skipFlush: true,
                  baselineOverride: rollbackBaseline,
                  preferStoredOnConflict: true,
                });
              }
              protectDeferredDraftConflict(threadKey, state);
              return false;
            }
            const replacement: ComposerImageAttachment = {
              ...previous,
              name: file.name,
              mimeType: file.type,
              sizeBytes: file.size,
              previewUrl: URL.createObjectURL(file),
              file,
            };
            set((currentState) => {
              const current = currentState.draftsByThreadKey[threadKey];
              if (!current) return currentState;
              const nextDraftsByThreadKey: Record<string, ComposerThreadDraftState> = {
                ...currentState.draftsByThreadKey,
                [threadKey]: {
                  ...current,
                  images: current.images.map((image) =>
                    image.id === imageId ? replacement : image,
                  ),
                  persistedAttachments: [
                    ...current.persistedAttachments.filter(
                      (attachment) => attachment.id !== imageId,
                    ),
                    persisted,
                  ],
                  nonPersistedImageIds: current.nonPersistedImageIds.filter((id) => id !== imageId),
                },
              };
              pruneRetainedBackupDrafts(
                nextDraftsByThreadKey,
                threadKey,
                questionBackupPrefixForTarget(currentState, threadRef, threadKey),
                new Set([imageId]),
              );
              return { draftsByThreadKey: nextDraftsByThreadKey };
            });
            cancelRedundantDebouncedDraftWrite(get());
            revokeObjectPreviewUrl(previous.previewUrl);
            return true;
          }
          const replacement: ComposerImageAttachment = {
            ...previous,
            name: file.name,
            mimeType: file.type,
            sizeBytes: file.size,
            previewUrl: URL.createObjectURL(file),
            file,
          };
          set((currentState) => {
            const current = currentState.draftsByThreadKey[threadKey];
            if (!current) return currentState;
            const nextDraftsByThreadKey: Record<string, ComposerThreadDraftState> = {
              ...currentState.draftsByThreadKey,
              [threadKey]: {
                ...current,
                images: current.images.map((image) => (image.id === imageId ? replacement : image)),
                // Persistence reuses a stored data URL by id, so drop the stale bytes.
                persistedAttachments: current.persistedAttachments.filter(
                  (attachment) => attachment.id !== imageId,
                ),
              },
            };
            pruneRetainedBackupDrafts(
              nextDraftsByThreadKey,
              threadKey,
              questionBackupPrefixForTarget(currentState, threadRef, threadKey),
              new Set([imageId]),
            );
            return { draftsByThreadKey: nextDraftsByThreadKey };
          });
          revokeObjectPreviewUrl(previous.previewUrl);
          return true;
        },
        addFiles: (threadRef, files, options) => {
          const initialState = get();
          const threadKey = resolveComposerDraftKey(initialState, threadRef) ?? "";
          if (threadKey.length === 0 || files.length === 0) {
            return { addedIds: [], committedIds: [] };
          }
          const existing = initialState.draftsByThreadKey[threadKey] ?? createEmptyThreadDraft();
          const existingLocalCount = existing.images.length + existing.files.length;
          const reservedCount = Math.max(0, options?.reservedAttachments ?? 0);
          const { effectiveMaxAttachments, storageReadFailed, scopeKeys } =
            resolveMergedAttachmentCapacity(initialState, threadKey, existingLocalCount, options);
          const plan = planDraftFileAdditions(existing, files, {
            ...options,
            maxAttachments: effectiveMaxAttachments,
          });
          const plannedFiles = [...plan.replacements.values(), ...plan.accepted];
          if (storageReadFailed) {
            const rejectedAll = [...plannedFiles, ...plan.capacityRejections];
            rejectedAll.forEach((file) =>
              (options?.onStorageError ?? options?.onCapacityExceeded)?.(file),
            );
            return { addedIds: [], committedIds: [] };
          }
          const capacityRejections = plan.capacityRejections;
          if (plan.nextDraft === existing) {
            capacityRejections.forEach((file) => options?.onCapacityExceeded?.(file));
            return { addedIds: [], committedIds: [] };
          }
          let directPersistResult: DirectComposerDraftPersistResult | null = null;
          if (composerDraftStorageIsDurable && plannedFiles.length > 0) {
            const proposedDraftsByThreadKey = {
              ...initialState.draftsByThreadKey,
              [threadKey]: plan.nextDraft,
            };
            const priorDisplacedDelta = pendingDisplacedPromptDeltas.get(threadKey);
            const matchingPriorDisplacedDelta =
              options?.appendReference &&
              priorDisplacedDelta !== undefined &&
              priorDisplacedDelta.expectedPrompt === existing.prompt
                ? priorDisplacedDelta
                : undefined;
            const removedMarkerContextIds = [...plan.replacements.keys()].map((id) =>
              toKindScopedComposerContextId("file", id),
            );
            const filePromptDeltas: TransferFilePromptDelta[] = options?.appendReference
              ? [
                  {
                    threadKey,
                    localPromptBeforeDelta:
                      matchingPriorDisplacedDelta?.localPromptBeforeDelta ?? existing.prompt,
                    addedFileReferences: plannedFiles.map(fileContextReference),
                    ...(removedMarkerContextIds.length > 0
                      ? { removedFileContextIds: removedMarkerContextIds }
                      : {}),
                    ...(matchingPriorDisplacedDelta !== undefined
                      ? { displacedPromptDelta: matchingPriorDisplacedDelta }
                      : {}),
                  },
                ]
              : [];
            directPersistResult = tryPersistComposerDraftStateDirectly(
              {
                ...initialState,
                draftsByThreadKey: proposedDraftsByThreadKey,
              },
              {
                skipFlush: true,
                capacityLimit: {
                  scopeKeys,
                  reservedCount,
                  maxAttachments: PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
                },
                ...(filePromptDeltas.length > 0 ? { filePromptDeltas } : {}),
                ...(matchingPriorDisplacedDelta !== undefined
                  ? { consumedDisplacedPromptDeltaKeys: new Set([threadKey]) }
                  : {}),
              },
            );
            if (!directPersistResult.ok) {
              protectDeferredDraftConflict(threadKey, initialState);
              const failClosedOnRead = options?.failClosedOnStorageError !== false;
              const failClosedOnWrite = options?.failClosedOnStorageError === true;
              if (
                directPersistResult.reason === "limit" ||
                (directPersistResult.reason === "read" && failClosedOnRead) ||
                (directPersistResult.reason === "storage" && failClosedOnWrite)
              ) {
                const rejectedAll = [...plannedFiles, ...plan.capacityRejections];
                if (directPersistResult.reason === "limit") {
                  rejectedAll.forEach((file) => options?.onCapacityExceeded?.(file));
                } else {
                  rejectedAll.forEach((file) =>
                    (options?.onStorageError ?? options?.onCapacityExceeded)?.(file),
                  );
                }
                return { addedIds: [], committedIds: [] };
              }
            }
          }
          const reconciledLiveDraft = directPersistResult?.ok
            ? reconcileLiveDraftWithPersisted(
                plan.nextDraft,
                directPersistResult.state.draftsByThreadKey[threadKey],
              )
            : plan.nextDraft;
          set((state) => ({
            draftsByThreadKey: {
              ...state.draftsByThreadKey,
              [threadKey]: reconciledLiveDraft,
            },
          }));
          if (directPersistResult?.ok) {
            syncComposerDraftMergeBaselineForKeys(get(), [threadKey]);
            cancelRedundantDebouncedDraftWrite(get());
          }
          capacityRejections.forEach((file) => options?.onCapacityExceeded?.(file));
          return { addedIds: plan.addedIds, committedIds: plan.committedIds };
        },
        removeFile: (threadRef, fileId) => {
          const threadKey = resolveComposerDraftKey(get(), threadRef) ?? "";
          if (threadKey.length === 0) {
            return;
          }
          set((state) => {
            const current = state.draftsByThreadKey[threadKey];
            if (!current?.files.some((file) => file.id === fileId)) {
              return state;
            }
            const nextDraft = {
              ...current,
              prompt: removeInlineContextReference(
                current.prompt,
                toKindScopedComposerContextId("file", fileId),
              ).prompt,
              files: current.files.filter((file) => file.id !== fileId),
            } satisfies ComposerThreadDraftState;
            const nextDraftsByThreadKey = { ...state.draftsByThreadKey };
            if (shouldRemoveDraft(nextDraft)) {
              delete nextDraftsByThreadKey[threadKey];
            } else {
              nextDraftsByThreadKey[threadKey] = nextDraft;
            }
            return { draftsByThreadKey: nextDraftsByThreadKey };
          });
        },
        removeMovedAttachments: (threadRef, ids) => {
          const threadKey = resolveComposerDraftKey(get(), threadRef) ?? "";
          set((state) => {
            const current = state.draftsByThreadKey[threadKey];
            if (!current) {
              return state;
            }
            const nextDraft: ComposerThreadDraftState = {
              ...current,
              images: current.images.filter((image) => !ids.has(image.id)),
              files: current.files.filter((file) => !ids.has(file.id)),
              nonPersistedImageIds: current.nonPersistedImageIds.filter((id) => !ids.has(id)),
              persistedAttachments: current.persistedAttachments.filter(
                (attachment) => !ids.has(attachment.id),
              ),
            };
            const nextDraftsByThreadKey = { ...state.draftsByThreadKey };
            if (shouldRemoveDraft(nextDraft)) {
              delete nextDraftsByThreadKey[threadKey];
            } else {
              nextDraftsByThreadKey[threadKey] = nextDraft;
            }
            pruneRetainedBackupDrafts(
              nextDraftsByThreadKey,
              threadKey,
              questionBackupPrefixForTarget(state, threadRef, threadKey),
              ids,
            );
            return { draftsByThreadKey: nextDraftsByThreadKey };
          });
        },
        transferAttachments: (input) => {
          const initialState = get();
          const toKey = resolveComposerDraftKey(initialState, input.to) ?? "";
          if (toKey.length === 0) {
            return { ok: true, movedIds: [], unmovedAttachments: [] };
          }
          const sourceKeys: string[] = [];
          for (const sourceTarget of input.from) {
            const sourceKey = resolveComposerDraftKey(initialState, sourceTarget);
            const sourceDraft = sourceKey ? initialState.draftsByThreadKey[sourceKey] : undefined;
            if (
              sourceKey &&
              sourceKey !== toKey &&
              sourceDraft &&
              (sourceDraft.images.length > 0 || sourceDraft.files.length > 0) &&
              !sourceKeys.includes(sourceKey)
            ) {
              sourceKeys.push(sourceKey);
            }
          }
          const promptOverrides = new Map<
            string,
            { readonly prompt: string; readonly removeThreadContextIds?: ReadonlySet<string> }
          >();
          for (const entry of input.promptByTarget ?? []) {
            const key = resolveComposerDraftKey(initialState, entry.target);
            if (key) {
              promptOverrides.set(key, {
                prompt: entry.prompt,
                ...(entry.removeThreadContextIds !== undefined
                  ? { removeThreadContextIds: entry.removeThreadContextIds }
                  : {}),
              });
            }
          }
          const applyPromptOverride = (
            draftKey: string,
            draft: ComposerThreadDraftState,
          ): ComposerThreadDraftState => {
            const override = promptOverrides.get(draftKey);
            if (override === undefined) return draft;
            const removeIds = override.removeThreadContextIds;
            const nextThreadContexts =
              removeIds && removeIds.size > 0
                ? draft.threadContexts.filter((record) => !removeIds.has(record.contextId))
                : draft.threadContexts;
            if (
              override.prompt === draft.prompt &&
              nextThreadContexts.length === draft.threadContexts.length
            ) {
              return draft;
            }
            return { ...draft, prompt: override.prompt, threadContexts: nextThreadContexts };
          };
          const wanted = ({ id }: { readonly id: string }) =>
            input.ids === undefined || input.ids.has(id);
          const images: ComposerImageAttachment[] = [];
          const files: ComposerFileAttachment[] = [];
          const sourcePersistedByImage = new Map<
            ComposerImageAttachment,
            { readonly sourceKey: string; readonly record: PersistedComposerImageAttachment }
          >();
          for (const sourceKey of sourceKeys) {
            const sourceDraft = initialState.draftsByThreadKey[sourceKey];
            if (!sourceDraft) continue;
            const persistedById = new Map(
              sourceDraft.persistedAttachments.map((attachment) => [attachment.id, attachment]),
            );
            for (const image of sourceDraft.images) {
              if (!wanted(image)) continue;
              images.push(image);
              const saved = persistedById.get(image.id);
              if (saved !== undefined) {
                sourcePersistedByImage.set(image, { sourceKey, record: saved });
              }
            }
            for (const file of sourceDraft.files) {
              if (wanted(file)) files.push(file);
            }
          }
          const attachments = [...images, ...files];
          if (attachments.length === 0) {
            return { ok: true, movedIds: [], unmovedAttachments: [] };
          }
          const existingDest = initialState.draftsByThreadKey[toKey] ?? createEmptyThreadDraft();
          const capacityScopeKeys = [
            ...new Set([
              toKey,
              ...(input.capacityScopeTargets ?? [])
                .map((target) => resolveComposerDraftKey(initialState, target))
                .filter((key): key is string => key !== null && key.length > 0),
            ]),
          ];
          const reservedAttachments = Math.max(0, input.reservedAttachments ?? 0);
          const maxTotalAttachments = Math.max(
            0,
            input.maxDestinationAttachments ?? PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
          );
          const existingDestLocalCount = existingDest.images.length + existingDest.files.length;
          const otherScopeLiveCount = capacityScopeKeys.reduce((total, key) => {
            if (key === toKey) return total;
            const draft = initialState.draftsByThreadKey[key];
            return total + (draft?.images.length ?? 0) + (draft?.files.length ?? 0);
          }, 0);
          const retainAllSourcesAsOverflow = (failureReason: "limit" | "storage") => {
            if (input.clearSources) {
              set((state) => {
                const nextDraftsByThreadKey = { ...state.draftsByThreadKey };
                let changed = false;
                for (const sourceKey of sourceKeys) {
                  const sourceCurrent = nextDraftsByThreadKey[sourceKey];
                  if (!sourceCurrent) continue;
                  const retainedImages = sourceCurrent.images.filter(wanted);
                  const retainedFiles = sourceCurrent.files.filter(wanted);
                  const retainedIds = new Set([
                    ...retainedImages.map((image) => image.id),
                    ...retainedFiles.map((file) => file.id),
                  ]);
                  const sourceLiveImageIds = new Set(sourceCurrent.images.map((image) => image.id));
                  const nextSource: ComposerThreadDraftState = {
                    ...sourceCurrent,
                    ...composerDraftContent(createEmptyThreadDraft()),
                    images: retainedImages,
                    files: retainedFiles,
                    nonPersistedImageIds: sourceCurrent.nonPersistedImageIds.filter((id) =>
                      retainedIds.has(id),
                    ),
                    persistedAttachments: sourceCurrent.persistedAttachments.filter(
                      (attachment) =>
                        retainedIds.has(attachment.id) || !sourceLiveImageIds.has(attachment.id),
                    ),
                  };
                  if (!Equal.equals(nextSource, sourceCurrent)) {
                    changed = true;
                    if (shouldRemoveDraft(nextSource)) {
                      delete nextDraftsByThreadKey[sourceKey];
                    } else {
                      nextDraftsByThreadKey[sourceKey] = nextSource;
                    }
                  }
                }
                return changed ? { draftsByThreadKey: nextDraftsByThreadKey } : state;
              });
            }
            return { ok: false, failureReason, movedIds: [], unmovedAttachments: [] };
          };
          let preTransferScopeCount = existingDestLocalCount + otherScopeLiveCount;
          if (composerDraftStorageIsDurable) {
            const stored = readStoredComposerDraftState();
            if (stored.status === "error") {
              if (!input.commitOnStorageFailure) {
                return {
                  ok: false,
                  failureReason: "storage",
                  movedIds: [],
                  unmovedAttachments: [],
                };
              }
              return retainAllSourcesAsOverflow("storage");
            } else if (stored.status === "ok") {
              const initialLocal = partializeComposerDraftStoreState(initialState);
              const preTransferMerged = mergeComposerDraftStates(
                stored.state,
                initialLocal,
                composerDraftMergeBaseline ?? EMPTY_PERSISTED_DRAFT_STORE_STATE,
              );
              preTransferScopeCount = countMergedAttachmentsInScope(
                preTransferMerged,
                initialState.draftsByThreadKey,
                capacityScopeKeys,
              );
            }
          }
          const availableNewSlots = Math.max(
            0,
            maxTotalAttachments - preTransferScopeCount - reservedAttachments,
          );
          const maxLocalDestAttachments = existingDestLocalCount + availableNewSlots;
          const existingDestPersistedById = new Map(
            existingDest.persistedAttachments.map((attachment) => [attachment.id, attachment]),
          );
          const existingDestNonPersistedIds = new Set(existingDest.nonPersistedImageIds);
          const plannedDestPersistedById = new Map(existingDestPersistedById);
          const imagePlan = planDraftImageAdditions(existingDest, images, {
            maxAttachments: maxLocalDestAttachments,
            allocateDistinctIdOnCollision: true,
            isCandidateSaved: (candidate) =>
              plannedDestPersistedById.has(candidate.id) &&
              !existingDestNonPersistedIds.has(candidate.id),
            persistedMatchCheck: (incoming, existingImage) => {
              const sourceRecord = sourcePersistedByImage.get(incoming)?.record;
              const destRecord = plannedDestPersistedById.get(existingImage.id);
              if (sourceRecord !== undefined && destRecord !== undefined) {
                return samePersistedImageContent(sourceRecord, destRecord);
              }
              return true;
            },
            onAccepted: (incoming, acceptedImage) => {
              const sourceEntry = sourcePersistedByImage.get(incoming);
              if (sourceEntry !== undefined) {
                plannedDestPersistedById.set(
                  acceptedImage.id,
                  acceptedImage.id === sourceEntry.record.id
                    ? sourceEntry.record
                    : { ...sourceEntry.record, id: acceptedImage.id },
                );
              }
            },
          });
          const appendFileReferences = !isQuestionAttachmentDraftKey(toKey);
          const filePlan = planDraftFileAdditions(imagePlan.nextDraft, files, {
            maxAttachments: maxLocalDestAttachments,
            appendReference: appendFileReferences,
            allocateDistinctIdOnCollision: true,
            replaceReattachMarkers: false,
          });
          const capacityRejectedSet = new Set<ComposerImageAttachment | ComposerFileAttachment>([
            ...imagePlan.capacityRejections,
            ...filePlan.capacityRejections,
          ]);
          if (capacityRejectedSet.size > 0 && !input.commitOnStorageFailure) {
            return { ok: false, failureReason: "limit", movedIds: [], unmovedAttachments: [] };
          }
          const movedSourcesSet = new Set<ComposerImageAttachment | ComposerFileAttachment>(
            attachments.filter((attachment) => !capacityRejectedSet.has(attachment)),
          );
          const nextDestBase = filePlan.nextDraft;
          const proposedDestPersistedById = new Map(existingDestPersistedById);
          const requiredSavedTransfers: RequiredTransferAttachment[] = [];
          for (const destImage of imagePlan.accepted) {
            const sourceImage = imagePlan.sourceByAccepted.get(destImage) ?? destImage;
            const sourceEntry = sourcePersistedByImage.get(sourceImage);
            if (sourceEntry !== undefined) {
              const record =
                destImage.id === sourceEntry.record.id
                  ? sourceEntry.record
                  : { ...sourceEntry.record, id: destImage.id };
              proposedDestPersistedById.set(record.id, record);
              requiredSavedTransfers.push({
                sourceKey: sourceEntry.sourceKey,
                sourceRecord: sourceEntry.record,
                record,
              });
            }
          }
          // Every saved incoming photo deduplicated onto a survivor must match its content and be verified in durable storage.
          for (const duplicate of imagePlan.duplicates) {
            const sourceEntry = sourcePersistedByImage.get(duplicate);
            const surviving = imagePlan.duplicateMatches.get(duplicate);
            if (sourceEntry === undefined || surviving === undefined) continue;
            const existingRecord = proposedDestPersistedById.get(surviving.id);
            const transferred: PersistedComposerImageAttachment =
              existingRecord !== undefined &&
              samePersistedImageContent(existingRecord, sourceEntry.record)
                ? existingRecord
                : {
                    id: surviving.id,
                    name: surviving.name,
                    mimeType: surviving.mimeType,
                    sizeBytes: surviving.sizeBytes,
                    ...(surviving.source !== undefined ? { source: surviving.source } : {}),
                    dataUrl: sourceEntry.record.dataUrl,
                  };
            proposedDestPersistedById.set(surviving.id, transferred);
            requiredSavedTransfers.push({
              sourceKey: sourceEntry.sourceKey,
              sourceRecord: sourceEntry.record,
              record: transferred,
            });
          }
          const addedDestAttachments = [
            ...new Map(
              requiredSavedTransfers
                .filter(({ record }) => !existingDestPersistedById.has(record.id))
                .map(({ record }) => [record.id, record]),
            ).values(),
          ];
          const movedFileContextIdsBySourceKey = new Map<string, string[]>();
          if (!input.clearSources) {
            for (const sourceKey of sourceKeys) {
              const sourceDraft = initialState.draftsByThreadKey[sourceKey];
              if (!sourceDraft) continue;
              const movedFileContextIds = sourceDraft.files
                .filter((file) => movedSourcesSet.has(file))
                .map((file) => fileContextReference(file).contextId);
              if (movedFileContextIds.length > 0) {
                movedFileContextIdsBySourceKey.set(sourceKey, movedFileContextIds);
              }
            }
          }
          const stripMovedFileReferences = (
            sourceKey: string,
            draft: ComposerThreadDraftState,
          ): ComposerThreadDraftState => {
            const contextIds = movedFileContextIdsBySourceKey.get(sourceKey);
            if (contextIds === undefined || contextIds.length === 0 || draft.prompt.length === 0) {
              return draft;
            }
            let prompt = draft.prompt;
            for (const contextId of contextIds) {
              prompt = removeInlineContextReference(prompt, contextId).prompt;
            }
            return prompt === draft.prompt ? draft : { ...draft, prompt };
          };
          const nextSourceDraftFor = (
            sourceDraft: ComposerThreadDraftState,
            retainedPersisted: ReadonlyArray<PersistedComposerImageAttachment> = [],
          ): ComposerThreadDraftState => {
            const movedIdsInSource = new Set<string>();
            const overflowIdsInSource = new Set<string>();
            for (const image of sourceDraft.images) {
              if (movedSourcesSet.has(image)) movedIdsInSource.add(image.id);
              if (capacityRejectedSet.has(image)) overflowIdsInSource.add(image.id);
            }
            for (const file of sourceDraft.files) {
              if (movedSourcesSet.has(file)) movedIdsInSource.add(file.id);
              if (capacityRejectedSet.has(file)) overflowIdsInSource.add(file.id);
            }
            if (input.clearSources) {
              const sourceLiveImageIds = new Set(sourceDraft.images.map((image) => image.id));
              const overflowImages = sourceDraft.images.filter((image) =>
                overflowIdsInSource.has(image.id),
              );
              const overflowFiles = sourceDraft.files.filter((file) =>
                overflowIdsInSource.has(file.id),
              );
              const overflowNonPersistedImageIds = sourceDraft.nonPersistedImageIds.filter((id) =>
                overflowIdsInSource.has(id),
              );
              const preservedById = new Map<string, PersistedComposerImageAttachment>();
              for (const attachment of sourceDraft.persistedAttachments) {
                if (
                  overflowIdsInSource.has(attachment.id) ||
                  (!movedIdsInSource.has(attachment.id) && !sourceLiveImageIds.has(attachment.id))
                ) {
                  preservedById.set(attachment.id, attachment);
                }
              }
              for (const attachment of retainedPersisted) {
                preservedById.set(attachment.id, attachment);
              }
              return {
                ...sourceDraft,
                ...composerDraftContent(createEmptyThreadDraft()),
                images: overflowImages,
                files: overflowFiles,
                nonPersistedImageIds: overflowNonPersistedImageIds,
                persistedAttachments: [...preservedById.values()],
              };
            }
            return {
              ...sourceDraft,
              images: sourceDraft.images.filter((image) => !movedIdsInSource.has(image.id)),
              files: sourceDraft.files.filter((file) => !movedIdsInSource.has(file.id)),
              nonPersistedImageIds: sourceDraft.nonPersistedImageIds.filter(
                (id) => !movedIdsInSource.has(id),
              ),
              persistedAttachments: [
                ...sourceDraft.persistedAttachments.filter(
                  (attachment) => !movedIdsInSource.has(attachment.id),
                ),
                ...retainedPersisted,
              ],
            };
          };
          const sourceKeySet = new Set(sourceKeys);
          const applyExtraPromptOverrides = (
            draftsByThreadKey: Record<string, ComposerThreadDraftState>,
          ) => {
            for (const overrideKey of promptOverrides.keys()) {
              if (overrideKey === toKey || sourceKeySet.has(overrideKey)) continue;
              const existing = draftsByThreadKey[overrideKey] ?? createEmptyThreadDraft();
              const nextOverride = applyPromptOverride(overrideKey, existing);
              if (nextOverride === existing) continue;
              if (shouldRemoveDraft(nextOverride)) {
                delete draftsByThreadKey[overrideKey];
              } else {
                draftsByThreadKey[overrideKey] = nextOverride;
              }
            }
          };
          const buildProposedDraftsByThreadKey = (): Record<string, ComposerThreadDraftState> => {
            const proposedDest = applyPromptOverride(toKey, {
              ...nextDestBase,
              persistedAttachments: [...proposedDestPersistedById.values()],
              nonPersistedImageIds: nextDestBase.nonPersistedImageIds.filter(
                (id) => !proposedDestPersistedById.has(id),
              ),
            });
            const draftsByThreadKey = { ...initialState.draftsByThreadKey };
            if (shouldRemoveDraft(proposedDest)) {
              delete draftsByThreadKey[toKey];
            } else {
              draftsByThreadKey[toKey] = proposedDest;
            }
            for (const sourceKey of sourceKeys) {
              const sourceDraft = draftsByThreadKey[sourceKey];
              if (!sourceDraft) continue;
              const nextSource = stripMovedFileReferences(
                sourceKey,
                applyPromptOverride(sourceKey, nextSourceDraftFor(sourceDraft)),
              );
              if (shouldRemoveDraft(nextSource)) {
                delete draftsByThreadKey[sourceKey];
              } else {
                draftsByThreadKey[sourceKey] = nextSource;
              }
            }
            applyExtraPromptOverrides(draftsByThreadKey);
            return draftsByThreadKey;
          };
          const promptOverrideChecks: TransferPromptOverrideCheck[] = [];
          for (const [overrideKey, override] of promptOverrides) {
            const initialDraft = initialState.draftsByThreadKey[overrideKey] ?? EMPTY_THREAD_DRAFT;
            const changesPrompt = override.prompt !== initialDraft.prompt;
            const removesThreadContexts = (override.removeThreadContextIds?.size ?? 0) > 0;
            if (changesPrompt || removesThreadContexts) {
              promptOverrideChecks.push({
                threadKey: overrideKey,
                checkPrompt: true,
                checkThreadContexts: removesThreadContexts,
              });
            }
          }
          const addedDestFileReferences = appendFileReferences
            ? filePlan.accepted.map(fileContextReference)
            : [];
          const priorToDisplacedDelta = pendingDisplacedPromptDeltas.get(toKey);
          const matchingPriorToDisplacedDelta =
            priorToDisplacedDelta !== undefined &&
            priorToDisplacedDelta.expectedPrompt === existingDest.prompt
              ? priorToDisplacedDelta
              : undefined;
          const consumedDisplacedPromptDeltaKeys = new Set<string>(promptOverrides.keys());
          const filePromptDeltas: TransferFilePromptDelta[] = [];
          if (addedDestFileReferences.length > 0 && !promptOverrides.has(toKey)) {
            if (matchingPriorToDisplacedDelta !== undefined) {
              consumedDisplacedPromptDeltaKeys.add(toKey);
            }
            filePromptDeltas.push({
              threadKey: toKey,
              localPromptBeforeDelta:
                matchingPriorToDisplacedDelta?.localPromptBeforeDelta ?? existingDest.prompt,
              addedFileReferences: addedDestFileReferences,
              ...(matchingPriorToDisplacedDelta !== undefined
                ? { displacedPromptDelta: matchingPriorToDisplacedDelta }
                : {}),
            });
          }
          for (const [sourceKey, removedFileContextIds] of movedFileContextIdsBySourceKey) {
            if (!promptOverrides.has(sourceKey)) {
              const priorSourceDelta = pendingDisplacedPromptDeltas.get(sourceKey);
              const sourcePrompt = initialState.draftsByThreadKey[sourceKey]?.prompt ?? "";
              const matchingSourceDelta =
                priorSourceDelta !== undefined && priorSourceDelta.expectedPrompt === sourcePrompt
                  ? priorSourceDelta
                  : undefined;
              if (matchingSourceDelta !== undefined) {
                consumedDisplacedPromptDeltaKeys.add(sourceKey);
              }
              filePromptDeltas.push({
                threadKey: sourceKey,
                localPromptBeforeDelta: matchingSourceDelta?.localPromptBeforeDelta ?? sourcePrompt,
                removedFileContextIds,
                ...(matchingSourceDelta !== undefined
                  ? { displacedPromptDelta: matchingSourceDelta }
                  : {}),
              });
            }
          }
          const capacityLimit: TransferCapacityLimit = {
            scopeKeys: capacityScopeKeys,
            reservedCount: reservedAttachments,
            maxAttachments: maxTotalAttachments,
          };
          const toQuestionPrefix = questionBackupPrefixForTarget(initialState, input.to, toKey);
          let storedById: ReadonlyMap<string, PersistedComposerImageAttachment> | null = null;
          let directPersistResult: DirectComposerDraftPersistResult | null = null;
          const verifiedSavedIds = new Set<string>();
          const shouldDirectPersist =
            requiredSavedTransfers.length > 0 ||
            (composerDraftStorageIsDurable &&
              (movedSourcesSet.size > 0 || promptOverrideChecks.length > 0));
          if (shouldDirectPersist) {
            const proposedDraftsByThreadKey = buildProposedDraftsByThreadKey();
            if (requiredSavedTransfers.length > 0) {
              pruneRetainedBackupDrafts(
                proposedDraftsByThreadKey,
                toKey,
                toQuestionPrefix,
                new Set(proposedDestPersistedById.keys()),
              );
            }
            // Persist destination and drop moved sources in one write so dual-key bloat cannot trip quota.
            directPersistResult = tryPersistComposerDraftStateDirectly(
              {
                ...initialState,
                draftsByThreadKey: proposedDraftsByThreadKey,
              },
              {
                skipFlush: true,
                capacityLimit,
                ...(promptOverrideChecks.length > 0 ? { promptOverrideChecks } : {}),
                ...(filePromptDeltas.length > 0 ? { filePromptDeltas } : {}),
                ...(consumedDisplacedPromptDeltaKeys.size > 0
                  ? { consumedDisplacedPromptDeltaKeys }
                  : {}),
                ...(requiredSavedTransfers.length > 0
                  ? {
                      requiredAttachments: {
                        threadKey: toKey,
                        transfers: requiredSavedTransfers,
                      },
                    }
                  : {}),
              },
            );
            if (!directPersistResult.ok && !input.commitOnStorageFailure) {
              if (directPersistResult.reason === "conflict") {
                suppressConflictingPendingDraftFields(
                  initialState,
                  directPersistResult.storedState ?? null,
                  promptOverrideChecks,
                );
              }
              protectDeferredDraftConflict(
                [toKey, ...sourceKeys, ...promptOverrides.keys()],
                initialState,
              );
              return {
                ok: false,
                failureReason:
                  directPersistResult.reason === "read" || directPersistResult.reason === "occupied"
                    ? "storage"
                    : directPersistResult.reason,
                movedIds: [],
                unmovedAttachments: [],
              };
            }
            if (
              !directPersistResult.ok &&
              (directPersistResult.reason === "limit" || directPersistResult.reason === "read") &&
              input.commitOnStorageFailure
            ) {
              protectDeferredDraftConflict(
                [toKey, ...sourceKeys, ...promptOverrides.keys()],
                initialState,
              );
              return retainAllSourcesAsOverflow(
                directPersistResult.reason === "read" ? "storage" : "limit",
              );
            }
            if (requiredSavedTransfers.length > 0) {
              const readback = readPersistedAttachmentsFromStorage(toKey);
              storedById = new Map(
                (readback.ok ? readback.attachments : []).map((attachment) => [
                  attachment.id,
                  attachment,
                ]),
              );
              for (const { record } of requiredSavedTransfers) {
                const stored = storedById.get(record.id);
                if (stored !== undefined && samePersistedComposerAttachment(stored, record)) {
                  verifiedSavedIds.add(record.id);
                }
              }
              const allRequiredSavedVerified = requiredSavedTransfers.every(({ record }) =>
                verifiedSavedIds.has(record.id),
              );
              if (!allRequiredSavedVerified && !input.commitOnStorageFailure) {
                const hasConflictingReadback = requiredSavedTransfers.some(({ record }) => {
                  const stored = storedById?.get(record.id);
                  return stored !== undefined && !samePersistedComposerAttachment(stored, record);
                });
                let failureReason: "storage" | "conflict" = "storage";
                if (directPersistResult.ok) {
                  const writtenLocal = directPersistResult.local;
                  clearPendingComposerDraftWrite();
                  const initialLocal = partializeComposerDraftStoreState(initialState);
                  // Atomically revert unchanged transfer additions while preserving concurrent edits.
                  const rollbackBaseline = rollbackBaselineForTransfer(
                    writtenLocal,
                    initialLocal,
                    toKey,
                    { revertPreservedKey: true },
                  );
                  composerDraftMergeBaseline = rollbackBaseline;
                  const rollbackFilePromptDeltas: TransferFilePromptDelta[] =
                    addedDestFileReferences.length > 0 && !promptOverrides.has(toKey)
                      ? [
                          {
                            threadKey: toKey,
                            removedFileContextIds: addedDestFileReferences.map(
                              (ref) => ref.contextId,
                            ),
                          },
                        ]
                      : [];
                  const rollbackResult = tryPersistComposerDraftStateDirectly(initialState, {
                    skipFlush: true,
                    baselineOverride: rollbackBaseline,
                    preferStoredOnConflict: true,
                    ...(rollbackFilePromptDeltas.length > 0
                      ? { filePromptDeltas: rollbackFilePromptDeltas }
                      : {}),
                  });
                  if (rollbackResult.ok) {
                    failureReason = hasConflictingReadback ? "conflict" : "storage";
                  } else {
                    const currentStored = readStoredComposerDraftState();
                    const storedDestById = new Map(
                      (currentStored.status === "ok"
                        ? (currentStored.state.draftsByThreadKey[toKey]?.attachments ?? [])
                        : []
                      ).map((attachment) => [attachment.id, attachment]),
                    );
                    const rollbackDestRemovalsFor = (
                      targetDraftsByThreadKey: Readonly<Record<string, ComposerThreadDraftState>>,
                    ): PersistedComposerImageAttachment[] =>
                      addedDestAttachments.filter((destRecord) => {
                        const matchingTransfers = requiredSavedTransfers.filter(
                          ({ record }) => record.id === destRecord.id,
                        );
                        return (
                          matchingTransfers.length > 0 &&
                          matchingTransfers.every(({ sourceKey, sourceRecord }) =>
                            (targetDraftsByThreadKey[sourceKey]?.persistedAttachments ?? []).some(
                              (candidate) =>
                                samePersistedComposerAttachment(candidate, sourceRecord),
                            ),
                          )
                        );
                      });
                    const tryFallbackRollback = (
                      shouldExcludeFromSource: (transferred: RequiredTransferAttachment) => boolean,
                    ): boolean => {
                      const fallbackDraftsByThreadKey = { ...initialState.draftsByThreadKey };
                      let hasFallbackReduction = false;
                      for (const sourceKey of sourceKeys) {
                        const sourceDraft = fallbackDraftsByThreadKey[sourceKey];
                        if (!sourceDraft) continue;
                        const retained = sourceDraft.persistedAttachments.filter((attachment) => {
                          const transferred = requiredSavedTransfers.find(
                            (entry) =>
                              entry.sourceKey === sourceKey &&
                              entry.sourceRecord.id === attachment.id,
                          );
                          return transferred === undefined || !shouldExcludeFromSource(transferred);
                        });
                        if (retained.length < sourceDraft.persistedAttachments.length) {
                          hasFallbackReduction = true;
                          fallbackDraftsByThreadKey[sourceKey] = {
                            ...sourceDraft,
                            persistedAttachments: retained,
                          };
                        }
                      }
                      if (!hasFallbackReduction) {
                        return false;
                      }
                      const fallbackState: ComposerDraftStoreState = {
                        ...initialState,
                        draftsByThreadKey: fallbackDraftsByThreadKey,
                      };
                      const fallbackLocal = partializeComposerDraftStoreState(fallbackState);
                      const fallbackResult = tryPersistComposerDraftStateDirectly(fallbackState, {
                        skipFlush: true,
                        baselineOverride: rollbackBaselineForTransfer(
                          writtenLocal,
                          fallbackLocal,
                          toKey,
                          {
                            revertPreservedKey: true,
                            revertedDestAttachments:
                              rollbackDestRemovalsFor(fallbackDraftsByThreadKey),
                          },
                        ),
                        preferStoredOnConflict: true,
                        ...(rollbackFilePromptDeltas.length > 0
                          ? { filePromptDeltas: rollbackFilePromptDeltas }
                          : {}),
                      });
                      return fallbackResult.ok;
                    };
                    // First try restoring non-diverged photos to source while removing only those
                    // same additions from destination; if tight quota still blocks two keys, leave
                    // unchanged destination copies in place rather than deleting them.
                    if (
                      !tryFallbackRollback((transferred) => {
                        const storedDest = storedDestById.get(transferred.record.id);
                        return (
                          storedDest !== undefined &&
                          !samePersistedComposerAttachment(storedDest, transferred.record)
                        );
                      })
                    ) {
                      tryFallbackRollback((transferred) =>
                        storedDestById.has(transferred.record.id),
                      );
                    }
                    const diskAfterRollback = readStoredComposerDraftState();
                    set((state) => {
                      const nextDraftsByThreadKey = { ...state.draftsByThreadKey };
                      let changed = false;
                      for (const sourceKey of sourceKeys) {
                        const current = nextDraftsByThreadKey[sourceKey];
                        if (!current) continue;
                        const storedSourceById = new Map(
                          (diskAfterRollback.status === "ok"
                            ? (diskAfterRollback.state.draftsByThreadKey[sourceKey]?.attachments ??
                              [])
                            : []
                          ).map((attachment) => [attachment.id, attachment]),
                        );
                        const persistedAttachments: PersistedComposerImageAttachment[] = [];
                        const nonPersistedImageIds = new Set(current.nonPersistedImageIds);
                        for (const attachment of current.persistedAttachments) {
                          const stored = storedSourceById.get(attachment.id);
                          if (
                            stored !== undefined &&
                            samePersistedComposerAttachment(stored, attachment)
                          ) {
                            persistedAttachments.push(stored);
                            nonPersistedImageIds.delete(attachment.id);
                          } else if (current.images.some((image) => image.id === attachment.id)) {
                            nonPersistedImageIds.add(attachment.id);
                          }
                        }
                        const nextNonPersisted = [...nonPersistedImageIds];
                        if (
                          !Equal.equals(persistedAttachments, current.persistedAttachments) ||
                          !Equal.equals(nextNonPersisted, current.nonPersistedImageIds)
                        ) {
                          changed = true;
                          nextDraftsByThreadKey[sourceKey] = {
                            ...current,
                            persistedAttachments,
                            nonPersistedImageIds: nextNonPersisted,
                          };
                        }
                      }
                      return changed ? { draftsByThreadKey: nextDraftsByThreadKey } : state;
                    });
                    clearPendingComposerDraftWrite();
                    composerDraftMergeBaseline = partializeComposerDraftStoreState(get());
                  }
                }
                protectDeferredDraftConflict(
                  [toKey, ...sourceKeys, ...promptOverrides.keys()],
                  initialState,
                );
                return { ok: false, failureReason, movedIds: [], unmovedAttachments: [] };
              }
            }
          }
          const failedTransferBySourceKey = new Map(
            requiredSavedTransfers
              .filter(({ record }) => !verifiedSavedIds.has(record.id))
              .map(({ sourceKey, sourceRecord, record }) => [
                `${sourceKey}\0${sourceRecord.id}`,
                record,
              ]),
          );
          const committedDirectState =
            directPersistResult?.ok === true && failedTransferBySourceKey.size === 0
              ? directPersistResult.state
              : null;
          set((state) => {
            const nextDraftsByThreadKey = { ...state.draftsByThreadKey };
            const reconciled =
              storedById === null
                ? null
                : reconcilePersistedAttachments(
                    nextDestBase.images,
                    existingDest.persistedAttachments,
                    proposedDestPersistedById,
                    storedById,
                  );
            const rawDestDraft = applyPromptOverride(
              toKey,
              reconciled === null
                ? nextDestBase
                : {
                    ...nextDestBase,
                    persistedAttachments: reconciled.persistedAttachments,
                    nonPersistedImageIds: reconciled.nonPersistedImageIds,
                  },
            );
            const destDraft =
              committedDirectState !== null
                ? reconcileLiveDraftWithPersisted(
                    rawDestDraft,
                    committedDirectState.draftsByThreadKey[toKey],
                  )
                : rawDestDraft;
            if (shouldRemoveDraft(destDraft)) {
              delete nextDraftsByThreadKey[toKey];
            } else {
              nextDraftsByThreadKey[toKey] = destDraft;
            }
            for (const sourceKey of sourceKeys) {
              const sourceCurrent = nextDraftsByThreadKey[sourceKey];
              if (!sourceCurrent) continue;
              const retainedPersisted =
                failedTransferBySourceKey.size === 0
                  ? []
                  : sourceCurrent.persistedAttachments.flatMap((attachment) => {
                      const failedRecord = failedTransferBySourceKey.get(
                        `${sourceKey}\0${attachment.id}`,
                      );
                      return failedRecord !== undefined ? [failedRecord] : [];
                    });
              const rawSource = stripMovedFileReferences(
                sourceKey,
                applyPromptOverride(
                  sourceKey,
                  nextSourceDraftFor(sourceCurrent, retainedPersisted),
                ),
              );
              const nextSource =
                committedDirectState !== null
                  ? reconcileLiveDraftWithPersisted(
                      rawSource,
                      committedDirectState.draftsByThreadKey[sourceKey],
                    )
                  : rawSource;
              if (shouldRemoveDraft(nextSource)) {
                delete nextDraftsByThreadKey[sourceKey];
              } else {
                nextDraftsByThreadKey[sourceKey] = nextSource;
              }
            }
            applyExtraPromptOverrides(nextDraftsByThreadKey);
            if (verifiedSavedIds.size > 0) {
              pruneRetainedBackupDrafts(
                nextDraftsByThreadKey,
                toKey,
                questionBackupPrefixForTarget(state, input.to, toKey),
                verifiedSavedIds,
              );
            }
            return { draftsByThreadKey: nextDraftsByThreadKey };
          });
          if (committedDirectState !== null) {
            syncComposerDraftMergeBaselineForKeys(get(), [toKey, ...sourceKeys]);
          }
          if (directPersistResult?.ok && failedTransferBySourceKey.size > 0) {
            // Cancel the debounced write scheduled by `set` before restoring backups so it cannot flush against the unverified baseline.
            clearPendingComposerDraftWrite();
            const committedState = get();
            const committedLocal = partializeComposerDraftStoreState(committedState);
            const rollbackBaseline = rollbackBaselineForTransfer(
              directPersistResult.local,
              committedLocal,
              toKey,
            );
            composerDraftMergeBaseline = rollbackBaseline;
            const rollbackResult = tryPersistComposerDraftStateDirectly(committedState, {
              skipFlush: true,
              baselineOverride: rollbackBaseline,
              preferStoredOnConflict: true,
            });
            if (!rollbackResult.ok) {
              const currentStored = readStoredComposerDraftState();
              const storedDestIds = new Set(
                (currentStored.status === "ok"
                  ? (currentStored.state.draftsByThreadKey[toKey]?.attachments ?? [])
                  : []
                ).map((attachment) => attachment.id),
              );
              const fallbackDraftsByThreadKey = { ...committedState.draftsByThreadKey };
              let hasFallbackReduction = false;
              for (const sourceKey of sourceKeys) {
                const sourceDraft = fallbackDraftsByThreadKey[sourceKey];
                if (!sourceDraft) continue;
                const liveSourceIds = new Set(sourceDraft.images.map((image) => image.id));
                const retained = sourceDraft.persistedAttachments.filter(
                  (attachment) =>
                    liveSourceIds.has(attachment.id) || !storedDestIds.has(attachment.id),
                );
                if (retained.length < sourceDraft.persistedAttachments.length) {
                  hasFallbackReduction = true;
                  const nextSource: ComposerThreadDraftState = {
                    ...sourceDraft,
                    persistedAttachments: retained,
                  };
                  if (shouldRemoveDraft(nextSource)) {
                    delete fallbackDraftsByThreadKey[sourceKey];
                  } else {
                    fallbackDraftsByThreadKey[sourceKey] = nextSource;
                  }
                }
              }
              if (hasFallbackReduction) {
                const fallbackState: ComposerDraftStoreState = {
                  ...committedState,
                  draftsByThreadKey: fallbackDraftsByThreadKey,
                };
                const fallbackLocal = partializeComposerDraftStoreState(fallbackState);
                const fallbackRollback = tryPersistComposerDraftStateDirectly(fallbackState, {
                  skipFlush: true,
                  baselineOverride: rollbackBaselineForTransfer(
                    directPersistResult.local,
                    fallbackLocal,
                    toKey,
                  ),
                  preferStoredOnConflict: true,
                });
                if (fallbackRollback.ok) {
                  set({ draftsByThreadKey: fallbackDraftsByThreadKey });
                  clearPendingComposerDraftWrite();
                  composerDraftMergeBaseline = partializeComposerDraftStoreState(get());
                }
              }
            }
          }
          if (directPersistResult?.ok || requiredSavedTransfers.length > 0) {
            cancelRedundantDebouncedDraftWrite(get());
          }
          for (const previewUrl of new Set(
            imagePlan.duplicates
              .map((image) => image.previewUrl)
              .filter((previewUrl) => !imagePlan.acceptedPreviewUrls.has(previewUrl)),
          )) {
            revokeObjectPreviewUrl(previewUrl);
          }
          const movedIds: string[] = [];
          const unmovedAttachments: Array<ComposerImageAttachment | ComposerFileAttachment> = [];
          for (const attachment of attachments) {
            if (!movedSourcesSet.has(attachment)) continue;
            if (attachment.type === "image") {
              const acceptedDest = imagePlan.acceptedBySource.get(attachment);
              if (acceptedDest !== undefined) {
                movedIds.push(acceptedDest.id);
              } else {
                const surviving = imagePlan.duplicateMatches.get(attachment);
                if (surviving !== undefined && surviving.id === attachment.id) {
                  movedIds.push(surviving.id);
                } else {
                  unmovedAttachments.push(attachment);
                }
              }
            } else {
              const acceptedDest = filePlan.acceptedBySource.get(attachment);
              if (acceptedDest !== undefined) {
                movedIds.push(acceptedDest.id);
              } else {
                const surviving = filePlan.duplicateMatches.get(attachment);
                if (
                  surviving !== undefined &&
                  (surviving.id === attachment.id ||
                    (surviving.uploadedAttachmentId !== undefined &&
                      surviving.uploadedAttachmentId === attachment.uploadedAttachmentId &&
                      surviving.uploadEnvironmentId === attachment.uploadEnvironmentId))
                ) {
                  if (surviving.id === attachment.id) {
                    movedIds.push(surviving.id);
                  }
                } else {
                  unmovedAttachments.push(attachment);
                }
              }
            }
          }
          const ok =
            failedTransferBySourceKey.size === 0 &&
            capacityRejectedSet.size === 0 &&
            (directPersistResult === null || directPersistResult.ok);
          const normalizeDirectFailure = (
            reason: "storage" | "read" | "conflict" | "limit" | "occupied",
          ): "storage" | "conflict" | "limit" =>
            reason === "read" || reason === "occupied" ? "storage" : reason;
          const failureReason: "storage" | "limit" | "conflict" | undefined = ok
            ? undefined
            : failedTransferBySourceKey.size > 0
              ? directPersistResult !== null && !directPersistResult.ok
                ? normalizeDirectFailure(directPersistResult.reason)
                : "storage"
              : directPersistResult !== null && !directPersistResult.ok
                ? normalizeDirectFailure(directPersistResult.reason)
                : "limit";
          return {
            ok,
            ...(failureReason !== undefined ? { failureReason } : {}),
            movedIds,
            unmovedAttachments,
          };
        },
        setFileUpload: (threadRef, fileId, environmentId, attachmentId) => {
          const threadKey = resolveComposerDraftKey(get(), threadRef) ?? "";
          if (threadKey.length === 0) {
            return;
          }
          set((state) => {
            const current = state.draftsByThreadKey[threadKey];
            const file = current?.files.find((entry) => entry.id === fileId);
            if (
              !current ||
              !file ||
              (file.uploadEnvironmentId === environmentId &&
                file.uploadedAttachmentId === attachmentId)
            ) {
              return state;
            }
            return {
              draftsByThreadKey: {
                ...state.draftsByThreadKey,
                [threadKey]: {
                  ...current,
                  files: current.files.map((entry) =>
                    entry.id === fileId
                      ? {
                          ...entry,
                          uploadedAttachmentId: attachmentId,
                          uploadEnvironmentId: environmentId,
                        }
                      : entry,
                  ),
                },
              },
            };
          });
        },
        markFileUploadMissing: (threadRef, fileId, environmentId, attachmentId) => {
          const threadKey = resolveComposerDraftKey(get(), threadRef) ?? "";
          if (threadKey.length === 0) {
            return false;
          }
          let markedMissing = false;
          set((state) => {
            const current = state.draftsByThreadKey[threadKey];
            const file = current?.files.find((entry) => entry.id === fileId);
            if (
              !current ||
              !file ||
              file.file !== null ||
              file.uploadEnvironmentId !== environmentId ||
              file.uploadedAttachmentId !== attachmentId
            ) {
              return state;
            }
            markedMissing = true;
            return {
              draftsByThreadKey: {
                ...state.draftsByThreadKey,
                [threadKey]: {
                  ...current,
                  files: current.files.map((entry) => {
                    if (entry.id !== fileId) {
                      return entry;
                    }
                    const marker = { ...entry };
                    delete marker.uploadedAttachmentId;
                    delete marker.uploadEnvironmentId;
                    return marker;
                  }),
                },
              },
            };
          });
          return markedMissing;
        },
        insertTerminalContext: (threadRef, prompt, context, index) => {
          const threadKey = resolveComposerDraftKey(get(), threadRef);
          const threadId = resolveComposerThreadId(get(), threadRef);
          if (!threadKey || !threadId) {
            return false;
          }
          let inserted = false;
          set((state) => {
            const existing = state.draftsByThreadKey[threadKey] ?? createEmptyThreadDraft();
            const normalizedContext = normalizeTerminalContextForThread(threadId, context);
            if (!normalizedContext) {
              return state;
            }
            const dedupKey = terminalContextDedupKey(normalizedContext);
            if (
              existing.terminalContexts.some((entry) => entry.id === normalizedContext.id) ||
              existing.terminalContexts.some((entry) => terminalContextDedupKey(entry) === dedupKey)
            ) {
              return state;
            }
            inserted = true;
            const boundedIndex = Math.max(0, Math.min(existing.terminalContexts.length, index));
            const nextDraft: ComposerThreadDraftState = {
              ...existing,
              prompt,
              terminalContexts: [
                ...existing.terminalContexts.slice(0, boundedIndex),
                normalizedContext,
                ...existing.terminalContexts.slice(boundedIndex),
              ],
            };
            return {
              draftsByThreadKey: {
                ...state.draftsByThreadKey,
                [threadKey]: nextDraft,
              },
            };
          });
          return inserted;
        },
        addTerminalContexts: (threadRef, contexts, options) => {
          const threadKey = resolveComposerDraftKey(get(), threadRef);
          const threadId = resolveComposerThreadId(get(), threadRef);
          if (!threadKey || !threadId || contexts.length === 0) {
            return;
          }
          const currentContexts = get().draftsByThreadKey[threadKey]?.terminalContexts ?? [];
          const incoming = normalizeTerminalContextsForThread(threadId, [
            ...currentContexts,
            ...contexts,
          ]).slice(currentContexts.length);
          if (incoming.length === 0) return;
          const placedAtCaret =
            options?.appendReference !== false &&
            options?.insertAtCaret !== false &&
            (contextInsertionHandlers.get(threadKey)?.(incoming.map(terminalContextReference)) ??
              false);
          set((state) => {
            const existing = state.draftsByThreadKey[threadKey] ?? createEmptyThreadDraft();
            const acceptedContexts = normalizeTerminalContextsForThread(threadId, [
              ...existing.terminalContexts,
              ...contexts,
            ]).slice(existing.terminalContexts.length);
            if (acceptedContexts.length === 0) {
              return state;
            }
            return {
              draftsByThreadKey: {
                ...state.draftsByThreadKey,
                [threadKey]: {
                  ...existing,
                  prompt:
                    placedAtCaret || options?.appendReference === false
                      ? existing.prompt
                      : ensureInlineContextReferences(
                          existing.prompt,
                          [...existing.terminalContexts, ...acceptedContexts].map(
                            terminalContextReference,
                          ),
                        ),
                  terminalContexts: [...existing.terminalContexts, ...acceptedContexts],
                },
              },
            };
          });
        },
        removeTerminalContext: (threadRef, contextId) => {
          const threadKey = resolveComposerDraftKey(get(), threadRef) ?? "";
          if (threadKey.length === 0 || contextId.length === 0) {
            return;
          }
          set((state) => {
            const current = state.draftsByThreadKey[threadKey];
            if (!current) {
              return state;
            }
            const nextDraft: ComposerThreadDraftState = {
              ...current,
              prompt: removeInlineContextReference(
                current.prompt,
                toKindScopedComposerContextId("terminal", contextId),
              ).prompt,
              terminalContexts: current.terminalContexts.filter(
                (context) => context.id !== contextId,
              ),
            };
            const nextDraftsByThreadKey = { ...state.draftsByThreadKey };
            if (shouldRemoveDraft(nextDraft)) {
              delete nextDraftsByThreadKey[threadKey];
            } else {
              nextDraftsByThreadKey[threadKey] = nextDraft;
            }
            return { draftsByThreadKey: nextDraftsByThreadKey };
          });
        },
        clearTerminalContexts: (threadRef) => {
          const threadKey = resolveComposerDraftKey(get(), threadRef) ?? "";
          if (threadKey.length === 0) {
            return;
          }
          set((state) => {
            const current = state.draftsByThreadKey[threadKey];
            if (!current || current.terminalContexts.length === 0) {
              return state;
            }
            const nextDraft: ComposerThreadDraftState = {
              ...current,
              prompt: current.terminalContexts.reduce(
                (prompt, context) =>
                  removeInlineContextReference(prompt, terminalContextReference(context).contextId)
                    .prompt,
                current.prompt,
              ),
              terminalContexts: [],
            };
            const nextDraftsByThreadKey = { ...state.draftsByThreadKey };
            if (shouldRemoveDraft(nextDraft)) {
              delete nextDraftsByThreadKey[threadKey];
            } else {
              nextDraftsByThreadKey[threadKey] = nextDraft;
            }
            return { draftsByThreadKey: nextDraftsByThreadKey };
          });
        },
        addPreviewAnnotation: (threadRef, annotation, options) => {
          const threadKey = resolveComposerDraftKey(get(), threadRef);
          if (!threadKey) return;
          const compactAnnotation: PreviewAnnotationPayload = {
            ...annotation,
            screenshot: annotation.screenshot ? { ...annotation.screenshot, dataUrl: "" } : null,
          };
          const reference = previewAnnotationContextReference(compactAnnotation);
          const current = get().draftsByThreadKey[threadKey];
          const alreadyPresent =
            current?.previewAnnotations.some((entry) => entry.id === annotation.id) ?? false;
          // The handler calls setPrompt; running it inside the updater would overwrite the inserted reference.
          const placedAtCaret =
            !alreadyPresent &&
            options?.appendReference !== false &&
            options?.insertAtCaret !== false &&
            (contextInsertionHandlers.get(threadKey)?.([reference]) ?? false);
          set((state) => {
            const existing = state.draftsByThreadKey[threadKey] ?? createEmptyThreadDraft();
            const nextAnnotations = existing.previewAnnotations.filter(
              (entry) => entry.id !== annotation.id,
            );
            return {
              draftsByThreadKey: {
                ...state.draftsByThreadKey,
                [threadKey]: {
                  ...existing,
                  prompt:
                    alreadyPresent || placedAtCaret || options?.appendReference === false
                      ? existing.prompt
                      : appendInlineContextReference(existing.prompt, reference),
                  previewAnnotations: [...nextAnnotations, compactAnnotation],
                },
              },
            };
          });
        },
        setPreviewAnnotations: (threadRef, annotations) => {
          const threadKey = resolveComposerDraftKey(get(), threadRef);
          if (!threadKey) return;
          set((state) => {
            const existing = state.draftsByThreadKey[threadKey] ?? createEmptyThreadDraft();
            const retainedIds = new Set(annotations.map((annotation) => annotation.id));
            let prompt = existing.prompt;
            for (const previous of existing.previewAnnotations) {
              if (retainedIds.has(previous.id)) continue;
              prompt = removeInlineContextReference(
                prompt,
                previewAnnotationContextId(previous.id),
              ).prompt;
            }
            prompt = ensureInlineContextReferences(
              prompt,
              annotations.map(previewAnnotationContextReference),
            );
            const nextDraft = { ...existing, prompt, previewAnnotations: [...annotations] };
            const nextDraftsByThreadKey = { ...state.draftsByThreadKey };
            if (shouldRemoveDraft(nextDraft)) delete nextDraftsByThreadKey[threadKey];
            else nextDraftsByThreadKey[threadKey] = nextDraft;
            return { draftsByThreadKey: nextDraftsByThreadKey };
          });
        },
        setReplyTo: (threadRef, response) => {
          const threadKey = resolveComposerDraftKey(get(), threadRef);
          if (!threadKey) return;
          set((state) => {
            const existing = state.draftsByThreadKey[threadKey] ?? createEmptyThreadDraft();
            const nextDraft = { ...existing, replyTo: response };
            const nextDraftsByThreadKey = { ...state.draftsByThreadKey };
            if (shouldRemoveDraft(nextDraft)) delete nextDraftsByThreadKey[threadKey];
            else nextDraftsByThreadKey[threadKey] = nextDraft;
            return { draftsByThreadKey: nextDraftsByThreadKey };
          });
        },
        removePreviewAnnotation: (threadRef, annotationId) => {
          const threadKey = resolveComposerDraftKey(get(), threadRef);
          if (!threadKey || !annotationId) return;
          let removedPreviewUrl: string | null = null;
          set((state) => {
            const current = state.draftsByThreadKey[threadKey];
            if (!current) return state;
            const previewAnnotations = current.previewAnnotations.filter(
              (entry) => entry.id !== annotationId,
            );
            if (previewAnnotations.length === current.previewAnnotations.length) return state;
            removedPreviewUrl =
              current.images.find((image) => image.id === annotationId)?.previewUrl ?? null;
            const nextDraft = {
              ...current,
              prompt: removeInlineContextReference(
                current.prompt,
                previewAnnotationContextId(annotationId),
              ).prompt,
              previewAnnotations,
              images: current.images.filter((image) => image.id !== annotationId),
              persistedAttachments: current.persistedAttachments.filter(
                (image) => image.id !== annotationId,
              ),
              nonPersistedImageIds: current.nonPersistedImageIds.filter(
                (imageId) => imageId !== annotationId,
              ),
            };
            const nextDraftsByThreadKey = { ...state.draftsByThreadKey };
            if (shouldRemoveDraft(nextDraft)) delete nextDraftsByThreadKey[threadKey];
            else nextDraftsByThreadKey[threadKey] = nextDraft;
            pruneRetainedBackupDrafts(
              nextDraftsByThreadKey,
              threadKey,
              questionBackupPrefixForTarget(state, threadRef, threadKey),
              new Set([annotationId]),
            );
            return { draftsByThreadKey: nextDraftsByThreadKey };
          });
          if (removedPreviewUrl !== null) {
            revokeObjectPreviewUrl(removedPreviewUrl);
          }
        },
        addReviewComment: (threadRef, comment, options) => {
          const threadKey = resolveComposerDraftKey(get(), threadRef);
          if (!threadKey || !isReviewCommentContext(comment)) return;
          const reference = reviewCommentContextReference(comment);
          const current = get().draftsByThreadKey[threadKey];
          const alreadyPresent =
            current?.reviewComments.some((entry) => entry.id === comment.id) ?? false;
          const shouldPlaceReference =
            options?.appendReference !== false &&
            (!alreadyPresent || options?.allowDuplicateReference === true);
          // Editor insertion must finish before this update reads the draft it extends.
          const placedAtCaret =
            shouldPlaceReference &&
            options?.insertAtCaret !== false &&
            (contextInsertionHandlers.get(threadKey)?.([reference]) ?? false);
          set((state) => {
            const existing = state.draftsByThreadKey[threadKey] ?? createEmptyThreadDraft();
            const reviewComments = existing.reviewComments.filter(
              (entry) => entry.id !== comment.id,
            );
            return {
              draftsByThreadKey: {
                ...state.draftsByThreadKey,
                [threadKey]: {
                  ...existing,
                  prompt:
                    !shouldPlaceReference || placedAtCaret
                      ? existing.prompt
                      : appendInlineContextReference(existing.prompt, reference),
                  reviewComments: [...reviewComments, { ...comment }],
                },
              },
            };
          });
        },
        setContextInsertionHandler: (threadRef, handler) => {
          const threadKey = resolveComposerDraftKey(get(), threadRef);
          if (!threadKey) return;
          if (handler) contextInsertionHandlers.set(threadKey, handler);
          else contextInsertionHandlers.delete(threadKey);
          return () => {
            if (contextInsertionHandlers.get(threadKey) === handler) {
              contextInsertionHandlers.delete(threadKey);
            }
          };
        },
        setReviewComments: (threadRef, comments) => {
          const threadKey = resolveComposerDraftKey(get(), threadRef);
          if (!threadKey) return;
          const reviewComments = comments
            .filter(isReviewCommentContext)
            .map((comment) => ({ ...comment }));
          set((state) => {
            const existing = state.draftsByThreadKey[threadKey] ?? createEmptyThreadDraft();
            const retainedIds = new Set(reviewComments.map((comment) => comment.id));
            let prompt = existing.prompt;
            for (const previous of existing.reviewComments) {
              if (retainedIds.has(previous.id)) continue;
              prompt = removeInlineContextReference(
                prompt,
                reviewCommentContextId(previous.id),
              ).prompt;
            }
            prompt = ensureInlineContextReferences(
              prompt,
              reviewComments.map(reviewCommentContextReference),
            );
            const nextDraft = { ...existing, prompt, reviewComments };
            const nextDraftsByThreadKey = { ...state.draftsByThreadKey };
            if (shouldRemoveDraft(nextDraft)) delete nextDraftsByThreadKey[threadKey];
            else nextDraftsByThreadKey[threadKey] = nextDraft;
            return { draftsByThreadKey: nextDraftsByThreadKey };
          });
        },
        addThreadContexts: (threadRef, records, options) => {
          const threadKey = resolveComposerDraftKey(get(), threadRef);
          if (!threadKey) return;
          const existingIds = new Set(
            (get().draftsByThreadKey[threadKey]?.threadContexts ?? []).map(
              (record) => record.contextId,
            ),
          );
          const incoming = records.filter((record) => {
            if (existingIds.has(record.contextId)) return false;
            existingIds.add(record.contextId);
            return true;
          });
          if (incoming.length === 0) return;
          const references = incoming.map(threadContextReference);
          const placedAtCaret =
            options?.appendReference !== false &&
            options?.insertAtCaret !== false &&
            (contextInsertionHandlers.get(threadKey)?.(references) ?? false);
          set((state) => {
            const existing = state.draftsByThreadKey[threadKey] ?? createEmptyThreadDraft();
            const known = new Set(existing.threadContexts.map((record) => record.contextId));
            const accepted = incoming.filter((record) => !known.has(record.contextId));
            if (accepted.length === 0) return state;
            return {
              draftsByThreadKey: {
                ...state.draftsByThreadKey,
                [threadKey]: {
                  ...existing,
                  prompt:
                    placedAtCaret || options?.appendReference === false
                      ? existing.prompt
                      : ensureInlineContextReferences(
                          existing.prompt,
                          accepted.map(threadContextReference),
                        ),
                  threadContexts: [...existing.threadContexts, ...accepted],
                },
              },
            };
          });
        },
        setThreadContexts: (threadRef, records) => {
          const threadKey = resolveComposerDraftKey(get(), threadRef);
          if (!threadKey) return;
          const threadContexts = records
            .filter(isThreadContextRecord)
            .map((record) => ({ ...record }));
          set((state) => {
            const existing = state.draftsByThreadKey[threadKey] ?? createEmptyThreadDraft();
            const retainedIds = new Set(threadContexts.map((record) => record.contextId));
            let prompt = existing.prompt;
            for (const previous of existing.threadContexts) {
              if (retainedIds.has(previous.contextId)) continue;
              prompt = removeInlineContextReference(prompt, previous.contextId).prompt;
            }
            prompt = ensureInlineContextReferences(
              prompt,
              threadContexts.map(threadContextReference),
            );
            const nextDraft = { ...existing, prompt, threadContexts };
            const nextDraftsByThreadKey = { ...state.draftsByThreadKey };
            if (shouldRemoveDraft(nextDraft)) delete nextDraftsByThreadKey[threadKey];
            else nextDraftsByThreadKey[threadKey] = nextDraft;
            return { draftsByThreadKey: nextDraftsByThreadKey };
          });
        },
        removeThreadContexts: (threadRef, contextIds) => {
          const threadKey = resolveComposerDraftKey(get(), threadRef);
          if (!threadKey || contextIds.size === 0) return;
          set((state) => {
            const current = state.draftsByThreadKey[threadKey];
            if (!current) return state;
            const threadContexts = current.threadContexts.filter(
              (record) => !contextIds.has(record.contextId),
            );
            if (threadContexts.length === current.threadContexts.length) return state;
            const nextDraft = { ...current, threadContexts };
            const nextDraftsByThreadKey = { ...state.draftsByThreadKey };
            if (shouldRemoveDraft(nextDraft)) delete nextDraftsByThreadKey[threadKey];
            else nextDraftsByThreadKey[threadKey] = nextDraft;
            return { draftsByThreadKey: nextDraftsByThreadKey };
          });
        },
        addEnvironmentContexts: (threadRef, records, options) => {
          const threadKey = resolveComposerDraftKey(get(), threadRef);
          if (!threadKey) return;
          const existingIds = new Set(
            (get().draftsByThreadKey[threadKey]?.environmentContexts ?? []).map(
              (record) => record.contextId,
            ),
          );
          const incoming = records.filter((record) => {
            if (existingIds.has(record.contextId)) return false;
            existingIds.add(record.contextId);
            return true;
          });
          if (incoming.length === 0) return;
          const references = incoming.map(environmentContextReference);
          const placedAtCaret =
            options?.appendReference !== false &&
            options?.insertAtCaret !== false &&
            (contextInsertionHandlers.get(threadKey)?.(references) ?? false);
          set((state) => {
            const existing = state.draftsByThreadKey[threadKey] ?? createEmptyThreadDraft();
            const known = new Set(existing.environmentContexts.map((record) => record.contextId));
            const accepted = incoming.filter((record) => !known.has(record.contextId));
            if (accepted.length === 0) return state;
            return {
              draftsByThreadKey: {
                ...state.draftsByThreadKey,
                [threadKey]: {
                  ...existing,
                  prompt:
                    placedAtCaret || options?.appendReference === false
                      ? existing.prompt
                      : ensureInlineContextReferences(
                          existing.prompt,
                          accepted.map(environmentContextReference),
                        ),
                  environmentContexts: [...existing.environmentContexts, ...accepted],
                },
              },
            };
          });
        },
        setEnvironmentContexts: (threadRef, records) => {
          const threadKey = resolveComposerDraftKey(get(), threadRef);
          if (!threadKey) return;
          const environmentContexts = records
            .filter(isEnvironmentContextRecord)
            .map((record) => ({ ...record }));
          set((state) => {
            const existing = state.draftsByThreadKey[threadKey] ?? createEmptyThreadDraft();
            const retainedIds = new Set(environmentContexts.map((record) => record.contextId));
            let prompt = existing.prompt;
            for (const previous of existing.environmentContexts) {
              if (retainedIds.has(previous.contextId)) continue;
              prompt = removeInlineContextReference(prompt, previous.contextId).prompt;
            }
            prompt = ensureInlineContextReferences(
              prompt,
              environmentContexts.map(environmentContextReference),
            );
            const nextDraft = { ...existing, prompt, environmentContexts };
            const nextDraftsByThreadKey = { ...state.draftsByThreadKey };
            if (shouldRemoveDraft(nextDraft)) delete nextDraftsByThreadKey[threadKey];
            else nextDraftsByThreadKey[threadKey] = nextDraft;
            return { draftsByThreadKey: nextDraftsByThreadKey };
          });
        },
        removeReviewComment: (threadRef, commentId) => {
          const threadKey = resolveComposerDraftKey(get(), threadRef);
          if (!threadKey || !commentId) return;
          set((state) => {
            const current = state.draftsByThreadKey[threadKey];
            if (!current) return state;
            const reviewComments = current.reviewComments.filter((entry) => entry.id !== commentId);
            if (reviewComments.length === current.reviewComments.length) return state;
            const nextDraft = {
              ...current,
              prompt: removeInlineContextReference(
                current.prompt,
                reviewCommentContextId(commentId),
              ).prompt,
              reviewComments,
            };
            const nextDraftsByThreadKey = { ...state.draftsByThreadKey };
            if (shouldRemoveDraft(nextDraft)) delete nextDraftsByThreadKey[threadKey];
            else nextDraftsByThreadKey[threadKey] = nextDraft;
            return { draftsByThreadKey: nextDraftsByThreadKey };
          });
        },
        clearPersistedAttachments: (threadRef) => {
          const threadKey = resolveComposerDraftKey(get(), threadRef) ?? "";
          if (threadKey.length === 0) {
            return;
          }
          set((state) => {
            const current = state.draftsByThreadKey[threadKey];
            const nextDraftsByThreadKey = { ...state.draftsByThreadKey };
            let changed = false;
            if (current) {
              const nextDraft: ComposerThreadDraftState = {
                ...current,
                persistedAttachments: [],
                nonPersistedImageIds: [],
              };
              if (shouldRemoveDraft(nextDraft)) {
                delete nextDraftsByThreadKey[threadKey];
              } else {
                nextDraftsByThreadKey[threadKey] = nextDraft;
              }
              changed = true;
            }
            const prunedBackups = pruneRetainedBackupDrafts(
              nextDraftsByThreadKey,
              threadKey,
              questionBackupPrefixForTarget(state, threadRef, threadKey),
            );
            return changed || prunedBackups ? { draftsByThreadKey: nextDraftsByThreadKey } : state;
          });
        },
        syncPersistedAttachments: async (threadRef, attachments, options) => {
          const initialState = get();
          const threadKey = resolveComposerDraftKey(initialState, threadRef);
          if (!threadKey) {
            return "ok";
          }
          const initialDraft = initialState.draftsByThreadKey[threadKey];
          if (!initialDraft) {
            return "ok";
          }
          const incomingById = new Map(
            attachments.map((attachment) => [attachment.id, attachment]),
          );
          const existingById = new Map(
            initialDraft.persistedAttachments.map((attachment) => [attachment.id, attachment]),
          );
          const proposedAttachments: PersistedComposerImageAttachment[] = [];
          const proposedById = new Map<string, PersistedComposerImageAttachment>();
          for (const image of initialDraft.images) {
            const record = incomingById.get(image.id) ?? existingById.get(image.id);
            if (record !== undefined) {
              proposedAttachments.push(record);
              proposedById.set(image.id, record);
            }
          }
          const proposedDraft: ComposerThreadDraftState = {
            ...initialDraft,
            persistedAttachments: proposedAttachments,
            nonPersistedImageIds: initialDraft.nonPersistedImageIds.filter(
              (id) => !proposedById.has(id),
            ),
          };
          const proposedDraftsByThreadKey = { ...initialState.draftsByThreadKey };
          if (shouldRemoveDraft(proposedDraft)) {
            delete proposedDraftsByThreadKey[threadKey];
          } else {
            proposedDraftsByThreadKey[threadKey] = proposedDraft;
          }
          // Release any orphaned saved backup shells for these ids in the same atomic write.
          const questionPrefix = questionBackupPrefixForTarget(initialState, threadRef, threadKey);
          pruneRetainedBackupDrafts(
            proposedDraftsByThreadKey,
            threadKey,
            questionPrefix,
            new Set(proposedById.keys()),
          );
          const enforceCapacityLimit = options?.enforceCapacityLimit !== false;
          const scopeKeys = [
            ...new Set([
              threadKey,
              ...(options?.capacityScopeTargets ?? [])
                .map((target) => resolveComposerDraftKey(initialState, target))
                .filter((key): key is string => key !== null && key.length > 0),
            ]),
          ];
          const persistResult = tryPersistComposerDraftStateDirectly(
            {
              ...initialState,
              draftsByThreadKey: proposedDraftsByThreadKey,
            },
            enforceCapacityLimit
              ? {
                  skipFlush: true,
                  capacityLimit: {
                    scopeKeys,
                    reservedCount: Math.max(0, options?.reservedAttachments ?? 0),
                    maxAttachments: PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
                  },
                }
              : undefined,
          );
          if (
            enforceCapacityLimit &&
            !persistResult.ok &&
            (persistResult.reason === "limit" || persistResult.reason === "read")
          ) {
            protectDeferredDraftConflict(threadKey, initialState);
            const baselineAttachmentIds = new Set(
              (composerDraftMergeBaseline?.draftsByThreadKey[threadKey]?.attachments ?? []).map(
                (attachment) => attachment.id,
              ),
            );
            const removeIds = options?.removeOnCapacityExceededIds
              ? new Set(
                  [...options.removeOnCapacityExceededIds].filter(
                    (id) => !existingById.has(id) && !baselineAttachmentIds.has(id),
                  ),
                )
              : null;
            const newlyUnpersistedIds = [...proposedById.keys()].filter(
              (id) =>
                !existingById.has(id) &&
                !baselineAttachmentIds.has(id) &&
                !(removeIds?.has(id) ?? false),
            );
            if ((removeIds && removeIds.size > 0) || newlyUnpersistedIds.length > 0) {
              const removedPreviewUrls: string[] = [];
              set((state) => {
                const current = state.draftsByThreadKey[threadKey];
                if (!current) return state;
                const nextImages =
                  removeIds && removeIds.size > 0
                    ? current.images.filter((image) => {
                        if (removeIds.has(image.id)) {
                          removedPreviewUrls.push(image.previewUrl);
                          return false;
                        }
                        return true;
                      })
                    : current.images;
                const liveImageIds = new Set(nextImages.map((image) => image.id));
                const nextNonPersistedSet = new Set(
                  current.nonPersistedImageIds.filter((id) => !(removeIds?.has(id) ?? false)),
                );
                for (const id of newlyUnpersistedIds) {
                  if (liveImageIds.has(id)) nextNonPersistedSet.add(id);
                }
                const nextPersisted =
                  removeIds && removeIds.size > 0
                    ? current.persistedAttachments.filter(
                        (attachment) => !removeIds.has(attachment.id),
                      )
                    : current.persistedAttachments;
                const nextDraft: ComposerThreadDraftState = {
                  ...current,
                  images: nextImages,
                  nonPersistedImageIds: [...nextNonPersistedSet],
                  persistedAttachments: nextPersisted,
                };
                const nextDraftsByThreadKey = { ...state.draftsByThreadKey };
                if (shouldRemoveDraft(nextDraft)) {
                  delete nextDraftsByThreadKey[threadKey];
                } else {
                  nextDraftsByThreadKey[threadKey] = nextDraft;
                }
                return { draftsByThreadKey: nextDraftsByThreadKey };
              });
              for (const previewUrl of new Set(removedPreviewUrls)) {
                revokeObjectPreviewUrl(previewUrl);
              }
              cancelRedundantDebouncedDraftWrite(get());
            }
            return persistResult.reason === "limit" ? "limit" : "storage";
          }
          const readback = readPersistedAttachmentsFromStorage(threadKey);
          const readbackFailed = !readback.ok;
          const storedById = new Map(
            (readback.ok ? readback.attachments : []).map((attachment) => [
              attachment.id,
              attachment,
            ]),
          );
          let hasUnverifiedProposed = proposedById.size > 0;
          set((state) => {
            const current = state.draftsByThreadKey[threadKey];
            if (!current) {
              return state;
            }
            const { persistedAttachments, nonPersistedImageIds, verifiedProposedIds } =
              reconcilePersistedAttachments(
                current.images,
                current.persistedAttachments,
                proposedById,
                storedById,
              );
            hasUnverifiedProposed = [...proposedById.keys()].some(
              (id) => !verifiedProposedIds.has(id),
            );
            const nextDraft: ComposerThreadDraftState = {
              ...current,
              persistedAttachments,
              nonPersistedImageIds,
            };
            const nextDraftsByThreadKey = { ...state.draftsByThreadKey };
            if (shouldRemoveDraft(nextDraft)) {
              delete nextDraftsByThreadKey[threadKey];
            } else {
              nextDraftsByThreadKey[threadKey] = nextDraft;
            }
            if (verifiedProposedIds.size > 0) {
              pruneRetainedBackupDrafts(
                nextDraftsByThreadKey,
                threadKey,
                questionBackupPrefixForTarget(state, threadRef, threadKey),
                verifiedProposedIds,
              );
            }
            return { draftsByThreadKey: nextDraftsByThreadKey };
          });
          if (persistResult.ok && (hasUnverifiedProposed || readbackFailed)) {
            clearPendingComposerDraftWrite();
            const committedState = get();
            const committedLocal = partializeComposerDraftStoreState(committedState);
            const correctedBaseline = rollbackBaselineForTransfer(
              persistResult.local,
              committedLocal,
              threadKey,
            );
            composerDraftMergeBaseline = correctedBaseline;
            if (!readbackFailed && !Equal.equals(committedLocal, correctedBaseline)) {
              tryPersistComposerDraftStateDirectly(committedState, {
                skipFlush: true,
                baselineOverride: correctedBaseline,
                preferStoredOnConflict: true,
              });
            }
            protectDeferredDraftConflict(threadKey, initialState);
          } else if (!persistResult.ok) {
            protectDeferredDraftConflict(threadKey, initialState);
            cancelRedundantDebouncedDraftWrite(get());
          } else {
            cancelRedundantDebouncedDraftWrite(get());
          }
          return persistResult.ok && !readbackFailed && !hasUnverifiedProposed ? "ok" : "storage";
        },
        appendPersistedAttachments: async (threadRef, images, attachments, options) => {
          const current = get().getComposerDraft(threadRef);
          if (!current || attachments.length === 0) return "ok";
          const ownedImages = new Set(current.images);
          const ownedIds = new Set(
            images.filter((image) => ownedImages.has(image)).map(({ id }) => id),
          );
          const ownedRecords = attachments.filter(({ id }) => ownedIds.has(id));
          if (ownedRecords.length === 0) return "ok";
          const persistedById = new Map(
            current.persistedAttachments.map((record) => [record.id, record]),
          );
          const newlyAddedIds = new Set<string>();
          for (const record of ownedRecords) {
            if (!persistedById.has(record.id)) {
              persistedById.set(record.id, record);
              newlyAddedIds.add(record.id);
            }
          }
          return get().syncPersistedAttachments(threadRef, [...persistedById.values()], {
            enforceCapacityLimit: true,
            ...(options?.capacityScopeTargets !== undefined
              ? { capacityScopeTargets: options.capacityScopeTargets }
              : {}),
            ...(options?.reservedAttachments !== undefined
              ? { reservedAttachments: options.reservedAttachments }
              : {}),
            ...(options?.removeOnCapacityExceeded !== false && newlyAddedIds.size > 0
              ? { removeOnCapacityExceededIds: newlyAddedIds }
              : {}),
          });
        },
        clearComposerContent: (threadRef) => {
          const threadKey = resolveComposerDraftKey(get(), threadRef) ?? "";
          if (threadKey.length === 0) {
            return;
          }
          pendingDisplacedPromptDeltas.delete(threadKey);
          deferredPreferStoredOnConflictByKey.delete(threadKey);
          set((state) => {
            const current = state.draftsByThreadKey[threadKey];
            const nextDraftsByThreadKey = { ...state.draftsByThreadKey };
            let changed = false;
            if (current) {
              const nextDraft: ComposerThreadDraftState = {
                ...current,
                ...composerDraftContent(createEmptyThreadDraft()),
              };
              if (shouldRemoveDraft(nextDraft)) {
                delete nextDraftsByThreadKey[threadKey];
              } else {
                nextDraftsByThreadKey[threadKey] = nextDraft;
              }
              changed = true;
            }
            const prunedBackups = pruneRetainedBackupDrafts(
              nextDraftsByThreadKey,
              threadKey,
              questionBackupPrefixForTarget(state, threadRef, threadKey),
            );
            return changed || prunedBackups ? { draftsByThreadKey: nextDraftsByThreadKey } : state;
          });
        },
        clearComposerPromptAndImages: (threadRef) => {
          const threadKey = resolveComposerDraftKey(get(), threadRef) ?? "";
          if (threadKey.length === 0) {
            return;
          }
          pendingDisplacedPromptDeltas.delete(threadKey);
          deferredPreferStoredOnConflictByKey.delete(threadKey);
          set((state) => {
            const current = state.draftsByThreadKey[threadKey];
            const nextDraftsByThreadKey = { ...state.draftsByThreadKey };
            let changed = false;
            if (current) {
              for (const image of current.images) {
                revokeObjectPreviewUrl(image.previewUrl);
              }
              const nextDraft: ComposerThreadDraftState = {
                ...current,
                prompt: ensureInlineContextReferences("", [
                  ...current.terminalContexts.map(terminalContextReference),
                  ...current.reviewComments.map(reviewCommentContextReference),
                  ...current.threadContexts.map(threadContextReference),
                  ...current.environmentContexts.map(environmentContextReference),
                  ...current.previewAnnotations.map(previewAnnotationContextReference),
                ]),
                images: [],
                files: [],
                nonPersistedImageIds: [],
                persistedAttachments: [],
              };
              if (shouldRemoveDraft(nextDraft)) {
                delete nextDraftsByThreadKey[threadKey];
              } else {
                nextDraftsByThreadKey[threadKey] = nextDraft;
              }
              changed = true;
            }
            const prunedBackups = pruneRetainedBackupDrafts(
              nextDraftsByThreadKey,
              threadKey,
              questionBackupPrefixForTarget(state, threadRef, threadKey),
            );
            return changed || prunedBackups ? { draftsByThreadKey: nextDraftsByThreadKey } : state;
          });
        },
        moveComposerContent: (from, to, options) => {
          const initialState = get();
          const fromKey = resolveComposerDraftKey(initialState, from) ?? "";
          const toKey = resolveComposerDraftKey(initialState, to) ?? "";
          if (fromKey.length === 0 || toKey.length === 0 || fromKey === toKey) {
            return "occupied";
          }
          const source = initialState.draftsByThreadKey[fromKey];
          const destination = initialState.draftsByThreadKey[toKey] ?? createEmptyThreadDraft();
          if (!source || composerDraftHasUserContent(destination)) {
            return "occupied";
          }
          const destinationEnvironmentId =
            typeof to === "string"
              ? (initialState.draftThreadsByThreadKey[toKey]?.environmentId ??
                parseScopedThreadKey(toKey)?.environmentId ??
                null)
              : to.environmentId;

          const preMoveBaseline = composerDraftMergeBaseline;
          const effectiveBaseline = preMoveBaseline ?? EMPTY_PERSISTED_DRAFT_STORE_STATE;
          const preMoveLocal = partializeComposerDraftStoreState(initialState);
          const movePairKey = `${fromKey}\0${toKey}`;
          let storedState: PersistedComposerDraftStoreState | null = null;
          let storedSource: PersistedComposerThreadDraftState | undefined;
          let storedDest: PersistedComposerThreadDraftState | undefined;
          let matchesUnverifiedDest = false;
          if (composerDraftStorageIsDurable) {
            const stored = readStoredComposerDraftState();
            if (stored.status === "error") {
              protectDeferredDraftConflict([fromKey, toKey], initialState);
              return "storage";
            }
            if (stored.status === "ok") {
              storedState = stored.state;
              storedSource = stored.state.draftsByThreadKey[fromKey];
              storedDest = stored.state.draftsByThreadKey[toKey];
            }
            const unverifiedDest = unverifiedMoveDestinationByPair.get(movePairKey);
            matchesUnverifiedDest =
              unverifiedDest !== undefined &&
              storedDest !== undefined &&
              Equal.equals(storedDest, unverifiedDest);
            if (!matchesUnverifiedDest && storedState !== null) {
              const mergedDestBeforeMove = mergePersistedThreadDraft(
                storedDest,
                preMoveLocal.draftsByThreadKey[toKey],
                effectiveBaseline.draftsByThreadKey[toKey],
                true,
              );
              if (persistedThreadDraftHasUserContent(mergedDestBeforeMove)) {
                unverifiedMoveDestinationByPair.delete(movePairKey);
                return "occupied";
              }
            }
          }

          let effectiveSource = source;
          const baseSource = effectiveBaseline.draftsByThreadKey[fromKey];
          const localSourcePersisted = preMoveLocal.draftsByThreadKey[fromKey];
          const storedSourceChanged =
            composerDraftStorageIsDurable &&
            (storedState !== null || preMoveBaseline !== null) &&
            !(matchesUnverifiedDest && storedSource === undefined) &&
            !Equal.equals(storedSource, baseSource);
          let storedSourceChangedModel = false;
          if (storedSourceChanged) {
            const mergedSourceBase = mergePersistedThreadDraft(
              storedSource,
              localSourcePersisted,
              baseSource,
              false,
            );
            const mergedPrompt = mergeConcurrentPromptText(
              storedSource?.prompt ?? "",
              source.prompt,
              baseSource?.prompt ?? "",
            );
            const effectiveMergedSource =
              mergedSourceBase !== undefined
                ? { ...mergedSourceBase, prompt: mergedPrompt }
                : mergedPrompt.length > 0
                  ? { ...EMPTY_PERSISTED_THREAD_DRAFT, prompt: mergedPrompt }
                  : undefined;
            const sourcePersisted = effectiveMergedSource ?? EMPTY_PERSISTED_THREAD_DRAFT;
            const reconciledSourceFiles = reconcileLiveFilesWithPersisted(
              source.files,
              sourcePersisted.files ?? [],
            );
            const reconciledSourceImages = reconcileLiveImagesWithPersisted(
              source.images,
              source.persistedAttachments,
              source.nonPersistedImageIds,
              sourcePersisted.attachments,
              { revokeReplacedBlobUrls: false },
            );
            storedSourceChangedModel =
              !Equal.equals(
                storedSource?.modelSelectionByProvider,
                baseSource?.modelSelectionByProvider,
              ) ||
              !Equal.equals(storedSource?.activeProvider, baseSource?.activeProvider) ||
              !Equal.equals(
                storedSource?.modelSelectionExplicit,
                baseSource?.modelSelectionExplicit,
              );
            effectiveSource = {
              ...source,
              prompt: sourcePersisted.prompt,
              files: reconciledSourceFiles,
              images: reconciledSourceImages.images,
              persistedAttachments: reconciledSourceImages.persistedAttachments,
              nonPersistedImageIds: reconciledSourceImages.nonPersistedImageIds,
              terminalContexts: hydratePersistedTerminalContexts(sourcePersisted.terminalContexts),
              previewAnnotations:
                sourcePersisted.previewAnnotations?.map((entry) => ({ ...entry })) ?? [],
              reviewComments:
                sourcePersisted.reviewComments?.map((comment) => ({ ...comment })) ?? [],
              threadContexts:
                sourcePersisted.threadContexts?.map((record) => ({ ...record })) ?? [],
              environmentContexts:
                sourcePersisted.environmentContexts?.map((record) => ({ ...record })) ?? [],
              replyTo: sourcePersisted.replyTo ?? null,
              ...(storedSourceChangedModel
                ? {
                    modelSelectionByProvider: sourcePersisted.modelSelectionByProvider ?? {},
                    activeProvider:
                      normalizeProviderInstanceId(sourcePersisted.activeProvider) ?? null,
                    modelSelectionExplicit: sourcePersisted.modelSelectionExplicit === true,
                  }
                : {}),
            };
          }

          let movedPrompt = effectiveSource.prompt;
          if (options?.promptOverride !== undefined) {
            if (effectiveSource.prompt === source.prompt) {
              movedPrompt = options.promptOverride;
            } else {
              const sourceContextIds = new Set(collectInlineContextIds(source.prompt));
              const overrideContextIds = new Set(collectInlineContextIds(options.promptOverride));
              const strippedIds = [...sourceContextIds].filter((id) => !overrideContextIds.has(id));
              if (strippedIds.length > 0) {
                movedPrompt = strippedIds.reduce(
                  (prompt, contextId) => removeInlineContextReference(prompt, contextId).prompt,
                  effectiveSource.prompt,
                );
              } else {
                movedPrompt = mergeConcurrentPromptText(
                  effectiveSource.prompt,
                  options.promptOverride,
                  source.prompt,
                );
              }
            }
          }

          const movedContent = {
            ...composerDraftContent(effectiveSource),
            prompt: movedPrompt,
          };
          const sourceExplicitModel =
            effectiveSource.modelSelectionExplicit && effectiveSource.activeProvider !== null
              ? normalizeModelSelection(
                  effectiveSource.modelSelectionByProvider[effectiveSource.activeProvider],
                )
              : undefined;
          const normalizedExplicitModel =
            storedSourceChangedModel && sourceExplicitModel !== undefined
              ? sourceExplicitModel
              : (normalizeModelSelection(options?.explicitModelSelection) ??
                (storedSourceChanged ? sourceExplicitModel : undefined));
          const nextDestinationBase = clearStaleFileUploadMetadata(
            { ...destination, ...movedContent },
            destinationEnvironmentId,
          );
          const nextDestination: ComposerThreadDraftState = normalizedExplicitModel
            ? {
                ...nextDestinationBase,
                modelSelectionByProvider: {
                  ...nextDestinationBase.modelSelectionByProvider,
                  [normalizedExplicitModel.instanceId]: normalizedExplicitModel as ModelSelection,
                },
                activeProvider: normalizedExplicitModel.instanceId,
                modelSelectionExplicit: true,
              }
            : nextDestinationBase;
          if (
            nextDestination.images.length + nextDestination.files.length >
            PROVIDER_SEND_TURN_MAX_ATTACHMENTS
          ) {
            return "limit";
          }
          // Moved images still use these blob URLs at the destination; do not revoke them.
          const nextSource: ComposerThreadDraftState = {
            ...effectiveSource,
            ...composerDraftContent(createEmptyThreadDraft()),
          };
          const proposedDraftsByThreadKey = { ...initialState.draftsByThreadKey };
          if (shouldRemoveDraft(nextSource)) {
            delete proposedDraftsByThreadKey[fromKey];
          } else {
            proposedDraftsByThreadKey[fromKey] = nextSource;
          }
          if (shouldRemoveDraft(nextDestination)) {
            delete proposedDraftsByThreadKey[toKey];
          } else {
            proposedDraftsByThreadKey[toKey] = nextDestination;
          }
          if (composerDraftStorageIsDurable) {
            const moveBaselineDrafts = { ...effectiveBaseline.draftsByThreadKey };
            if (storedSource === undefined) {
              delete moveBaselineDrafts[fromKey];
            } else {
              moveBaselineDrafts[fromKey] = storedSource;
            }
            if (storedDest === undefined) {
              delete moveBaselineDrafts[toKey];
            } else {
              moveBaselineDrafts[toKey] = storedDest;
            }
            const moveBaseline: PersistedComposerDraftStoreState = {
              ...effectiveBaseline,
              draftsByThreadKey: moveBaselineDrafts,
            };
            const requiredTransfers: RequiredTransferAttachment[] =
              effectiveSource.persistedAttachments.map((record) => ({
                sourceKey: fromKey,
                sourceRecord: record,
                record,
              }));
            const persistResult = tryPersistComposerDraftStateDirectly(
              {
                ...initialState,
                draftsByThreadKey: proposedDraftsByThreadKey,
              },
              {
                skipFlush: true,
                storedStateOverride: storedState,
                baselineOverride: moveBaseline,
                capacityLimit: {
                  scopeKeys: [toKey],
                  reservedCount: 0,
                  maxAttachments: PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
                },
                ...(requiredTransfers.length > 0
                  ? { requiredAttachments: { threadKey: toKey, transfers: requiredTransfers } }
                  : {}),
              },
            );
            if (!persistResult.ok) {
              protectDeferredDraftConflict([fromKey, toKey], initialState);
              return persistResult.reason === "occupied"
                ? "occupied"
                : persistResult.reason === "limit"
                  ? "limit"
                  : "storage";
            }
            if (effectiveSource.persistedAttachments.length > 0) {
              let allPersisted = false;
              try {
                const readback = readPersistedAttachmentsFromStorage(toKey);
                allPersisted =
                  readback.ok &&
                  effectiveSource.persistedAttachments.every((record) =>
                    readback.attachments.some((candidate) =>
                      samePersistedComposerAttachment(candidate, record),
                    ),
                  );
              } catch {
                allPersisted = false;
              }
              if (!allPersisted) {
                clearPendingComposerDraftWrite();
                const writtenDest = persistResult.state.draftsByThreadKey[toKey];
                const writtenSource = persistResult.state.draftsByThreadKey[fromKey];
                let destReverted = false;
                try {
                  const currentStored = readStoredComposerDraftState();
                  if (currentStored.status === "ok") {
                    const rolledDrafts = { ...currentStored.state.draftsByThreadKey };
                    const currentDest = rolledDrafts[toKey];
                    if (writtenDest !== undefined && Equal.equals(currentDest, writtenDest)) {
                      if (storedDest === undefined) {
                        delete rolledDrafts[toKey];
                      } else {
                        rolledDrafts[toKey] = storedDest;
                      }
                      destReverted = true;
                    } else if (currentDest === undefined) {
                      destReverted = true;
                    }
                    const currentSource = rolledDrafts[fromKey];
                    if (Equal.equals(currentSource, writtenSource)) {
                      const restoredSource =
                        storedSource ?? preMoveLocal.draftsByThreadKey[fromKey];
                      if (restoredSource === undefined) {
                        delete rolledDrafts[fromKey];
                      } else {
                        rolledDrafts[fromKey] = restoredSource;
                      }
                    }
                    const rolledState: PersistedComposerDraftStoreState = {
                      ...currentStored.state,
                      draftsByThreadKey: rolledDrafts,
                    };
                    const text = JSON.stringify({
                      state: rolledState,
                      version: COMPOSER_DRAFT_STORAGE_VERSION,
                    });
                    composerDraftBaseStorage.setItem(COMPOSER_DRAFT_STORAGE_KEY, text);
                    composerDraftLastWrite = { text, merged: rolledState };
                  }
                } catch {
                  destReverted = false;
                }
                if (destReverted) {
                  unverifiedMoveDestinationByPair.delete(movePairKey);
                } else if (writtenDest !== undefined) {
                  unverifiedMoveDestinationByPair.set(movePairKey, writtenDest);
                }
                composerDraftMergeBaseline = preMoveBaseline;
                protectDeferredDraftConflict([fromKey, toKey], initialState);
                return "storage";
              }
            }
          }
          unverifiedMoveDestinationByPair.delete(movePairKey);
          pendingDisplacedPromptDeltas.delete(fromKey);
          pendingDisplacedPromptDeltas.delete(toKey);
          deferredPreferStoredOnConflictByKey.delete(fromKey);
          deferredPreferStoredOnConflictByKey.delete(toKey);
          const movedPreviewUrls = new Set(nextDestination.images.map((image) => image.previewUrl));
          for (const previousImage of source.images) {
            if (!movedPreviewUrls.has(previousImage.previewUrl)) {
              revokeObjectPreviewUrl(previousImage.previewUrl);
            }
          }
          set((state) => {
            const currentSource = state.draftsByThreadKey[fromKey];
            const currentDestination = state.draftsByThreadKey[toKey] ?? createEmptyThreadDraft();
            if (!currentSource || composerDraftHasUserContent(currentDestination)) {
              return state;
            }
            const nextDraftsByThreadKey = { ...state.draftsByThreadKey };
            if (shouldRemoveDraft(nextSource)) {
              delete nextDraftsByThreadKey[fromKey];
            } else {
              nextDraftsByThreadKey[fromKey] = nextSource;
            }
            if (shouldRemoveDraft(nextDestination)) {
              delete nextDraftsByThreadKey[toKey];
            } else {
              nextDraftsByThreadKey[toKey] = nextDestination;
            }
            return { draftsByThreadKey: nextDraftsByThreadKey };
          });
          syncComposerDraftMergeBaselineForKeys(get(), [fromKey, toKey]);
          cancelRedundantDebouncedDraftWrite(get());
          return "ok";
        },
        commitStashRestore: (input) => {
          const stateWithImports = get();
          const threadKey = resolveComposerDraftKey(stateWithImports, input.threadRef) ?? "";
          if (threadKey.length === 0) {
            return { status: "storage", writeFailed: false };
          }
          const preRestoreDrafts = { ...stateWithImports.draftsByThreadKey };
          if (input.draftBeforeRestore === undefined) {
            delete preRestoreDrafts[threadKey];
          } else {
            preRestoreDrafts[threadKey] = input.draftBeforeRestore;
          }
          const preRestoreState: ComposerDraftStoreState = {
            ...stateWithImports,
            draftsByThreadKey: preRestoreDrafts,
          };
          const existingBefore = input.draftBeforeRestore ?? createEmptyThreadDraft();
          const existingWithImports =
            stateWithImports.draftsByThreadKey[threadKey] ?? existingBefore;
          const existingPreviewUrls = new Set(
            existingBefore.images.map((image) => image.previewUrl),
          );
          const revokeNewImagePreviews = (
            imagesToRevoke: ReadonlyArray<ComposerImageAttachment>,
          ) => {
            for (const image of imagesToRevoke) {
              if (!existingPreviewUrls.has(image.previewUrl)) {
                revokeObjectPreviewUrl(image.previewUrl);
              }
            }
          };
          const revertMemoryToBeforeRestore = () => {
            revokeNewImagePreviews(input.stashedImages.map((entry) => entry.image));
            if (get().draftsByThreadKey[threadKey] !== input.draftBeforeRestore) {
              set((state) => {
                const nextDrafts = { ...state.draftsByThreadKey };
                if (input.draftBeforeRestore === undefined) {
                  delete nextDrafts[threadKey];
                } else {
                  nextDrafts[threadKey] = input.draftBeforeRestore;
                }
                return { draftsByThreadKey: nextDrafts };
              });
            }
            cancelRedundantDebouncedDraftWrite(get());
          };

          // Single final storage snapshot used for capacity, dedup, conflict detection, merge, and payload build.
          let storedState: PersistedComposerDraftStoreState | null = null;
          if (composerDraftStorageIsDurable) {
            const stored = readStoredComposerDraftState();
            if (stored.status === "error") {
              protectDeferredDraftConflict(threadKey, preRestoreState);
              revertMemoryToBeforeRestore();
              return { status: "storage", writeFailed: false };
            }
            if (stored.status === "ok") {
              storedState = stored.state;
            }
          }

          const preRestoreBaseline = composerDraftMergeBaseline;
          const effectiveBaseline = preRestoreBaseline ?? EMPTY_PERSISTED_DRAFT_STORE_STATE;
          const baseDraft =
            effectiveBaseline.draftsByThreadKey[threadKey] ?? EMPTY_PERSISTED_THREAD_DRAFT;
          const storedDraft =
            storedState?.draftsByThreadKey[threadKey] ?? EMPTY_PERSISTED_THREAD_DRAFT;
          const localBefore = partializeComposerDraftStoreState(preRestoreState);
          const localBeforeDraft =
            localBefore.draftsByThreadKey[threadKey] ?? EMPTY_PERSISTED_THREAD_DRAFT;

          let effectiveBeforeFiles: ComposerFileAttachment[] = [...existingBefore.files];
          let effectiveBeforeImages: ComposerImageAttachment[] = [...existingBefore.images];
          let effectiveBeforeNonPersistedIds: string[] = [...existingBefore.nonPersistedImageIds];
          let effectiveBeforePersistedById = new Map(
            existingBefore.persistedAttachments.map((record) => [record.id, record]),
          );
          if (
            composerDraftStorageIsDurable &&
            (storedState !== null || preRestoreBaseline !== null)
          ) {
            const mergedBeforeFiles = mergePersistedFiles(
              storedDraft.files ?? [],
              localBeforeDraft.files ?? [],
              baseDraft.files ?? [],
            );
            effectiveBeforeFiles = reconcileLiveFilesWithPersisted(
              existingBefore.files,
              mergedBeforeFiles,
            );
            const mergedBeforeAttachments = mergePersistedAttachments(
              storedDraft.attachments,
              localBeforeDraft.attachments,
              baseDraft.attachments,
            );
            const reconciledBeforeImages = reconcileLiveImagesWithPersisted(
              existingBefore.images,
              existingBefore.persistedAttachments,
              existingBefore.nonPersistedImageIds,
              mergedBeforeAttachments,
              { revokeReplacedBlobUrls: false },
            );
            effectiveBeforeImages = reconciledBeforeImages.images;
            effectiveBeforeNonPersistedIds = reconciledBeforeImages.nonPersistedImageIds;
            effectiveBeforePersistedById = new Map(
              reconciledBeforeImages.persistedAttachments.map((record) => [record.id, record]),
            );
          }

          const scopeKeys = expandCapacityScopeKeys(
            [threadKey],
            storedState?.draftsByThreadKey ?? {},
            preRestoreState.draftsByThreadKey,
          );
          const preMergedForCount =
            storedState !== null
              ? mergeComposerDraftStates(storedState, localBefore, effectiveBaseline)
              : localBefore;
          const otherScopeCount = scopeKeys.reduce((total, key) => {
            if (key === threadKey) return total;
            return (
              total +
              countMergedAttachmentsInScope(preMergedForCount, preRestoreState.draftsByThreadKey, [
                key,
              ])
            );
          }, 0);
          const currentThreadImageIds = new Set<string>([
            ...effectiveBeforeImages.map((image) => image.id),
            ...effectiveBeforePersistedById.keys(),
          ]);
          const currentThreadFileIds = new Set<string>(effectiveBeforeFiles.map((file) => file.id));
          const reservedCount = Math.max(0, input.reservedAttachments);
          let remainingNewSlots = Math.max(
            0,
            PROVIDER_SEND_TURN_MAX_ATTACHMENTS -
              otherScopeCount -
              reservedCount -
              (currentThreadImageIds.size + currentThreadFileIds.size),
          );

          const liveFiles: ComposerFileAttachment[] = [...effectiveBeforeFiles];
          const liveFileById = new Map(liveFiles.map((file) => [file.id, file]));
          const storedFileById = new Map((storedDraft.files ?? []).map((file) => [file.id, file]));
          const storedImageById = new Map(
            storedDraft.attachments.map((record) => [record.id, record]),
          );
          const takenIds = new Set<string>([
            ...liveFiles.map((file) => file.id),
            ...effectiveBeforeImages.map((image) => image.id),
            ...effectiveBeforePersistedById.keys(),
            ...storedFileById.keys(),
            ...storedImageById.keys(),
          ]);

          const acceptedNewFiles: ComposerFileAttachment[] = [];
          const replacedFiles = new Map<
            string,
            {
              readonly previous: ComposerFileAttachment;
              readonly next: ComposerFileAttachment;
            }
          >();
          const insertedFilesById = new Map<string, PersistedComposerDraftFileAttachment>();
          const replacedFilesByNextId = new Map<
            string,
            {
              readonly previousStored: PersistedComposerDraftFileAttachment | undefined;
              readonly next: PersistedComposerDraftFileAttachment;
            }
          >();
          const rejectedFiles: ComposerFileAttachment[] = [];
          const requiredVerifiedFiles: PersistedComposerDraftFileAttachment[] = [];
          const redundantUploadCandidates: Array<{
            readonly id: string;
            readonly attachmentId: string;
          }> = [];
          const unrestoredFileIds: string[] = [];

          const failConflict = () => {
            protectDeferredDraftConflict(threadKey, preRestoreState);
            revertMemoryToBeforeRestore();
            return { status: "storage" as const, writeFailed: false };
          };

          for (const { file: restored, expired } of input.stashedFiles) {
            const restoredPersisted = toPersistedComposerDraftFile(restored);
            const sameId = liveFileById.get(restored.id);
            if (sameId !== undefined) {
              const sameIdPersisted = toPersistedComposerDraftFile(sameId);
              const storedSameId = storedFileById.get(sameId.id);
              if (sameComposerFileIdentity(sameId, restored)) {
                if (
                  composerDraftStorageIsDurable &&
                  storedSameId !== undefined &&
                  !samePersistedComposerFile(storedSameId, sameIdPersisted)
                ) {
                  return failConflict();
                }
                if (storedSameId === undefined) {
                  insertedFilesById.set(sameId.id, sameIdPersisted);
                }
                requiredVerifiedFiles.push(sameIdPersisted);
                continue;
              }
              if (
                !expired &&
                composerFileNeedsReattach(sameId) &&
                composerFileMatchesReattachMarker(sameId, restored)
              ) {
                if (
                  composerDraftStorageIsDurable &&
                  storedSameId !== undefined &&
                  !samePersistedComposerFile(storedSameId, sameIdPersisted) &&
                  !samePersistedComposerFile(storedSameId, restoredPersisted)
                ) {
                  return failConflict();
                }
                const liveIndex = liveFiles.indexOf(sameId);
                if (liveIndex !== -1) liveFiles[liveIndex] = restored;
                liveFileById.set(restored.id, restored);
                replacedFiles.set(sameId.id, { previous: sameId, next: restored });
                if (storedSameId === undefined) {
                  insertedFilesById.set(restored.id, restoredPersisted);
                } else {
                  replacedFilesByNextId.set(restored.id, {
                    previousStored: storedSameId,
                    next: restoredPersisted,
                  });
                }
                requiredVerifiedFiles.push(restoredPersisted);
                continue;
              }
              if (
                !expired &&
                sameId.file !== null &&
                sameId.uploadedAttachmentId === undefined &&
                sameId.name === restored.name &&
                sameId.mimeType === restored.mimeType &&
                sameId.sizeBytes === restored.sizeBytes &&
                Equal.equals(sameId.source, restored.source)
              ) {
                const updatedSameId: ComposerFileAttachment = {
                  ...sameId,
                  ...(restored.uploadedAttachmentId !== undefined &&
                  restored.uploadEnvironmentId !== undefined
                    ? {
                        uploadedAttachmentId: restored.uploadedAttachmentId,
                        uploadEnvironmentId: restored.uploadEnvironmentId,
                      }
                    : {}),
                };
                const updatedPersisted = toPersistedComposerDraftFile(updatedSameId);
                if (
                  composerDraftStorageIsDurable &&
                  storedSameId !== undefined &&
                  !samePersistedComposerFile(storedSameId, sameIdPersisted) &&
                  !samePersistedComposerFile(storedSameId, updatedPersisted)
                ) {
                  return failConflict();
                }
                const liveIndex = liveFiles.indexOf(sameId);
                if (liveIndex !== -1) liveFiles[liveIndex] = updatedSameId;
                liveFileById.set(updatedSameId.id, updatedSameId);
                replacedFiles.set(sameId.id, { previous: sameId, next: updatedSameId });
                if (storedSameId === undefined) {
                  insertedFilesById.set(updatedSameId.id, updatedPersisted);
                } else {
                  replacedFilesByNextId.set(updatedSameId.id, {
                    previousStored: storedSameId,
                    next: updatedPersisted,
                  });
                }
                requiredVerifiedFiles.push(updatedPersisted);
                continue;
              }
              if (
                expired &&
                !composerFileNeedsReattach(sameId) &&
                composerFileMatchesReattachMarker(restored, sameId)
              ) {
                if (
                  composerDraftStorageIsDurable &&
                  storedSameId !== undefined &&
                  !samePersistedComposerFile(storedSameId, sameIdPersisted)
                ) {
                  return failConflict();
                }
                if (storedSameId === undefined) {
                  insertedFilesById.set(sameId.id, sameIdPersisted);
                }
                requiredVerifiedFiles.push(sameIdPersisted);
                continue;
              }
              return failConflict();
            }

            const identitySurvivor = liveFiles.find((candidate) =>
              sameComposerFileIdentity(candidate, restored),
            );
            if (identitySurvivor !== undefined) {
              const survivorPersisted = toPersistedComposerDraftFile(identitySurvivor);
              const storedSurvivor = storedFileById.get(identitySurvivor.id);
              if (
                composerDraftStorageIsDurable &&
                storedSurvivor !== undefined &&
                !samePersistedComposerFile(storedSurvivor, survivorPersisted)
              ) {
                return failConflict();
              }
              if (storedSurvivor === undefined) {
                insertedFilesById.set(identitySurvivor.id, survivorPersisted);
              }
              requiredVerifiedFiles.push(survivorPersisted);
              unrestoredFileIds.push(restored.id);
              continue;
            }

            const reattachMarker = liveFiles.find(
              (candidate) =>
                composerFileNeedsReattach(candidate) &&
                !replacedFiles.has(candidate.id) &&
                composerFileMatchesReattachMarker(candidate, restored),
            );
            if (reattachMarker !== undefined) {
              if (expired) {
                const markerPersisted = toPersistedComposerDraftFile(reattachMarker);
                const storedMarker = storedFileById.get(reattachMarker.id);
                if (storedMarker === undefined) {
                  insertedFilesById.set(reattachMarker.id, markerPersisted);
                }
                requiredVerifiedFiles.push(markerPersisted);
                unrestoredFileIds.push(restored.id);
                continue;
              }
              if (takenIds.has(restored.id)) {
                return failConflict();
              }
              const storedAtRestoredId = storedFileById.get(restored.id);
              if (
                composerDraftStorageIsDurable &&
                storedAtRestoredId !== undefined &&
                !samePersistedComposerFile(storedAtRestoredId, restoredPersisted)
              ) {
                return failConflict();
              }
              const markerIndex = liveFiles.indexOf(reattachMarker);
              if (markerIndex !== -1) liveFiles[markerIndex] = restored;
              liveFileById.delete(reattachMarker.id);
              liveFileById.set(restored.id, restored);
              takenIds.add(restored.id);
              replacedFiles.set(reattachMarker.id, { previous: reattachMarker, next: restored });
              replacedFilesByNextId.set(restored.id, {
                previousStored: storedFileById.get(reattachMarker.id),
                next: restoredPersisted,
              });
              requiredVerifiedFiles.push(restoredPersisted);
              continue;
            }

            if (takenIds.has(restored.id)) {
              const storedSameId = storedFileById.get(restored.id);
              if (
                storedSameId === undefined ||
                !samePersistedComposerFile(storedSameId, restoredPersisted)
              ) {
                return failConflict();
              }
            }
            if (remainingNewSlots <= 0) {
              rejectedFiles.push(restored);
              continue;
            }
            remainingNewSlots -= 1;
            acceptedNewFiles.push(restored);
            liveFiles.push(restored);
            liveFileById.set(restored.id, restored);
            takenIds.add(restored.id);
            if (!storedFileById.has(restored.id)) {
              insertedFilesById.set(restored.id, restoredPersisted);
            }
            requiredVerifiedFiles.push(restoredPersisted);
          }

          const liveImages: ComposerImageAttachment[] = [...effectiveBeforeImages];
          const liveImageById = new Map(liveImages.map((image) => [image.id, image]));
          const nextPersistedById = new Map(effectiveBeforePersistedById);
          const acceptedNewImages: ComposerImageAttachment[] = [];
          const rejectedImages: ComposerImageAttachment[] = [];
          const persistedToWrite: PersistedComposerImageAttachment[] = [];
          const insertedImagesById = new Map<string, PersistedComposerImageAttachment>();
          const requiredVerifiedImages: PersistedComposerImageAttachment[] = [];
          const usedStashedImages = new Set<ComposerImageAttachment>();

          for (const { image, persisted: record } of input.stashedImages) {
            if (liveFileById.has(record.id) || storedFileById.has(record.id)) {
              return failConflict();
            }
            const storedSameId = storedImageById.get(record.id);
            const liveSameId = liveImageById.get(record.id);
            if (storedSameId !== undefined) {
              if (!samePersistedComposerAttachment(storedSameId, record)) {
                return failConflict();
              }
              if (liveSameId !== undefined) {
                const livePersisted = nextPersistedById.get(record.id);
                if (
                  composerImageDedupKey(liveSameId) !== composerImageDedupKey(image) ||
                  !Equal.equals(liveSameId.source, record.source) ||
                  (livePersisted !== undefined &&
                    !samePersistedComposerAttachment(livePersisted, record))
                ) {
                  return failConflict();
                }
              } else {
                if (remainingNewSlots <= 0) {
                  rejectedImages.push(image);
                  continue;
                }
                remainingNewSlots -= 1;
                acceptedNewImages.push(image);
                usedStashedImages.add(image);
                liveImages.push(image);
                liveImageById.set(image.id, image);
              }
              nextPersistedById.set(record.id, record);
              persistedToWrite.push(record);
              requiredVerifiedImages.push(record);
              continue;
            }
            const imageDedupKey = composerImageDedupKey(image);
            if (liveSameId !== undefined) {
              const livePersisted = nextPersistedById.get(record.id);
              if (
                composerImageDedupKey(liveSameId) !== imageDedupKey ||
                !Equal.equals(liveSameId.source, record.source) ||
                (livePersisted !== undefined &&
                  !samePersistedComposerAttachment(livePersisted, record))
              ) {
                return failConflict();
              }
              // Prefer an already-durably-saved equivalent photo before scheduling a quota write.
              const savedEquivalent = liveImages.find((candidate) => {
                const storedCand = storedImageById.get(candidate.id);
                return (
                  storedCand !== undefined &&
                  samePersistedImageContent(storedCand, record) &&
                  composerImageDedupKey(candidate) === imageDedupKey &&
                  Equal.equals(candidate.source, record.source)
                );
              });
              if (savedEquivalent !== undefined) {
                const storedCand = storedImageById.get(savedEquivalent.id)!;
                nextPersistedById.set(storedCand.id, storedCand);
                requiredVerifiedImages.push(storedCand);
                continue;
              }
              // Same ID and matching bytes, but not yet durably persisted in storage: persist & verify before taking stash.
              nextPersistedById.set(record.id, record);
              persistedToWrite.push(record);
              insertedImagesById.set(record.id, record);
              requiredVerifiedImages.push(record);
              continue;
            }

            // Prefer an already-durably-saved equivalent photo before unsaved candidates.
            const savedEquivalent = liveImages.find((candidate) => {
              const storedCand = storedImageById.get(candidate.id);
              return (
                storedCand !== undefined &&
                samePersistedImageContent(storedCand, record) &&
                composerImageDedupKey(candidate) === imageDedupKey &&
                Equal.equals(candidate.source, record.source)
              );
            });
            if (savedEquivalent !== undefined) {
              const storedCand = storedImageById.get(savedEquivalent.id)!;
              nextPersistedById.set(storedCand.id, storedCand);
              requiredVerifiedImages.push(storedCand);
              continue;
            }
            const plannedEquivalent = persistedToWrite.find((candidate) =>
              samePersistedImageContent(candidate, record),
            );
            if (plannedEquivalent !== undefined) {
              requiredVerifiedImages.push(plannedEquivalent);
              continue;
            }
            const unsavedEquivalent = liveImages.find((candidate) => {
              if (composerImageDedupKey(candidate) !== imageDedupKey) return false;
              if (!Equal.equals(candidate.source, record.source)) return false;
              const storedCand = storedImageById.get(candidate.id);
              if (storedCand !== undefined && !samePersistedImageContent(storedCand, record)) {
                return false;
              }
              const livePersisted = nextPersistedById.get(candidate.id);
              if (
                livePersisted !== undefined &&
                !samePersistedImageContent(livePersisted, record)
              ) {
                return false;
              }
              return true;
            });
            if (unsavedEquivalent !== undefined) {
              const survivorRecord: PersistedComposerImageAttachment = {
                ...record,
                id: unsavedEquivalent.id,
              };
              nextPersistedById.set(survivorRecord.id, survivorRecord);
              persistedToWrite.push(survivorRecord);
              if (!storedImageById.has(survivorRecord.id)) {
                insertedImagesById.set(survivorRecord.id, survivorRecord);
              }
              requiredVerifiedImages.push(survivorRecord);
              continue;
            }

            if (remainingNewSlots <= 0) {
              rejectedImages.push(image);
              continue;
            }
            remainingNewSlots -= 1;
            acceptedNewImages.push(image);
            usedStashedImages.add(image);
            liveImages.push(image);
            liveImageById.set(image.id, image);
            takenIds.add(record.id);
            nextPersistedById.set(record.id, record);
            persistedToWrite.push(record);
            insertedImagesById.set(record.id, record);
            requiredVerifiedImages.push(record);
          }

          if (rejectedFiles.length > 0 || rejectedImages.length > 0) {
            revertMemoryToBeforeRestore();
            return { status: "limit", rejectedFiles, rejectedImages };
          }

          const priorDisplacedDelta = pendingDisplacedPromptDeltas.get(threadKey);
          const hasMatchingPriorDisplacedDelta =
            priorDisplacedDelta !== undefined &&
            priorDisplacedDelta.expectedPrompt === input.localPromptBeforeRestore;
          let basePrompt = input.localPromptBeforeRestore;
          if (composerDraftStorageIsDurable && storedDraft.prompt !== baseDraft.prompt) {
            const mergedBase = mergeConcurrentPromptText(
              storedDraft.prompt,
              hasMatchingPriorDisplacedDelta
                ? priorDisplacedDelta.localPromptBeforeDelta
                : input.localPromptBeforeRestore,
              baseDraft.prompt,
            );
            basePrompt = hasMatchingPriorDisplacedDelta
              ? priorDisplacedDelta.answers.reduce(
                  (prompt, answer) => carryDisplacedCustomAnswerIntoPrompt(prompt, answer),
                  mergedBase,
                )
              : mergedBase;
          }
          if (replacedFiles.size > 0) {
            basePrompt = replaceComposerContextReferences(basePrompt, (occurrence) => {
              const original = effectiveBeforeFiles.find(
                (file) => fileContextReference(file).contextId === occurrence.contextId,
              );
              const replacement = original ? replacedFiles.get(original.id)?.next : undefined;
              return replacement
                ? formatInlineContextReference(fileContextReference(replacement))
                : occurrence.source;
            });
          }

          const nextImageIds = new Set(liveImages.map((image) => image.id));
          let finalRestoredPrompt = input.restoredPrompt;
          for (const id of unrestoredFileIds) {
            finalRestoredPrompt = removeInlineContextReference(
              finalRestoredPrompt,
              toKindScopedComposerContextId("file", id),
            ).prompt;
          }
          for (const { persisted: record } of input.stashedImages) {
            if (nextImageIds.has(record.id)) continue;
            finalRestoredPrompt = removeInlineContextReference(
              finalRestoredPrompt,
              toKindScopedComposerContextId("image", record.id),
            ).prompt;
          }

          let nextPrompt =
            finalRestoredPrompt.length === 0
              ? basePrompt
              : basePrompt.trim().length > 0
                ? `${basePrompt.replace(/\s+$/, "")}\n\n${finalRestoredPrompt}`
                : finalRestoredPrompt;
          const acceptedFiles = [
            ...[...replacedFiles.values()].map((entry) => entry.next),
            ...acceptedNewFiles,
          ];
          if (acceptedFiles.length > 0) {
            nextPrompt = ensureInlineContextReferences(
              nextPrompt,
              acceptedFiles.map(fileContextReference),
            );
          }

          const baseInlineContexts = mergeLiveInlineContextsWithStored({
            prompt: nextPrompt,
            local: existingWithImports,
            stored: composerDraftStorageIsDurable ? storedDraft : undefined,
            baseline: composerDraftStorageIsDurable ? baseDraft : undefined,
          });
          const restoredContextIdSet = new Set(input.restoredContextIds ?? []);
          const beforeTerminalIds = new Set(existingBefore.terminalContexts.map((c) => c.id));
          const beforePreviewIds = new Set(existingBefore.previewAnnotations.map((a) => a.id));
          const beforeReviewIds = new Set(existingBefore.reviewComments.map((c) => c.id));
          const beforeThreadIds = new Set(existingBefore.threadContexts.map((r) => r.contextId));
          const beforeEnvIds = new Set(existingBefore.environmentContexts.map((r) => r.contextId));
          const ensureRestoredItems = <T>(
            mergedList: ReadonlyArray<T>,
            importedList: ReadonlyArray<T>,
            getKey: (item: T) => string,
            isRestored: (item: T) => boolean,
          ): { readonly merged: T[]; readonly restored: T[] } => {
            const restored = importedList.filter(isRestored);
            if (restored.length === 0) {
              return { merged: [...mergedList], restored: [] };
            }
            const seen = new Set(mergedList.map(getKey));
            const merged = [...mergedList];
            for (const item of restored) {
              const key = getKey(item);
              if (seen.has(key)) continue;
              seen.add(key);
              merged.push(item);
            }
            return { merged, restored };
          };
          const terminalMerge = ensureRestoredItems(
            baseInlineContexts.terminalContexts,
            existingWithImports.terminalContexts,
            (c) => c.id,
            (c) =>
              !beforeTerminalIds.has(c.id) ||
              restoredContextIdSet.has(toKindScopedComposerContextId("terminal", c.id)),
          );
          const previewMerge = ensureRestoredItems(
            baseInlineContexts.previewAnnotations,
            existingWithImports.previewAnnotations,
            (a) => a.id,
            (a) =>
              !beforePreviewIds.has(a.id) ||
              restoredContextIdSet.has(previewAnnotationContextId(a.id)),
          );
          const reviewMerge = ensureRestoredItems(
            baseInlineContexts.reviewComments,
            existingWithImports.reviewComments,
            (c) => c.id,
            (c) =>
              !beforeReviewIds.has(c.id) || restoredContextIdSet.has(reviewCommentContextId(c.id)),
          );
          const threadMerge = ensureRestoredItems(
            baseInlineContexts.threadContexts,
            existingWithImports.threadContexts,
            (r) => r.contextId,
            (r) => !beforeThreadIds.has(r.contextId) || restoredContextIdSet.has(r.contextId),
          );
          const envMerge = ensureRestoredItems(
            baseInlineContexts.environmentContexts,
            existingWithImports.environmentContexts,
            (r) => r.contextId,
            (r) => !beforeEnvIds.has(r.contextId) || restoredContextIdSet.has(r.contextId),
          );
          const mergedInlineContexts = {
            terminalContexts: terminalMerge.merged,
            previewAnnotations: previewMerge.merged,
            reviewComments: reviewMerge.merged,
            threadContexts: threadMerge.merged,
            environmentContexts: envMerge.merged,
          };
          const effectiveBeforeReplyTo =
            composerDraftStorageIsDurable &&
            (storedState !== null || preRestoreBaseline !== null) &&
            Equal.equals(existingBefore.replyTo, baseDraft.replyTo ?? null)
              ? (storedDraft.replyTo ?? null)
              : existingBefore.replyTo;
          const nextReplyTo =
            effectiveBeforeReplyTo !== null ? effectiveBeforeReplyTo : input.candidateReplyTo;
          const localModelChanged =
            !Equal.equals(
              localBeforeDraft.modelSelectionByProvider,
              baseDraft.modelSelectionByProvider,
            ) ||
            !Equal.equals(localBeforeDraft.activeProvider, baseDraft.activeProvider) ||
            !Equal.equals(
              localBeforeDraft.modelSelectionExplicit,
              baseDraft.modelSelectionExplicit,
            );
          const useStoredModel =
            composerDraftStorageIsDurable &&
            (storedState !== null || preRestoreBaseline !== null) &&
            !localModelChanged;
          const nextModelSelectionByProvider = useStoredModel
            ? (storedDraft.modelSelectionByProvider ?? {})
            : existingWithImports.modelSelectionByProvider;
          const nextActiveProvider = useStoredModel
            ? (normalizeProviderInstanceId(storedDraft.activeProvider) ?? null)
            : existingWithImports.activeProvider;
          const nextModelSelectionExplicit = useStoredModel
            ? storedDraft.modelSelectionExplicit
            : existingWithImports.modelSelectionExplicit;
          const nextRuntimeMode =
            composerDraftStorageIsDurable &&
            (storedState !== null || preRestoreBaseline !== null) &&
            Equal.equals(localBeforeDraft.runtimeMode, baseDraft.runtimeMode)
              ? (storedDraft.runtimeMode ?? null)
              : existingWithImports.runtimeMode;
          const nextInteractionMode =
            composerDraftStorageIsDurable &&
            (storedState !== null || preRestoreBaseline !== null) &&
            Equal.equals(localBeforeDraft.interactionMode, baseDraft.interactionMode)
              ? (storedDraft.interactionMode ?? null)
              : existingWithImports.interactionMode;

          const {
            modelSelectionExplicit: _ignoredModelSelectionExplicit,
            ...restExistingWithImports
          } = existingWithImports;
          const nextDraft: ComposerThreadDraftState = {
            ...restExistingWithImports,
            prompt: nextPrompt,
            files: liveFiles,
            images: liveImages,
            persistedAttachments: [...nextPersistedById.values()],
            nonPersistedImageIds: effectiveBeforeNonPersistedIds.filter(
              (id) => !nextPersistedById.has(id),
            ),
            ...mergedInlineContexts,
            replyTo: nextReplyTo,
            modelSelectionByProvider: nextModelSelectionByProvider,
            activeProvider: nextActiveProvider,
            ...(nextModelSelectionExplicit !== undefined
              ? { modelSelectionExplicit: nextModelSelectionExplicit }
              : {}),
            runtimeMode: nextRuntimeMode,
            interactionMode: nextInteractionMode,
          };

          let committedPersistedDraft: PersistedComposerThreadDraftState | undefined;
          if (composerDraftStorageIsDurable) {
            const proposedDraftsByThreadKey = { ...preRestoreState.draftsByThreadKey };
            if (shouldRemoveDraft(nextDraft)) {
              delete proposedDraftsByThreadKey[threadKey];
            } else {
              proposedDraftsByThreadKey[threadKey] = nextDraft;
            }
            const proposedState: ComposerDraftStoreState = {
              ...preRestoreState,
              draftsByThreadKey: proposedDraftsByThreadKey,
            };
            const intendedPersisted =
              partializeComposerDraftStoreState(proposedState).draftsByThreadKey[threadKey];
            // Explicit stash restoration already merged storedDraft + local edits + restored stash
            // for threadKey; anchor threadKey's merge baseline to storedState so another tab's
            // earlier clear of the same draft never wipes out the freshly restored content.
            const restoreBaselineDrafts = { ...effectiveBaseline.draftsByThreadKey };
            const storedThreadDraft = storedState?.draftsByThreadKey[threadKey];
            if (storedThreadDraft === undefined) {
              delete restoreBaselineDrafts[threadKey];
            } else {
              restoreBaselineDrafts[threadKey] = storedThreadDraft;
            }
            const restoreBaseline: PersistedComposerDraftStoreState = {
              ...effectiveBaseline,
              draftsByThreadKey: restoreBaselineDrafts,
            };
            const requiredTransfers: RequiredTransferAttachment[] = persistedToWrite.map(
              (record) => ({
                sourceKey: threadKey,
                sourceRecord: record,
                record,
              }),
            );
            const persistResult = tryPersistComposerDraftStateDirectly(proposedState, {
              skipFlush: true,
              storedStateOverride: storedState,
              baselineOverride: restoreBaseline,
              ...(acceptedNewFiles.length > 0 || acceptedNewImages.length > 0
                ? {
                    capacityLimit: {
                      scopeKeys,
                      reservedCount,
                      maxAttachments: PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
                    },
                  }
                : {}),
              ...(requiredTransfers.length > 0
                ? { requiredAttachments: { threadKey, transfers: requiredTransfers } }
                : {}),
              ...(hasMatchingPriorDisplacedDelta
                ? { consumedDisplacedPromptDeltaKeys: new Set([threadKey]) }
                : {}),
            });
            if (!persistResult.ok) {
              protectDeferredDraftConflict(threadKey, preRestoreState);
              revertMemoryToBeforeRestore();
              return persistResult.reason === "limit"
                ? { status: "limit", rejectedFiles: [], rejectedImages: [] }
                : { status: "storage", writeFailed: persistResult.reason === "storage" };
            }

            const readback = readStoredComposerDraftState();
            const expectedPersisted = persistResult.state.draftsByThreadKey[threadKey];
            const storedAfter =
              readback.status === "ok" ? readback.state.draftsByThreadKey[threadKey] : undefined;
            const intendedContentPresent =
              intendedPersisted === undefined
                ? storedAfter === undefined
                : storedAfter !== undefined &&
                  storedAfter.prompt === nextPrompt &&
                  requiredVerifiedFiles.every((file) =>
                    (storedAfter.files ?? []).some((candidate) =>
                      samePersistedComposerFile(candidate, file),
                    ),
                  ) &&
                  requiredVerifiedImages.every((record) =>
                    storedAfter.attachments.some((candidate) =>
                      samePersistedComposerAttachment(candidate, record),
                    ),
                  ) &&
                  terminalMerge.restored.every((context) =>
                    (storedAfter.terminalContexts ?? []).some((candidate) =>
                      Equal.equals(candidate, {
                        id: context.id,
                        threadId: context.threadId,
                        createdAt: context.createdAt,
                        terminalId: context.terminalId,
                        terminalLabel: context.terminalLabel,
                        lineStart: context.lineStart,
                        lineEnd: context.lineEnd,
                        text: context.text,
                      }),
                    ),
                  ) &&
                  previewMerge.restored.every((annotation) =>
                    (storedAfter.previewAnnotations ?? []).some((candidate) =>
                      Equal.equals(candidate, annotation),
                    ),
                  ) &&
                  reviewMerge.restored.every((comment) =>
                    (storedAfter.reviewComments ?? []).some((candidate) =>
                      Equal.equals(candidate, comment),
                    ),
                  ) &&
                  threadMerge.restored.every((record) =>
                    (storedAfter.threadContexts ?? []).some((candidate) =>
                      Equal.equals(candidate, record),
                    ),
                  ) &&
                  envMerge.restored.every((record) =>
                    (storedAfter.environmentContexts ?? []).some((candidate) =>
                      Equal.equals(candidate, record),
                    ),
                  ) &&
                  (nextReplyTo === null || Equal.equals(storedAfter.replyTo, nextReplyTo));
            const verified =
              readback.status !== "error" &&
              intendedContentPresent &&
              (expectedPersisted === undefined
                ? storedAfter === undefined
                : storedAfter !== undefined &&
                  storedAfter.prompt === expectedPersisted.prompt &&
                  Equal.equals(
                    storedAfter.terminalContexts ?? [],
                    expectedPersisted.terminalContexts ?? [],
                  ) &&
                  Equal.equals(
                    storedAfter.previewAnnotations ?? [],
                    expectedPersisted.previewAnnotations ?? [],
                  ) &&
                  Equal.equals(
                    storedAfter.reviewComments ?? [],
                    expectedPersisted.reviewComments ?? [],
                  ) &&
                  Equal.equals(
                    storedAfter.threadContexts ?? [],
                    expectedPersisted.threadContexts ?? [],
                  ) &&
                  Equal.equals(
                    storedAfter.environmentContexts ?? [],
                    expectedPersisted.environmentContexts ?? [],
                  ) &&
                  Equal.equals(storedAfter.replyTo, expectedPersisted.replyTo));

            if (!verified) {
              // Exact-record-matching rollback: only revert newly inserted/replaced records that still match what we wrote.
              const storedTerminalIds = new Set(
                (storedDraft.terminalContexts ?? []).map((c) => c.id),
              );
              const storedPreviewIds = new Set(
                (storedDraft.previewAnnotations ?? []).map((a) => a.id),
              );
              const storedReviewIds = new Set((storedDraft.reviewComments ?? []).map((c) => c.id));
              const storedThreadIds = new Set(
                (storedDraft.threadContexts ?? []).map((r) => r.contextId),
              );
              const storedEnvIds = new Set(
                (storedDraft.environmentContexts ?? []).map((r) => r.contextId),
              );
              const insertedTerminalById = new Map(
                (expectedPersisted?.terminalContexts ?? [])
                  .filter((c) => !storedTerminalIds.has(c.id))
                  .map((c) => [c.id, c]),
              );
              const insertedPreviewById = new Map(
                (expectedPersisted?.previewAnnotations ?? [])
                  .filter((a) => !storedPreviewIds.has(a.id))
                  .map((a) => [a.id, a]),
              );
              const insertedReviewById = new Map(
                (expectedPersisted?.reviewComments ?? [])
                  .filter((c) => !storedReviewIds.has(c.id))
                  .map((c) => [c.id, c]),
              );
              const insertedThreadById = new Map(
                (expectedPersisted?.threadContexts ?? [])
                  .filter((r) => !storedThreadIds.has(r.contextId))
                  .map((r) => [r.contextId, r]),
              );
              const insertedEnvById = new Map(
                (expectedPersisted?.environmentContexts ?? [])
                  .filter((r) => !storedEnvIds.has(r.contextId))
                  .map((r) => [r.contextId, r]),
              );
              const addedReplyTo =
                input.candidateReplyTo !== null &&
                Equal.equals(nextReplyTo, input.candidateReplyTo) &&
                !Equal.equals(storedDraft.replyTo, input.candidateReplyTo)
                  ? input.candidateReplyTo
                  : null;
              const writtenPrompt = expectedPersisted?.prompt;
              const currentStored = readStoredComposerDraftState();
              if (currentStored.status === "ok") {
                const currentStoredDraft = currentStored.state.draftsByThreadKey[threadKey];
                if (currentStoredDraft !== undefined) {
                  const rolledPrompt =
                    writtenPrompt !== undefined && currentStoredDraft.prompt === writtenPrompt
                      ? storedDraft.prompt
                      : currentStoredDraft.prompt;
                  const rolledAttachments = currentStoredDraft.attachments.filter((attachment) => {
                    const inserted = insertedImagesById.get(attachment.id);
                    return (
                      inserted === undefined ||
                      !samePersistedComposerAttachment(attachment, inserted)
                    );
                  });
                  const rolledFiles: PersistedComposerDraftFileAttachment[] = [];
                  for (const file of currentStoredDraft.files ?? []) {
                    const inserted = insertedFilesById.get(file.id);
                    if (inserted !== undefined && samePersistedComposerFile(file, inserted)) {
                      continue;
                    }
                    const replacement = replacedFilesByNextId.get(file.id);
                    if (
                      replacement !== undefined &&
                      samePersistedComposerFile(file, replacement.next)
                    ) {
                      if (replacement.previousStored !== undefined) {
                        rolledFiles.push(replacement.previousStored);
                      }
                      continue;
                    }
                    rolledFiles.push(file);
                  }
                  const rolledTerminal = (currentStoredDraft.terminalContexts ?? []).filter((c) => {
                    const inserted = insertedTerminalById.get(c.id);
                    return inserted === undefined || !Equal.equals(c, inserted);
                  });
                  const rolledPreview = (currentStoredDraft.previewAnnotations ?? []).filter(
                    (a) => {
                      const inserted = insertedPreviewById.get(a.id);
                      return inserted === undefined || !Equal.equals(a, inserted);
                    },
                  );
                  const rolledReview = (currentStoredDraft.reviewComments ?? []).filter((c) => {
                    const inserted = insertedReviewById.get(c.id);
                    return inserted === undefined || !Equal.equals(c, inserted);
                  });
                  const rolledThread = (currentStoredDraft.threadContexts ?? []).filter((r) => {
                    const inserted = insertedThreadById.get(r.contextId);
                    return inserted === undefined || !Equal.equals(r, inserted);
                  });
                  const rolledEnv = (currentStoredDraft.environmentContexts ?? []).filter((r) => {
                    const inserted = insertedEnvById.get(r.contextId);
                    return inserted === undefined || !Equal.equals(r, inserted);
                  });
                  const {
                    files: _f,
                    terminalContexts: _t,
                    previewAnnotations: _p,
                    reviewComments: _r,
                    threadContexts: _th,
                    environmentContexts: _e,
                    replyTo: currentStoredReply,
                    ...restStoredDraft
                  } = currentStoredDraft;
                  const nextStoredReply =
                    addedReplyTo !== null && Equal.equals(currentStoredReply, addedReplyTo)
                      ? undefined
                      : currentStoredReply;
                  const rolledDraft: PersistedComposerThreadDraftState = {
                    ...restStoredDraft,
                    prompt: rolledPrompt,
                    attachments: rolledAttachments,
                    ...(rolledFiles.length > 0 ? { files: rolledFiles } : {}),
                    ...(rolledTerminal.length > 0 ? { terminalContexts: rolledTerminal } : {}),
                    ...(rolledPreview.length > 0 ? { previewAnnotations: rolledPreview } : {}),
                    ...(rolledReview.length > 0 ? { reviewComments: rolledReview } : {}),
                    ...(rolledThread.length > 0 ? { threadContexts: rolledThread } : {}),
                    ...(rolledEnv.length > 0 ? { environmentContexts: rolledEnv } : {}),
                    ...(nextStoredReply !== undefined ? { replyTo: nextStoredReply } : {}),
                  };
                  const rolledDrafts = { ...currentStored.state.draftsByThreadKey };
                  if (isPersistedThreadDraftEmpty(rolledDraft)) {
                    delete rolledDrafts[threadKey];
                  } else {
                    rolledDrafts[threadKey] = rolledDraft;
                  }
                  const rolledState: PersistedComposerDraftStoreState = {
                    ...currentStored.state,
                    draftsByThreadKey: rolledDrafts,
                  };
                  try {
                    const text = JSON.stringify({
                      state: rolledState,
                      version: COMPOSER_DRAFT_STORAGE_VERSION,
                    });
                    composerDraftBaseStorage.setItem(COMPOSER_DRAFT_STORAGE_KEY, text);
                    composerDraftLastWrite = { text, merged: rolledState };
                  } catch {
                    // Storage unavailable; keep pre-restore baseline and leave stored state as-is.
                  }
                }
              }
              composerDraftMergeBaseline = preRestoreBaseline;
              protectDeferredDraftConflict(threadKey, preRestoreState);
              revertMemoryToBeforeRestore();
              return { status: "storage", writeFailed: false };
            }
            committedPersistedDraft = persistResult.state.draftsByThreadKey[threadKey];
          }

          for (const { image } of input.stashedImages) {
            if (!usedStashedImages.has(image) && !existingPreviewUrls.has(image.previewUrl)) {
              revokeObjectPreviewUrl(image.previewUrl);
            }
          }
          pendingDisplacedPromptDeltas.delete(threadKey);
          deferredPreferStoredOnConflictByKey.delete(threadKey);
          const finalLiveDraft = composerDraftStorageIsDurable
            ? reconcileLiveDraftWithPersisted(nextDraft, committedPersistedDraft)
            : nextDraft;
          set((state) => {
            const nextDraftsByThreadKey = { ...state.draftsByThreadKey };
            if (shouldRemoveDraft(finalLiveDraft)) {
              delete nextDraftsByThreadKey[threadKey];
            } else {
              nextDraftsByThreadKey[threadKey] = finalLiveDraft;
            }
            return { draftsByThreadKey: nextDraftsByThreadKey };
          });
          syncComposerDraftMergeBaselineForKeys(get(), [threadKey]);
          cancelRedundantDebouncedDraftWrite(get());
          const retainedUploadIds = new Set(
            finalLiveDraft.files.flatMap((file) =>
              file.uploadedAttachmentId ? [file.uploadedAttachmentId] : [],
            ),
          );
          const redundantUploadsToRelease = redundantUploadCandidates.filter(
            (upload) => !retainedUploadIds.has(upload.attachmentId),
          );
          return {
            status: "ok",
            prompt: finalLiveDraft.prompt,
            redundantUploadsToRelease,
          };
        },
      };
    },
    {
      name: COMPOSER_DRAFT_STORAGE_KEY,
      version: COMPOSER_DRAFT_STORAGE_VERSION,
      storage: composerPersistStorage,
      migrate: migratePersistedComposerDraftStoreState,
      partialize: (state): ComposerPersistState => ({ capturedState: state }),
      merge: (persistedState, currentState) => {
        const normalizedPersisted =
          normalizeCurrentPersistedComposerDraftStoreState(persistedState);
        const draftsByThreadKey = Object.fromEntries(
          Object.entries(normalizedPersisted.draftsByThreadKey).map(([threadKey, draft]) => [
            threadKey,
            toHydratedThreadDraft(draft),
          ]),
        );
        const draftThreadsByThreadKey = Object.fromEntries(
          Object.entries(normalizedPersisted.draftThreadsByThreadKey).map(
            ([threadKey, draftThread]) => [threadKey, toHydratedDraftThreadState(draftThread)],
          ),
        ) as Record<string, DraftThreadState>;
        const mergedState: ComposerDraftStoreState = {
          ...currentState,
          draftsByThreadKey,
          draftThreadsByThreadKey,
          logicalProjectDraftThreadKeyByLogicalProjectKey:
            normalizedPersisted.logicalProjectDraftThreadKeyByLogicalProjectKey,
          stickyModelSelectionByProvider: normalizedPersisted.stickyModelSelectionByProvider ?? {},
          stickyOptionsByModelByProvider: normalizedPersisted.stickyOptionsByModelByProvider ?? {},
          stickyActiveProvider: normalizedPersisted.stickyActiveProvider ?? null,
        };
        composerDraftMergeBaseline = partializeComposerDraftStoreState(mergedState);
        composerDraftLastWrite = null;
        pendingDisplacedPromptDeltas.clear();
        deferredPreferStoredOnConflictByKey.clear();
        unverifiedMoveDestinationByPair.clear();
        return mergedState;
      },
    },
  ),
);

if (composerDraftMergeBaseline === null) {
  composerDraftMergeBaseline = partializeComposerDraftStoreState(composerDraftStore.getState());
}

export const useComposerDraftStore = composerDraftStore;

export function isComposerDraftStorageDurable(): boolean {
  return composerDraftStorageIsDurable;
}

export function flushComposerDraftPersistence(): void {
  try {
    composerDebouncedStorage.flush();
  } catch {
    clearPendingComposerDraftWrite();
  }
}

export function countComposerAttachmentsIncludingStored(
  targets: ReadonlyArray<ComposerThreadTarget>,
): number | null {
  const state = composerDraftStore.getState();
  const scopeKeys = [
    ...new Set(
      targets
        .map((target) => resolveComposerDraftKey(state, target))
        .filter((key): key is string => key !== null && key.length > 0),
    ),
  ];
  if (scopeKeys.length === 0) return 0;
  const local = partializeComposerDraftStoreState(state);
  const baseline = composerDraftMergeBaseline ?? EMPTY_PERSISTED_DRAFT_STORE_STATE;
  let merged = local;
  if (composerDraftStorageIsDurable) {
    const stored = readStoredComposerDraftState();
    if (stored.status === "error") {
      return null;
    }
    if (stored.status === "ok") {
      merged = mergeComposerDraftStates(stored.state, local, baseline);
    }
  }
  return countMergedAttachmentsInScope(merged, state.draftsByThreadKey, scopeKeys);
}

export function subscribeComposerDraftModelReconciliation(input: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly threadRefsAtom: Atom.Atom<ReadonlyArray<ScopedThreadRef>>;
  readonly threadShellAtom: (ref: ScopedThreadRef) => Atom.Atom<EnvironmentThreadShell | null>;
  readonly shellStateAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<AsyncResult.AsyncResult<EnvironmentShellState, unknown>>;
  readonly pendingThreadIdsAtom: (environmentId: EnvironmentId) => Atom.Atom<ReadonlySet<ThreadId>>;
}): () => void {
  const draftsAtom = Atom.make(composerDraftStore.getState());
  const unsubscribeDrafts = composerDraftStore.subscribe((state) =>
    input.registry.set(draftsAtom, state),
  );
  const threadKeysAtom = Atom.map(
    input.threadRefsAtom,
    (refs) => new Set(refs.map(scopedThreadKey)),
  );
  const matchesAtom = Atom.make((get) => {
    const state = get(draftsAtom);
    const threadKeys = get(threadKeysAtom);
    const matches: Array<readonly [string, ComposerThreadDraftState]> = [];
    for (const [key, draft] of Object.entries(state.draftsByThreadKey)) {
      // Local drafts can materialize a shell before their first turn is submitted.
      if (state.draftThreadsByThreadKey[key] || draft.activeProvider === null) continue;
      const ref = parseScopedThreadKey(key);
      const pick = draft.modelSelectionByProvider[draft.activeProvider];
      if (!ref || !pick || !threadKeys.has(key)) continue;
      const thread = get(input.threadShellAtom(ref));
      if (!thread || !draftModelPickMatchesThread(pick, thread.modelSelection)) continue;
      // The pick can match an old model while an earlier pick in flight still replaces it.
      if (get(input.pendingThreadIdsAtom(ref.environmentId)).has(ref.threadId)) continue;
      // Status and selection must come from the same emission; derived atoms can update apart.
      const shell = AsyncResult.getOrElse(get(input.shellStateAtom(ref.environmentId)), () => null);
      if (shell?.status !== "live") continue;
      const authoritativeThread = Option.getOrNull(shell.snapshot)?.threads.find(
        (candidate) => candidate.id === ref.threadId,
      );
      if (
        authoritativeThread &&
        draftModelPickMatchesThread(pick, authoritativeThread.modelSelection)
      ) {
        matches.push([key, draft]);
      }
    }
    return matches;
  });
  const unsubscribeMatches = input.registry.subscribe(
    matchesAtom,
    (matches) => {
      if (matches.length === 0) return;
      composerDraftStore.setState((state) => {
        const drafts = { ...state.draftsByThreadKey };
        for (const [key, matchedDraft] of matches) {
          if (drafts[key] !== matchedDraft) continue;
          const { modelSelectionExplicit: _explicit, ...retained } = matchedDraft;
          const draft = { ...retained, activeProvider: null, modelSelectionByProvider: {} };
          if (shouldRemoveDraft(draft)) delete drafts[key];
          else drafts[key] = draft;
        }
        return { draftsByThreadKey: drafts };
      });
    },
    { immediate: true },
  );
  return () => {
    unsubscribeMatches();
    unsubscribeDrafts();
  };
}

export function beginBackgroundDraftSubmissionByRef(threadRef: ScopedThreadRef): void {
  const threadKey = scopedThreadKey(threadRef);
  useComposerDraftStore.setState((state) => ({
    backgroundSubmissionThreadKeys: { ...state.backgroundSubmissionThreadKeys, [threadKey]: true },
  }));
}

export function clearBackgroundDraftSubmissionByRef(threadRef: ScopedThreadRef): void {
  const threadKey = scopedThreadKey(threadRef);
  useComposerDraftStore.setState((state) => {
    if (!state.backgroundSubmissionThreadKeys[threadKey]) {
      return state;
    }
    const backgroundSubmissionThreadKeys = { ...state.backgroundSubmissionThreadKeys };
    delete backgroundSubmissionThreadKeys[threadKey];
    return { backgroundSubmissionThreadKeys };
  });
}

export function clearComposerDraftsEnvironment(environmentId: EnvironmentId): void {
  useComposerDraftStore.setState((state) => {
    const removedThreadKeys = new Set<string>();

    for (const [threadKey, draftThread] of Object.entries(state.draftThreadsByThreadKey)) {
      if (draftThread.environmentId === environmentId) {
        removedThreadKeys.add(threadKey);
      }
    }
    const questionEnvPrefix = `${encodeURIComponent(JSON.stringify(environmentId))}:question-`;
    for (const threadKey of Object.keys(state.draftsByThreadKey)) {
      if (threadKey.startsWith(questionEnvPrefix)) {
        removedThreadKeys.add(threadKey);
        continue;
      }
      const ref = queuedRunEditThreadRef(threadKey) ?? parseScopedThreadKey(threadKey);
      if (ref?.environmentId === environmentId) {
        removedThreadKeys.add(threadKey);
      }
    }
    for (const [logicalProjectKey, threadKey] of Object.entries(
      state.logicalProjectDraftThreadKeyByLogicalProjectKey,
    )) {
      if (parseScopedProjectKey(logicalProjectKey)?.environmentId === environmentId) {
        removedThreadKeys.add(threadKey);
      }
    }

    const nextLogicalMappings = Object.fromEntries(
      Object.entries(state.logicalProjectDraftThreadKeyByLogicalProjectKey).filter(
        ([logicalProjectKey, threadKey]) =>
          parseScopedProjectKey(logicalProjectKey)?.environmentId !== environmentId &&
          !removedThreadKeys.has(threadKey),
      ),
    ) as Record<string, string>;
    const nextDraftThreads = Object.fromEntries(
      Object.entries(state.draftThreadsByThreadKey).filter(
        ([threadKey, draftThread]) =>
          draftThread.environmentId !== environmentId && !removedThreadKeys.has(threadKey),
      ),
    ) as Record<string, DraftThreadState>;
    const nextDrafts = Object.fromEntries(
      Object.entries(state.draftsByThreadKey).filter(([threadKey, draft]) => {
        if (!removedThreadKeys.has(threadKey)) {
          return true;
        }
        revokeDraftThreadPreviewUrls(draft);
        return false;
      }),
    ) as Record<string, ComposerThreadDraftState>;
    const nextBackgroundSubmissionThreadKeys = Object.fromEntries(
      Object.entries(state.backgroundSubmissionThreadKeys).filter(
        ([threadKey]) => parseScopedThreadKey(threadKey)?.environmentId !== environmentId,
      ),
    ) as Record<string, true>;
    const nextPromotedDraftRedirects = Object.fromEntries(
      Object.entries(state.promotedDraftRedirects).filter(
        ([, promotedTo]) => promotedTo.environmentId !== environmentId,
      ),
    ) as Record<string, ScopedThreadRef>;

    return {
      draftsByThreadKey: nextDrafts,
      draftThreadsByThreadKey: nextDraftThreads,
      logicalProjectDraftThreadKeyByLogicalProjectKey: nextLogicalMappings,
      backgroundSubmissionThreadKeys: nextBackgroundSubmissionThreadKeys,
      promotedDraftRedirects: nextPromotedDraftRedirects,
      rewindingThreadKeys: new Set(
        [...state.rewindingThreadKeys].filter(
          (threadKey) => parseScopedThreadKey(threadKey)?.environmentId !== environmentId,
        ),
      ),
    };
  });
  composerDebouncedStorage.flush();
}

export function useComposerThreadDraft(threadRef: ComposerThreadTarget): ComposerThreadDraftState {
  return useComposerDraftStore((state) => {
    return getComposerDraftState(state, threadRef) ?? EMPTY_THREAD_DRAFT;
  });
}

export function useThreadHasUnsentDraft(threadRef: ScopedThreadRef | null): boolean {
  return useComposerDraftStore((state) =>
    threadRef === null
      ? false
      : composerDraftHasUserContent(getComposerDraftState(state, threadRef)),
  );
}

export function useComposerDraftModelState(
  threadRef: ComposerThreadTarget,
): ComposerDraftModelState {
  return useComposerDraftStore(
    useShallow((state) => {
      const draft = getComposerDraftState(state, threadRef);
      return draft
        ? {
            activeProvider: draft.activeProvider,
            modelSelectionByProvider: draft.modelSelectionByProvider,
            modelSelectionExplicit: draft.modelSelectionExplicit === true,
          }
        : EMPTY_COMPOSER_DRAFT_MODEL_STATE;
    }),
  );
}

/** Threads a sent draft is launching into: from their shell's arrival until the server owns the send. */
export function usePromotingDraftThreadKeys(): ReadonlyArray<string> {
  return useComposerDraftStore(
    useShallow((state) =>
      Object.values(state.draftThreadsByThreadKey).flatMap((draft) =>
        draft.promotedTo ? [scopedThreadKey(draft.promotedTo)] : [],
      ),
    ),
  );
}

export function markPromotedDraftThreadByRef(threadRef: ScopedThreadRef): void {
  const draftStore = useComposerDraftStore.getState();
  for (const [draftId, draftThread] of Object.entries(draftStore.draftThreadsByThreadKey)) {
    if (
      draftThread.environmentId === threadRef.environmentId &&
      draftThread.threadId === threadRef.threadId
    ) {
      draftStore.markDraftThreadPromoting(DraftId.make(draftId), threadRef);
    }
  }
}

export function restoreFailedDraftThread(
  draftId: DraftId,
  draftThread: DraftThreadState,
  threadId: ThreadId,
): void {
  useComposerDraftStore.setState((state) => ({
    draftThreadsByThreadKey: {
      ...state.draftThreadsByThreadKey,
      [draftId]: {
        ...(state.draftThreadsByThreadKey[draftId] ?? draftThread),
        threadId,
        ...(threadId !== draftThread.threadId ? { createdAt: new Date().toISOString() } : {}),
        promotedTo: null,
      },
    },
  }));
}

export function finalizePromotedDraftThreadByRef(threadRef: ScopedThreadRef): void {
  const draftStore = useComposerDraftStore.getState();
  for (const [draftId, draftThread] of Object.entries(draftStore.draftThreadsByThreadKey)) {
    const promotedRef = draftThread.promotedTo;
    const matches = promotedRef
      ? promotedRef.environmentId === threadRef.environmentId &&
        promotedRef.threadId === threadRef.threadId
      : draftThread.environmentId === threadRef.environmentId &&
        draftThread.threadId === threadRef.threadId;
    if (matches) {
      const target = DraftId.make(draftId);
      draftStore.markDraftThreadPromoting(target, threadRef);
      draftStore.finalizePromotedDraftThread(target);
    }
  }
  clearBackgroundDraftSubmissionByRef(threadRef);
}

type DraftPromotionShell = Pick<EnvironmentThreadShell, "latestRun" | "latestUserMessageAt">;

/** The server owns a draft's send once its message persisted or its run started or stopped. */
export function resolveDraftPromotionNavigationTarget(input: {
  serverThreadRef: ScopedThreadRef | null;
  serverThread: DraftPromotionShell | null | undefined;
  backgroundSubmissionPending: boolean;
}): ScopedThreadRef | null {
  if (input.backgroundSubmissionPending) {
    return null;
  }
  const latestRun = input.serverThread?.latestRun ?? null;
  const runStarted = latestRun?.startedAt != null;
  const startupStopped =
    latestRun?.status === "failed" ||
    latestRun?.status === "interrupted" ||
    latestRun?.status === "cancelled";
  const messagePersisted = input.serverThread?.latestUserMessageAt != null;
  return runStarted || startupStopped || messagePersisted ? input.serverThreadRef : null;
}

/**
 * Drives every draft through promotion as server shells arrive: a draft whose reserved thread
 * appears on the server becomes promoting, and once the server owns its send (and any hero
 * transition has played) it finalizes into that thread. The draft route follows the redirect
 * that finalization records, so no route has to watch for these milestones.
 */
export function subscribeDraftThreadPromotion(input: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly threadRefsAtom: Atom.Atom<ReadonlyArray<ScopedThreadRef>>;
  readonly threadShellAtom: (ref: ScopedThreadRef) => Atom.Atom<DraftPromotionShell | null>;
}): () => void {
  // Only the promotion slices: prompt edits replace the store state on every keystroke.
  const promotionSlices = (state: ComposerDraftStoreState) => ({
    draftThreadsByThreadKey: state.draftThreadsByThreadKey,
    backgroundSubmissionThreadKeys: state.backgroundSubmissionThreadKeys,
  });
  const draftsAtom = Atom.make(promotionSlices(composerDraftStore.getState()));
  const unsubscribeDrafts = composerDraftStore.subscribe((state, previous) => {
    if (
      state.draftThreadsByThreadKey === previous.draftThreadsByThreadKey &&
      state.backgroundSubmissionThreadKeys === previous.backgroundSubmissionThreadKeys
    ) {
      return;
    }
    input.registry.set(draftsAtom, promotionSlices(state));
  });
  const threadKeysAtom = Atom.map(
    input.threadRefsAtom,
    (refs) => new Set(refs.map(scopedThreadKey)),
  );
  const milestonesAtom = Atom.make((get) => {
    const state = get(draftsAtom);
    const threadKeys = get(threadKeysAtom);
    const arrived: Array<readonly [DraftId, ScopedThreadRef]> = [];
    const owned: Array<readonly [DraftId, ScopedThreadRef]> = [];
    for (const [draftId, draftThread] of Object.entries(state.draftThreadsByThreadKey)) {
      const ref =
        draftThread.promotedTo ?? scopeThreadRef(draftThread.environmentId, draftThread.threadId);
      const threadKey = scopedThreadKey(ref);
      if (!threadKeys.has(threadKey)) continue;
      if (!draftThread.promotedTo) {
        arrived.push([DraftId.make(draftId), ref]);
        continue;
      }
      const target = resolveDraftPromotionNavigationTarget({
        serverThreadRef: ref,
        serverThread: get(input.threadShellAtom(ref)),
        backgroundSubmissionPending: state.backgroundSubmissionThreadKeys[threadKey] === true,
      });
      if (target) owned.push([DraftId.make(draftId), target]);
    }
    return { arrived, owned };
  });
  let disposed = false;
  const finalizing = new Set<DraftId>();
  const unsubscribeMilestones = input.registry.subscribe(
    milestonesAtom,
    ({ arrived, owned }) => {
      const store = composerDraftStore.getState();
      for (const [draftId, ref] of arrived) {
        store.markDraftThreadPromoting(draftId, ref);
      }
      for (const [draftId, ref] of owned) {
        if (finalizing.has(draftId)) continue;
        finalizing.add(draftId);
        void waitForDraftHeroTransition().then(() => {
          finalizing.delete(draftId);
          if (disposed) return;
          const current = composerDraftStore.getState().draftThreadsByThreadKey[draftId];
          if (!current || !scopedThreadRefsEqual(current.promotedTo, ref)) return;
          finalizePromotedDraftThreadByRef(ref);
        });
      }
    },
    { immediate: true },
  );
  return () => {
    disposed = true;
    unsubscribeMilestones();
    unsubscribeDrafts();
  };
}
