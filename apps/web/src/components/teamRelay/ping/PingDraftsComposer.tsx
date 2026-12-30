import * as Schema from "effect/Schema";
import { useLocalStorage, writeLocalStorageValue } from "~/hooks/useLocalStorage";
import { useAtomValue } from "@effect/atom-react";
import {
  type DraftVersion,
  restoreDraft,
  toWireDraft,
  wireDraftId,
} from "@t3tools/client-runtime/state/ping-drafts";
import {
  pingGroupMentionFields,
  pingGroupMentionsIn,
  type PingGroupTarget,
} from "@t3tools/client-runtime/state/ping-mentions";
import type { PingActivity, PingDraft } from "@t3tools/client-runtime/state/ping-sidebar";
import { PingDraft as StoredDraft, type PingStateEntry } from "@t3tools/contracts/pingState";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { TeamRelayChatOverview } from "@t3tools/contracts/teamRelayChat";
import * as Atom from "effect/reactivity/Atom";
import { useState, useRef, useEffect, useSyncExternalStore } from "react";
import { teamRelayEnvironment } from "~/state/teamRelay";
import { usePingActions } from "./PingSchedule";

export type RelayDrafts = PingActivity["drafts"] | Map<string, PingDraft>;

const conflictSchema = Schema.NullOr(StoredDraft);
const off = Atom.make(null);
const idle = () => () => {};

export function useComposerDraft(
  environmentId: EnvironmentId,
  overview: TeamRelayChatOverview,
  drafts: RelayDrafts,
  key: string | null,
  initialDraft: string,
  groups: readonly PingGroupTarget[],
) {
  const actions = usePingActions(environmentId);
  const sync = "queue" in drafts && actions.drafts && key?.startsWith("g:") === true;
  const id = wireDraftId(key ?? "");
  const remote = useAtomValue(
    sync ? teamRelayEnvironment.pingDocument(environmentId, "drafts") : off,
    (entries) => (entries === null ? undefined : (entries[id] ?? null)),
  );
  const buffer = useDraftBuffer(overview, drafts, key, initialDraft, groups, remote, actions);
  return { ...buffer, actions };
}

export function useDraftBuffer(
  overview: TeamRelayChatOverview,
  drafts: RelayDrafts,
  key: string | null,
  initialDraft: string,
  groups: readonly PingGroupTarget[],
  remote: PingStateEntry<"drafts"> | null | undefined,
  actions: Pick<ReturnType<typeof usePingActions>, "saveDrafts" | "warnDraft" | "drafts">,
) {
  const sync = "queue" in drafts && actions.drafts && key?.startsWith("g:") === true;
  const id = wireDraftId(key ?? "");
  const queue = sync ? drafts.queue : null;
  const storageKey = sync ? "ping-conflict:" + drafts.scope + ":" + id : "ping-conflict:off";
  const [savedConflict, clearConflict] = useLocalStorage(storageKey, null, conflictSchema);
  const conflict = sync ? savedConflict : null;
  const keep = (value: StoredDraft | null) =>
    writeLocalStorageValue(storageKey, value, null, conflictSchema, { keepRejected: true });
  const queued = useSyncExternalStore(queue?.subscribe ?? idle, () => queue?.get(id));
  const blank: PingDraft = { text: initialDraft, attachments: [], picked: [] };
  // Until the first keystroke a live draft follows the server, even on a slow initial load.
  // Once edited, the local buffer owns the caret and text until the composer is left.
  const [editing, setEditing] = useState<{
    sync: boolean;
    value: PingDraft;
    version: DraftVersion;
  } | null>(null);
  const wire = conflict ?? (queued ? queued.value : remote?.value);
  const current =
    editing?.sync === sync
      ? editing.value
      : sync
        ? wire
          ? restoreDraft(wire, overview)
          : blank
        : (key && drafts.get(key)) || blank;

  const typed = useRef<typeof editing>(null);
  const latest = () => {
    if (typed.current?.sync === sync) return typed.current.value;
    if (!key) return current;
    if (!sync) return drafts.get(key) ?? current;
    const pending = queue?.get(id);
    return pending ? (pending.value ? restoreDraft(pending.value, overview) : blank) : current;
  };
  const persist = (next: PingDraft, version: DraftVersion) => {
    const empty = !next.text && !next.attachments.length;
    const { groupMention } = pingGroupMentionFields(
      pingGroupMentionsIn(next.text, groups, next.picked),
    );
    const { groupMention: _, ...rest } = next;
    const value = empty
      ? null
      : toWireDraft({ ...rest, ...(groupMention ? { groupMention } : {}) }, Date.now());
    if (version.conflict) {
      keep(value);
      return;
    }
    if (version.onSynced) keep(value);
    queue?.put(
      { id, value, expectedUpdatedAt: version.stamp },
      actions.saveDrafts,
      version,
      (reason) => {
        if (reason === "conflict") keep(value);
        actions.warnDraft(reason);
      },
    );
  };
  const waiting = useRef(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- A keystroke before the first server snapshot must never replace an unseen draft.
  useEffect(() => {
    const edit = typed.current;
    if (!waiting.current || !queue || !edit?.sync || remote === undefined) return;
    waiting.current = false;
    if (remote?.value) {
      edit.version.conflict = true;
      actions.warnDraft("conflict");
    }
    persist(edit.value, edit.version);
  }, [remote, queue, persist, actions]);
  const changeDraft = (patch: Partial<PingDraft>) => {
    const next: PingDraft =
      patch.text === "" && patch.attachments?.length === 0
        ? { text: "", picked: [], attachments: [] }
        : { ...latest(), ...patch };
    const version = (typed.current?.sync === sync ? typed.current.version : queue?.version(id)) ?? {
      stamp: remote?.value ? remote.updatedAt : null,
      conflict: !!conflict,
    };
    const sent = patch.text === "" && patch.attachments?.length === 0;
    typed.current = sent ? null : { sync, value: next, version };
    setEditing(typed.current);
    if (!key) return;
    const empty = !next.text && !next.attachments.length;
    if (!sync) {
      if (empty) drafts.delete(key);
      else {
        const { alsoToChannel: _, ...local } = next;
        drafts.set(key, local);
      }
      return;
    }
    if (remote === undefined && !version.conflict && version.stamp === null) {
      waiting.current = !sent;
      return;
    }
    waiting.current = false;
    persist(next, version);
  };
  const resolveConflict = (save: boolean) => {
    if (!conflict || remote === undefined) return;
    if (save) {
      const version = {
        stamp: remote?.value ? remote.updatedAt : null,
        onSynced: () => clearConflict(null),
      };
      typed.current = { sync, value: current, version };
      persist(current, version);
    } else {
      typed.current = null;
      clearConflict(null);
    }
    setEditing(typed.current);
  };
  return {
    current,
    latest,
    changeDraft,
    resolveConflict: conflict && remote !== undefined ? resolveConflict : null,
  };
}
