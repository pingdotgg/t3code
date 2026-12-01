import type { EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react";

import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";

import type { BoardProjectOption } from "./board.logic";

const ALL = "all";

export function BoardFilters({
  environments,
  environmentId,
  onEnvironmentChange,
  projects,
  project,
  onProjectChange,
}: {
  readonly environments: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
  }>;
  readonly environmentId: EnvironmentId | null;
  readonly onEnvironmentChange: (environmentId: EnvironmentId | null) => void;
  readonly projects: ReadonlyArray<BoardProjectOption>;
  readonly project: string | null;
  readonly onProjectChange: (root: string | null) => void;
}) {
  const gt = useGT();
  const allEnvironments = gt("All environments");
  const allProjects = gt("All projects");
  const environmentItems: Record<string, string> = { [ALL]: allEnvironments };
  for (const { environmentId: id, label } of environments) environmentItems[id] = label;
  const projectItems: Record<string, string> = { [ALL]: allProjects };
  for (const { root, title } of projects) projectItems[root] = title;

  return (
    <div className="flex min-w-0 flex-wrap items-center gap-1">
      {environments.length > 1 ? (
        <Select
          value={environmentId ?? ALL}
          items={environmentItems}
          onValueChange={(value) => {
            const next = environments.find((environment) => environment.environmentId === value);
            onEnvironmentChange(next?.environmentId ?? null);
          }}
        >
          <SelectTrigger variant="ghost" size="sm" aria-label={gt("Environment")}>
            <SelectValue />
          </SelectTrigger>
          <SelectPopup alignItemWithTrigger={false}>
            <SelectItem value={ALL}>{allEnvironments}</SelectItem>
            {environments.map(({ environmentId: id, label }) => (
              <SelectItem key={id} value={id}>
                {label}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      ) : null}
      {projects.length > 0 ? (
        <Select
          value={project ?? ALL}
          items={projectItems}
          onValueChange={(value) => {
            onProjectChange(value === null || value === ALL ? null : value);
          }}
        >
          <SelectTrigger variant="ghost" size="sm" aria-label={gt("Project")}>
            <SelectValue />
          </SelectTrigger>
          <SelectPopup alignItemWithTrigger={false}>
            <SelectItem value={ALL}>{allProjects}</SelectItem>
            {projects.map(({ root, title }) => (
              <SelectItem key={root} value={root}>
                {title}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      ) : null}
    </div>
  );
}
