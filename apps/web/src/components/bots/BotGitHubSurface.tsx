import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { IssueTrackerKind } from "@t3tools/contracts/issue";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { lazy, Suspense } from "react";
import type { ShortcutMatchContext } from "~/keybindings";
import { trackRequiredChunkLoad } from "~/lib/chunkReloadGuard";
import { useRightPanelStore, type RightPanelSurface } from "~/rightPanelStore";
import { IssueDetailPanel, loadPullRequestDetailPanel } from "../chat/rightPanelSurfacePreload";
import { PullRequestMarkdownPanelContext } from "../pullRequest/PullRequestMarkdown";

const PullRequestDetailPanel = lazy(() => trackRequiredChunkLoad(loadPullRequestDetailPanel));

type GitHubSurface = Extract<RightPanelSurface, { kind: "pull-request" | "issue" }>;

/**
 * A pull request or issue in a bot page's side panel: where a GitHub link clicked in the bot's
 * conversation opens, as it does beside a code thread. Links inside it open as more tabs here.
 */
export function BotGitHubSurface({
  surface,
  panelRef,
  environmentId,
  active,
  getShortcutContext,
}: {
  readonly surface: GitHubSurface;
  readonly panelRef: ScopedThreadRef;
  readonly environmentId: EnvironmentId;
  readonly active: boolean;
  readonly getShortcutContext: () => ShortcutMatchContext;
}) {
  const surfaceEnvironment = surface.environmentId as EnvironmentId | undefined;
  const sameEnvironment =
    surfaceEnvironment === undefined ? {} : { environmentId: surfaceEnvironment };
  const openPullRequest = (reference: {
    projectId: ProjectId;
    repository: string;
    number: number;
    host?: string | undefined;
  }) =>
    useRightPanelStore.getState().openPullRequest(panelRef, {
      ...sameEnvironment,
      projectId: reference.projectId,
      repository: reference.repository,
      number: reference.number,
      ...(reference.host ? { host: reference.host } : {}),
    });

  return (
    <PullRequestMarkdownPanelContext value={panelRef}>
      <Suspense fallback={null}>
        {surface.kind === "pull-request" ? (
          <PullRequestDetailPanel
            key={`${scopedThreadKey(panelRef)}:${surface.id}`}
            getShortcutContext={getShortcutContext}
            shortcutsEnabled={active}
            environmentId={surfaceEnvironment ?? environmentId}
            onSelectPullRequest={openPullRequest}
            threadRef={panelRef}
            reference={{
              projectId: surface.projectId as ProjectId,
              ...(surface.host ? { host: surface.host } : {}),
              repository: surface.repository,
              number: surface.number,
            }}
            initialTab={surface.detailTab ?? "summary"}
            revealUrl={surface.revealUrl}
            onRevealSettled={(revealUrl) =>
              useRightPanelStore.getState().settlePullRequestReveal(panelRef, surface.id, revealUrl)
            }
            onTabChange={(tab) =>
              useRightPanelStore.getState().setPullRequestDetailTab(panelRef, surface.id, tab)
            }
          />
        ) : (
          <IssueDetailPanel
            key={`${surfaceEnvironment ?? environmentId}:${surface.id}`}
            environmentId={surfaceEnvironment ?? environmentId}
            reference={{
              projectId: surface.projectId as ProjectId,
              tracker: surface.tracker as IssueTrackerKind,
              ...(surface.host ? { host: surface.host } : {}),
              scope: surface.scope,
              key: surface.key,
            }}
            threadRef={panelRef}
            onSelectPullRequest={openPullRequest}
            onSelectIssue={({ host, ...reference }) =>
              useRightPanelStore.getState().openIssue(panelRef, {
                ...sameEnvironment,
                ...reference,
                ...(host ? { host } : {}),
              })
            }
          />
        )}
      </Suspense>
    </PullRequestMarkdownPanelContext>
  );
}
