import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts";
import type { EnvironmentId, IssueListEntry, ProjectId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { SquarePenIcon } from "lucide-react";

import { useComposerDraftStore } from "~/composerDraftStore";
import { useNewThreadHandler } from "~/hooks/useHandleNewThread";
import { useEnvironmentScope } from "~/state/session";

import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";

export function IssueStartThreadButton({
  environmentId,
  projectId,
  issue,
}: {
  environmentId: EnvironmentId;
  projectId: ProjectId;
  issue: Pick<IssueListEntry, "displayKey" | "title" | "url">;
}) {
  const gt = useGT();
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const newThread = useNewThreadHandler();
  if (!canOperate) return null;

  const label = gt`Work on this in a new thread`;
  const start = async () => {
    const opened = await newThread(scopeProjectRef(environmentId, projectId)).catch(() => null);
    if (opened === null) {
      toastManager.add({ type: "error", title: gt`Could not open a new thread` });
      return;
    }
    // The project's draft may already hold text; the issue joins it instead of replacing it.
    const store = useComposerDraftStore.getState();
    const draftPrompt = store.getComposerDraft(opened.draftId)?.prompt ?? "";
    if (draftPrompt.includes(issue.url)) return;
    const issuePrompt = `Work on issue ${issue.displayKey}: ${issue.title}\n${issue.url}`;
    store.setPrompt(
      opened.draftId,
      draftPrompt.trim() === "" ? issuePrompt : `${draftPrompt}\n\n${issuePrompt}`,
    );
  };

  return (
    <Button
      size="icon-xs"
      variant="ghost"
      aria-label={label}
      title={label}
      onClick={() => void start()}
    >
      <SquarePenIcon aria-hidden />
    </Button>
  );
}
