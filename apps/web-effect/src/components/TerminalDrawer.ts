import { Command, Component, Mount, Subscription, UiSchema } from "@effect/ui";
import { Html } from "@effect/ui/html";
import {
  type ContextMenuItem,
  ContextMenuSource,
  DEFAULT_CODE_FONT_SIZE,
  DEFAULT_TERMINAL_ID,
  ThreadId,
} from "@t3tools/contracts";
import { nextTerminalId } from "@t3tools/shared/terminalLabels";
import { getTerminalLabel } from "@t3tools/shared/terminalLabelsCopy";
import { msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import {
  Plus,
  Square,
  SquareSplitHorizontal,
  SquareSplitVertical,
  TerminalSquare,
  Trash2,
  X,
} from "lucide";

import { I18n } from "../i18n/I18n.ts";
import { messagesFor } from "../i18n/messages.ts";
import * as FilesApi from "../services/FilesApi.ts";
import * as SettingsCoreApi from "../services/SettingsCoreApi.ts";
import { isElectron } from "../lib/desktop.ts";
import { Button, Confirm, LucideIcon, type LucideIconNode, Menu } from "../ui/index.ts";
import { nativeMenu, ShowNativeMenu } from "./desktop/menus/nativeMenu.ts";
import { closedTooltip, OpenTooltip, type Tips, WithTooltip } from "./panel/chrome.ts";
import { ResizeHandle } from "./panel/resize.ts";
import { resolveHandledCommand, shortcutLabelForCommand } from "../lib/keybindings.ts";
import { storedJson } from "../lib/storage.ts";
import {
  GhosttyTerminalEvent,
  MountGhosttyTerminal,
  TerminalMenuAction,
} from "./terminal/GhosttyTerminal.ts";
import { terminalContextRecord } from "./terminal/terminalContext.ts";
import { workspacePathFor } from "./terminal/workspacePath.ts";
import { PreviewComposerInbox } from "./preview/PreviewComposerInbox.ts";

export const TerminalDrawerProps = Schema.Struct({
  threadId: ThreadId,
  cwd: Schema.String,
  theme: Schema.optional(Schema.Literals(["dark", "light"])),
  /** A drawer under the chat (resizable), or a right panel surface that fills its slot. */
  placement: Schema.optional(Schema.Literals(["drawer", "panel"])),
});
export type TerminalDrawerProps = typeof TerminalDrawerProps.Type;

const SessionState = Schema.Struct({
  status: Schema.Literals(["connecting", "running", "exited", "error"]),
  exitCode: Schema.NullOr(Schema.Number),
  label: Schema.String,
  /** Bumped by Restart; the pane's mount re-attaches, restarting a stopped shell. */
  attempt: Schema.Number,
});
type SessionState = typeof SessionState.Type;

const SplitDirection = Schema.Literals(["horizontal", "vertical"]);

const TERMINAL_SHORTCUTS: ReadonlySet<string> = new Set([
  "terminal.close",
  "terminal.new",
  "terminal.split",
  "terminal.splitVertical",
  "terminal.previous",
  "terminal.next",
]);

const TERMINAL_CONTEXT = { context: { terminalFocus: true, terminalOpen: true } };
// The default keybindings and platform are fixed for the page's life; resolve the labels once.
let shortcutLabels:
  | Readonly<Record<"split" | "splitVertical" | "new" | "close", string | null>>
  | undefined;
const terminalShortcutLabels = () =>
  (shortcutLabels ??= {
    split: shortcutLabelForCommand("terminal.split", TERMINAL_CONTEXT),
    splitVertical: shortcutLabelForCommand("terminal.splitVertical", TERMINAL_CONTEXT),
    new: shortcutLabelForCommand("terminal.new", TERMINAL_CONTEXT),
    close: shortcutLabelForCommand("terminal.close", TERMINAL_CONTEXT),
  });

/** apps/web's cycleThreadTerminal: the next or previous terminal, groups in order, wrapping. */
const adjacentTerminal = (
  groups: ReadonlyArray<{ readonly terminalIds: ReadonlyArray<string> }>,
  activeId: string,
  direction: "previous" | "next",
) => {
  const order = groups.flatMap((group) => group.terminalIds);
  if (order.length < 2) return null;
  const index = order.indexOf(activeId);
  const step = direction === "next" ? 1 : -1;
  return order[(Math.max(index, 0) + step + order.length) % order.length] ?? null;
};

/** Terminals shown together; more than one is a split, side by side or stacked. */
const TerminalGroup = Schema.Struct({
  terminalIds: Schema.Array(Schema.String),
  splitDirection: SplitDirection,
});
type TerminalGroup = typeof TerminalGroup.Type;

export const TerminalDrawerModel = Schema.Struct({
  groups: Schema.Array(TerminalGroup),
  /** The focused terminal; its group is the one shown. */
  activeId: Schema.String,
  sessions: Schema.Record(Schema.String, SessionState),
  height: Schema.Number,
  error: Schema.NullOr(Schema.String),
  /** The `confirmTerminalClose` client setting; apps/web asks before closing unless it's off. */
  confirmClose: Schema.Boolean,
  /** apps/web's terminal font: the code font, or the terminal's own with advanced typography. */
  fontFamily: Schema.String,
  fontSize: Schema.Number,
  tooltip: OpenTooltip,
  /** The open context menu: the in-page one on the web, the OS one in the desktop app. */
  menu: Schema.NullOr(
    Schema.Struct({
      terminalId: Schema.String,
      x: Schema.Number,
      y: Schema.Number,
      source: ContextMenuSource,
      hasSelection: Schema.Boolean,
    }),
  ),
  /** The last picked menu item, which the terminal's mount runs once per `nonce`. */
  menuAction: Schema.NullOr(
    Schema.Struct({
      terminalId: Schema.String,
      action: TerminalMenuAction,
      nonce: Schema.Number,
    }),
  ),
});
export type TerminalDrawerModel = typeof TerminalDrawerModel.Type;

export const TerminalDrawerMessage = UiSchema.TaggedEnum({
  ReportedTerminal: { terminalId: Schema.String, event: GhosttyTerminalEvent },
  FocusedPane: { terminalId: Schema.String },
  PressedNewTerminal: {},
  PressedSplit: { direction: SplitDirection },
  SelectedTerminal: { terminalId: Schema.String },
  PressedCloseTerminal: { terminalId: Schema.String },
  ConfirmedCloseTerminal: { terminalId: Schema.String },
  ChangedTerminalSettings: {
    confirm: Schema.Boolean,
    fontFamily: Schema.String,
    fontSize: Schema.Number,
  },
  PressedRestart: { terminalId: Schema.String },
  ResizedDrawer: { height: Schema.Number },
  FailedTerminalCommand: { message: Schema.String },
  RequestedOpenTooltip: { id: Schema.String },
  RequestedCloseTooltip: { id: Schema.String },
  PickedMenuItem: { value: Schema.String },
  DismissedMenu: {},
});
export type TerminalDrawerMessage = typeof TerminalDrawerMessage.Type;

export const TerminalDrawerEvents = UiSchema.TaggedEnum({
  RequestedClose: {},
  /** A file path activated in output; `path` is workspace-relative when inside the cwd. */
  RequestedOpenFile: { path: Schema.String, line: Schema.Number },
});
export type TerminalDrawerEvents = typeof TerminalDrawerEvents.Type;

const storedHeight = storedJson("t3code.effect.terminal.height", Schema.Number);
const storedGroups = (threadId: ThreadId) =>
  storedJson(
    `t3code.effect.terminal.groups.${threadId}`,
    Schema.Struct({ groups: Schema.Array(TerminalGroup), activeId: Schema.String }),
  );
const DEFAULT_HEIGHT = 280;
const MIN_HEIGHT = 180;
const MAX_HEIGHT = 900;
const MAX_TERMINALS_PER_GROUP = 4;

const connecting = (attempt: number): SessionState => ({
  status: "connecting",
  exitCode: null,
  label: "",
  attempt,
});

class ControlTerminal extends Command.Service<ControlTerminal>()("t3/terminal/ControlTerminal", {
  args: { threadId: ThreadId, terminalId: Schema.String },
  success: Schema.Union([TerminalDrawerMessage, Component.Noop]),
  mode: "queue",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const files = yield* FilesApi.FilesApi;
      return ({ threadId, terminalId }) =>
        files.terminalClose({ threadId, terminalId }).pipe(
          Effect.match({
            onSuccess: () => Component.noop,
            onFailure: (error) =>
              TerminalDrawerMessage.FailedTerminalCommand({
                message: FilesApi.filesErrorText(error),
              }),
          }),
        );
    }),
  );
}

/** apps/web's addTerminalContextToDraft: the selection goes to the thread's composer. */
const DeliverTerminalContext = Command.make(
  "DeliverTerminalContext",
  {
    args: {
      threadId: ThreadId,
      terminalId: Schema.String,
      terminalLabel: Schema.String,
      lineStart: Schema.Number,
      lineEnd: Schema.Number,
      text: Schema.String,
    },
  },
  ({ threadId, ...selection }) =>
    Effect.gen(function* () {
      const inbox = yield* PreviewComposerInbox;
      yield* inbox.deliverTerminal(
        threadId,
        terminalContextRecord({ id: SecureRandom.uuidV4Unsafe(), ...selection }),
      );
      return Component.noop;
    }),
);

// apps/web's terminalCloseConfirm: its in-app confirm dialog, destructive, default focus.
const ConfirmCloseTerminal = Command.make(
  "ConfirmCloseTerminal",
  {
    args: {
      terminalId: Schema.String,
      ask: Schema.Boolean,
      title: Schema.String,
      description: Schema.String,
      confirmLabel: Schema.String,
    },
  },
  ({ terminalId, ask, title, description, confirmLabel }) =>
    (ask
      ? Confirm.ask({ title, description, confirmLabel, destructive: true })
      : Effect.succeed(true)
    ).pipe(
      Effect.map((confirmed) =>
        confirmed ? TerminalDrawerMessage.ConfirmedCloseTerminal({ terminalId }) : Component.noop,
      ),
    ),
);

const persistGroups = (
  threadId: ThreadId,
  groups: ReadonlyArray<TerminalGroup>,
  activeId: string,
) => storedGroups(threadId).save({ groups, activeId });

const groupOf = (groups: ReadonlyArray<TerminalGroup>, terminalId: string) =>
  groups.find((group) => group.terminalIds.includes(terminalId)) ?? null;

const terminalLabel = (terminalId: string, session: SessionState | undefined, m: MFunctionType) => {
  const base = getTerminalLabel(terminalId === "default" ? DEFAULT_TERMINAL_ID : terminalId, m);
  return session && session.label.length > 0 ? `${base} · ${session.label}` : base;
};

const isMenuAction = Schema.is(TerminalMenuAction);

/** apps/web's terminalContextMenuItems. */
const terminalMenuItems = (
  hasSelection: boolean,
  m: MFunctionType,
): ReadonlyArray<ContextMenuItem<TerminalMenuAction>> => [
  { id: "add-to-chat", label: m(msg("Add to chat")), disabled: !hasSelection },
  { id: "copy", label: m(msg("Copy")), disabled: !hasSelection },
  { id: "paste", label: m(msg("Paste")) },
  { id: "select-all", label: m(msg("Select all", { $context: "select all terminal text" })) },
  { id: "scroll-to-bottom", label: m(msg("Jump to latest")) },
];

const single = (terminalId: string): TerminalGroup => ({
  terminalIds: [terminalId],
  splitDirection: "horizontal",
});

export const TerminalDrawer = Html.component({
  name: "TerminalDrawer",
  props: TerminalDrawerProps,
  model: TerminalDrawerModel,
  message: TerminalDrawerMessage,
  events: TerminalDrawerEvents,
  reads: { i18n: I18n },
  restore: false,
})
  .make({
    init: ($) => {
      const stored = Option.getOrNull(storedGroups($.props.threadId).read());
      const kept = (stored?.groups ?? []).filter((group) => group.terminalIds.length > 0);
      const groups = kept.length > 0 ? kept : [single(DEFAULT_TERMINAL_ID)];
      const terminalIds = groups.flatMap((group) => group.terminalIds);
      const activeId = terminalIds.includes(stored?.activeId ?? "")
        ? stored!.activeId
        : terminalIds[0]!;
      return {
        groups,
        activeId,
        sessions: Object.fromEntries(terminalIds.map((id) => [id, connecting(0)])),
        height: storedHeight.readOr(DEFAULT_HEIGHT),
        error: null,
        confirmClose: true,
        fontFamily: "",
        fontSize: DEFAULT_CODE_FONT_SIZE,
        tooltip: null,
        menu: null,
        menuAction: null,
      };
    },
    update: {
      RequestedOpenTooltip: ($, { id }) => $.evolve({ tooltip: id }),
      RequestedCloseTooltip: ($, { id }) =>
        $.evolve({ tooltip: closedTooltip($.model.tooltip, id) }),
      ReportedTerminal: ($, { terminalId, event }) => {
        const session = $.model.sessions[terminalId] ?? connecting(0);
        return GhosttyTerminalEvent.match(event, {
          ChangedStatus: ({ status, exitCode }) =>
            $.evolve({
              sessions: (prev) => ({ ...prev, [terminalId]: { ...session, status, exitCode } }),
              ...(status === "running" ? { error: null } : {}),
            }),
          ChangedActivity: ({ label }) =>
            $.evolve({ sessions: (prev) => ({ ...prev, [terminalId]: { ...session, label } }) }),
          ActivatedPath: ({ path, line }) =>
            $.emit(
              TerminalDrawerEvents.RequestedOpenFile({
                path: workspacePathFor(path, $.props.cwd),
                line,
              }),
            ),
          FailedTerminal: ({ message }) => $.evolve({ error: message }),
          AddedSelectionToChat: ({ lineStart, lineEnd, text }) =>
            $.run(
              DeliverTerminalContext.make({
                threadId: $.props.threadId,
                terminalId,
                terminalLabel: getTerminalLabel(
                  terminalId === "default" ? DEFAULT_TERMINAL_ID : terminalId,
                  messagesFor($.reads.i18n.locale),
                ),
                lineStart,
                lineEnd,
                text,
              }),
            ),
          RequestedContextMenu: ({ x, y, source, hasSelection }) =>
            $.evolve({ menu: { terminalId, x, y, source, hasSelection } }).run(
              ...nativeMenu(
                terminalMenuItems(hasSelection, messagesFor($.reads.i18n.locale)),
                { x, y, source },
                (value) =>
                  value === null
                    ? TerminalDrawerMessage.DismissedMenu()
                    : TerminalDrawerMessage.PickedMenuItem({ value }),
              ),
            ),
        });
      },
      DismissedMenu: ($) => $.evolve({ menu: null }),
      PickedMenuItem: ($, { value }) => {
        const menu = $.model.menu;
        if (menu === null || !isMenuAction(value)) return $.evolve({ menu: null });
        return $.evolve({
          menu: null,
          menuAction: {
            terminalId: menu.terminalId,
            action: value,
            nonce: ($.model.menuAction?.nonce ?? 0) + 1,
          },
        });
      },
      FocusedPane: ($, { terminalId }) =>
        terminalId === $.model.activeId ? $.model : $.evolve({ activeId: terminalId }),
      PressedNewTerminal: ($) => {
        const id = nextTerminalId($.model.groups.flatMap((group) => group.terminalIds));
        const groups = [...$.model.groups, single(id)];
        return $.evolve({
          groups,
          activeId: id,
          sessions: (prev) => ({ ...prev, [id]: connecting(0) }),
        }).run(persistGroups($.props.threadId, groups, id));
      },
      PressedSplit: ($, { direction }) => {
        const group = groupOf($.model.groups, $.model.activeId);
        if (group === null || group.terminalIds.length >= MAX_TERMINALS_PER_GROUP) return $;
        const id = nextTerminalId($.model.groups.flatMap((entry) => entry.terminalIds));
        const groups = $.model.groups.map((entry) =>
          entry === group
            ? { terminalIds: [...entry.terminalIds, id], splitDirection: direction }
            : entry,
        );
        return $.evolve({
          groups,
          activeId: id,
          sessions: (prev) => ({ ...prev, [id]: connecting(0) }),
        }).run(persistGroups($.props.threadId, groups, id));
      },
      SelectedTerminal: ($, { terminalId }) =>
        $.evolve({ activeId: terminalId }).run(
          persistGroups($.props.threadId, $.model.groups, terminalId),
        ),
      PressedCloseTerminal: ($, { terminalId }) => {
        const m = messagesFor($.reads.i18n.locale);
        const label = terminalLabel(terminalId, $.model.sessions[terminalId], m);
        return $.run(
          ConfirmCloseTerminal.make({
            terminalId,
            ask: $.model.confirmClose,
            title: m(msg('Close terminal "{label}"?', { label })),
            description: m(msg("This stops the running process and clears its history.")),
            confirmLabel: m(msg("Confirm")),
          }),
        );
      },
      ChangedTerminalSettings: ($, { confirm, fontFamily, fontSize }) =>
        $.evolve({ confirmClose: confirm, fontFamily, fontSize }),
      ConfirmedCloseTerminal: ($, { terminalId }) => {
        const close = ControlTerminal.make({ threadId: $.props.threadId, terminalId });
        const order = $.model.groups.flatMap((group) => group.terminalIds);
        const groups = $.model.groups
          .map((group) => ({
            ...group,
            terminalIds: group.terminalIds.filter((id) => id !== terminalId),
          }))
          .filter((group) => group.terminalIds.length > 0);
        // Closing the last terminal closes the drawer; it reopens with a fresh shell.
        if (groups.length === 0) {
          return $.run(
            close,
            persistGroups($.props.threadId, [single(DEFAULT_TERMINAL_ID)], DEFAULT_TERMINAL_ID),
          ).emit(TerminalDrawerEvents.RequestedClose());
        }
        const remaining = groups.flatMap((group) => group.terminalIds);
        const activeId =
          $.model.activeId === terminalId
            ? remaining[Math.min(order.indexOf(terminalId), remaining.length - 1)]!
            : $.model.activeId;
        return $.evolve({ groups, activeId }).run(
          close,
          persistGroups($.props.threadId, groups, activeId),
        );
      },
      PressedRestart: ($, { terminalId }) => {
        const session = $.model.sessions[terminalId] ?? connecting(0);
        return $.evolve({
          sessions: (prev) => ({ ...prev, [terminalId]: connecting(session.attempt + 1) }),
          error: null,
          activeId: terminalId,
        });
      },
      ResizedDrawer: ($, { height }) => $.evolve({ height }).run(storedHeight.save(height)),
      FailedTerminalCommand: ($, { message }) => $.evolve({ error: message }),
    },
    subscriptions: () => [
      Subscription.make(
        "terminal-settings",
        Stream.unwrap(
          Effect.map(SettingsCoreApi.SettingsCoreApi, (settings) =>
            Stream.zipLatest(settings.clientSettings, settings.devicePreferences).pipe(
              Stream.map(([client, device]) => ({
                confirm: client.confirmTerminalClose,
                fontFamily: device.typographyAdvanced
                  ? client.fontFamilyTerminal
                  : client.fontFamilyCode,
                fontSize: device.typographyAdvanced ? client.fontSizeTerminal : client.fontSizeCode,
              })),
              Stream.changesWith(
                (a, b) =>
                  a.confirm === b.confirm &&
                  a.fontFamily === b.fontFamily &&
                  a.fontSize === b.fontSize,
              ),
              Stream.map((next) => TerminalDrawerMessage.ChangedTerminalSettings(next)),
            ),
          ),
        ),
      ),
    ],
    view: (h, model) => {
      const props = h.props;
      const m = messagesFor(h.reads.i18n.locale);
      const isPanel = props.placement === "panel";
      const activeId = model.activeId;
      const activeGroup = groupOf(model.groups, activeId) ?? single(activeId);
      const theme = props.theme ?? "dark";
      const terminalCount = model.groups.reduce((sum, group) => sum + group.terminalIds.length, 0);
      const hasSidebar = terminalCount > 1;
      const showGroupHeaders =
        model.groups.length > 1 || model.groups.some((group) => group.terminalIds.length > 1);
      const atSplitLimit = activeGroup.terminalIds.length >= MAX_TERMINALS_PER_GROUP;
      const labelOf = (id: string) => terminalLabel(id, model.sessions[id], m);
      const icon = (node: LucideIconNode, className: string) =>
        LucideIcon(h, node, { size: 13 }).attr("class", `pointer-events-none ${className}`);

      const shortcuts = terminalShortcutLabels();
      const splitLabel = atSplitLimit
        ? m(
            msg("Split Terminal Horizontally (max {max} per group)", {
              max: MAX_TERMINALS_PER_GROUP,
            }),
          )
        : shortcuts.split
          ? m(msg("Split Terminal Horizontally ({shortcut})", { shortcut: shortcuts.split }))
          : m(msg("Split Terminal Horizontally"));
      const splitVerticalLabel = atSplitLimit
        ? m(
            msg("Split Terminal Vertically (max {max} per group)", {
              max: MAX_TERMINALS_PER_GROUP,
            }),
          )
        : shortcuts.splitVertical
          ? m(
              msg("Split Terminal Vertically ({shortcut})", {
                shortcut: shortcuts.splitVertical,
              }),
            )
          : m(msg("Split Terminal Vertically"));
      const actions: ReadonlyArray<{
        readonly key: string;
        readonly label: string;
        readonly node: LucideIconNode;
        readonly onPress: TerminalDrawerMessage | undefined;
      }> = [
        {
          key: "split",
          label: splitLabel,
          node: SquareSplitHorizontal,
          onPress: atSplitLimit
            ? undefined
            : TerminalDrawerMessage.PressedSplit({ direction: "horizontal" }),
        },
        {
          key: "split-vertical",
          label: splitVerticalLabel,
          node: SquareSplitVertical,
          onPress: atSplitLimit
            ? undefined
            : TerminalDrawerMessage.PressedSplit({ direction: "vertical" }),
        },
        {
          key: "new",
          label: shortcuts.new
            ? m(msg("New Terminal ({shortcut})", { shortcut: shortcuts.new }))
            : m(msg("New Terminal")),
          node: Plus,
          onPress: TerminalDrawerMessage.PressedNewTerminal(),
        },
        {
          key: "close",
          label: shortcuts.close
            ? m(msg("Close Terminal ({shortcut})", { shortcut: shortcuts.close }))
            : m(msg("Close Terminal")),
          node: Trash2,
          onPress: TerminalDrawerMessage.PressedCloseTerminal({ terminalId: activeId }),
        },
      ];
      const tips: Tips<TerminalDrawerMessage> = {
        openId: model.tooltip,
        onOpen: (id) => TerminalDrawerMessage.RequestedOpenTooltip({ id }),
        onClose: (id) => TerminalDrawerMessage.RequestedCloseTooltip({ id }),
      };
      // apps/web's TerminalActionButton: its label shows below it.
      const actionButton = (action: (typeof actions)[number], className: string) =>
        WithTooltip(h, tips, {
          id: `action:${action.key}`,
          label: action.label,
          side: "bottom",
          sideOffset: 6,
          trigger: (tooltip) =>
            tooltip
              .trigger(h.button)
              .attr("type", "button")
              .attr("aria-label", action.label)
              .attr("aria-disabled", action.onPress === undefined ? "true" : undefined)
              .class(
                className,
                action.onPress === undefined
                  ? "cursor-not-allowed opacity-64 hover:bg-transparent"
                  : "cursor-pointer",
              )
              .on("click", () => action.onPress)
              .children(icon(action.node, "size-3.25")),
        });

      // apps/web's floating toolbar while only one terminal is open.
      const floatingToolbar = h.div
        .class("pointer-events-none absolute top-2 right-2 z-20")
        .children(
          h.div
            .class(
              "pointer-events-auto inline-flex items-center overflow-hidden rounded-md border border-border/80 bg-background shadow-xs",
            )
            .children(
              actions.flatMap((action, index) => [
                index === 0 ? null : h.div.key(`sep-${action.key}`).class("h-4 w-px bg-border/80"),
                actionButton(action, "p-1 text-foreground/90 transition-colors hover:bg-accent"),
              ]),
            ),
        );

      const sidebarGroup = (group: TerminalGroup) => {
        const groupActive = group.terminalIds.includes(activeId);
        const split = group.terminalIds.length > 1;
        const groupLabel = !split
          ? m(msg("Single", { $context: "terminal group with one terminal" }))
          : group.splitDirection === "vertical"
            ? m(msg("Stacked", { $context: "terminals split vertically" }))
            : m(msg("Side by side", { $context: "terminals split horizontally" }));
        const groupActiveId = groupActive ? activeId : group.terminalIds[0]!;
        return h.div
          .key(group.terminalIds[0]!)
          .class("pb-0.5")
          .children(
            showGroupHeaders
              ? h.button
                  .attr("type", "button")
                  .class(
                    "flex h-[22px] w-full cursor-pointer items-center gap-1 rounded px-1.5 text-[11px]",
                    groupActive
                      ? "bg-accent/50 text-foreground"
                      : "text-muted-foreground hover:bg-accent/40 hover:text-foreground",
                  )
                  .on("click", () =>
                    TerminalDrawerMessage.SelectedTerminal({ terminalId: groupActiveId }),
                  )
                  .children(
                    icon(
                      !split
                        ? Square
                        : group.splitDirection === "vertical"
                          ? SquareSplitVertical
                          : SquareSplitHorizontal,
                      "size-3 shrink-0",
                    ),
                    h.span.class("min-w-0 flex-1 truncate text-left").children(groupLabel),
                    h.span
                      .class("text-muted-foreground/70 text-[10px] tabular-nums")
                      .children(String(group.terminalIds.length)),
                  )
              : null,
            h.div.class("flex flex-col gap-0.5").children(
              group.terminalIds.map((terminalId) => {
                const isActive = terminalId === activeId;
                const label = labelOf(terminalId);
                const closeLabel = m(msg("Close {terminal}", { terminal: label }));
                return h.div
                  .key(terminalId)
                  .class(
                    "group/tab flex h-6 w-full items-center gap-0.5 rounded-md pr-2 pl-1.5 text-xs",
                    isActive
                      ? "bg-accent text-foreground"
                      : "text-muted-foreground hover:bg-accent/60 hover:text-foreground",
                  )
                  .children(
                    WithTooltip(h, tips, {
                      id: `close:${terminalId}`,
                      label: closeLabel,
                      trigger: (tooltip) =>
                        tooltip
                          .trigger(h.button)
                          .attr("type", "button")
                          .attr("aria-label", closeLabel)
                          .class(
                            "group/close relative flex size-4 shrink-0 cursor-pointer items-center justify-center rounded-sm hover:bg-muted",
                          )
                          .on("click", () =>
                            TerminalDrawerMessage.PressedCloseTerminal({ terminalId }),
                          )
                          .children(
                            h.span
                              .class(
                                "relative flex size-3 items-center justify-center group-hover/tab:hidden group-focus-visible/close:hidden",
                              )
                              .children(icon(TerminalSquare, "size-3 shrink-0")),
                            icon(
                              X,
                              "hidden size-3 group-hover/tab:block group-focus-visible/close:block",
                            ),
                          ),
                    }),
                    h.button
                      .attr("type", "button")
                      .attr("role", "tab")
                      .attr("aria-selected", isActive ? "true" : "false")
                      .class("flex min-w-0 flex-1 cursor-pointer items-center gap-1 text-left")
                      .on("click", () => TerminalDrawerMessage.SelectedTerminal({ terminalId }))
                      .children(h.span.class("truncate").children(label)),
                  );
              }),
            ),
          );
      };

      const sidebar = h.aside
        .class("flex w-36 min-w-36 flex-col border border-border/70 bg-muted/10")
        .children(
          h.div
            .class("flex h-[22px] items-stretch justify-end border-b border-border/70")
            .children(
              h.div
                .class("inline-flex h-full items-stretch")
                .children(
                  actions.map((action, index) =>
                    actionButton(
                      action,
                      `inline-flex h-full items-center px-1 text-foreground/90 transition-colors hover:bg-accent/70${index === 0 ? "" : " border-l border-border/70"}`,
                    ),
                  ),
                ),
            ),
          h.div
            .attr("role", "tablist")
            .attr("aria-label", m(msg("Terminals")))
            .attr("aria-orientation", "vertical")
            .class("min-h-0 flex-1 overflow-y-auto px-1 py-1")
            .children(model.groups.map(sidebarGroup)),
        );

      const vertical = activeGroup.splitDirection === "vertical";
      const pane = (terminalId: string) => {
        const session = model.sessions[terminalId];
        return (
          h.div
            .key(`pane:${terminalId}`)
            .attr("role", "group")
            .attr("aria-label", m(msg("{terminal} output", { terminal: labelOf(terminalId) })))
            .class(
              "relative flex min-h-0 min-w-0",
              vertical ? "border-t first:border-t-0" : "border-l first:border-l-0",
              terminalId === activeId ? "border-border" : "border-border/70",
            )
            .on("focusin", () => TerminalDrawerMessage.FocusedPane({ terminalId }))
            // apps/web's terminalFocus bindings; handled here, Mod+W closes this terminal rather
            // than the panel tab or the window.
            .on(
              "keydown",
              (press) => {
                if (press.composing || press.repeat) return undefined;
                const command = resolveHandledCommand(press, TERMINAL_SHORTCUTS, {
                  context: { terminalFocus: true, terminalOpen: true },
                });
                switch (command) {
                  case "terminal.close":
                    return TerminalDrawerMessage.PressedCloseTerminal({ terminalId });
                  case "terminal.new":
                    return TerminalDrawerMessage.PressedNewTerminal();
                  case "terminal.split":
                    return TerminalDrawerMessage.PressedSplit({ direction: "horizontal" });
                  case "terminal.splitVertical":
                    return TerminalDrawerMessage.PressedSplit({ direction: "vertical" });
                  case "terminal.previous":
                  case "terminal.next": {
                    const next = adjacentTerminal(
                      model.groups,
                      terminalId,
                      command === "terminal.next" ? "next" : "previous",
                    );
                    return next === null
                      ? undefined
                      : TerminalDrawerMessage.SelectedTerminal({ terminalId: next });
                  }
                  default:
                    return undefined;
                }
              },
              { preventDefault: true },
            )
            .children(
              // The surface owns this element's children: canvas, hidden input and scrollbar.
              h.div
                .key(`surface:${terminalId}`)
                .class("relative min-h-0 min-w-0 flex-1 overflow-hidden bg-background")
                .onMount(
                  MountGhosttyTerminal({
                    threadId: props.threadId,
                    terminalId,
                    cwd: props.cwd,
                    theme,
                    attempt: session?.attempt ?? 0,
                    locale: h.reads.i18n.locale,
                    fontFamily: model.fontFamily,
                    fontSize: model.fontSize,
                    menuAction:
                      model.menuAction?.terminalId === terminalId
                        ? { action: model.menuAction.action, nonce: model.menuAction.nonce }
                        : null,
                  }).pipe(
                    Mount.map((event) =>
                      TerminalDrawerMessage.ReportedTerminal({ terminalId, event }),
                    ),
                  ),
                ),
              session?.status === "exited" || session?.status === "error"
                ? h.div
                    .class(
                      "absolute right-3 bottom-2 z-10 flex items-center gap-2 rounded-md border border-border bg-popover px-2 py-1 text-[11px] text-muted-foreground shadow",
                    )
                    .children(
                      h.span.children(
                        session.status === "error"
                          ? m(msg("Terminal disconnected"))
                          : session.exitCode === null
                            ? m(msg("Process exited"))
                            : m(msg("Process exited with code {code}", { code: session.exitCode })),
                      ),
                      Button(h, {
                        variant: "ghost",
                        size: "micro",
                        onPress: TerminalDrawerMessage.PressedRestart({ terminalId }),
                      }).children(m(msg("Restart", { $context: "restart a stopped terminal" }))),
                    )
                : null,
            )
        );
      };

      const count = activeGroup.terminalIds.length;
      // apps/web's DOM fallback menu on the web; the desktop app shows the OS menu instead.
      const menu = model.menu;
      const menuItems = menu === null ? [] : terminalMenuItems(menu.hasSelection, m);
      const contextMenu =
        menu === null || isElectron
          ? null
          : Menu.Root(h, {
              key: `terminal-menu:${menu.terminalId}:${menu.x}:${menu.y}`,
              props: {
                open: true,
                items: menuItems.map((item) => ({
                  value: item.id,
                  label: item.label,
                  disabled: item.disabled === true,
                })),
                anchor: { x: menu.x, y: menu.y, width: 0, height: 0 },
                side: "bottom",
                align: "start",
              },
              onEmit: Menu.events(h, {
                onClose: () => TerminalDrawerMessage.DismissedMenu(),
                onPick: (value) => TerminalDrawerMessage.PickedMenuItem({ value }),
              }),
              view: (popup) =>
                Menu.Popup(h, popup, { width: "context" }).children(
                  menuItems.map((item) =>
                    Menu.Item(h, popup, { value: item.id }).key(item.id).children(item.label),
                  ),
                ),
            });
      return (
        h.aside
          .attr("role", "region")
          .attr("aria-label", m(msg("Terminal")))
          .attr("data-terminal-owner", isPanel ? "right-panel" : "drawer")
          // apps/web's F6 stop; inside the right panel the panel's own area holds it.
          .attr("data-workspace-area", isPanel ? undefined : "terminal")
          .attr("data-workspace-order", isPanel ? undefined : "5")
          .attr("tabindex", isPanel ? undefined : "-1")
          .class(
            "relative flex min-w-0 flex-col overflow-hidden bg-background text-foreground",
            isPanel ? "h-full flex-1" : "z-45 max-h-[80vh] shrink-0 border-t border-border/80",
          )
          .style(isPanel ? {} : { height: `${model.height}px` })
          .children(
            isPanel
              ? null
              : ResizeHandle(h, {
                  edge: "top",
                  label: m(msg("Resize terminal")),
                  value: model.height,
                  min: MIN_HEIGHT,
                  max: MAX_HEIGHT,
                  onResize: (height) => TerminalDrawerMessage.ResizedDrawer({ height }),
                }),
            hasSidebar ? null : floatingToolbar,
            model.error
              ? h.div
                  .attr("role", "alert")
                  .class("bg-error-surface px-3 py-1.5 text-[11px] text-error")
                  .children(model.error)
              : null,
            h.div.class("min-h-0 w-full flex-1").children(
              h.div
                .class("flex h-full min-h-0 bg-background", hasSidebar ? "gap-1.5" : "")
                .children(
                  h.div.class("min-w-0 flex-1").children(
                    h.div
                      .class("grid h-full w-full min-w-0 gap-0 overflow-hidden")
                      .style(
                        vertical
                          ? { gridTemplateRows: `repeat(${count}, minmax(0, 1fr))` }
                          : { gridTemplateColumns: `repeat(${count}, minmax(0, 1fr))` },
                      )
                      .children(activeGroup.terminalIds.map(pane)),
                  ),
                  hasSidebar ? sidebar : null,
                ),
            ),
            contextMenu,
          )
      );
    },
  })
  .pipe(Component.provide([ControlTerminal.layer, ShowNativeMenu.layer]));
