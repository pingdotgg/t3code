import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { T, useGT } from "gt-react";
import { ArchiveIcon, ArchiveRestoreIcon, PinIcon, PinOffIcon, Trash2Icon } from "lucide-react";

import { useProjectGroupUpdate } from "../../hooks/useProjectGroupUpdate";
import type {
  SidebarProjectGroupMember,
  SidebarProjectSnapshot,
} from "../../sidebarProjectGrouping";
import { useEnvironmentsWithScope } from "../../state/session";
import { useEnvironments } from "../../state/environments";
import { settingsScopeProjectMachines } from "./settingsScopeAxis";
import { MenuItem, MenuSeparator } from "../ui/menu";

/** What can be done to a whole project, in its row's menu and on its own page. */
export function ProjectMenuItems({
  group,
  allMembers,
  onRemove,
}: {
  /** The project as scoped to the picked machine. */
  readonly group: SidebarProjectSnapshot;
  /** Pin and archive belong to the whole project, even when one machine is picked. */
  readonly allMembers: ReadonlyArray<SidebarProjectGroupMember>;
  readonly onRemove: () => void;
}) {
  const gt = useGT();
  const { environments } = useEnvironments();
  const { updateProjectGroup, canOrganizeProjectGroup } = useProjectGroupUpdate();
  const editableIds = useEnvironmentsWithScope(allMembers, AuthOrchestrationOperateScope);
  const canOrganize = allMembers.every((member) => editableIds.has(member.environmentId));
  const canRemove = group.memberProjects.every((member) => editableIds.has(member.environmentId));
  return (
    <>
      {canOrganizeProjectGroup(allMembers) ? (
        <>
          {group.memberProjects.length < allMembers.length ? (
            <p className="max-w-56 px-2 py-1.5 text-xs text-muted-foreground">
              {gt`Pinning and archiving apply to the whole project: ${{ machines: settingsScopeProjectMachines({ memberProjects: allMembers }, environments).join(", ") }}.`}
            </p>
          ) : null}
          <MenuItem
            disabled={!canOrganize}
            onClick={() =>
              void updateProjectGroup(
                allMembers,
                { pinned: !group.pinned },
                group.pinned ? gt`Failed to unpin project` : gt`Failed to pin project`,
              )
            }
          >
            {group.pinned ? <PinOffIcon /> : <PinIcon />}
            {group.pinned ? <T>Unpin</T> : <T>Pin to the top</T>}
          </MenuItem>
          <MenuItem
            disabled={!canOrganize}
            onClick={() =>
              void updateProjectGroup(
                allMembers,
                { archived: !group.archived },
                group.archived ? gt`Failed to unarchive project` : gt`Failed to archive project`,
              )
            }
          >
            {group.archived ? <ArchiveRestoreIcon /> : <ArchiveIcon />}
            {group.archived ? gt`Unarchive` : gt({ context: "verb, archives a project" })`Archive`}
          </MenuItem>
          <MenuSeparator />
        </>
      ) : null}
      <MenuItem variant="destructive" disabled={!canRemove} onClick={onRemove}>
        <Trash2Icon />
        {group.memberProjects.length < allMembers.length
          ? gt`Remove checkout`
          : allMembers.length > 1
            ? gt`Remove this project everywhere`
            : gt`Remove project`}
      </MenuItem>
    </>
  );
}
