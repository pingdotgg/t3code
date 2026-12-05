import type { ScopedThreadRef } from "@t3tools/contracts";
import { msg, type Msg } from "gt-react";
import { ChartNoAxesColumnIcon, SettingsIcon, WorkflowIcon } from "lucide-react";
import { lazy, type ComponentType, type LazyExoticComponent } from "react";

import { IssueGlyph } from "../components/issue/issuePresentation";
import { PullRequestGlyph } from "../components/pullRequest/pullRequestIcons";
import type { LayoutPageKind } from "./layoutModel";
import {
  WORKSPACE_PAGE_ROUTES,
  WORKSPACE_TAB_PAGE_KINDS,
  type WorkspaceTabPageKind,
} from "./pageRoutes";

type WorkspacePageIcon = ComponentType<{ className?: string; "aria-hidden"?: boolean }>;

interface WorkspacePageCommon {
  path: string;
  defaultHref: () => string;
  label: string | Msg;
  openLabel: string | Msg;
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
  launcherLabel: string | Msg;
  closedViewRef: ScopedThreadRef;
  keepsPaneParam: boolean;
}

export type WorkspacePageDescriptor = WorkspaceModalPage | WorkspaceTabPage;

export const WORKSPACE_PAGE_REGISTRY = {
  settings: {
    ...WORKSPACE_PAGE_ROUTES.settings,
    label: msg("Settings"),
    openLabel: msg("Open settings"),
    Icon: SettingsIcon,
    searchTerms: ["settings", "preferences", "configuration", "keybindings"],
  },
  usage: {
    ...WORKSPACE_PAGE_ROUTES.usage,
    label: msg("Usage"),
    openLabel: msg("Open usage"),
    Icon: ChartNoAxesColumnIcon,
    searchTerms: ["usage", "use", "tokens", "cost", "spend", "limits", "stats", "analytics"],
  },
  "pull-requests": {
    ...WORKSPACE_PAGE_ROUTES["pull-requests"],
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
  },
  issues: {
    ...WORKSPACE_PAGE_ROUTES.issues,
    label: msg({ context: "sidebar link to the list of issues" })`Issues`,
    openLabel: msg("Open issues"),
    launcherLabel: msg("All issues"),
    Icon: IssueGlyph.issue,
    searchTerms: ["issues", "issue", "bugs", "tracker", "github", "triage"],
    Page: lazy(() =>
      import("../components/issue/IssuesPage").then((module) => ({
        default: module.IssuesPage,
      })),
    ),
  },
  workflows: {
    ...WORKSPACE_PAGE_ROUTES.workflows,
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
  },
} as const satisfies Record<LayoutPageKind, WorkspacePageDescriptor>;

export { WORKSPACE_TAB_PAGE_KINDS, type WorkspaceTabPageKind };

export function workspacePage(kind: LayoutPageKind): WorkspacePageDescriptor {
  return WORKSPACE_PAGE_REGISTRY[kind];
}
