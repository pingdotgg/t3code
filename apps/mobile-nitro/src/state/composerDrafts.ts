import { useAtomValue } from "@effect/atom-react";
import {
  COMPOSER_CONTEXT_MAX_RECORDS,
  type ComposerContextRecord,
  OrchestrationMessageContext,
} from "@t3tools/contracts";
import { collectComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import { Atom } from "effect/reactivity";
import * as Schema from "effect/Schema";

import { onAppStateChange } from "../platform/deviceSignals.ts";
import { t3Platform } from "../platform/native.ts";
import { appAtomRegistry } from "./registry.ts";

/**
 * apps/mobile's composer drafts: each composer's unsent text and the context records its mention
 * chips name, kept as a file beside the environment caches so a draft survives leaving the thread
 * and relaunching. Attachments stay in `composerAttachments.ts`.
 */
const DRAFTS_FILE = "composer-drafts.json";
const SAVE_DELAY_MS = 300;

export interface ComposerDraft {
  readonly text: string;
  readonly records: ReadonlyArray<ComposerContextRecord>;
}

const EMPTY_DRAFT: ComposerDraft = { text: "", records: [] };

const QUEUED_EDIT_MARKER = "~queued-edit~";

/** A queued message is edited in a draft of its own, so the thread's unsent draft survives it. */
export function queuedEditDraftKey(threadKey: string, runId: string): string {
  return `${threadKey}${QUEUED_EDIT_MARKER}${runId}`;
}

const isEmptyDraft = (draft: ComposerDraft | undefined) =>
  draft === undefined || (draft.text.trim() === "" && draft.records.length === 0);

const DraftsDocument = Schema.Struct({
  version: Schema.Literal(1),
  drafts: Schema.Record(
    Schema.String,
    Schema.Struct({ text: Schema.String, context: Schema.optional(OrchestrationMessageContext) }),
  ),
});
const decodeDocument = Schema.decodeUnknownOption(Schema.fromJsonString(DraftsDocument));
const encodeDocument = Schema.encodeUnknownSync(Schema.fromJsonString(DraftsDocument));

const state = Atom.make<{
  readonly drafts: Readonly<Record<string, ComposerDraft>>;
  readonly ready: boolean;
}>({ drafts: {}, ready: false }).pipe(Atom.keepAlive, Atom.withLabel("nitro:composer-drafts"));

export const composerDraftAtom = Atom.family((key: string) =>
  Atom.map(state, ({ drafts }) => drafts[key] ?? EMPTY_DRAFT),
);
export const composerDraftHasContentAtom = Atom.family((key: string) =>
  Atom.map(composerDraftAtom(key), (draft) => !isEmptyDraft(draft)),
);

let loading: Promise<boolean> | undefined;

/** A failed read leaves both draft files untouched until a later attempt succeeds. */
export function waitForComposerDraftsLoaded() {
  loading ??= t3Platform()
    .readCacheFile(DRAFTS_FILE)
    .then((raw) => {
      const document = raw === undefined ? undefined : decodeDocument(raw);
      const saved: Record<string, ComposerDraft> = {};
      if (document?._tag === "Some") {
        for (const [key, draft] of Object.entries(document.value.drafts)) {
          saved[key] = { text: draft.text, records: draft.context?.records ?? [] };
        }
      }
      // Edits made before the file was read win over what it holds.
      const current = appAtomRegistry.get(state).drafts;
      const drafts = { ...saved, ...current };
      // An edit of a queued message ends with the app, so the draft it left goes back to its
      // thread's composer when that is empty and is dropped otherwise.
      for (const [key, draft] of Object.entries(saved)) {
        const marker = key.indexOf(QUEUED_EDIT_MARKER);
        if (marker === -1 || key in current) continue;
        delete drafts[key];
        const threadKey = key.slice(0, marker);
        if (isEmptyDraft(drafts[threadKey])) drafts[threadKey] = draft;
      }
      appAtomRegistry.set(state, { drafts, ready: true });
      return true;
    })
    .catch(() => {
      loading = undefined;
      return false;
    });
  return loading;
}

/** Serialize writes and flush a pending edit before the OS suspends JS timers. */
export function makeDraftSaver(save: () => Promise<void>) {
  let writes = Promise.resolve();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let unsubscribe: (() => void) | undefined;
  function flush() {
    clearTimeout(timer);
    unsubscribe?.();
    unsubscribe = undefined;
    // A failed write leaves the draft in memory; the next edit writes again.
    writes = writes.then(save).catch(() => undefined);
    return writes;
  }
  function schedule() {
    clearTimeout(timer);
    timer = setTimeout(flush, SAVE_DELAY_MS);
    unsubscribe ??= onAppStateChange((state) => {
      if (state !== "active") return flush();
    });
  }
  return { schedule, flush };
}

const { schedule: scheduleSave, flush: flushComposerDrafts } = makeDraftSaver(async () => {
  if (!(await waitForComposerDraftsLoaded())) return;
  const drafts = Object.fromEntries(
    Object.entries(appAtomRegistry.get(state).drafts).flatMap(([key, draft]) =>
      isEmptyDraft(draft)
        ? []
        : [
            [
              key,
              {
                text: draft.text,
                ...(draft.records.length > 0
                  ? { context: { version: 1 as const, records: draft.records } }
                  : {}),
              },
            ] as const,
          ],
    ),
  );
  return t3Platform().writeCacheFile(DRAFTS_FILE, encodeDocument({ version: 1, drafts }));
});

export { flushComposerDrafts };

function update(key: string, transform: (draft: ComposerDraft) => ComposerDraft) {
  void waitForComposerDraftsLoaded();
  const current = appAtomRegistry.get(state);
  appAtomRegistry.set(state, {
    ...current,
    drafts: { ...current.drafts, [key]: transform(current.drafts[key] ?? EMPTY_DRAFT) },
  });
  scheduleSave();
}

export function readComposerDraft(key: string): ComposerDraft {
  return appAtomRegistry.get(state).drafts[key] ?? EMPTY_DRAFT;
}

/** Whether the saved drafts have been read, so a composer that mounted earlier can take its own. */
export function useComposerDraftsReady(): boolean {
  void waitForComposerDraftsLoaded();
  return useAtomValue(state, (value) => value.ready);
}

export function setComposerDraftText(key: string, text: string): void {
  if (readComposerDraft(key).text === text) return;
  update(key, (draft) => ({ ...draft, text }));
}

/**
 * Adds the record a mention chip names; false when the draft already holds as many records as a
 * message can carry. A record already attached is replaced, so a renamed thread sends its new title.
 */
export function addComposerDraftRecord(key: string, record: ComposerContextRecord): boolean {
  const { records } = readComposerDraft(key);
  const attached = records.some((existing) => existing.contextId === record.contextId);
  if (!attached && records.length >= COMPOSER_CONTEXT_MAX_RECORDS) return false;
  update(key, (draft) => ({
    ...draft,
    records: attached
      ? draft.records.map((existing) =>
          existing.contextId === record.contextId ? record : existing,
        )
      : [...draft.records, record],
  }));
  return true;
}

/** The records whose chips `text` still names, as the context its send carries. */
export function composerDraftContext(
  key: string,
  text: string,
): ReadonlyArray<ComposerContextRecord> {
  const named = new Set(collectComposerContextReferences(text).map((ref) => ref.contextId));
  return readComposerDraft(key).records.filter((record) => named.has(record.contextId));
}

export function clearComposerDraft(key: string): void {
  const draft = readComposerDraft(key);
  if (draft.text === "" && draft.records.length === 0) return;
  update(key, () => EMPTY_DRAFT);
}

/** Moves `from`'s text and records over `to`'s, e.g. an edit whose queued message started. */
export function moveComposerDraft(from: string, to: string): void {
  const draft = readComposerDraft(from);
  update(to, () => draft);
  clearComposerDraft(from);
}

/** Puts a failed send's text and records back ahead of any text and records added since. */
export function restoreComposerDraft(
  key: string,
  text: string,
  records: ReadonlyArray<ComposerContextRecord>,
): void {
  update(key, (draft) => ({
    text:
      text === "" || draft.text === text
        ? draft.text
        : draft.text === ""
          ? text
          : `${text}\n\n${draft.text}`,
    records: [
      ...records,
      ...draft.records.filter(
        (record) => !records.some((restored) => restored.contextId === record.contextId),
      ),
    ],
  }));
}

const freshSessionFamily = Atom.family((_key: string) => Atom.make(false).pipe(Atom.keepAlive));

/** Set while `/clear` is armed: the thread's next message starts a fresh provider session. */
export function freshSessionAtom(key: string) {
  return freshSessionFamily(key);
}

export function setFreshSessionPending(key: string, pending: boolean): void {
  appAtomRegistry.set(freshSessionFamily(key), pending);
}

const keepFullHistoryFamily = Atom.family((_key: string) => Atom.make(false).pipe(Atom.keepAlive));

/** apps/mobile's compact-before-send opt-out: the thread's next send keeps its full history. */
export function keepFullHistoryAtom(key: string) {
  return keepFullHistoryFamily(key);
}

export function setKeepFullHistory(key: string, keep: boolean): void {
  appAtomRegistry.set(keepFullHistoryFamily(key), keep);
}
