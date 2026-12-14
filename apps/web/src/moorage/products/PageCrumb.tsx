/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { useNavigate } from "@tanstack/react-router";
import {
  CheckIcon,
  ChevronsUpDownIcon,
  CircleDotIcon,
  FlagIcon,
  GoalIcon,
  MessageSquareIcon,
  SquareKanbanIcon,
  WorkflowIcon,
} from "lucide-react";
import type { ComponentType } from "react";

import type { IssuesSearch } from "~/components/issue/IssuesPage";
import { readIssueListPreferences } from "~/components/issue/issueListPreferences";
import type { PullRequestsSearch } from "~/components/pullRequest/usePullRequestListView";
import type { WorkflowsSearch } from "~/components/workflows/WorkflowsPage";
import { readPullRequestListPreferences } from "~/components/pullRequest/pullRequestListPreferences";
import { PullRequestGlyph } from "~/components/pullRequest/pullRequestIcons";
import { Button } from "~/components/ui/button";
import { Menu, MenuItem, MenuItemLabel, MenuPopup, MenuTrigger } from "~/components/ui/menu";
import { useHandleNewThread } from "~/hooks/useHandleNewThread";
import { useVisibleThreadShells } from "~/state/entities";
import { usePrimaryEnvironmentId } from "~/state/environments";
import { issueSearchInScope, pullRequestSearchInScope, workflowSearchInScope } from "./pageAddress";
import {
  chooseScope,
  defaultCheckout,
  inScope,
  readProjectScope,
  type ProjectScope,
} from "./scope";
import { findScope } from "./store";

export type MooragePage =
  | "threads"
  | "work"
  | "goals"
  | "milestones"
  | "pull-requests"
  | "issues"
  | "workflows";

const PAGES: ReadonlyArray<{
  key: MooragePage;
  label: string;
  icon: ComponentType<{ className?: string }>;
}> = [
  { key: "threads", label: "Threads", icon: MessageSquareIcon },
  { key: "work", label: "Work", icon: SquareKanbanIcon },
  { key: "goals", label: "Goals", icon: GoalIcon },
  { key: "milestones", label: "Milestones", icon: FlagIcon },
  { key: "pull-requests", label: "Pull requests", icon: PullRequestGlyph.pullRequest },
  { key: "issues", label: "Issues", icon: CircleDotIcon },
  { key: "workflows", label: "Workflows", icon: WorkflowIcon },
];

/**
 * The Threads page under the chosen scope: the thread already open when it belongs there, else the
 * latest one, else a new one. The start page covers a Project with no checkout.
 */
function useOpenThreads(open: EnvironmentProject | null) {
  const shells = useVisibleThreadShells();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const navigate = useNavigate();
  const { handleNewThread } = useHandleNewThread();
  return (scope: ProjectScope | null) => {
    if (open && inScope(scope, { environmentId: open.environmentId, projectId: open.id })) return;
    const latest = shells
      .filter((shell) => inScope(scope, shell))
      .toSorted((a, b) =>
        (b.latestUserMessageAt ?? "").localeCompare(a.latestUserMessageAt ?? ""),
      )[0];
    const checkout = scope ? defaultCheckout(scope.checkouts, primaryEnvironmentId) : undefined;
    if (latest)
      void navigate({
        to: "/$environmentId/$threadId",
        params: { environmentId: latest.environmentId, threadId: latest.id },
      });
    else if (checkout) void handleNewThread(scopeProjectRef(checkout.environmentId, checkout.id));
    else void navigate({ to: "/" });
  };
}

/**
 * The breadcrumb is a filter plus a page: choosing a Product or Project keeps the page and changes
 * what it shows; choosing a page keeps the Project.
 */
export function useScopeNavigation(page: MooragePage, openIn: EnvironmentProject | null = null) {
  const navigate = useNavigate();
  const openThreads = useOpenThreads(page === "threads" ? openIn : null);

  /**
   * On a list page the address can name an open item the chosen Project doesn't have. It goes from
   * the address before the list changes, or the page would open the item again.
   */
  const leaveOpenItem = (scope: ProjectScope | null, then: () => void) => {
    const left =
      page === "pull-requests"
        ? navigate({
            from: "/pull-requests",
            search: (search: PullRequestsSearch) => pullRequestSearchInScope(scope, search),
            replace: true,
          })
        : page === "issues"
          ? navigate({
              from: "/issues",
              search: (search: IssuesSearch) => issueSearchInScope(scope, search),
              replace: true,
            })
          : page === "workflows"
            ? navigate({
                from: "/workflows",
                search: (search: WorkflowsSearch) => workflowSearchInScope(scope, search),
                replace: true,
              })
            : null;
    void left?.then(then);
    return left !== null;
  };

  const go = (target: MooragePage, slug: string) => {
    if (!findScope(slug)) return;
    if (target === page && leaveOpenItem(readProjectScope(slug), () => chooseScope(slug))) return;
    chooseScope(slug);
    switch (target) {
      case "threads":
        return openThreads(readProjectScope());
      case "work":
      case "goals":
      case "milestones":
        return void navigate({
          to: "/products/$projectSlug",
          params: { projectSlug: slug },
          search: target === "work" ? {} : { view: target },
        });
      case "pull-requests":
        return void navigate({ to: "/pull-requests", search: readPullRequestListPreferences() });
      case "issues":
        return void navigate({ to: "/issues", search: readIssueListPreferences() });
      case "workflows":
        return void navigate({ to: "/workflows", search: {} });
    }
  };

  return { switchProject: (slug: string) => go(page, slug), goToPage: go };
}

export function PageCrumb({
  page,
  onPick,
  current = true,
}: {
  readonly page: MooragePage;
  readonly onPick: (target: MooragePage) => void;
  readonly current?: boolean;
}) {
  const active = PAGES.find((entry) => entry.key === page) ?? PAGES[0]!;
  const ActiveIcon = active.icon;
  return (
    <Menu>
      <MenuTrigger
        render={<Button size="sm" variant={current ? "ghost" : "ghost-muted"} />}
        className="-mx-1.5 min-w-0"
        aria-label={`Page: ${active.label}`}
      >
        <ActiveIcon className="size-3.5 shrink-0 opacity-70" />
        <span className="truncate">{active.label}</span>
        <ChevronsUpDownIcon className="size-3 shrink-0 opacity-50" />
      </MenuTrigger>
      <MenuPopup align="start" className="min-w-48">
        {PAGES.map((entry) => {
          const Icon = entry.icon;
          return (
            <MenuItem key={entry.key} onClick={() => onPick(entry.key)}>
              <Icon />
              <MenuItemLabel className="flex-1">{entry.label}</MenuItemLabel>
              {entry.key === page ? (
                <CheckIcon className="opacity-60" />
              ) : (
                <span className="size-4" />
              )}
            </MenuItem>
          );
        })}
      </MenuPopup>
    </Menu>
  );
}
