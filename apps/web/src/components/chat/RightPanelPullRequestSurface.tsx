import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type {
  EnvironmentId,
  ProjectId,
  ScopedThreadRef,
  ThreadLinkedPullRequest,
  ThreadPullRequestLink,
} from "@t3tools/contracts";
import { useGT } from "gt-react";

import type { DraftId } from "../../composerDraftStore";
import type { ShortcutMatchContext } from "../../keybindings";
import { type RightPanelSurface, useRightPanelStore } from "../../rightPanelStore";
import { pullRequestPanelContext } from "../pullRequest/pullRequestDetail.logic";
import { PullRequestDetailPanel } from "../pullRequest/PullRequestDetailPanel";
import { PullRequestDetailGhost } from "../pullRequest/PullRequestGhosts";
import { PullRequestsUnavailableState } from "../pullRequest/PullRequestsUnavailableState";

export interface RightPanelPullRequestSurfaceProps {
  readonly surface: Extract<RightPanelSurface, { kind: "pull-request" }>;
  readonly activeSurfaceId: string | null;
  readonly threadRef: ScopedThreadRef;
  readonly environmentId: EnvironmentId;
  readonly visible: boolean;
  readonly composerDraftTarget: ScopedThreadRef | DraftId;
  readonly getShortcutContext: () => ShortcutMatchContext;
  readonly capabilityKnown: boolean;
  readonly supported: boolean;
  readonly projectId: ProjectId | null;
  readonly pullRequests: ReadonlyArray<ThreadPullRequestLink>;
  readonly linkedPullRequest: ThreadLinkedPullRequest | null;
  readonly branchPullRequest: ThreadLinkedPullRequest | null | undefined;
  readonly onBack: (() => void) | undefined;
}

export default function RightPanelPullRequestSurface(props: RightPanelPullRequestSurfaceProps) {
  const gt = useGT();
  const { surface, threadRef, visible } = props;
  if (!props.capabilityKnown) return <PullRequestDetailGhost />;
  if (!props.supported) {
    return (
      <PullRequestsUnavailableState
        title={gt`Pull requests unavailable`}
        error={gt`Update this environment's T3 Code server to browse pull requests.`}
      />
    );
  }
  return (
    <PullRequestDetailPanel
      getShortcutContext={props.getShortcutContext}
      shortcutsEnabled={visible && props.activeSurfaceId === surface.id}
      key={`${scopedThreadKey(threadRef)}:${surface.id}`}
      environmentId={(surface.environmentId as EnvironmentId | undefined) ?? props.environmentId}
      onSelectPullRequest={(reference) => {
        useRightPanelStore.getState().openPullRequest(threadRef, {
          ...(surface.environmentId === undefined ? {} : { environmentId: surface.environmentId }),
          projectId: reference.projectId,
          repository: reference.repository,
          number: reference.number,
          ...(reference.host ? { host: reference.host } : {}),
        });
      }}
      threadRef={threadRef}
      reference={{
        projectId: surface.projectId as ProjectId,
        ...(surface.host ? { host: surface.host } : {}),
        repository: surface.repository,
        number: surface.number,
      }}
      initialTab={surface.detailTab ?? "summary"}
      revealUrl={surface.revealUrl}
      onRevealSettled={(revealUrl) => {
        useRightPanelStore.getState().settlePullRequestReveal(threadRef, surface.id, revealUrl);
      }}
      onTabChange={(tab) => {
        useRightPanelStore.getState().setPullRequestDetailTab(threadRef, surface.id, tab);
      }}
      context={pullRequestPanelContext(
        {
          projectId: props.projectId,
          pullRequests: props.pullRequests,
          linkedPullRequest: props.linkedPullRequest,
          branchPullRequest: props.branchPullRequest,
        },
        surface,
      )}
      composerDraftTarget={props.composerDraftTarget}
      onBack={props.onBack}
    />
  );
}
