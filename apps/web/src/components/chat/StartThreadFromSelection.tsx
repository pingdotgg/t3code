import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  AuthOrchestrationOperateScope,
  type AssistantCitation,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { SquarePenIcon } from "lucide-react";

import { useComposerDraftStore } from "~/composerDraftStore";
import { formatAssistantCitationForComposer } from "~/composer-logic";
import { useNewThreadHandler } from "~/hooks/useHandleNewThread";
import { useThreadWorkspace } from "~/state/entities";
import { useEnvironmentScope } from "~/state/session";

import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";

export function StartThreadFromSelectionButton({
  threadRef,
  citation,
  disabled,
  onStart,
}: {
  threadRef: ScopedThreadRef;
  citation: AssistantCitation;
  disabled: boolean;
  onStart: () => void;
}) {
  const gt = useGT();
  const projectId = useThreadWorkspace(threadRef)?.projectId ?? null;
  const canOperate = useEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope);
  const handleNewThread = useNewThreadHandler();
  if (projectId === null || !canOperate) return null;

  const start = async () => {
    onStart();
    const chip = formatAssistantCitationForComposer(citation);
    const opened = await handleNewThread(scopeProjectRef(threadRef.environmentId, projectId), {
      prompt: chip,
    }).catch(() => null);
    if (opened === null) {
      toastManager.add({ type: "error", title: gt`Could not open a new thread.` });
      return;
    }
    const drafts = useComposerDraftStore.getState();
    const existing = drafts.getComposerDraft(opened.draftId)?.prompt ?? "";
    if (!existing.includes(chip)) {
      drafts.setPrompt(opened.draftId, existing.trim() ? `${existing.trimEnd()}\n\n${chip}` : chip);
    }
  };

  return (
    <Button type="button" size="sm" variant="ghost" disabled={disabled} onClick={start}>
      <SquarePenIcon aria-hidden="true" />
      {gt`Start thread`}
    </Button>
  );
}
