/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useEffect, useEffectEvent, useState, type RefObject } from "react";

import { pendingDraftWork } from "~/components/chat/pendingDraftWork";
import { ITEM_ICON_CLASS, type CommandPaletteActionItem } from "~/components/CommandPalette.logic";
import { toastManager } from "~/components/ui/toast";
import { composerTargetKey, useComposerDraftStore, type DraftId } from "~/composerDraftStore";
import { useStableCallback } from "~/hooks/useStableCallback";
import { cn } from "~/lib/utils";
import { useDebouncedValue } from "~/state/queries";
import { ArtifactPicture } from "../ArtifactPicture";
import { useArtifactList, useKeepsArtifacts } from "../data";
import { isSendable, labelOf, type Artifact, type ArtifactAt } from "../kinds";
import { ArtifactDialog } from "./ArtifactDialog";
import { draggedArtifact, readForMessage } from "./artifactFiles";
import {
  sendArtifact,
  takeArtifacts,
  useWaitingArtifacts,
  type SentArtifact,
} from "./pendingArtifacts";

function ArtifactPicker({
  threadRef: { environmentId, threadId },
  onPick,
  onClose,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly onPick: (artifact: Artifact) => void;
  readonly onClose: () => void;
}) {
  const [query, setQuery] = useState("");
  const words = useDebouncedValue(query.trim().slice(0, 200), 200);
  const filter = words === "" ? { newest: true } : { words, newest: true };
  const own = useArtifactList(environmentId, { ...filter, threadId });
  const all = useArtifactList(environmentId, filter);
  const itemOf = (artifact: Artifact): CommandPaletteActionItem => ({
    kind: "action",
    value: `artifact:${artifact.number}`,
    searchTerms: [artifact.title],
    title: artifact.title,
    description: labelOf(artifact),
    icon: (
      <ArtifactPicture
        environmentId={environmentId}
        artifact={artifact}
        className={cn(ITEM_ICON_CLASS, "h-5 w-8 rounded-sm border")}
      />
    ),
    run: async () => onPick(artifact),
  });
  const groups = [
    { value: "own", label: "In this thread", items: own.artifacts.filter(isSendable).map(itemOf) },
    {
      value: "others",
      label: "Other artifacts",
      items: all.artifacts
        .filter((artifact) => isSendable(artifact) && artifact.thread?.id !== threadId)
        .map(itemOf),
    },
  ].filter(({ items }) => items.length > 0);
  return (
    <ArtifactDialog
      title="Attach an artifact"
      placeholder="Find an artifact…"
      action="Attach"
      empty={
        own.loading || all.loading || words !== query.trim()
          ? "Loading…"
          : words === ""
            ? "There are no artifacts yet."
            : "No artifact has that name."
      }
      query={query}
      groups={groups}
      onQuery={setQuery}
      onClose={onClose}
    />
  );
}

/** Attaches an artifact chosen after `@`; the hook below does it. */
export function attachChosenArtifact(
  target: ScopedThreadRef | DraftId,
  { environmentId, artifact: { number, title } }: ArtifactAt,
  at: number,
) {
  sendArtifact(composerTargetKey(target), { environmentId, number, title, at });
}

/** Everything the message box does with artifacts, so the box itself only calls it. */
export function useComposerArtifacts({
  threadRef,
  target,
  attachmentTargetKey,
  ready,
  promptRef,
  addFiles,
  replaceText,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly target: ScopedThreadRef | DraftId;
  /** The message its files go into, which can't be sent until they are there. */
  readonly attachmentTargetKey: string;
  /** False while the box takes no text. */
  readonly ready: boolean;
  readonly promptRef: RefObject<string>;
  readonly addFiles: (
    files: File[],
    options: { readonly selection: { start: number; end: number } },
  ) => Promise<{ readonly staged: number }>;
  readonly replaceText: (
    start: number,
    end: number,
    text: string,
    options: { readonly expandedCursorAfterReplace: number },
  ) => boolean;
}) {
  const keeps = useKeepsArtifacts(threadRef.environmentId);
  const [picking, setPicking] = useState(false);
  const targetKey = composerTargetKey(target);
  const waiting = useWaitingArtifacts(targetKey);

  /** `behind` is how much of a sentence stands after the cursor, which then stays in it. */
  const addText = useStableCallback(
    (messageKey: string, text: string, place: typeof target, behind: number | null) => {
      if (messageKey === attachmentTargetKey && ready) {
        const { length } = promptRef.current;
        const expandedCursorAfterReplace = behind === null ? length + text.length : length - behind;
        if (replaceText(length, length, text, { expandedCursorAfterReplace })) return;
      }
      // Its file went into a message that the box no longer shows.
      const { getComposerDraft, setPrompt } = useComposerDraftStore.getState();
      setPrompt(place, `${getComposerDraft(place)?.prompt ?? ""}${text}`);
    },
  );

  const attach = ({ title, at, ...address }: Omit<SentArtifact, "title"> & { title?: string }) => {
    const name = title === undefined ? "the artifact" : `“${title}”`;
    pendingDraftWork.begin(attachmentTargetKey);
    const toastId = toastManager.add({ type: "loading", title: `Attaching ${name}…`, timeout: 0 });
    void readForMessage(address)
      .then(async (read) => {
        if (read === null) {
          toastManager.add({
            type: "error",
            title: `Could not attach ${name}`,
            description: "Its file could not be read. Try again in a moment.",
          });
          return;
        }
        const { length } = promptRef.current;
        const start = at ?? length;
        const { staged } = await addFiles([...read.files], { selection: { start, end: start } });
        const behind = at === undefined ? null : length - at;
        if (staged > 0 && read.text) addText(attachmentTargetKey, read.text, target, behind);
      })
      .finally(() => {
        toastManager.close(toastId);
        pendingDraftWork.end(attachmentTargetKey);
      });
  };

  const takeWaiting = useEffectEvent(() => takeArtifacts(targetKey).forEach(attach));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- puts what another page sent here into the box once the box can take it
  useEffect(() => {
    if (ready && waiting.length > 0) takeWaiting();
  }, [ready, waiting]);

  return {
    /** Takes a dropped artifact; any other drop stays the box's own. */
    drop: (text: string) => {
      const artifact = draggedArtifact(text);
      if (artifact === null || !ready) return false;
      attach(artifact);
      return true;
    },
    onPick: keeps ? () => setPicking(true) : undefined,
    picker: picking ? (
      <ArtifactPicker
        threadRef={threadRef}
        onPick={({ number, title }) =>
          attach({ environmentId: threadRef.environmentId, number, title })
        }
        onClose={() => setPicking(false)}
      />
    ) : null,
  };
}
