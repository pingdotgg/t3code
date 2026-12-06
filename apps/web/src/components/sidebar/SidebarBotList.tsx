import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { useAtomValue } from "@effect/atom-react";
import {
  buildBotTree,
  groupMemberCandidates,
  resolveGroupMembers,
  type EnvironmentBot,
  type EnvironmentBotFolder,
} from "@t3tools/client-runtime/state/bots";
import { type Bot, type EnvironmentId, isGroupBot, type ProjectId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { T, useGT, Var } from "gt-react";
import {
  ChevronRightIcon,
  EllipsisIcon,
  FolderIcon,
  FolderPlusIcon,
  PlusIcon,
  SquarePenIcon,
} from "lucide-react";
import type { ReactNode } from "react";

import { useLocalStorage } from "~/hooks/useLocalStorage";
import { useNowMinute } from "~/hooks/useNowMinute";
import { serverEnvironment } from "~/state/server";
import { BotAvatar } from "../BotAvatar";
import { cn } from "~/lib/utils";
import { formatRelativeTimeLabel } from "../../timestampFormat";
import { useUiStateStore } from "../../uiStateStore";
import { hasUnseenCompletion, resolveThreadLastVisitedAt } from "../Sidebar.logic";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import type { BotTreeDialogRequest } from "./BotTreeDialog";

function GroupAvatar(props: { members: readonly Bot[]; group: Bot }) {
  const shown = props.members.slice(0, 2);
  if (shown.length < 2) return <BotAvatar bot={props.group} />;
  return (
    <span aria-hidden className="relative size-8 shrink-0">
      {shown.map((member, index) => (
        <BotAvatar
          key={member.id}
          bot={member}
          className={cn(
            "absolute size-5.5 text-2xs ring-2 ring-sidebar",
            index === 0 ? "top-0 left-0" : "right-0 bottom-0",
          )}
        />
      ))}
    </span>
  );
}

// Shell rows carry no message bodies (they stay out of the sidebar's wire budget),
// so the chat's generated title stands in for a last-message preview.
function chatPreview(chat: EnvironmentThreadShell | undefined): string | null {
  return chat === undefined || chat.latestUserMessageAt === null ? null : chat.title;
}

function BotRow(props: {
  entry: EnvironmentBot;
  bots: readonly EnvironmentBot[];
  chat: EnvironmentThreadShell | undefined;
  active: boolean;
  onOpen: (entry: EnvironmentBot, chat: EnvironmentThreadShell | undefined) => void;
  onNewChat: (entry: EnvironmentBot, chat: EnvironmentThreadShell | undefined) => void;
}) {
  const gt = useGT();
  const { entry, chat } = props;
  const { bot } = entry;
  useNowMinute();
  const chatKey = chat ? scopedThreadKey(scopeThreadRef(chat.environmentId, chat.id)) : null;
  const localLastVisitedAt = useUiStateStore((state) =>
    chatKey === null ? undefined : state.threadLastVisitedAtById[chatKey],
  );
  const unread =
    chat !== undefined &&
    !props.active &&
    hasUnseenCompletion({
      ...chat,
      lastVisitedAt: resolveThreadLastVisitedAt(chat.lastVisitedAt, localLastVisitedAt),
    });
  const preview = chatPreview(chat);
  const members = isGroupBot(bot) ? resolveGroupMembers(props.bots, entry) : null;
  const role = bot.role.trim();
  const time = chat ? formatRelativeTimeLabel(chat.updatedAt) : "";
  return (
    <li className="group/bot-row relative list-none">
      <button
        type="button"
        data-testid="sidebar-bot-row"
        aria-current={props.active ? "page" : undefined}
        onClick={() => props.onOpen(entry, chat)}
        className={cn(
          "flex w-full cursor-pointer items-center gap-2.5 rounded-md px-2 py-1.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70",
          props.active ? "bg-sidebar-row-active" : "hover:bg-sidebar-row-hover",
        )}
      >
        {members ? <GroupAvatar group={bot} members={members} /> : <BotAvatar bot={bot} />}
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="flex min-w-0 items-baseline gap-1.5">
            <span className="shrink-0 truncate text-sm font-medium text-sidebar-foreground">
              {bot.name}
            </span>
            {role !== "" ? (
              <span className="min-w-0 truncate text-xs text-sidebar-muted-foreground">
                · {role}
              </span>
            ) : null}
            <span className="ml-auto shrink-0 pl-1 text-2xs text-sidebar-muted-foreground tabular-nums group-hover/bot-row:invisible">
              {time}
            </span>
          </span>
          <span className="flex min-w-0 items-center gap-1.5">
            <span
              className={cn(
                "min-w-0 flex-1 truncate text-xs",
                unread ? "text-sidebar-foreground" : "text-sidebar-muted-foreground",
              )}
            >
              {preview ?? (members ? gt`Group chat` : gt`No messages yet`)}
            </span>
            {unread ? (
              <span className="size-2 shrink-0 rounded-full bg-primary">
                <span className="sr-only">
                  <T>Unread</T>
                </span>
              </span>
            ) : null}
          </span>
        </span>
      </button>
      <span className="absolute top-1 right-1 opacity-0 focus-within:opacity-100 group-hover/bot-row:opacity-100 pointer-coarse:opacity-100">
        <SharedTooltipTrigger
          render={
            <Button
              size="icon-xs"
              variant="ghost-muted"
              aria-label={gt`New chat with ${{ bot: bot.name }}`}
              onClick={() => props.onNewChat(entry, chat)}
            />
          }
          label={
            <T>
              New chat with <Var>{bot.name}</Var>
            </T>
          }
        >
          <SquarePenIcon aria-hidden />
        </SharedTooltipTrigger>
      </span>
    </li>
  );
}

export interface SidebarAssignment {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly title: string;
}

const COLLAPSED_KEY = "t3code:sidebar:collapsed-bot-tree";
const Collapsed = Schema.Record(Schema.String, Schema.Boolean);
const NO_COLLAPSED: Readonly<Record<string, boolean>> = {};

function TreeHeading(props: {
  level: "assignment" | "folder";
  label: string;
  collapsed: boolean;
  onToggle: () => void;
  actions: ReactNode;
}) {
  return (
    <div className="group/tree-heading relative flex h-7 items-center">
      <button
        type="button"
        aria-expanded={!props.collapsed}
        onClick={props.onToggle}
        className={cn(
          "flex h-7 min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-md pr-14 text-left text-xs outline-none hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70",
          props.level === "assignment"
            ? "px-2 font-semibold text-sidebar-foreground"
            : "pl-5 font-medium text-sidebar-muted-foreground",
        )}
      >
        <ChevronRightIcon
          aria-hidden
          className={cn("size-3 shrink-0 transition-transform", !props.collapsed && "rotate-90")}
        />
        {props.level === "folder" ? <FolderIcon aria-hidden className="size-3.5 shrink-0" /> : null}
        <span className="truncate">{props.label}</span>
      </button>
      <span className="absolute top-0.5 right-1 flex gap-0.5 opacity-0 focus-within:opacity-100 group-hover/tree-heading:opacity-100 pointer-coarse:opacity-100">
        {props.actions}
      </span>
    </div>
  );
}

function AssignmentActions(props: { assignment: SidebarAssignment; onNewFolder: () => void }) {
  const gt = useGT();
  const canEdit = useAtomValue(
    serverEnvironment.updateSettings.permissionAtom(props.assignment.environmentId),
  );
  if (!canEdit) return null;
  return (
    <SharedTooltipTrigger
      render={
        <Button
          size="icon-xs"
          variant="ghost-muted"
          aria-label={gt`New folder in ${{ assignment: props.assignment.title }}`}
          onClick={props.onNewFolder}
        />
      }
      label={gt`New folder`}
    >
      <FolderPlusIcon aria-hidden />
    </SharedTooltipTrigger>
  );
}

function FolderActions(props: {
  folder: EnvironmentBotFolder;
  onNewBot: () => void;
  onNewGroup: () => void;
  onRename: () => void;
  onDelete: () => void;
}) {
  const gt = useGT();
  const canEdit = useAtomValue(
    serverEnvironment.updateSettings.permissionAtom(props.folder.environmentId),
  );
  if (!canEdit) return null;
  const name = props.folder.folder.name;
  return (
    <>
      <Menu>
        <MenuTrigger
          render={
            <Button
              size="icon-xs"
              variant="ghost-muted"
              aria-label={gt`Add to ${{ folder: name }}`}
            />
          }
        >
          <PlusIcon aria-hidden />
        </MenuTrigger>
        <MenuPopup align="end">
          <MenuItem onClick={props.onNewBot}>
            <T>New bot</T>
          </MenuItem>
          <MenuItem onClick={props.onNewGroup}>
            <T>New group chat</T>
          </MenuItem>
        </MenuPopup>
      </Menu>
      <Menu>
        <MenuTrigger
          render={
            <Button
              size="icon-xs"
              variant="ghost-muted"
              aria-label={gt`Folder actions for ${{ folder: name }}`}
            />
          }
        >
          <EllipsisIcon aria-hidden />
        </MenuTrigger>
        <MenuPopup align="end">
          <MenuItem onClick={props.onRename}>
            <T>Rename folder</T>
          </MenuItem>
          <MenuItem variant="destructive" onClick={props.onDelete}>
            <T>Delete folder</T>
          </MenuItem>
        </MenuPopup>
      </Menu>
    </>
  );
}

/**
 * The user's bots and group chats: unfiled ones first, then each assignment (project) in scope
 * with the folders the user made in it.
 */
export function SidebarAssignmentTree(props: {
  assignments: readonly SidebarAssignment[];
  bots: readonly EnvironmentBot[];
  folders: readonly EnvironmentBotFolder[];
  chats: ReadonlyMap<string, EnvironmentThreadShell>;
  routeThreadKey: string | null;
  onOpen: (entry: EnvironmentBot, chat: EnvironmentThreadShell | undefined) => void;
  onNewChat: (entry: EnvironmentBot, chat: EnvironmentThreadShell | undefined) => void;
  onRequest: (request: BotTreeDialogRequest) => void;
  onDeleteFolder: (folder: EnvironmentBotFolder) => void;
}) {
  const [storedCollapsed, setCollapsed] = useLocalStorage(COLLAPSED_KEY, NO_COLLAPSED, Collapsed);
  const collapsed = storedCollapsed ?? NO_COLLAPSED;
  const toggle = (key: string) =>
    setCollapsed((current) => toggleCollapsed(current ?? NO_COLLAPSED, key));
  const tree = buildBotTree(props.folders, props.bots);
  if (props.assignments.length === 0 && tree.unfiled.length === 0) return null;
  const renderRows = (bots: readonly EnvironmentBot[], nested: boolean) =>
    bots.length === 0 ? null : (
      <ul className={cn("flex flex-col gap-px", nested && "pl-3")}>
        {bots.map((entry) => {
          const chat = props.chats.get(entry.key);
          return (
            <BotRow
              key={entry.key}
              entry={entry}
              bots={props.bots}
              chat={chat}
              active={
                chat !== undefined &&
                props.routeThreadKey ===
                  scopedThreadKey(scopeThreadRef(chat.environmentId, chat.id))
              }
              onOpen={props.onOpen}
              onNewChat={props.onNewChat}
            />
          );
        })}
      </ul>
    );
  return (
    <div data-testid="sidebar-bot-list" className="mb-2 flex flex-col gap-1">
      {renderRows(tree.unfiled, false)}
      {props.assignments.map((assignment) => {
        const folders = tree.foldersByProject.get(assignment.key) ?? [];
        const assignmentCollapsed = collapsed[assignment.key] === true;
        return (
          <section
            key={assignment.key}
            data-testid="sidebar-assignment"
            aria-label={assignment.title}
            className="flex flex-col"
          >
            <TreeHeading
              level="assignment"
              label={assignment.title}
              collapsed={assignmentCollapsed}
              onToggle={() => toggle(assignment.key)}
              actions={
                <AssignmentActions
                  assignment={assignment}
                  onNewFolder={() =>
                    props.onRequest({
                      kind: "new-folder",
                      environmentId: assignment.environmentId,
                      projectId: assignment.projectId,
                      assignment: assignment.title,
                    })
                  }
                />
              }
            />
            {assignmentCollapsed
              ? null
              : folders.map(({ folder, bots }) => {
                  const folderCollapsed = collapsed[folder.key] === true;
                  return (
                    <section key={folder.key} aria-label={folder.folder.name}>
                      <TreeHeading
                        level="folder"
                        label={folder.folder.name}
                        collapsed={folderCollapsed}
                        onToggle={() => toggle(folder.key)}
                        actions={
                          <FolderActions
                            folder={folder}
                            onNewBot={() => props.onRequest({ kind: "new-bot", folder })}
                            onNewGroup={() =>
                              props.onRequest({
                                kind: "new-group",
                                folder,
                                candidates: groupMemberCandidates(props.bots, {
                                  environmentId: folder.environmentId,
                                  projectId: folder.folder.projectId,
                                }),
                              })
                            }
                            onRename={() => props.onRequest({ kind: "rename-folder", folder })}
                            onDelete={() => props.onDeleteFolder(folder)}
                          />
                        }
                      />
                      {folderCollapsed ? null : renderRows(bots, true)}
                    </section>
                  );
                })}
          </section>
        );
      })}
    </div>
  );
}

function toggleCollapsed(
  current: Readonly<Record<string, boolean>>,
  key: string,
): Readonly<Record<string, boolean>> {
  if (current[key] !== true) return { ...current, [key]: true };
  return Object.fromEntries(Object.entries(current).filter(([entryKey]) => entryKey !== key));
}
