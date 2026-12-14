/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import { scopedThreadKey, scopeProjectRef } from "@t3tools/client-runtime/environment";
import { threadRecentUse } from "@t3tools/shared/paletteSearch";
import { MessageSquarePlusIcon } from "lucide-react";
import { useState } from "react";

import {
  filterCommandPaletteGroups,
  ITEM_ICON_CLASS,
  RECENT_THREAD_LIMIT,
  type CommandPaletteActionItem,
} from "~/components/CommandPalette.logic";
import { useCommandPaletteThreadItems } from "~/components/CommandPaletteThreadItems";
import { toastManager } from "~/components/ui/toast";
import { useHandleNewThread } from "~/hooks/useHandleNewThread";
import type { Artifact } from "../sample";
import { ArtifactDialog } from "./ArtifactDialog";
import { sendArtifact } from "./pendingArtifacts";
import type { ThreadArtifact } from "./threadArtifacts";

interface SendToThreadProps {
  readonly artifact: Artifact | ThreadArtifact;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}

function ChooseThread({ artifact, onClose }: { artifact: ThreadArtifact; onClose: () => void }) {
  const [query, setQuery] = useState("");
  const { threadItems } = useCommandPaletteThreadItems({
    activeThread: null,
    threadSearchQuery: "",
  });
  const { activeThread, activeDraftThread, defaultProjectRef, handleNewThread } =
    useHandleNewThread();
  const here = activeThread ?? activeDraftThread;
  const projectRef = here ? scopeProjectRef(here.environmentId, here.projectId) : defaultProjectRef;

  const usedAt = ({ threadSearch }: CommandPaletteActionItem) =>
    threadSearch ? threadRecentUse(threadSearch) : 0;
  const recent = threadItems.toSorted((a, b) => usedAt(b) - usedAt(a));
  const threads = recent.map((item): CommandPaletteActionItem => ({
    ...item,
    run: async () => {
      if (item.threadRef) sendArtifact(scopedThreadKey(item.threadRef), artifact);
      await item.run();
    },
  }));
  const newThread: CommandPaletteActionItem = {
    kind: "action",
    value: "action:moorage-send-new-thread",
    searchTerms: ["new thread"],
    title: "New thread",
    icon: <MessageSquarePlusIcon className={ITEM_ICON_CLASS} />,
    run: async () => {
      const draft = projectRef && (await handleNewThread(projectRef));
      if (draft) sendArtifact(draft.draftId, artifact);
      else toastManager.add({ type: "error", title: "Could not start a new thread" });
    },
  };
  const groups = filterCommandPaletteGroups({
    activeGroups: [
      { value: "actions", label: `Send “${artifact.title}” to`, items: [newThread] },
      { value: "recent-threads", label: "Threads", items: threads.slice(0, RECENT_THREAD_LIMIT) },
    ],
    query,
    isInSubmenu: false,
    projectSearchItems: [],
    threadSearchItems: threads,
  });
  return (
    <ArtifactDialog
      title="Send to a thread"
      placeholder="Find a thread…"
      action="Choose"
      empty="No thread has that name."
      query={query}
      groups={groups}
      onQuery={setQuery}
      onClose={onClose}
    />
  );
}

/** Asks for a thread, then opens it with the artifact in its message box. It sends nothing. */
export function SendToThread({ artifact, open, onOpenChange }: SendToThreadProps) {
  if (!open) return null;
  const sent: ThreadArtifact =
    "key" in artifact
      ? artifact
      : { ...artifact, key: String(artifact.number), runId: null, drawn: false };
  return <ChooseThread artifact={sent} onClose={() => onOpenChange(false)} />;
}
