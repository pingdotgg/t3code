/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { useNavigate } from "@tanstack/react-router";
import {
  CheckIcon,
  CircleDotIcon,
  PackageIcon,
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
import { Menu, MenuItem, MenuItemLabel, MenuPopup } from "~/components/ui/menu";
import { useHandleNewThread } from "~/hooks/useHandleNewThread";
import { useVisibleThreadShells } from "~/state/entities";
import { usePrimaryEnvironmentId } from "~/state/environments";
import { KIND_ICON } from "../shared/look";
import { CrumbButton } from "./Crumbs";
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
  | "artifacts"
  | "pull-requests"
  | "issues"
  | "workflows";

/** The T3 Code project of the thread on screen. */
type OpenIn = Pick<EnvironmentProject, "environmentId" | "id">;

const PAGES: ReadonlyArray<{
  key: MooragePage;
  label: string;
  icon: ComponentType<{ className?: string }>;
}> = [
  { key: "threads", label: "Threads", icon: MessageSquareIcon },
  { key: "work", label: "Work", icon: SquareKanbanIcon },
  { key: "goals", label: "Goals", icon: KIND_ICON.goal },
  { key: "milestones", label: "Milestones", icon: KIND_ICON.milestone },
  { key: "artifacts", label: "Artifacts", icon: PackageIcon },
  { key: "pull-requests", label: "Pull requests", icon: PullRequestGlyph.pullRequest },
  { key: "issues", label: "Issues", icon: CircleDotIcon },
  { key: "workflows", label: "Workflows", icon: WorkflowIcon },
];

/** The page an address shows, by the name its crumb has. A thread's address is Threads. */
export function pageAt(pathname: string, view?: unknown): { key: MooragePage; label: string } {
  const [, first = ""] = pathname.split("/");
  const key = first === "products" ? (view ?? "work") : first;
  return PAGES.find((entry) => entry.key === key) ?? PAGES[0]!;
}

/**
 * The Threads page under the chosen scope: the thread already open when it belongs there, else the
 * latest one, else a new one. The start page covers a Project with no checkout.
 */
function useOpenThreads(open: OpenIn | null) {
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
export function useScopeNavigation(page: MooragePage, openIn: OpenIn | null = null) {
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
      case "artifacts":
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

/** Opens the chosen scope's threads from any other page. */
export function useGoToThreads() {
  const openThreads = useOpenThreads(null);
  return () => openThreads(readProjectScope());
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
      <CrumbButton
        icon={<ActiveIcon className="size-4 shrink-0" />}
        name={active.label}
        label={`Page: ${active.label}`}
        current={current}
      />
      <MenuPopup align="start" className="min-w-48">
        {PAGES.map((entry) => {
          const Icon = entry.icon;
          return (
            <MenuItem
              key={entry.key}
              aria-current={entry.key === page ? "page" : undefined}
              onClick={() => onPick(entry.key)}
            >
              <Icon />
              <MenuItemLabel>{entry.label}</MenuItemLabel>
              {entry.key === page ? (
                <span className="ms-auto">
                  <CheckIcon aria-hidden className="size-4" />
                </span>
              ) : null}
            </MenuItem>
          );
        })}
      </MenuPopup>
    </Menu>
  );
}
