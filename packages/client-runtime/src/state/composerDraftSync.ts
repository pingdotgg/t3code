import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  COMPOSER_DRAFT_MAX_LENGTH,
  type ComposerDraft,
  type ComposerDraftsEvent,
  type ComposerNewChat,
} from "@t3tools/contracts/composerDraft";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { collectComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { parseScopedThreadKey, scopedThreadKey, scopeThreadRef } from "../environment/scoped.ts";
import { type EnvironmentCatalogState, enabledEnvironmentIds } from "./connections.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
  runAtomCommand,
} from "./runtime.ts";

const SYNC_DELAY_MS = 500;

const SyncedDraft = Schema.Struct({ text: Schema.String, revision: Schema.Int });
type SyncedDraft = typeof SyncedDraft.Type;
const NO_DRAFT: SyncedDraft = { text: "", revision: 0 };

const SavedDraft = Schema.Struct({
  ...SyncedDraft.fields,
  unanswered: Schema.optionalKey(Schema.Array(Schema.String)),
});
const SyncedDrafts = Schema.fromJsonString(Schema.Record(Schema.String, SavedDraft));
const decodeSyncedDrafts = Schema.decodeUnknownOption(SyncedDrafts);
const encodeSyncedDrafts = Schema.encodeSync(SyncedDrafts);

/**
 * Settles this device's text with the server's. `base` is what the two last agreed on, and
 * `unanswered` holds writes whose reply was lost, so finding one on the server is not a conflict.
 */
export function reconcileComposerDraft(input: {
  readonly local: string;
  readonly base: SyncedDraft;
  readonly remote: SyncedDraft;
  readonly unanswered?: ReadonlySet<string> | undefined;
}): { readonly local: string; readonly base: SyncedDraft } {
  const { local, base, remote, unanswered } = input;
  if (remote.revision === base.revision) return { local, base };
  if (unanswered?.has(remote.text)) return { local, base: remote };
  // Another device changed only what the new chat starts with.
  if (remote.text === base.text) return { local, base: remote };
  if (local === base.text) return { local: remote.text, base: remote };
  if (local.includes(remote.text)) return { local, base: remote };
  if (remote.text.includes(local)) return { local: remote.text, base: remote };
  return { local: `${remote.text}\n\n${local}`, base: remote };
}

export function createComposerDraftAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    changes: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:composer-drafts:changes",
      tag: WS_METHODS.composerDraftsSubscribe,
      idleTtlMs: 0,
      // Stream atoms publish only the last value per chunk; every change must arrive.
      transform: (stream) => stream.pipe(Stream.rechunk(1)),
    }),
    write: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:composer-drafts:write",
      tag: WS_METHODS.composerDraftsWrite,
    }),
  };
}

type ComposerDraftAtoms = ReturnType<typeof createComposerDraftAtoms>;

export interface ComposerDraftSync {
  /** Sends pending edits now, for an app about to lose its timers. */
  readonly flush: () => void;
  /**
   * Stops syncing environments whose drafts are about to leave this device, so that is no clear.
   * Returns how to pick them up again if the environments stay after all. What was last agreed is
   * forgotten either way: a draft already archived would otherwise read as cleared.
   */
  readonly release: (environmentIds: Iterable<EnvironmentId>) => () => void;
  readonly dispose: () => void;
}

/** Keeps each thread's unsent text the same on every client connected to the thread's server. */
export function startComposerDraftSync(input: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly atoms: Pick<ComposerDraftAtoms, "changes"> & {
    readonly write: Pick<ComposerDraftAtoms["write"], "label" | "run">;
  };
  readonly catalogValueAtom: Atom.Atom<EnvironmentCatalogState>;
  /** Unsent text by scoped thread key; null for a draft holding more than text, which stays put. */
  readonly draftsAtom: Atom.Atom<Readonly<Record<string, string | null>>>;
  /**
   * What each unsent new chat starts with, by scoped key of the thread it will create. Its text is
   * in `draftsAtom` under the same key.
   */
  readonly newChatsAtom: Atom.Atom<Readonly<Record<string, ComposerNewChat>>>;
  /**
   * Shows the text as the thread's draft. With `newChat` the thread does not exist yet: open an
   * unsent new chat for it, or if this device has one, move it to that project and leave the
   * other settings as they are here. Without it, no unsent new chat is left for the thread.
   */
  readonly apply: (thread: ScopedThreadRef, text: string, newChat?: ComposerNewChat) => void;
  /** Resolves with the last `save` once this device's drafts are in `draftsAtom`. */
  readonly load: () => Promise<string | null | undefined>;
  /** Must wait for `draftsAtom` to be saved: a base newer than its draft reads as an edit. */
  readonly save: (saved: string) => unknown;
}): ComposerDraftSync {
  const { registry } = input;
  const bases = new Map<string, SyncedDraft>();
  const remotes = new Map<string, SyncedDraft & Pick<ComposerDraft, "newChat">>();
  /** New chats whose settings were changed on this device since the server last took them. */
  const chatEdits = new Set<string>();
  let applying = false;
  const unanswered = new Map<string, Set<string>>();
  const writing = new Map<string, symbol>();
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const subscriptions = new Map<EnvironmentId, () => void>();
  /** Environments whose snapshot arrived. An older server never sends one. */
  const live = new Set<EnvironmentId>();
  const released = new Set<EnvironmentId>();
  let catalogIds: ReadonlySet<EnvironmentId> = new Set();
  const stops: Array<() => void> = [];
  let saveTimer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;

  const read = (key: string) => {
    const { [key]: text = "" } = registry.get(input.draftsAtom);
    if (text === null || text.length > COMPOSER_DRAFT_MAX_LENGTH) return null;
    return collectComposerContextReferences(text).length > 0 ? null : text;
  };

  const newChatOf = (key: string) => registry.get(input.newChatsAtom)[key];

  const save = () => {
    clearTimeout(saveTimer);
    saveTimer = undefined;
    const saved: Record<string, typeof SavedDraft.Type> = {};
    for (const [key, base] of bases) if (base.text !== "") saved[key] = base;
    for (const [key, texts] of unanswered) {
      saved[key] = { ...(bases.get(key) ?? NO_DRAFT), unanswered: [...texts] };
    }
    input.save(encodeSyncedDrafts(saved));
  };

  const saveSoon = () => {
    // oxlint-disable-next-line effecttsgo/global-timers -- a plain store callback, outside Effect.
    saveTimer ??= setTimeout(save, SYNC_DELAY_MS);
  };

  const setBase = (key: string, base: SyncedDraft) => {
    if (bases.get(key) === base) return;
    bases.set(key, base);
    saveSoon();
  };

  const sync = (key: string) => {
    clearTimeout(timers.get(key));
    timers.delete(key);
    const ref = parseScopedThreadKey(key);
    if (ref === null || !live.has(ref.environmentId) || writing.has(key)) return;
    const local = read(key);
    if (local === null) return;
    const base = bases.get(key) ?? NO_DRAFT;
    const remote = remotes.get(key);
    const next = reconcileComposerDraft({
      local,
      base,
      remote: remote ?? base,
      unanswered: unanswered.get(key),
    });
    const localChat = newChatOf(key);
    const chatEdited = next.local !== "" && localChat !== undefined && chatEdits.has(key);
    const remoteChat = next.local === "" ? undefined : remote?.newChat;
    const newChat = remoteChat && chatEdited ? localChat : remoteChat;
    // Only the project follows other devices. Each client fills in the other settings its own way,
    // so following those too could have two devices correcting each other forever.
    const moved =
      next.base !== base &&
      localChat !== undefined &&
      newChat !== undefined &&
      newChat.projectId !== localChat.projectId;
    if (next.local !== local || moved) {
      applying = true;
      try {
        input.apply(ref, next.local, newChat);
      } finally {
        applying = false;
      }
      if (read(key) !== next.local) return;
    }
    setBase(key, next.base);
    // The server refuses a late write based on an older revision, so none of them can land now.
    if (next.base !== base) unanswered.delete(key);
    if (next.local !== next.base.text || chatEdited) {
      void write(key, ref, next.local, next.base.revision);
    }
  };

  const write = async (key: string, ref: ScopedThreadRef, text: string, baseRevision: number) => {
    const attempt = Symbol(key);
    const newChat = newChatOf(key);
    writing.set(key, attempt);
    unanswered.set(key, new Set(unanswered.get(key)).add(text));
    saveSoon();
    const result = await runAtomCommand(
      registry,
      input.atoms.write,
      {
        environmentId: ref.environmentId,
        input: { threadId: ref.threadId, text, baseRevision, ...(newChat ? { newChat } : {}) },
      },
      { reportFailure: false, reportDefect: false },
    );
    if (disposed || writing.get(key) !== attempt) return;
    writing.delete(key);
    if (result._tag === "Failure") {
      // The next edit or reconnect tries the same text again; one made meanwhile goes out now.
      if (read(key) !== text) sync(key);
      return;
    }
    const { applied, draft } = result.value;
    // Edits made meanwhile are edits of the saved text, not a conflict with it.
    if (applied) {
      setBase(key, draft);
      if (Equal.equals(newChatOf(key), newChat)) chatEdits.delete(key);
      unanswered.delete(key);
    }
    const known = remotes.get(key)?.revision ?? baseRevision;
    if (draft.revision > known || (!applied && known === baseRevision)) remotes.set(key, draft);
    sync(key);
  };

  const receive = (environmentId: EnvironmentId, event: ComposerDraftsEvent) => {
    const changed = new Set<string>();
    if (event.snapshot) {
      live.add(environmentId);
      const drafts = registry.get(input.draftsAtom);
      for (const key of [...bases.keys(), ...remotes.keys(), ...Object.keys(drafts)]) {
        if (parseScopedThreadKey(key)?.environmentId !== environmentId) continue;
        const base = bases.get(key) ?? NO_DRAFT;
        remotes.set(key, base.text === "" ? base : NO_DRAFT);
        changed.add(key);
      }
    }
    for (const draft of event.drafts) {
      const key = scopedThreadKey(scopeThreadRef(environmentId, draft.threadId));
      if (!event.snapshot && draft.revision <= (remotes.get(key)?.revision ?? 0)) continue;
      remotes.set(key, draft);
      changed.add(key);
    }
    for (const key of changed) sync(key);
  };

  const unsubscribe = (environmentId: EnvironmentId) => {
    subscriptions.get(environmentId)?.();
    subscriptions.delete(environmentId);
    live.delete(environmentId);
  };

  const forget = (environmentId: EnvironmentId) => {
    unsubscribe(environmentId);
    for (const key of [...bases.keys(), ...remotes.keys(), ...writing.keys()]) {
      if (parseScopedThreadKey(key)?.environmentId !== environmentId) continue;
      bases.delete(key);
      remotes.delete(key);
      unanswered.delete(key);
      writing.delete(key);
      chatEdits.delete(key);
    }
    save();
  };

  const followCatalog = (catalog: EnvironmentCatalogState) => {
    if (!catalog.isReady) return;
    const enabled = new Set(enabledEnvironmentIds(catalog));
    for (const environmentId of catalogIds) {
      if (!catalog.entries.has(environmentId)) {
        forget(environmentId);
        released.delete(environmentId);
      } else if (!enabled.has(environmentId)) unsubscribe(environmentId);
    }
    catalogIds = new Set(catalog.entries.keys());
    for (const environmentId of enabled) {
      if (subscriptions.has(environmentId) || released.has(environmentId)) continue;
      let last: ComposerDraftsEvent | undefined;
      subscriptions.set(
        environmentId,
        registry.subscribe(
          input.atoms.changes({ environmentId, input: {} }),
          (result) => {
            const event = Option.getOrUndefined(AsyncResult.value(result));
            if (event === undefined || event === last) return;
            last = event;
            receive(environmentId, event);
          },
          { immediate: true },
        ),
      );
    }
  };

  void input.load().then((saved) => {
    if (disposed) return;
    for (const [key, { unanswered: texts, ...base }] of Object.entries(
      Option.getOrElse(decodeSyncedDrafts(saved), () => ({})),
    )) {
      bases.set(key, base);
      if (texts !== undefined) unanswered.set(key, new Set(texts));
    }
    const syncEdits = <A>(
      atom: Atom.Atom<Readonly<Record<string, A>>>,
      onEdit?: (key: string) => void,
    ) => {
      let previous = registry.get(atom);
      return registry.subscribe(atom, (current) => {
        const before = previous;
        previous = current;
        for (const key of new Set([...Object.keys(before), ...Object.keys(current)])) {
          if (Equal.equals(before[key], current[key])) continue;
          if (!applying) onEdit?.(key);
          clearTimeout(timers.get(key));
          timers.set(
            key,
            // oxlint-disable-next-line effecttsgo/global-timers -- a plain store callback, outside Effect.
            setTimeout(() => sync(key), SYNC_DELAY_MS),
          );
        }
      });
    };
    stops.push(
      syncEdits(input.draftsAtom),
      syncEdits(input.newChatsAtom, (key) => chatEdits.add(key)),
      registry.subscribe(input.catalogValueAtom, followCatalog, { immediate: true }),
    );
  });

  return {
    flush: () => {
      for (const key of timers.keys()) sync(key);
      if (saveTimer !== undefined) save();
    },
    release: (environmentIds) => {
      for (const environmentId of environmentIds) {
        released.add(environmentId);
        forget(environmentId);
      }
      return () => {
        for (const environmentId of environmentIds) released.delete(environmentId);
        if (!disposed) followCatalog(registry.get(input.catalogValueAtom));
      };
    },
    dispose: () => {
      disposed = true;
      for (const stop of stops) stop();
      for (const stop of subscriptions.values()) stop();
      for (const timer of timers.values()) clearTimeout(timer);
      if (saveTimer !== undefined) save();
    },
  };
}
