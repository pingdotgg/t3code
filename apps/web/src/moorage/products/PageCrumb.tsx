/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { useNavigate } from "@tanstack/react-router";
import {
  CheckIcon,
  ChevronsUpDownIcon,
  CircleDotIcon,
  FlagIcon,
  MessageSquareIcon,
  SquareKanbanIcon,
  WorkflowIcon,
} from "lucide-react";
import { useState, type ComponentType } from "react";

import { readIssueListPreferences } from "~/components/issue/issueListPreferences";
import { readPullRequestListPreferences } from "~/components/pullRequest/pullRequestListPreferences";
import { PullRequestGlyph } from "~/components/pullRequest/pullRequestIcons";
import { Button } from "~/components/ui/button";
import { Menu, MenuItem, MenuItemLabel, MenuPopup, MenuTrigger } from "~/components/ui/menu";
import { useHandleNewThread } from "~/hooks/useHandleNewThread";
import { useProjects, useVisibleThreadShells } from "~/state/entities";
import type { ProjectEntry } from "./data";
import { FirstStartDialog } from "./FirstStartDialog";
import { isCheckoutOf, useScopeToProject } from "./scope";
import { ALL_SCOPE, findProject } from "./store";

export type MooragePage =
  | "threads"
  | "work"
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
  { key: "milestones", label: "Milestones", icon: FlagIcon },
  { key: "pull-requests", label: "Pull requests", icon: PullRequestGlyph.pullRequest },
  { key: "issues", label: "Issues", icon: CircleDotIcon },
  { key: "workflows", label: "Workflows", icon: WorkflowIcon },
];

/** Opens a Project's latest thread, or a new one when it has none. False when it isn't on this computer. */
function useOpenProjectThreads() {
  const projects = useProjects();
  const shells = useVisibleThreadShells();
  const navigate = useNavigate();
  const { handleNewThread } = useHandleNewThread();
  return (project: ProjectEntry | null) => {
    const local = projects.find(
      (candidate) => project && !candidate.isScratch && isCheckoutOf(project, candidate),
    );
    if (project && !local) return false;
    const latest = shells
      .filter(
        (shell) =>
          !local || (shell.environmentId === local.environmentId && shell.projectId === local.id),
      )
      .toSorted((a, b) =>
        (b.latestUserMessageAt ?? "").localeCompare(a.latestUserMessageAt ?? ""),
      )[0];
    if (latest) {
      void navigate({
        to: "/$environmentId/$threadId",
        params: { environmentId: latest.environmentId, threadId: latest.id },
      });
    } else if (local) {
      void handleNewThread(scopeProjectRef(local.environmentId, local.id));
    } else {
      void navigate({ to: "/" });
    }
    return true;
  };
}

/**
 * The breadcrumb is a filter plus a page: choosing a Product or Project keeps the page and changes
 * what it shows; choosing a page keeps the Project.
 */
export function useScopeNavigation(page: MooragePage) {
  const navigate = useNavigate();
  const scopeTo = useScopeToProject();
  const openThreads = useOpenProjectThreads();
  const [firstStart, setFirstStart] = useState<ProjectEntry | null>(null);

  const go = (target: MooragePage, slug: string) => {
    const project = findProject(slug) ?? null;
    if (!project && slug !== ALL_SCOPE) return;
    scopeTo(slug);
    switch (target) {
      case "threads":
        if (!openThreads(project)) setFirstStart(project);
        return;
      case "work":
      case "milestones":
        void navigate({
          to: "/products/$projectSlug",
          params: { projectSlug: slug },
          search: target === "milestones" ? { view: "milestones" } : {},
        });
        return;
      case "pull-requests":
        if (page !== target)
          void navigate({ to: "/pull-requests", search: readPullRequestListPreferences() });
        return;
      case "issues":
        if (page !== target) void navigate({ to: "/issues", search: readIssueListPreferences() });
        return;
      case "workflows":
        if (page !== target) void navigate({ to: "/workflows", search: {} });
        return;
    }
  };

  return {
    switchProject: (slug: string) => go(page, slug),
    goToPage: (target: MooragePage, slug: string) => go(target, slug),
    dialog: firstStart ? (
      <FirstStartDialog
        project={firstStart}
        open
        onOpenChange={(open) => (open ? undefined : setFirstStart(null))}
      />
    ) : null,
  };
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
