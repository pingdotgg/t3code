import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { MessageSquareReplyIcon } from "lucide-react";
import { useState } from "react";

import { useComposerDraftStore } from "../../composerDraftStore";
import { useNewThreadHandler } from "../../hooks/useHandleNewThread";
import { useProjects, useVisibleThreadShells } from "../../state/entities";
import { pullRequestEnvironment } from "../../state/pullRequests";
import { useAtomQueryRunner } from "../../state/use-atom-query-runner";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import { type KanbanRequestRef, useKanbanStore } from "./kanbanStore";
import { mergeRequestFeedbackPrompt } from "./mergeRequestFeedbackPrompt";

/**
 * Opens the thread that works on one of the user's merge requests, or starts one in a worktree of
 * its branch, with every unresolved discussion written into the composer.
 */
export function HandleFeedbackButton(props: { readonly request: KanbanRequestRef }) {
  const { request } = props;
  const gt = useGT();
  const navigate = useNavigate();
  const projects = useProjects();
  const threads = useVisibleThreadShells();
  const handleNewThread = useNewThreadHandler();
  const loadActivity = useAtomQueryRunner(pullRequestEnvironment.activity, {
    reportFailure: false,
    refresh: true,
  });
  const [loading, setLoading] = useState(false);

  const start = async () => {
    const project = projects.find(
      (candidate) =>
        candidate.environmentId === request.environmentId && candidate.id === request.projectId,
    );
    if (project === undefined) return;
    setLoading(true);
    const activity = await loadActivity({
      environmentId: project.environmentId,
      input: {
        projectId: project.id,
        host: request.host,
        repository: request.repository,
        number: request.number,
      },
    });
    setLoading(false);
    if (activity._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: gt`Could not load the merge request's discussions`,
        description: gt`Check that glab is signed in, then try again.`,
      });
      return;
    }
    const prompt = mergeRequestFeedbackPrompt({
      url: request.url,
      title: request.title,
      viewerLogin: activity.value.author?.login ?? null,
      activity: activity.value,
    });
    useKanbanStore.getState().clearMergeRequestFeedback([request.url]);
    const existing = threads.find(
      (thread) =>
        thread.archivedAt === null && thread.pullRequests.some((link) => link.url === request.url),
    );
    if (existing !== undefined) {
      useComposerDraftStore
        .getState()
        .setPrompt(scopeThreadRef(existing.environmentId, existing.id), prompt);
      void navigate({
        to: "/$environmentId/$threadId",
        params: { environmentId: existing.environmentId, threadId: existing.id },
      });
      return;
    }
    void handleNewThread(scopeProjectRef(project.environmentId, project.id), {
      prompt,
      envMode: "worktree",
      branch: request.headBranch,
      worktreePath: null,
      startFromOrigin: true,
    });
  };

  return (
    <Button
      size="xs"
      variant="outline"
      disabled={loading}
      onClick={(event) => {
        event.stopPropagation();
        void start();
      }}
    >
      {loading ? <Spinner /> : <MessageSquareReplyIcon />}
      <T>Handle feedback</T>
    </Button>
  );
}
