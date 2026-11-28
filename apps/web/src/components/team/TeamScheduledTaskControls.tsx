import type { EnvironmentId, ScheduledTask, TeamThreadOwnerKind } from "@t3tools/contracts";
import {
  canCurrentMemberMutateTeamScheduledTask,
  type TeamEnvironmentState,
} from "@t3tools/client-runtime/team";
import { useGT } from "gt-react";
import { Badge } from "../ui/badge";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";

export function teamScheduledTaskActions(
  teamState: TeamEnvironmentState | undefined,
  environmentId: EnvironmentId,
  task: ScheduledTask,
  canOperate: boolean,
) {
  const input = { teamState, environmentId, taskId: task.id, boundThreadId: task.threadId };
  const manage = canOperate && canCurrentMemberMutateTeamScheduledTask(input);
  const ownerKind = teamState?.scheduledTaskMetaByTaskId.get(task.id)?.ownerKind;
  const isAttached = teamState?.environmentById.get(environmentId)?.isDefault === false;
  return {
    manage,
    run: manage && (task.enabled || (ownerKind !== "member" && !isAttached)),
    pause:
      task.enabled &&
      (manage ||
        (canOperate && canCurrentMemberMutateTeamScheduledTask({ ...input, action: "pause" }))),
    delete:
      manage ||
      (canOperate && canCurrentMemberMutateTeamScheduledTask({ ...input, action: "delete" })),
  };
}

export function TeamScheduledTaskOwnerBadge({
  teamState,
  task,
}: {
  readonly teamState: TeamEnvironmentState | undefined;
  readonly task: ScheduledTask;
}) {
  const gt = useGT();
  if (!teamState?.team) return null;
  const meta = teamState.scheduledTaskMetaByTaskId.get(task.id);
  const member = meta?.ownerMemberId ? teamState.memberById.get(meta.ownerMemberId) : null;
  return (
    <Badge variant="outline" data-testid="scheduled-task-owner">
      {meta?.ownerKind !== "member"
        ? gt("Team")
        : member
          ? gt("Creator ({name})", { $id: "team.scheduledTask.creatorName", name: member.pseudo })
          : gt("Creator", { $id: "team.scheduledTask.creator" })}
    </Badge>
  );
}

export function TeamScheduledTaskOwnerField({
  ownerKind,
  pseudo,
  onChange,
  disabled,
}: {
  readonly ownerKind: TeamThreadOwnerKind;
  readonly pseudo: string;
  readonly onChange?: (ownerKind: TeamThreadOwnerKind) => void;
  readonly disabled: boolean;
}) {
  const gt = useGT();
  return (
    <div className="space-y-2">
      {onChange ? (
        <Select
          value={ownerKind}
          disabled={disabled}
          onValueChange={(value) => {
            if (value === "team" || value === "member") onChange(value);
          }}
        >
          <SelectTrigger
            size="sm"
            aria-label={gt("Scheduled task ownership", { $id: "team.scheduledTask.ownership" })}
          >
            <SelectValue>
              {ownerKind === "team"
                ? gt("Team scheduled task", { $id: "team.scheduledTask.teamOwned" })
                : gt("My scheduled task", { $id: "team.scheduledTask.memberOwned" })}
            </SelectValue>
          </SelectTrigger>
          <SelectPopup>
            <SelectItem value="member">
              {gt("My scheduled task", { $id: "team.scheduledTask.memberOwned" })}
            </SelectItem>
            <SelectItem value="team">
              {gt("Team scheduled task", { $id: "team.scheduledTask.teamOwned" })}
            </SelectItem>
          </SelectPopup>
        </Select>
      ) : null}
      <p className="text-xs text-muted-foreground">
        {ownerKind === "team"
          ? gt(
              "Uses the team automation GitHub account when connected. Threads start with “scheduled:”.",
            )
          : gt(
              "Uses the creator’s live permissions and connected GitHub account. Threads start with “{name} (scheduled):”.",
              { name: pseudo },
            )}
      </p>
    </div>
  );
}
