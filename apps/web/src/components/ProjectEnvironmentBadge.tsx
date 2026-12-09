import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, EnvironmentMachineKind } from "@t3tools/contracts";
import { useGT } from "gt-react";

import type { SidebarProjectSnapshot } from "~/sidebarProjectGrouping";
import { offlineEnvironmentIdsAtom } from "~/state/projects";
import { EnvironmentMachineIcon } from "./EnvironmentMachineIcon";
import { SharedTooltipTrigger } from "./ui/shared-tooltip";

export function ProjectEnvironmentBadge(props: {
  readonly group: Pick<SidebarProjectSnapshot, "memberProjects">;
  readonly primaryEnvironmentId: EnvironmentId | null;
  readonly machineByEnvironmentId: ReadonlyMap<EnvironmentId, EnvironmentMachineKind>;
}) {
  const gt = useGT();
  const offlineEnvironmentIds = useAtomValue(offlineEnvironmentIdsAtom);
  const remoteMembers = props.group.memberProjects
    .filter((member) => member.environmentId !== props.primaryEnvironmentId)
    .map((member) => {
      const label = member.environmentLabel ?? gt({ context: "machine location" })`Remote`;
      return {
        ...member,
        environmentLabel: offlineEnvironmentIds.has(member.environmentId)
          ? gt({ context: "machine location that does not answer" })`${{ label }} (offline)`
          : label,
      };
    })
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
    >
      <EnvironmentMachineIcon
        aria-hidden
        kind={props.machineByEnvironmentId.get(first.environmentId) ?? "server"}
        className="size-3.5"
      />
    </SharedTooltipTrigger>
  );
}

/** A visible mark for a project whose every copy is on a machine that stopped answering. */
export function ProjectOfflineLabel(props: {
  readonly group: Pick<SidebarProjectSnapshot, "memberProjects">;
}) {
  const gt = useGT();
  const offlineEnvironmentIds = useAtomValue(offlineEnvironmentIdsAtom);
  const offline =
    props.group.memberProjects.length > 0 &&
    props.group.memberProjects.every((member) => offlineEnvironmentIds.has(member.environmentId));
  if (!offline) return null;
  return <span className="shrink-0 text-muted-foreground text-xs">{gt`Offline`}</span>;
}
