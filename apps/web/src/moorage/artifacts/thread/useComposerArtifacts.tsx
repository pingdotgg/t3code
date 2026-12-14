/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useEffect, useEffectEvent, useState, type RefObject } from "react";

import { ITEM_ICON_CLASS, type CommandPaletteActionItem } from "~/components/CommandPalette.logic";
import { toastManager } from "~/components/ui/toast";
import type { DraftId } from "~/composerDraftStore";
import { cn } from "~/lib/utils";
import { KINDS } from "../sample";
import { ArtifactDialog } from "./ArtifactDialog";
import { ArtifactPicture } from "./ArtifactPicture";
import { findArtifacts } from "./findArtifacts";
import { useArtifactUrl } from "./openArtifact";
import { takeArtifacts, useWaitingArtifacts } from "./pendingArtifacts";
import { artifactReference } from "./reference";
import { readThreadArtifacts, useThreadArtifacts, type ThreadArtifact } from "./threadArtifacts";

function ArtifactPicker({
  artifacts,
  onPick,
  onClose,
}: {
  readonly artifacts: ReadonlyArray<ThreadArtifact>;
  readonly onPick: (artifact: ThreadArtifact) => void;
  readonly onClose: () => void;
}) {
  const [query, setQuery] = useState("");
  const items = (query.trim() ? findArtifacts(artifacts, query) : artifacts).map(
    (artifact): CommandPaletteActionItem => ({
      kind: "action",
      value: `artifact:${artifact.key}`,
      searchTerms: [artifact.title],
      title: artifact.title,
      description: KINDS[artifact.kind].label,
      icon: (
        <ArtifactPicture
          artifact={artifact}
          className={cn(ITEM_ICON_CLASS, "h-5 w-8 rounded-sm border")}
        />
      ),
      run: async () => onPick(artifact),
    }),
  );
  return (
    <ArtifactDialog
      title="Attach an artifact"
      placeholder="Find an artifact…"
      action="Attach"
      empty="No artifact has that name."
      query={query}
      groups={items.length > 0 ? [{ value: "artifacts", label: "In this thread", items }] : []}
      onQuery={setQuery}
      onClose={onClose}
    />
  );
}

/** Everything the message box does with artifacts, so the box itself only calls it. */
export function useComposerArtifacts({
  threadRef,
  target,
  ready,
  promptRef,
  insertAtEnd,
  addFiles,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly target: ScopedThreadRef | DraftId;
  /** False while the box takes no text. */
  readonly ready: boolean;
  readonly promptRef: RefObject<string>;
  readonly insertAtEnd: (text: string) => boolean;
  readonly addFiles: (
    files: File[],
    options: { readonly selection: { start: number; end: number } },
  ) => Promise<boolean>;
}) {
  const artifacts = useThreadArtifacts(threadRef);
  const urlOf = useArtifactUrl();
  const [picking, setPicking] = useState(false);
  const targetKey = typeof target === "string" ? target : scopedThreadKey(target);
  const waiting = useWaitingArtifacts(targetKey);

  /** Attaches the file of a real artifact, with its chip at `at`; an example has no file. */
  const attachFileOf = (artifact: ThreadArtifact, at?: number) => {
    const { file } = artifact;
    if (file === undefined) return;
    void urlOf(artifact)
      .then(async (url) => {
        const response = url === null ? null : await fetch(url);
        if (!response?.ok) throw new Error("The file is not there any more.");
        const blob = await response.blob();
        const type = file.mimeType.endsWith("/*") ? blob.type : file.mimeType;
        const start = at ?? promptRef.current.length;
        await addFiles([new File([blob], file.name, { type })], {
          selection: { start, end: start },
        });
      })
      .catch(() =>
        toastManager.add({ type: "error", title: `Could not attach “${artifact.title}”` }),
      );
  };
  /** What an artifact writes into the message: a file's chip comes with the file. */
  const textFor = (artifact: ThreadArtifact) =>
    artifact.file === undefined ? `${artifactReference(artifact)} ` : "";
  const attach = (artifact: ThreadArtifact) => {
    if (artifact.file === undefined) return insertAtEnd(textFor(artifact));
    attachFileOf(artifact);
    return true;
  };

  const takeWaiting = useEffectEvent(() => takeArtifacts(targetKey).forEach(attach));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- puts what another page sent here into the box once the box can take it
  useEffect(() => {
    if (ready && waiting.length > 0) takeWaiting();
  }, [ready, waiting]);

  return {
    textFor,
    attachFileOf,
    /** Takes a dropped artifact that is a real file; any other drop stays the box's own. */
    drop: (text: string) => {
      const artifact = readThreadArtifacts(threadRef).find(
        (entry) => entry.file !== undefined && artifactReference(entry) === text.trim(),
      );
      return artifact !== undefined && attach(artifact);
    },
    onPick: artifacts.length > 0 ? () => setPicking(true) : undefined,
    picker: picking ? (
      <ArtifactPicker artifacts={artifacts} onPick={attach} onClose={() => setPicking(false)} />
    ) : null,
  };
}
