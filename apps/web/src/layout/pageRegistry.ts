import type { ScopedThreadRef } from "@t3tools/contracts";
import { defaultStringifySearch } from "@tanstack/react-router";
import { msg } from "gt-react";
import { ChartNoAxesColumnIcon, SettingsIcon, WorkflowIcon } from "lucide-react";
import { lazy, type ComponentType, type LazyExoticComponent } from "react";

import { WORKFLOWS_PAGE_REF } from "../closedViewStore";
import { IssueGlyph } from "../components/issue/issuePresentation";
import { readIssueListPreferences } from "../components/issue/issueListPreferences";
import { PullRequestGlyph } from "../components/pullRequest/pullRequestIcons";
import { readPullRequestListPreferences } from "../components/pullRequest/pullRequestListPreferences";
import { ISSUES_PANEL_REF, PULL_REQUESTS_PANEL_REF } from "../rightPanelStore";
import type { LayoutPageKind } from "./layoutModel";

type WorkspacePageIcon = ComponentType<{ className?: string; "aria-hidden"?: boolean }>;

interface WorkspacePageCommon {
  path: string;
  defaultHref: () => string;
  label: string;
  openLabel: string;
  Icon: WorkspacePageIcon;
  searchTerms: readonly string[];
}

/** Settings and Usage open as modals over the layout; their tabs only point at the modal. */
interface WorkspaceModalPage extends WorkspacePageCommon {
  opensAs: "modal";
}

/** A list page that lives in a workspace tab and reads its own URL. */
interface WorkspaceTabPage extends WorkspacePageCommon {
  opensAs: "tab";
  Page: LazyExoticComponent<ComponentType>;
  launcherLabel: string;
  closedViewRef: ScopedThreadRef;
  keepsPaneParam: boolean;
}

export type WorkspacePageDescriptor = WorkspaceModalPage | WorkspaceTabPage;

export const WORKSPACE_PAGE_REGISTRY = {
  settings: {
    opensAs: "modal",
    path: "/settings",
    defaultHref: () => "/settings/general",
    label: msg("Settings"),
    openLabel: msg("Open settings"),
    Icon: SettingsIcon,
    searchTerms: ["settings", "preferences", "configuration", "keybindings"],
  },
  usage: {
    opensAs: "modal",
    path: "/usage",
    defaultHref: () => "/usage",
    label: msg("Usage"),
    openLabel: msg("Open usage"),
    Icon: ChartNoAxesColumnIcon,
    searchTerms: ["usage", "use", "tokens", "cost", "spend", "limits", "stats", "analytics"],
  },
  "pull-requests": {
    opensAs: "tab",
    path: "/pull-requests",
    defaultHref: () => `/pull-requests${defaultStringifySearch(readPullRequestListPreferences())}`,
    label: msg("Pull requests"),
    openLabel: msg("Open pull requests"),
    launcherLabel: msg("All pull requests"),
    Icon: PullRequestGlyph.pullRequest,
    searchTerms: ["review", "merge", "branch"],
    Page: lazy(() =>
      import("../components/pullRequest/PullRequestsPage").then((module) => ({
        default: module.PullRequestsPage,
      })),
    ),
    closedViewRef: PULL_REQUESTS_PANEL_REF,
    keepsPaneParam: false,
  },
  issues: {
    opensAs: "tab",
    path: "/issues",
    defaultHref: () => `/issues${defaultStringifySearch(readIssueListPreferences())}`,
    label: msg("Issues", { $context: "sidebar link to the list of issues" }),
    openLabel: msg("Open issues"),
    launcherLabel: msg("All issues"),
    Icon: IssueGlyph.issue,
    searchTerms: ["issues", "issue", "bugs", "tracker", "github", "triage"],
    Page: lazy(() =>
      import("../components/issue/IssuesPage").then((module) => ({
        default: module.IssuesPage,
      })),
    ),
    closedViewRef: ISSUES_PANEL_REF,
    keepsPaneParam: false,
  },
  workflows: {
    opensAs: "tab",
    path: "/workflows",
    defaultHref: () => "/workflows",
    label: msg("Workflows"),
    openLabel: msg("Open workflows"),
    launcherLabel: msg("Workflows"),
    Icon: WorkflowIcon,
    searchTerms: ["workflows", "workflow", "runs", "automation", "definitions", "schedule"],
    Page: lazy(() =>
      import("../components/workflows/WorkflowsPage").then((module) => ({
        default: module.WorkflowsPage,
      })),
    ),
    closedViewRef: WORKFLOWS_PAGE_REF,
    keepsPaneParam: true,
  },
} as const satisfies Record<LayoutPageKind, WorkspacePageDescriptor>;

export type WorkspaceTabPageKind = {
  [K in LayoutPageKind]: (typeof WORKSPACE_PAGE_REGISTRY)[K] extends { opensAs: "tab" } ? K : never;
}[LayoutPageKind];

export const WORKSPACE_TAB_PAGE_KINDS = (
  Object.keys(WORKSPACE_PAGE_REGISTRY) as LayoutPageKind[]
).filter((kind): kind is WorkspaceTabPageKind => WORKSPACE_PAGE_REGISTRY[kind].opensAs === "tab");

export function workspacePage(kind: LayoutPageKind): WorkspacePageDescriptor {
  return WORKSPACE_PAGE_REGISTRY[kind];
}

export function isWorkspaceTabPageKind(kind: string | undefined): kind is WorkspaceTabPageKind {
  return WORKSPACE_TAB_PAGE_KINDS.some((tabKind) => tabKind === kind);
}
