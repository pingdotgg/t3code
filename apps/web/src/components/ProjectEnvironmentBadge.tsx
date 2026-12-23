import type { EnvironmentId, EnvironmentMachineKind } from "@t3tools/contracts";
import { isProjectOffline } from "@t3tools/client-runtime/state/presentation";
import { T, useGT } from "gt-react";

import type { SidebarProjectSnapshot } from "~/sidebarProjectGrouping";
import { useOfflineEnvironmentIds } from "~/state/environments";
import { EnvironmentMachineIcon } from "./EnvironmentMachineIcon";
import { SharedTooltipTrigger } from "./ui/shared-tooltip";

export function ProjectEnvironmentBadge(props: {
  readonly group: Pick<SidebarProjectSnapshot, "memberProjects">;
  readonly primaryEnvironmentId: EnvironmentId | null;
  readonly machineByEnvironmentId: ReadonlyMap<EnvironmentId, EnvironmentMachineKind>;
  /** Off while every project is on one machine; an offline project names its machine anyway. */
  readonly showMachine: boolean;
}) {
  const gt = useGT();
  const offline = isProjectOffline(props.group.memberProjects, useOfflineEnvironmentIds());
  const offlineLabel = offline ? (
    <span className="shrink-0 text-xs text-muted-foreground">
      <T>Offline</T>
    </span>
  ) : null;
  const remoteMembers = props.group.memberProjects
    .filter((member) => member.environmentId !== props.primaryEnvironmentId)
    .map((member) => ({
      ...member,
      environmentLabel: member.environmentLabel ?? gt({ context: "machine location" })`Remote`,
    }))
    .sort((a, b) => a.environmentLabel.localeCompare(b.environmentLabel));
  const first = remoteMembers[0];
  if (!first || !(props.showMachine || offline)) return offlineLabel;
  const labels = remoteMembers
    .map((member) => member.environmentLabel)
    .filter((label, index, all) => all.indexOf(label) === index)
    .join(", ");
  const alsoHere = remoteMembers.length < props.group.memberProjects.length;
  const description = alsoHere ? gt`Also on ${{ labels }}` : gt`On ${{ labels }}`;
  return (
    <>
      {offlineLabel}
      <SharedTooltipTrigger
        render={
          <span
            role="img"
            aria-label={description}
            className="inline-flex shrink-0 items-center text-muted-foreground"
          />
        }
        label={description}
      >
        <EnvironmentMachineIcon
          aria-hidden
          kind={props.machineByEnvironmentId.get(first.environmentId) ?? "server"}
          className="size-3.5"
        />
      </SharedTooltipTrigger>
    </>
  );
}
