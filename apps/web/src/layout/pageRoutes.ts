import type { ScopedThreadRef } from "@t3tools/contracts";
import { defaultStringifySearch } from "@tanstack/react-router";

import { WORKFLOWS_PAGE_REF } from "../closedViewStore";
import { readIssueListPreferences } from "../components/issue/issueListPreferences";
import { readPullRequestListPreferences } from "../components/pullRequest/pullRequestListPreferences";
import { ISSUES_PANEL_REF, PULL_REQUESTS_PANEL_REF } from "../rightPanelStore";
import type { LayoutPageKind } from "./layoutModel";

interface WorkspacePageRouteCommon {
  path: string;
  defaultHref: () => string;
}

interface WorkspaceModalPageRoute extends WorkspacePageRouteCommon {
  opensAs: "modal";
}

interface WorkspaceTabPageRoute extends WorkspacePageRouteCommon {
  opensAs: "tab";
  closedViewRef: ScopedThreadRef;
  keepsPaneParam: boolean;
}

type WorkspacePageRouteDescriptor = WorkspaceModalPageRoute | WorkspaceTabPageRoute;

export const WORKSPACE_PAGE_ROUTES = {
  settings: {
    opensAs: "modal",
    path: "/settings",
    defaultHref: () => "/settings/general",
  },
  usage: {
    opensAs: "modal",
    path: "/usage",
    defaultHref: () => "/usage",
  },
  "pull-requests": {
    opensAs: "tab",
    path: "/pull-requests",
    defaultHref: () => `/pull-requests${defaultStringifySearch(readPullRequestListPreferences())}`,
    closedViewRef: PULL_REQUESTS_PANEL_REF,
    keepsPaneParam: false,
  },
  issues: {
    opensAs: "tab",
    path: "/issues",
    defaultHref: () => `/issues${defaultStringifySearch(readIssueListPreferences())}`,
    closedViewRef: ISSUES_PANEL_REF,
    keepsPaneParam: false,
  },
  workflows: {
    opensAs: "tab",
    path: "/workflows",
    defaultHref: () => "/workflows",
    closedViewRef: WORKFLOWS_PAGE_REF,
    keepsPaneParam: true,
  },
} as const satisfies Record<LayoutPageKind, WorkspacePageRouteDescriptor>;

export type WorkspaceTabPageKind = {
  [K in LayoutPageKind]: (typeof WORKSPACE_PAGE_ROUTES)[K] extends { opensAs: "tab" } ? K : never;
}[LayoutPageKind];

export const WORKSPACE_TAB_PAGE_KINDS = (
  Object.keys(WORKSPACE_PAGE_ROUTES) as LayoutPageKind[]
).filter((kind): kind is WorkspaceTabPageKind => WORKSPACE_PAGE_ROUTES[kind].opensAs === "tab");

export function workspacePageRoute(kind: LayoutPageKind): WorkspacePageRouteDescriptor {
  return WORKSPACE_PAGE_ROUTES[kind];
}

export function isWorkspaceTabPageKind(kind: string | undefined): kind is WorkspaceTabPageKind {
  return WORKSPACE_TAB_PAGE_KINDS.some((tabKind) => tabKind === kind);
}
