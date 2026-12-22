import { CheckIcon } from "lucide-react";
import type { ReactNode } from "react";

import { cn } from "~/lib/utils";
import { ProjectFavicon, type ProjectFaviconProject } from "./ProjectFavicon";

/** A project picker row's icon, badged with a check while the project is chosen. */
export function ProjectScopeRowIcon(props: { isSelected: boolean; children: ReactNode }) {
  return (
    <span className="relative flex shrink-0">
      {props.children}
      {props.isSelected ? (
        <span className="pointer-events-none absolute -right-1 -bottom-1 grid size-3 place-items-center rounded-full bg-primary ring-2 ring-popover">
          <CheckIcon className="size-2 text-primary-foreground" strokeWidth={4} aria-hidden />
        </span>
      ) : null}
    </span>
  );
}

/**
 * A project picker trigger's icon: the chosen project's favicon, the first two overlapping when
 * there are more, or `fallback` for every project. `className` sets the overlap ring to the surface.
 */
export function ProjectScopeTriggerIcon(props: {
  projects: ReadonlyArray<ProjectFaviconProject & { readonly projectKey: string }>;
  fallback: ReactNode;
  className?: string;
}) {
  if (props.projects.length > 1) {
    return (
      <span className="flex shrink-0">
        {props.projects.slice(0, 2).map((project, index) => (
          <span
            key={project.projectKey}
            className={
              index === 0 ? "flex" : cn("-ml-1 flex rounded-[25%] ring-2", props.className)
            }
          >
            <ProjectFavicon project={project} className="size-3.5" />
          </span>
        ))}
      </span>
    );
  }
  const [project] = props.projects;
  return project ? (
    <span className="flex shrink-0">
      <ProjectFavicon project={project} className="size-4" />
    </span>
  ) : (
    props.fallback
  );
}
