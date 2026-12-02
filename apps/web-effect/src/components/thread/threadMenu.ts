import { ThreadId, EnvironmentId } from "@t3tools/contracts";
import { Command, Component } from "@effect/ui";
import type { Html } from "@effect/ui/html";
import {
  pickSnoozePreset,
  resolveCustomSnooze,
} from "@t3tools/client-runtime/state/thread-settled";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";
import type { M as Messages } from "gt-i18n";
import {
  Archive,
  CircleCheck,
  Clock as ClockIcon,
  Copy,
  Folder,
  FolderTree,
  GitBranch,
  Hash,
  MailOpen,
  Pencil,
  Pin,
  PinOff,
  RefreshCw,
  Settings,
  TextSearch,
  Timer,
  Trash2,
} from "lucide";

import { isThreadActiveStatus, threadPath, type ThreadItem } from "../../model.ts";
import * as SidebarApi from "../../services/SidebarApi.ts";
import * as T3Server from "../../services/T3Server.ts";
import { Confirm, LucideIcon, Menu } from "../../ui/index.ts";
import { canSnoozeNow, isSnoozedNow } from "../sidebar/sidebarLogic.ts";
import {
  buildThreadMenuItems,
  currentSnoozePresets,
  type SidebarMenuIcon,
  type SidebarMenuItem,
} from "../sidebar/sidebarMenus.ts";
import { ThreadViewMessage } from "./messages.ts";

/** Sidebar entries apps/web's breadcrumb menu leaves out; the rest stays identical to it. */
const SIDEBAR_ONLY = new Set(["fork", "share-guest", "filter-by-project", "turn-into-project"]);

export type ThreadMenuEntry = SidebarMenuItem & { readonly lucide?: LucideNode };
type LucideNode = Parameters<typeof LucideIcon>[1];

const ICONS: Partial<Record<SidebarMenuIcon, LucideNode>> = {
  branch: GitBranch,
  pin: Pin,
  "pin-off": PinOff,
  check: CircleCheck,
  clock: ClockIcon,
  pencil: Pencil,
  refresh: RefreshCw,
  mail: MailOpen,
  folder: FolderTree,
  "move-folder": Folder,
  timer: Timer,
  copy: Copy,
  hash: Hash,
  settings: Settings,
  archive: Archive,
  trash: Trash2,
};

/** The breadcrumb title menu: Find, then the sidebar's thread menu minus its sidebar-only rows. */
export function threadMenuEntries(
  thread: Omit<ThreadItem, "id" | "environmentId" | "projectId" | "provider">,
  now: Date,
  m: Messages,
  canMoveWorkspace: boolean,
): ReadonlyArray<SidebarMenuItem> {
  const nowIso = now.toISOString();
  const items = buildThreadMenuItems(
    {
      branch: thread.branch,
      projectFilter: null,
      isPinned: thread.pinned === true,
      isSettled: thread.settled === true,
      isSnoozed: isSnoozedNow(thread, nowIso),
      canSnoozeNow: canSnoozeNow(thread, nowIso),
      autoSettleEnabled: thread.autoSettleDisabled !== true,
      isRegeneratingTitle: thread.titleRegenerating === true,
      isRunning: isThreadActiveStatus(thread.status),
      hasCompletedRun: thread.latestRunCompletedAt != null,
      canRename: true,
      snoozePresets: currentSnoozePresets(now, m),
      canMoveWorkspace,
    },
    m,
  ).filter((item) => !SIDEBAR_ONLY.has(item.id));
  return [{ id: "find", label: m(msg("Find in thread")) }, ...items];
}

export function findMenuEntry(
  items: ReadonlyArray<SidebarMenuItem>,
  id: string,
): SidebarMenuItem | undefined {
  for (const item of items) {
    if (item.id === id) return item;
    const child = item.children?.find((entry) => entry.id === id);
    if (child) return child;
  }
  return undefined;
}

function entryIcon<M>(h: Html.H<M>, item: SidebarMenuItem) {
  const node = item.id === "find" ? TextSearch : item.icon ? ICONS[item.icon] : undefined;
  return node === undefined
    ? null
    : LucideIcon(h, node, { size: 16 }).attr("class", "size-4 shrink-0 opacity-80");
}

function entryContent<M>(h: Html.H<M>, item: SidebarMenuItem) {
  return [
    item.checked === undefined ? entryIcon(h, item) : null,
    h.span.class("min-w-0 flex-1 truncate").children(item.label),
    item.detail === undefined ? null : Menu.Detail(h).children(item.detail),
  ];
}

function leaf<M>(h: Html.H<M>, menu: Menu.MenuParts, item: SidebarMenuItem) {
  return item.checked !== undefined
    ? Menu.CheckboxItem(h, menu, { value: item.id, closeOnClick: true })
        .key(item.id)
        .attr("aria-label", item.label)
        .children(entryContent(h, item))
    : Menu.Item(h, menu, { value: item.id, variant: item.destructive ? "destructive" : "default" })
        .key(item.id)
        .attr("aria-label", item.label)
        .children(entryContent(h, item));
}

function separatorBefore<M>(h: Html.H<M>, menu: Menu.MenuParts, item: SidebarMenuItem, i: number) {
  return item.separatorBefore && i > 0 ? Menu.Separator(h, menu).key(`sep:${item.id}`) : null;
}

export const kitItems = (items: ReadonlyArray<SidebarMenuItem>) =>
  items.map((item) => ({
    value: item.id,
    label: item.label,
    disabled: item.disabled,
    checked: item.checked,
  }));

/** The popup's rows, with one level of submenus as the sidebar draws them. */
export function threadMenuRows(
  h: Html.H<ThreadViewMessage>,
  root: Menu.MenuParts,
  items: ReadonlyArray<SidebarMenuItem>,
  openSubmenu: string | null,
) {
  return items.flatMap((item, index) => [
    separatorBefore(h, root, item, index),
    item.children === undefined
      ? leaf(h, root, item)
      : Menu.Root(h, {
          key: item.id,
          props: {
            open: openSubmenu === item.id,
            items: kitItems(item.children),
            parentItem: item.id,
          },
          onEmit: Menu.events(h, {
            onOpen: () => ThreadViewMessage.OpenedTitleSubmenu({ menuItemId: item.id }),
            onClose: () => ThreadViewMessage.OpenedTitleSubmenu({ menuItemId: null }),
            onPick: (value) => ThreadViewMessage.PickedThreadAction({ value }),
          }),
          view: (submenu) =>
            h.div.class("contents").children(
              Menu.SubmenuTrigger(h, root, submenu, {
                value: item.id,
                onOpen: ThreadViewMessage.OpenedTitleSubmenu({ menuItemId: item.id }),
              })
                .attr("aria-label", item.label)
                .children(entryContent(h, item), Menu.SubmenuChevron(h)),
              Menu.Popup(h, submenu)
                .attr("aria-label", item.label)
                .class("max-h-[70vh] w-56")
                .children(
                  item.children!.flatMap((child, i) => [
                    separatorBefore(h, submenu, child, i),
                    leaf(h, submenu, child),
                  ]),
                ),
            ),
        }),
  ]);
}

export const ThreadMenuOp = Schema.Union([
  Schema.TaggedStruct("SnoozePreset", { presetId: Schema.String }),
  Schema.TaggedStruct("SnoozeFor", {
    amount: Schema.String,
    unit: Schema.Literals(["minutes", "hours", "days"]),
  }),
  Schema.TaggedStruct("Unsnooze", {}),
  Schema.TaggedStruct("RegenerateTitle", {}),
  Schema.TaggedStruct("SetAutoSettle", { enabled: Schema.Boolean }),
  Schema.TaggedStruct("CopyText", { text: Schema.String }),
  Schema.TaggedStruct("CopyThreadLink", { environmentId: EnvironmentId }),
]);
export type ThreadMenuOp = typeof ThreadMenuOp.Type;

/** The title menu's server and clipboard work, through the same services as the sidebar's. */
export class RunThreadMenuOp extends Command.Service<RunThreadMenuOp>()(
  "t3/thread/RunThreadMenuOp",
  {
    args: { threadId: ThreadId, op: ThreadMenuOp },
    success: Schema.Union([ThreadViewMessage, Component.Noop]),
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const server = yield* T3Server.T3Server;
      const api = yield* SidebarApi.SidebarApi;
      const snoozeUntil = (
        threadId: ThreadId,
        until: string | null,
      ): Effect.Effect<void, string | T3Server.T3ServerError> =>
        until === null
          ? Effect.fail("Choose a time in the future.")
          : Effect.flatMap(Clock.currentTimeMillis, (nowMs) =>
              server.snoozeThread({
                threadId,
                durationHours: Math.max(1 / 60, (Date.parse(until) - nowMs) / 3_600_000),
              }),
            );
      const run = (
        threadId: ThreadId,
        op: ThreadMenuOp,
      ): Effect.Effect<
        void,
        string | T3Server.T3ServerError | SidebarApi.SidebarError | SidebarApi.ClipboardWriteError
      > => {
        switch (op._tag) {
          case "SnoozePreset":
            return Effect.flatMap(Clock.currentTimeMillis, (nowMs) => {
              const now = new Date(nowMs);
              const picked = pickSnoozePreset({
                shown: currentSnoozePresets(now),
                id: op.presetId,
                now,
              });
              return snoozeUntil(threadId, picked?.snoozedUntil ?? null);
            });
          case "SnoozeFor":
            return Effect.flatMap(Clock.currentTimeMillis, (nowMs) =>
              snoozeUntil(
                threadId,
                resolveCustomSnooze(
                  { mode: "duration", amount: op.amount, unit: op.unit },
                  new Date(nowMs),
                ),
              ),
            );
          case "Unsnooze":
            return server.unsnoozeThread(threadId);
          case "RegenerateTitle":
            return api.regenerateThreadTitle(threadId);
          case "SetAutoSettle":
            return api.setThreadAutoSettle({ threadId, enabled: op.enabled });
          case "CopyText":
            return api.copyText(op.text);
          case "CopyThreadLink":
            return Effect.suspend(() =>
              api.copyText(
                `${typeof location === "undefined" ? "" : location.origin}${threadPath({ environmentId: op.environmentId, threadId })}`,
              ),
            );
        }
      };
      return ({ threadId, op }) =>
        run(threadId, op).pipe(
          Effect.match({
            onSuccess: () => Component.noop,
            onFailure: (error) =>
              ThreadViewMessage.FailedAction({
                message:
                  typeof error === "string"
                    ? error
                    : error._tag === "T3ServerRequestError"
                      ? T3Server.t3ServerErrorText(error)
                      : SidebarApi.sidebarErrorText(error),
              }),
          }),
        );
    }),
  );
}

/** apps/web's delete confirmation, then the delete itself goes up to App. */
export const ConfirmDeleteThread = Command.make(
  "t3/thread/ConfirmDeleteThread",
  { args: { title: Schema.String, description: Schema.String, confirmLabel: Schema.String } },
  ({ title, description, confirmLabel }) =>
    Confirm.ask({ title, description, confirmLabel, destructive: true }).pipe(
      Effect.map((confirmed) =>
        confirmed ? ThreadViewMessage.ConfirmedDeleteThread() : Component.noop,
      ),
    ),
);
