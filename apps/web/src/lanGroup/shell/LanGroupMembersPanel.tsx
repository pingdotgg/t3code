import type { LanGroupSnapshot, LanGroupTaskId } from "@t3tools/contracts";
import { BotIcon, UsersIcon } from "lucide-react";
import { T, useGT, useMessages } from "gt-react";

import {
  BOARD_COLUMN_DOT,
  useBoardColumnLabels,
} from "../../components/board/useBoardColumnLabels";
import { Badge } from "../../components/ui/badge";
import { cn } from "../../lib/utils";
import { currentStage, recentTasks } from "../board/lanGroupBoard.logic";
import { AssigneeLabel } from "../board/LanGroupTaskMarks";
import { MemberMark, PresenceLabel, type LanGroupPresence } from "./memberBits";
import { groupAiName, groupAiStatus, memberAiName, memberAiStatus, memberName } from "./names";

/** Each AI in the group, the group's first, with whose computer and account it runs on. */
export function useGroupAis(snapshot: LanGroupSnapshot): ReadonlyArray<{
  readonly key: string;
  readonly name: string;
  readonly presence: LanGroupPresence;
  readonly host: string;
}> {
  const gt = useGT();
  const m = useMessages();
  const runsOn = (name: string) => gt("{name}'s computer · {name}'s account", { name });
  const owner = memberName(snapshot.members, snapshot.group.ownerMemberId, m);
  return [
    {
      key: "group-ai",
      name: groupAiName(m),
      presence: groupAiStatus(snapshot),
      host: runsOn(owner),
    },
    ...snapshot.members.flatMap((member) => {
      const presence = memberAiStatus(member);
      return presence === null
        ? []
        : [
            {
              key: `member-ai:${member.id}`,
              name: memberAiName(member.name, m),
              presence,
              host: runsOn(member.name),
            },
          ];
    }),
  ];
}

const RECENT_TASKS_SHOWN = 10;

export function LanGroupMembersPanel({
  snapshot,
  onOpenTask,
}: {
  readonly snapshot: LanGroupSnapshot;
  /** Opens a task's detail on the board. */
  readonly onOpenTask?: (taskId: LanGroupTaskId) => void;
}) {
  const gt = useGT();
  const columnLabels = useBoardColumnLabels();
  const ais = useGroupAis(snapshot);
  const tasks = recentTasks(snapshot.tasks, RECENT_TASKS_SHOWN);
  return (
    <aside
      aria-label={gt("Members", { $context: "the people and AIs in a LAN group" })}
      className="hidden w-68 shrink-0 flex-col overflow-y-auto border-s border-border px-3 pb-4 lg:flex"
    >
      <div className="flex h-11 shrink-0 items-center gap-2 border-b border-border text-sm font-medium">
        <UsersIcon aria-hidden className="size-4 text-muted-foreground" />
        <T>Members</T>
        <span className="text-xs font-normal text-muted-foreground tabular-nums">
          {snapshot.members.length + ais.length}
        </span>
      </div>
      <h3 className="mt-4 mb-1 text-xs font-medium text-muted-foreground">
        {gt("People · {count}", { count: snapshot.members.length })}
      </h3>
      <ul className="flex flex-col">
        {snapshot.members.map((member) => (
          <li key={member.id} className="flex min-h-10 items-center gap-2.5 text-sm">
            <MemberMark name={member.name} />
            <span className="min-w-0 truncate">{member.name}</span>
            {member.id === snapshot.group.ownerMemberId ? (
              <Badge size="sm" variant="secondary">
                <T context="the person who hosts a LAN group">Owner</T>
              </Badge>
            ) : null}
            <span className="ms-auto">
              <PresenceLabel presence={member.online ? "online" : "offline"} />
            </span>
          </li>
        ))}
      </ul>
      <h3 className="mt-4 mb-1 text-xs font-medium text-muted-foreground">
        {gt("AI · {count}", { count: ais.length })}
      </h3>
      <ul className="flex flex-col gap-1">
        {ais.map((ai) => (
          <li key={ai.key} className="flex flex-col">
            <div className="flex min-h-10 items-center gap-2.5 text-sm">
              <MemberMark name={ai.name} ai />
              <span className="min-w-0 truncate">{ai.name}</span>
              <span className="ms-auto">
                <PresenceLabel presence={ai.presence} />
              </span>
            </div>
            <p className="ms-9.5 -mt-1 text-xs text-muted-foreground">{ai.host}</p>
          </li>
        ))}
      </ul>
      {tasks.length > 0 ? (
        <>
          <h3 className="mt-4 mb-1 text-xs font-medium text-muted-foreground">
            {gt("Work tasks", { $context: "the group board's latest tasks, beside the chat" })}
          </h3>
          <ul className="mb-4 flex flex-col">
            {tasks.map((task) => {
              const failed = currentStage(task) === "failed";
              return (
                <li key={task.id}>
                  <button
                    type="button"
                    disabled={onOpenTask === undefined}
                    onClick={() => onOpenTask?.(task.id)}
                    className="flex w-full min-w-0 cursor-pointer flex-col gap-0.5 rounded-md px-1.5 py-1.5 text-left outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset disabled:cursor-default"
                  >
                    <span className="w-full truncate text-sm">{task.title}</span>
                    <span className="flex w-full min-w-0 items-center gap-2 text-xs text-muted-foreground">
                      <AssigneeLabel task={task} members={snapshot.members} me={snapshot.me} />
                      <span className="ms-auto flex shrink-0 items-center gap-1">
                        <span
                          aria-hidden
                          className={cn(
                            "size-2 rounded-full",
                            failed ? "bg-destructive" : BOARD_COLUMN_DOT[task.column],
                          )}
                        />
                        {failed
                          ? gt("Failed", { $context: "the AI could not finish the task" })
                          : columnLabels[task.column]}
                      </span>
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        </>
      ) : null}
      <p className="mt-auto flex gap-1.5 border-t border-border pt-3 text-xs leading-relaxed text-muted-foreground">
        <BotIcon aria-hidden className="mt-0.5 size-3.5 shrink-0" />
        <T>AIs act only on people's requests. A message from an AI never wakes another AI.</T>
      </p>
    </aside>
  );
}
