import type { CSSProperties } from "react";

import type { EnvironmentId } from "@t3tools/contracts";

import { machineIdentityRail, projectIdentityRail, type IdentityRailColors } from "../identityRail";
import { useClientSettings } from "../hooks/useSettings";
import { useMachineAccent } from "../hooks/useMachineAccent";
import type { ProjectFaviconProject } from "./ProjectFavicon";
import { cn } from "~/lib/utils";

type RailProject = Pick<ProjectFaviconProject, "title" | "projectIcon"> | null;
type Placement = "row" | "header";

/**
 * A 2px rail inside a `relative` row, or a 1px hairline along a header's bottom edge. Colour never
 * stands alone: the row keeps its machine badge or project label, and forced colours swap the
 * rail for a short tag. Both are decoration, so neither is announced.
 */
export function IdentityRailMark(props: {
  environmentId: EnvironmentId;
  project: RailProject;
  placement: Placement;
}) {
  const mode = useClientSettings((settings) => settings.identityRail);
  if (mode === "machine") {
    return <MachineRail environmentId={props.environmentId} placement={props.placement} />;
  }
  if (mode === "project" && props.project !== null) {
    return <ProjectRail project={props.project} placement={props.placement} />;
  }
  return null;
}

function MachineRail(props: { environmentId: EnvironmentId; placement: Placement }) {
  const accent = useMachineAccent(props.environmentId);
  return <RailLine rail={machineIdentityRail(accent)} placement={props.placement} />;
}

function ProjectRail(props: { project: NonNullable<RailProject>; placement: Placement }) {
  const icon = props.project.projectIcon;
  return (
    <RailLine
      rail={projectIdentityRail({
        projectTitle: props.project.title,
        projectIconColor: icon && "color" in icon ? icon.color : null,
      })}
      placement={props.placement}
    />
  );
}

function RailLine(props: { rail: IdentityRailColors; placement: Placement }) {
  const { rail, placement } = props;
  const style = {
    "--identity-rail-light": rail.light,
    "--identity-rail-dark": rail.dark,
  } as CSSProperties;
  return (
    <span
      aria-hidden
      data-identity-rail={rail.color}
      style={style}
      className={cn(
        "pointer-events-none absolute bg-(--identity-rail-light) dark:bg-(--identity-rail-dark) forced-colors:bg-transparent",
        placement === "row" ? "inset-y-1 start-0 w-0.5 rounded-full" : "inset-x-0 bottom-0 h-px",
      )}
    >
      <span
        data-identity-rail-tag
        className={cn(
          "hidden font-mono text-4xs leading-none text-foreground forced-colors:block",
          placement === "row" ? "absolute top-0 start-0.5" : "absolute bottom-px start-1",
        )}
      >
        {rail.tag}
      </span>
    </span>
  );
}
