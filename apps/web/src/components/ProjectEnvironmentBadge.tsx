import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { EnvironmentMachineKind } from "@t3tools/contracts/environment";
import { T, useGT } from "gt-react";

import type { SidebarProjectSnapshot } from "~/sidebarProjectGrouping";
import { EnvironmentMachineIcon } from "./EnvironmentMachineIcon";
import { SharedTooltipTrigger } from "./ui/shared-tooltip";

export function ProjectOfflineLabel() {
  return (
    <span className="shrink-0 text-xs text-muted-foreground">
      <T>Offline</T>
    </span>
  );
}

export function ProjectEnvironmentBadge(props: {
  readonly group: Pick<SidebarProjectSnapshot, "memberProjects">;
  readonly primaryEnvironmentId: EnvironmentId | null;
  readonly machineByEnvironmentId: ReadonlyMap<EnvironmentId, EnvironmentMachineKind>;
}) {
  const gt = useGT();
  const remoteMembers = props.group.memberProjects
    .filter((member) => member.environmentId !== props.primaryEnvironmentId)
    .map((member) => ({
      ...member,
      environmentLabel: member.environmentLabel ?? gt({ context: "machine location" })`Remote`,
    }))
    .sort((a, b) => a.environmentLabel.localeCompare(b.environmentLabel));
  const first = remoteMembers[0];
  if (!first) return null;
  const labels = remoteMembers
    .map((member) => member.environmentLabel)
    .filter((label, index, all) => all.indexOf(label) === index)
    .join(", ");
  const alsoHere = remoteMembers.length < props.group.memberProjects.length;
  const description = alsoHere ? gt`Also on ${{ labels }}` : gt`On ${{ labels }}`;
  return (
    <SharedTooltipTrigger
      render={
        <span
          role="img"
          aria-label={description}
          className="inline-flex shrink-0 items-center text-muted-foreground"
        />
      }
      label={description}
      // It opens over the row above, which must stay clickable.
      className="data-open:pointer-events-none"
    >
      <EnvironmentMachineIcon
        aria-hidden
        kind={props.machineByEnvironmentId.get(first.environmentId) ?? "server"}
        className="size-3.5"
      />
    </SharedTooltipTrigger>
  );
}
