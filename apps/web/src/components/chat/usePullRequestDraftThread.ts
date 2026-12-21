import { type ComposerThreadTarget, useComposerDraftStore } from "../../composerDraftStore";
import { useStableCallback } from "../../hooks/useStableCallback";
import { openPullRequestThreadDialog } from "./ChatOverlayHosts";

export function usePullRequestDraftThread({
  target,
  activeThreadKey,
  canCheckoutPullRequestIntoThread,
}: {
  readonly target: ComposerThreadTarget;
  readonly activeThreadKey: string | null;
  readonly canCheckoutPullRequestIntoThread: boolean;
}) {
  const setDraftThreadContext = useComposerDraftStore((store) => store.setDraftThreadContext);
  const openPullRequestDialogStable = useStableCallback((reference?: string) => {
    if (canCheckoutPullRequestIntoThread && activeThreadKey !== null) {
      openPullRequestThreadDialog(activeThreadKey, reference);
    }
  });

  // A phone draft can be open alongside the project's mapped desktop draft.
  const handlePreparedPullRequestThreadStable = useStableCallback(
    (input: { branch: string; worktreePath: string | null; pullRequestUrl: string }) => {
      setDraftThreadContext(target, {
        branch: input.branch,
        worktreePath: input.worktreePath,
        envMode: input.worktreePath ? "worktree" : "local",
        checkoutPullRequest: { url: input.pullRequestUrl, branch: input.branch },
      });
    },
  );
  return { handlePreparedPullRequestThreadStable, openPullRequestDialogStable };
}
