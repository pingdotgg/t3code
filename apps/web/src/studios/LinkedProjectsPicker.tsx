import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import { isStudioProject, type EnvironmentId, type ProjectId } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { CheckIcon, PlusIcon, SearchIcon, XIcon } from "lucide-react";
import { useState } from "react";

import { ProjectFavicon } from "~/components/ProjectFavicon";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Popover, PopoverPopup, PopoverTrigger } from "~/components/ui/popover";
import { ScrollArea } from "~/components/ui/scroll-area";
import { cn } from "~/lib/utils";
import { useProjects, useServerConfigs } from "~/state/entities";

export function LinkedProjectsPicker({
  environmentId,
  selectedIds,
  onToggle,
  size = "default",
}: {
  readonly environmentId: EnvironmentId | null;
  readonly selectedIds: ReadonlyArray<ProjectId>;
  readonly onToggle: (projectId: ProjectId) => void;
  readonly size?: "sm" | "default";
}) {
  const gt = useGT();
  const projects = useProjects();
  const serverConfigs = useServerConfigs();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");

  const scratchRoot = environmentId
    ? serverConfigs.get(environmentId)?.scratchWorkspaceRoot
    : undefined;

  const linkableProjects = projects
    .filter(
      (project) =>
        environmentId !== null &&
        project.environmentId === environmentId &&
        project.archivedAt == null &&
        !isStudioProject(project) &&
        !isScratchProject(project, scratchRoot),
    )
    .toSorted((left, right) => left.title.localeCompare(right.title));

  const selectedProjects = selectedIds
    .map((id) => linkableProjects.find((project) => project.id === id))
    .filter((project): project is NonNullable<typeof project> => project !== undefined);

  const normalized = query.trim().toLowerCase();
  const filtered = normalized
    ? linkableProjects.filter(
        (project) =>
          project.title.toLowerCase().includes(normalized) ||
          project.workspaceRoot.toLowerCase().includes(normalized),
      )
    : linkableProjects;

  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {selectedProjects.map((project) => (
        <span
          key={project.id}
          className="inline-flex items-center gap-1.5 rounded-md border border-border/80 bg-secondary/60 px-2 py-0.5 text-xs text-foreground"
        >
          <ProjectFavicon project={project} className="size-3.5 shrink-0" />
          <span className="max-w-40 truncate">{project.title}</span>
          <button
            type="button"
            aria-label={gt`Unlink ${{ project: project.title }}`}
            onClick={() => onToggle(project.id)}
            className="flex size-4 cursor-pointer items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
          >
            <XIcon className="size-3" />
          </button>
        </span>
      ))}

      {linkableProjects.length > 0 ? (
        <Popover
          open={open}
          onOpenChange={(nextOpen) => {
            setOpen(nextOpen);
            if (!nextOpen) setQuery("");
          }}
        >
          <PopoverTrigger
            render={<Button type="button" variant="outline" size={size === "sm" ? "xs" : "sm"} />}
          >
            <PlusIcon className="size-3.5" />
            <T>Link project</T>
          </PopoverTrigger>
          <PopoverPopup align="start" width="sm" padding="compact">
            <div className="flex flex-col gap-2">
              <div className="flex items-center gap-1.5">
                <SearchIcon className="size-3.5 shrink-0 text-muted-foreground" />
                <Input
                  size="sm"
                  autoFocus
                  placeholder={gt`Search coding projects…`}
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                />
              </div>
              <ScrollArea className="max-h-56">
                <div className="flex flex-col gap-0.5 pe-1">
                  {filtered.map((project) => {
                    const linked = selectedIds.includes(project.id);
                    return (
                      <button
                        key={project.id}
                        type="button"
                        aria-pressed={linked}
                        onClick={() => onToggle(project.id)}
                        className={cn(
                          "flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors hover:bg-secondary",
                          linked ? "font-medium text-foreground" : "text-muted-foreground",
                        )}
                      >
                        <ProjectFavicon project={project} className="size-3.5 shrink-0" />
                        <span className="min-w-0 flex-1 truncate text-foreground">
                          {project.title}
                        </span>
                        {linked ? <CheckIcon className="size-3.5 shrink-0 text-primary" /> : null}
                      </button>
                    );
                  })}
                  {filtered.length === 0 ? (
                    <p className="px-2 py-3 text-center text-xs text-muted-foreground">
                      <T>No matching projects</T>
                    </p>
                  ) : null}
                </div>
              </ScrollArea>
            </div>
          </PopoverPopup>
        </Popover>
      ) : (
        <span className="text-xs text-muted-foreground">
          <T>No coding projects added yet</T>
        </span>
      )}
    </div>
  );
}
