import { lazyPanel } from "../../lib/lazyPanel";
import type { RightPanelSurface } from "../../rightPanelStore";

export const ThreadTerminalDrawer = lazyPanel(() => import("../ThreadTerminalDrawer"));
export const preloadThreadTerminalDrawer = ThreadTerminalDrawer.preload;

export const PullRequestDetailPanel = lazyPanel(async () => ({
  default: (await import("../pullRequest/PullRequestDetailPanel")).PullRequestDetailPanel,
}));
export const preloadPullRequestDetailPanel = PullRequestDetailPanel.preload;

export const IssueDetailPanel = lazyPanel(async () => ({
  default: (await import("../issue/IssueDetailPanel")).IssueDetailPanel,
}));
export const preloadIssueDetailPanel = IssueDetailPanel.preload;

export const ThreadPullRequestsPanel = lazyPanel(async () => ({
  default: (await import("../pullRequest/ThreadPullRequestsPanel")).ThreadPullRequestsPanel,
}));
export const preloadThreadPullRequestsPanel = ThreadPullRequestsPanel.preload;

export function preloadRightPanelSurface(kind: RightPanelSurface["kind"]): void {
  switch (kind) {
    case "pull-request":
      preloadPullRequestDetailPanel();
      return;
    case "issue":
      preloadIssueDetailPanel();
      return;
    case "pull-requests":
      preloadThreadPullRequestsPanel();
      return;
    default:
      return;
  }
}
