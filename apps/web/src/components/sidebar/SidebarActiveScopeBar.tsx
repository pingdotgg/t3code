import {
  groupIconFallbacks,
  parseMachineScopedProjectKey,
} from "@t3tools/client-runtime/state/project-grouping";
import { part, plural, useGT } from "gt-react";
import { XIcon } from "lucide-react";

import type { SidebarProjectSnapshot } from "~/sidebarProjectGrouping";
import { ProjectFavicon } from "../ProjectFavicon";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

export interface SidebarActiveScopeBarProps {
  readonly scopedProjectGroups: readonly SidebarProjectSnapshot[];
  readonly showProjectEnvironments: boolean;
  readonly onClear: () => void;
}

function splitScopeDisplay(
  project: SidebarProjectSnapshot,
  showProjectEnvironments: boolean,
): { readonly name: string; readonly environmentLabel: string | null } {
  const environmentLabel =
    project.environmentPresence === "mixed"
      ? null
      : (project.memberProjects[0]?.environmentLabel ?? null);
  const isMachineScoped = parseMachineScopedProjectKey(project.projectKey) !== null;
  const suffix = environmentLabel ? ` · ${environmentLabel}` : null;
  const name =
    isMachineScoped && suffix && project.displayName.endsWith(suffix)
      ? project.displayName.slice(0, -suffix.length)
      : project.displayName;
  return {
    name,
    environmentLabel: showProjectEnvironments ? environmentLabel : null,
  };
}

export function SidebarActiveScopeBar({
  scopedProjectGroups,
  showProjectEnvironments,
  onClear,
}: SidebarActiveScopeBarProps) {
  const gt = useGT();
  if (scopedProjectGroups.length === 0) return null;

  const single = scopedProjectGroups.length === 1 ? scopedProjectGroups[0]! : null;
  const singleDisplay = single ? splitScopeDisplay(single, showProjectEnvironments) : null;
  const summaryLabel = scopedProjectGroups
    .map((project) => {
      const { name, environmentLabel } = splitScopeDisplay(project, showProjectEnvironments);
      return environmentLabel ? `${name} · ${environmentLabel}` : name;
    })
    .join(", ");

  return (
    <div
      data-testid="sidebar-active-scope-bar"
      className="mt-1 flex h-6 min-w-0 items-center gap-1.5 rounded-md bg-sidebar-row-hover/70 ps-2 pe-1 text-xs"
    >
      <SharedTooltipTrigger
        side="bottom"
        label={summaryLabel}
        render={<div className="flex min-w-0 flex-1 items-center gap-1.5" />}
      >
        {single && singleDisplay ? (
          <>
            <ProjectFavicon
              project={single}
              fallbackProjects={groupIconFallbacks(single.memberProjects, single)}
              className="size-3.5 shrink-0"
            />
            <span className="min-w-0 truncate font-medium text-sidebar-foreground">
              {singleDisplay.name}
            </span>
            {singleDisplay.environmentLabel ? (
              <span className="min-w-0 shrink truncate text-sidebar-muted-foreground">
                · {singleDisplay.environmentLabel}
              </span>
            ) : null}
          </>
        ) : (
          <>
            <span className="flex shrink-0 items-center -space-x-1" aria-hidden>
              {scopedProjectGroups.slice(0, 3).map((project) => (
                <span
                  key={project.projectKey}
                  className="inline-flex rounded-xs bg-sidebar ring-1 ring-sidebar"
                >
                  <ProjectFavicon
                    project={project}
                    fallbackProjects={groupIconFallbacks(project.memberProjects, project)}
                    className="size-3.5"
                  />
                </span>
              ))}
            </span>
            <span className="truncate font-medium text-sidebar-foreground">
              {gt`${plural(
                { count: scopedProjectGroups.length },
                {
                  one: part`${{ count: scopedProjectGroups.length }} project`,
                  other: part`${{ count: scopedProjectGroups.length }} projects`,
                },
              )}`}
            </span>
          </>
        )}
      </SharedTooltipTrigger>
      <SharedTooltipTrigger
        side="right"
        label={gt`Show all projects`}
        render={
          <Button
            type="button"
            size="icon-micro"
            variant="ghost-muted"
            className="shrink-0"
            aria-label={gt`Clear project filter`}
            onClick={onClear}
          />
        }
      >
        <XIcon className="size-3" aria-hidden />
      </SharedTooltipTrigger>
    </div>
  );
}
