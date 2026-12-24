import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  ShortcutValues,
  threadPanelsContext,
  watchShortcutContext,
} from "./threadShortcutContext.ts";
import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Mount from "effect/ui/Mount";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Html from "effect/ui/html/Html";
import { type ClientSettings, DEFAULT_CODE_FONT_SIZE } from "@t3tools/contracts/settings";
import { type ContextMenuItem, ContextMenuSource } from "@t3tools/contracts/ipc";
import { DEFAULT_TERMINAL_ID, type TerminalSummary } from "@t3tools/contracts/terminal";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ResolvedKeybindingsConfig } from "@t3tools/contracts/keybindings";
import { type ServerConfig } from "@t3tools/contracts/server";
import { nextTerminalId } from "@t3tools/shared/terminalLabels";
import { getTerminalLabel, resolveTerminalSessionLabel } from "@t3tools/shared/terminalLabelsCopy";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";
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
import { LiveClientSettings } from "../queries/LiveClientSettings.ts";
import { LiveDevicePreferences } from "../queries/LiveDevicePreferences.ts";
import { LiveServerConfig } from "../queries/LiveServerConfig.ts";
import { PreviewApi, previewErrorText } from "../services/PreviewApi.ts";
import type { CoreDevicePreferences } from "../domain/settings/CoreSettingsDomain.ts";
import { isElectron } from "../lib/desktop.ts";
import {
  Button,
  ConfirmDialog,
  LucideIcon,
  type LucideIconNode,
  Menu,
  Toast,
} from "../ui/index.ts";
import { nativeMenu, ShowNativeMenu } from "./desktop/menus/nativeMenu.ts";
import { closedTooltip, OpenTooltip, type Tips, WithTooltip } from "./panel/chrome.ts";
import { ResizeHandle } from "./panel/resize.ts";
import {
  currentPlatform,
  resolveHandledCommand,
  shortcutLabelForCommand,
} from "../lib/keybindings.ts";
import { panelStoresNow, TerminalStore } from "./app/appCommands.ts";
import { ChangeRightPanel, rightPanelNow, savedPanelIn } from "./panel/rightPanelStore.ts";
import {
  DEFAULT_TERMINAL_HEIGHT,
  savedTerminal,
  withSavedTerminal,
} from "./terminal/terminalStore.ts";
import {
  GhosttyTerminalEvent,
  MountGhosttyTerminal,
  TerminalFindAction,
  TerminalMenuAction,
} from "./terminal/GhosttyTerminal.ts";
import { FindBar } from "./FindBar.ts";
import { clampFindIndex } from "./thread/threadFind.ts";
import { GetTerminalAccess, type TerminalAccess } from "./terminal/GetTerminalAccess.ts";
import { LiveTerminalSessions, type TerminalSessions } from "./terminal/LiveTerminalSessions.ts";
import { terminalContextRecord } from "./terminal/terminalContext.ts";
import { isTerminalFindShortcut } from "./terminal/terminalKeys.ts";
import { workspacePathFor } from "./terminal/workspacePath.ts";
import { PreviewComposerInbox } from "./preview/PreviewComposerInbox.ts";

export const TerminalDrawerProps = Schema.Struct({
  threadId: ThreadId,
  cwd: Schema.String,
  theme: Schema.optional(Schema.Literals(["dark", "light"])),
  /** A drawer under the chat (resizable), or a right panel surface that fills its slot. */
  placement: Schema.optional(Schema.Literals(["drawer", "panel"])),
  /** The user's keymap, which the terminal's own shortcuts and their labels follow. */
  keybindings: ResolvedKeybindingsConfig,
  /** A terminal to show, such as the worktree setup script's; opened and focused if missing. */
  revealTerminalId: Schema.optional(Schema.NullOr(Schema.String)),
  /** The thread's environment: keys the server's terminal list and reads its preview support. */
  environmentId: Schema.optional(EnvironmentId),
  /**
   * A closed drawer stays mounted, as apps/web's, so its shells and scrollback survive; it
   * collapses (animated with panel animations) and its surfaces stop drawing.
   */
  hidden: Schema.optional(Schema.Boolean),
});
export type TerminalDrawerProps = typeof TerminalDrawerProps.Type;

/** What the attached session last said: the running process, before the server's list has it. */
const SessionState = Schema.Struct({ label: Schema.String });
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

const TERMINAL_CONTEXT = { terminalFocus: true, terminalOpen: true };
const terminalShortcutLabels = (keybindings: ResolvedKeybindingsConfig) => {
  const options = { keybindings, context: TERMINAL_CONTEXT };
  return {
    split: shortcutLabelForCommand("terminal.split", options),
    splitVertical: shortcutLabelForCommand("terminal.splitVertical", options),
    new: shortcutLabelForCommand("terminal.new", options),
    close: shortcutLabelForCommand("terminal.close", options),
  };
};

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
  /** What the thread's chat publishes of apps/web's shortcut context. */
  shortcutContext: ShortcutValues,
  groups: Schema.Array(TerminalGroup),
  /** The focused terminal; its group is the one shown. */
  activeId: Schema.String,
  sessions: Schema.Record(Schema.String, SessionState),
  height: Schema.Number,
  error: Schema.NullOr(Schema.String),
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
  /** A picked menu item, until the terminal's mount reports it handled. */
  menuAction: Schema.NullOr(
    Schema.Struct({
      terminalId: Schema.String,
      action: TerminalMenuAction,
      seq: Schema.Number,
    }),
  ),
  /** The last `seq` given to a menu action. */
  menuSeq: Schema.Number,
  /** apps/web's terminal find bar, open over one terminal; `active` is -1 without a match. */
  find: Schema.NullOr(
    Schema.Struct({
      terminalId: Schema.String,
      query: Schema.String,
      active: Schema.Number,
      total: Schema.Number,
      request: Schema.Number,
    }),
  ),
  /** A find action, until the terminal's mount reports its matches. */
  findAction: Schema.NullOr(
    Schema.Struct({ terminalId: Schema.String, action: TerminalFindAction, seq: Schema.Number }),
  ),
  /** The last `seq` given to a find action. */
  findSeq: Schema.Number,
  /** apps/web's terminalCloseConfirm: the terminal waiting on its close question. */
  confirmingClose: ConfirmDialog.State(Schema.String),
  /** The server's last listing of this thread's terminals, which reconciling compares against. */
  observed: Schema.NullOr(
    Schema.Struct({ ids: Schema.Array(Schema.String), snapshotId: Schema.String }),
  ),
  /** Terminals closed here that the server still lists; they don't come back as new ones. */
  closing: Schema.Array(Schema.String),
});
export type TerminalDrawerModel = typeof TerminalDrawerModel.Type;

export const TerminalDrawerMessage = UiSchema.TaggedEnum({
  ChangedShortcutContext: { values: ShortcutValues },
  ReportedTerminal: { terminalId: Schema.String, event: GhosttyTerminalEvent },
  FocusedPane: { terminalId: Schema.String },
  PressedNewTerminal: {},
  PressedSplit: { direction: SplitDirection },
  SelectedTerminal: { terminalId: Schema.String },
  PressedCloseTerminal: { terminalId: Schema.String },
  ConfirmedCloseTerminal: {},
  CancelledCloseTerminal: {},
  ResizedDrawer: { height: Schema.Number },
  FailedTerminalCommand: { message: Schema.String },
  ReceivedServerTerminals: { ids: Schema.Array(Schema.String), snapshotId: Schema.String },
  OpenedLinkInPreview: { tabId: Schema.String },
  FailedOpenLink: { message: Schema.String },
  RequestedOpenTooltip: { id: Schema.String },
  RequestedCloseTooltip: { id: Schema.String },
  PickedMenuItem: { value: Schema.String },
  DismissedMenu: {},
  ChangedFindQuery: { value: Schema.String },
  /** The find shortcut pressed inside the find bar, which takes the query again. */
  PressedFindShortcut: { terminalId: Schema.String },
  PressedFindStep: { forward: Schema.Boolean },
  ClosedFind: {},
  /** The parent named a terminal to show, such as the worktree setup script's. */
  ChangedRevealTerminal: { terminalId: Schema.String },
});
export type TerminalDrawerMessage = typeof TerminalDrawerMessage.Type;

export const TerminalDrawerEvents = UiSchema.TaggedEnum({
  RequestedClose: {},
  /** A file path activated in output; `path` is workspace-relative when inside the cwd. */
  RequestedOpenFile: { path: Schema.String, line: Schema.Number },
  /** A link opened in the in-app browser: show its preview tab. */
  RequestedOpenPreview: { tabId: Schema.String },
});
export type TerminalDrawerEvents = typeof TerminalDrawerEvents.Type;

const MIN_HEIGHT = 180;
const MAX_HEIGHT = 900;
/** apps/web's MAX_DRAWER_HEIGHT_RATIO: the drawer never takes more than this of the window. */
const MAX_HEIGHT_FRACTION = 0.75;
const MAX_TERMINALS_PER_GROUP = 4;

const fresh: SessionState = { label: "" };

export class ControlTerminal extends Command.Service<ControlTerminal>()(
  "t3/terminal/ControlTerminal",
  {
    args: { threadId: ThreadId, terminalId: Schema.String },
    success: Schema.Union([TerminalDrawerMessage, Component.Noop]),
    mode: "queue",
  },
) {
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

/** apps/web's openTerminalLinkInPreview: the server opens the page in a browser tab. */
export class OpenLinkInPreview extends Command.Service<OpenLinkInPreview>()(
  "t3/terminal/OpenLinkInPreview",
  {
    args: { threadId: ThreadId, url: Schema.String },
    success: TerminalDrawerMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const preview = yield* PreviewApi;
      return ({ threadId, url }) =>
        preview.open({ threadId, url }).pipe(
          Effect.match({
            onSuccess: (snapshot) =>
              TerminalDrawerMessage.OpenedLinkInPreview({ tabId: snapshot.tabId }),
            onFailure: (error) =>
              TerminalDrawerMessage.FailedOpenLink({ message: previewErrorText(error) }),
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

// Helpers take the update's `$` and read the query results through it.
type TerminalDrawerUpdate = Component.Update<
  TerminalDrawerModel,
  TerminalDrawerMessage,
  TerminalDrawerEvents,
  TerminalDrawerProps
> & {
  readonly reads: { readonly terminalStore: Readonly<Record<string, unknown>> };
  readonly queries: {
    readonly access: AsyncResult.AsyncResult<TerminalAccess, unknown>;
    readonly terminals: AsyncResult.AsyncResult<TerminalSessions, unknown>;
  };
};

const layoutOf = (model: TerminalDrawerModel) => ({
  groups: model.groups,
  activeId: model.activeId,
});

/** apps/web's closeThreadTerminal: the active one passes to its group's neighbour first. */
const withoutTerminal = (
  layout: { readonly groups: ReadonlyArray<TerminalGroup>; readonly activeId: string },
  terminalId: string,
) => {
  const order = layout.groups.flatMap((group) => group.terminalIds);
  if (!order.includes(terminalId)) return layout;
  const groups = layout.groups
    .map((group) => ({
      ...group,
      terminalIds: group.terminalIds.filter((id) => id !== terminalId),
    }))
    .filter((group) => group.terminalIds.length > 0);
  const remaining = groups.flatMap((group) => group.terminalIds);
  if (layout.activeId !== terminalId) return { groups, activeId: layout.activeId };
  const siblings = groupOf(layout.groups, terminalId)?.terminalIds ?? [];
  const index = siblings.indexOf(terminalId);
  const activeId =
    siblings[index + 1] ??
    siblings[index - 1] ??
    remaining[Math.min(order.indexOf(terminalId), remaining.length - 1)] ??
    "";
  return { groups, activeId };
};

/** Closing the last terminal closes the drawer; it reopens with a fresh shell. */
const applyLayout = (
  $: TerminalDrawerUpdate,
  layout: { readonly groups: ReadonlyArray<TerminalGroup>; readonly activeId: string },
  patch: Parameters<TerminalDrawerUpdate["evolve"]>[0] = {},
) =>
  layout.groups.length === 0
    ? $.evolve(patch)
        .run(...persistGroups($, [single(DEFAULT_TERMINAL_ID)], DEFAULT_TERMINAL_ID))
        .emit(TerminalDrawerEvents.RequestedClose())
    : $.evolve({ ...patch, ...layout }).run(...persistGroups($, layout.groups, layout.activeId));

const closeTerminal = (
  $: TerminalDrawerUpdate,
  terminalId: string,
  patch: Parameters<TerminalDrawerUpdate["evolve"]>[0] = {},
) =>
  applyLayout($, withoutTerminal(layoutOf($.model), terminalId), {
    ...patch,
    ...($.model.find?.terminalId === terminalId ? { find: null } : {}),
    closing: $.model.closing.includes(terminalId)
      ? $.model.closing
      : [...$.model.closing, terminalId],
  }).run(ControlTerminal.make({ threadId: $.props.threadId, terminalId }));

/**
 * apps/web's reconcileThreadTerminalSessionIds: terminals the server gained (started by the agent
 * or another client) join as their own groups, and ones it dropped since its last listing close.
 */
const reconcileLayout = (
  layout: { readonly groups: ReadonlyArray<TerminalGroup>; readonly activeId: string },
  serverIds: ReadonlyArray<string>,
  previousIds: ReadonlyArray<string>,
) => {
  const local = new Set(layout.groups.flatMap((group) => group.terminalIds));
  const added = serverIds.filter((id) => !local.has(id));
  let next =
    added.length === 0 ? layout : { ...layout, groups: [...layout.groups, ...added.map(single)] };
  const dropped = previousIds.filter((id) => !serverIds.includes(id));
  for (const id of dropped) if (id !== layout.activeId) next = withoutTerminal(next, id);
  if (dropped.includes(layout.activeId)) next = withoutTerminal(next, layout.activeId);
  return next;
};

/** The terminal-operate grant; assumed while it loads, as the server decides anyway. */
const accessOf = (result: AsyncResult.AsyncResult<TerminalAccess, unknown>): TerminalAccess =>
  AsyncResult.isFailure(result)
    ? { operate: false, preview: false, openPaths: false }
    : Option.getOrElse(AsyncResult.value(result), () => ({
        operate: true,
        preview: true,
        openPaths: true,
      }));

const serverTerminalsOf = (
  result: AsyncResult.AsyncResult<TerminalSessions, unknown>,
): ReadonlyArray<TerminalSummary> =>
  Option.match(AsyncResult.value(result), {
    onNone: () => [],
    onSome: (sessions) => sessions.terminals,
  });

/** apps/web's next terminal id: clear of every id this thread's server knows, too. */
const newTerminalId = ($: TerminalDrawerUpdate) =>
  nextTerminalId([
    ...$.model.groups.flatMap((group) => group.terminalIds),
    ...serverTerminalsOf($.queries.terminals).map((terminal) => terminal.terminalId),
  ]);

/** A listing from before this client placed `id` was about an earlier terminal of that id. */
const forget = (observed: TerminalDrawerModel["observed"], id: string) =>
  observed === null || !observed.ids.includes(id)
    ? observed
    : { ...observed, ids: observed.ids.filter((entry) => entry !== id) };

/**
 * The thread's key in apps/web's stores: its terminal store holds the drawer under the chat, its
 * right-panel store the right panel's terminals. None without the thread's environment.
 */
const storeKey = (props: TerminalDrawerProps) =>
  props.environmentId === undefined
    ? null
    : scopedThreadKey({ environmentId: props.environmentId, threadId: props.threadId });

/** The terminals and height saved for the thread, as apps/web saves them. */
const savedLayout = (props: TerminalDrawerProps) => {
  const key = storeKey(props);
  if (key === null) return null;
  if (props.placement !== "panel") return savedTerminal(panelStoresNow().terminal, key);
  const terminals = savedPanelIn(rightPanelNow(), key)?.terminals ?? null;
  return terminals === null ? null : { ...terminals, height: null };
};

/** Saves the terminals or the drawer's height where apps/web keeps them. */
const persist = (
  $: Pick<TerminalDrawerUpdate, "props" | "reads">,
  change:
    | { readonly height: number }
    | { readonly groups: ReadonlyArray<TerminalGroup>; readonly activeId: string },
) => {
  const key = storeKey($.props);
  if (key === null) return [];
  if ($.props.placement !== "panel") {
    return [TerminalStore.set(withSavedTerminal($.reads.terminalStore, key, change))];
  }
  return "height" in change
    ? []
    : [ChangeRightPanel.make({ change: { _tag: "SetTerminals", key, ...change } })];
};

const persistGroups = (
  $: Pick<TerminalDrawerUpdate, "props" | "reads">,
  groups: ReadonlyArray<TerminalGroup>,
  activeId: string,
) => persist($, { groups, activeId });

/** The groups with `terminalId` in one, as its own group when it is new. */
const withTerminal = (groups: ReadonlyArray<TerminalGroup>, terminalId: string) =>
  groups.some((group) => group.terminalIds.includes(terminalId))
    ? groups
    : [...groups, single(terminalId)];

const groupOf = (groups: ReadonlyArray<TerminalGroup>, terminalId: string) =>
  groups.find((group) => group.terminalIds.includes(terminalId)) ?? null;

/** apps/web's resolveTerminalSessionLabel: the running process's name replaces "Terminal N". */
const terminalLabel = (
  terminalId: string,
  summary: TerminalSummary | undefined,
  session: SessionState | undefined,
  m: M,
) =>
  resolveTerminalSessionLabel(
    terminalId === "default" ? DEFAULT_TERMINAL_ID : terminalId,
    summary ??
      (session && session.label.length > 0
        ? { label: session.label, hasRunningSubprocess: true }
        : null),
    m,
  );

const isMenuAction = Schema.is(TerminalMenuAction);

/** apps/web's terminalContextMenuItems. */
const terminalMenuItems = (
  hasSelection: boolean,
  readOnly: boolean,
  m: M,
): ReadonlyArray<ContextMenuItem<TerminalMenuAction>> => [
  { id: "add-to-chat", label: m(msg("Add to chat")), disabled: !hasSelection },
  { id: "copy", label: m(msg("Copy")), disabled: !hasSelection },
  { id: "paste", label: m(msg("Paste")), ...(readOnly ? { disabled: true } : {}) },
  { id: "select-all", label: m(msg({ context: "select all terminal text" })`Select all`) },
  { id: "scroll-to-bottom", label: m(msg("Jump to latest")) },
];

const single = (terminalId: string): TerminalGroup => ({
  terminalIds: [terminalId],
  splitDirection: "horizontal",
});

/**
 * apps/web asks before closing a terminal unless `confirmTerminalClose` is off, and draws it in
 * the code font, or the terminal's own with advanced typography.
 */
const terminalSettingsOf = (queries: {
  readonly client: AsyncResult.AsyncResult<ClientSettings, unknown>;
  readonly device: AsyncResult.AsyncResult<CoreDevicePreferences, unknown>;
}) => {
  const client = Option.getOrNull(AsyncResult.value(queries.client));
  const advanced = Option.match(AsyncResult.value(queries.device), {
    onNone: () => false,
    onSome: (device) => device.typographyAdvanced,
  });
  return {
    confirmClose: client?.confirmTerminalClose ?? true,
    fontFamily: (advanced ? client?.fontFamilyTerminal : client?.fontFamilyCode) ?? "",
    fontSize:
      (advanced ? client?.fontSizeTerminal : client?.fontSizeCode) ?? DEFAULT_CODE_FONT_SIZE,
  };
};

export const TerminalDrawer = Html.component({
  name: "TerminalDrawer",
  props: TerminalDrawerProps,
  model: TerminalDrawerModel,
  message: TerminalDrawerMessage,
  events: TerminalDrawerEvents,
  reads: { i18n: I18n, terminalStore: TerminalStore },
  queries: {
    client: { query: LiveClientSettings, args: () => ({}), restore: false },
    device: { query: LiveDevicePreferences, args: () => ({}), restore: false },
    access: {
      query: GetTerminalAccess,
      args: ({ props }) => ({
        environmentId: props.environmentId ?? null,
        threadId: props.threadId,
      }),
      restore: false,
    },
    terminals: {
      query: LiveTerminalSessions,
      args: ({ props }) => ({
        environmentId: props.environmentId ?? null,
        threadId: props.threadId,
      }),
      restore: false,
      onChange: (result) =>
        Option.match(AsyncResult.value(result), {
          onNone: () => undefined,
          onSome: ({ terminals, snapshotId }) =>
            TerminalDrawerMessage.ReceivedServerTerminals({
              ids: terminals.map((terminal) => terminal.terminalId),
              snapshotId,
            }),
        }),
    },
    // Whether this environment's server hosts browser tabs, which terminal links open in.
    config: {
      query: LiveServerConfig,
      args: ({ props }) =>
        props.environmentId === undefined ? undefined : { environmentId: props.environmentId },
      restore: false,
    },
  },
  restore: false,
})
  .make({
    init: ($) => {
      const stored = savedLayout($.props);
      const height = stored?.height ?? DEFAULT_TERMINAL_HEIGHT;
      const kept = (stored?.groups ?? []).filter((group) => group.terminalIds.length > 0);
      const reveal = $.props.revealTerminalId ?? null;
      const base = kept.length > 0 ? kept : [single(DEFAULT_TERMINAL_ID)];
      const groups = reveal === null ? base : withTerminal(base, reveal);
      const terminalIds = groups.flatMap((group) => group.terminalIds);
      const activeId =
        reveal ??
        (terminalIds.includes(stored?.activeId ?? "") ? stored!.activeId : terminalIds[0]!);
      return $.set({
        shortcutContext: {},
        groups,
        activeId,
        sessions: Object.fromEntries(terminalIds.map((id) => [id, fresh])),
        height,
        error: null,
        tooltip: null,
        menu: null,
        menuAction: null,
        menuSeq: 0,
        find: null,
        findAction: null,
        findSeq: 0,
        confirmingClose: null,
        observed: null,
        closing: [],
      });
    },
    update: {
      ChangedShortcutContext: ($, { values }) => $.evolve({ shortcutContext: values }),
      RequestedOpenTooltip: ($, { id }) => $.evolve({ tooltip: id }),
      RequestedCloseTooltip: ($, { id }) =>
        $.evolve({ tooltip: closedTooltip($.model.tooltip, id) }),
      ReportedTerminal: ($, { terminalId, event }) => {
        const session = $.model.sessions[terminalId] ?? fresh;
        return GhosttyTerminalEvent.match(event, {
          HandledMenuAction: ({ seq }) =>
            $.model.menuAction?.seq === seq ? $.evolve({ menuAction: null }) : $,
          RequestedFind: () => {
            const open = $.model.find;
            if (open?.terminalId === terminalId) {
              return $.evolve({ find: { ...open, request: open.request + 1 } });
            }
            // One bar at a time: the other terminal's closes, clearing its shown match.
            const find = { terminalId, query: "", active: -1, total: 0, request: 1 };
            return open === null
              ? $.evolve({ find })
              : $.evolve({
                  find,
                  findAction: {
                    terminalId: open.terminalId,
                    action: TerminalFindAction.Close(),
                    seq: $.model.findSeq + 1,
                  },
                  findSeq: $.model.findSeq + 1,
                });
          },
          FoundMatches: ({ seq, active, total }) => {
            if ($.model.findAction?.seq !== seq) return $;
            const find = $.model.find;
            return $.evolve({
              findAction: null,
              find: find?.terminalId === terminalId ? { ...find, active, total } : find,
            });
          },
          ChangedStatus: ({ status }) => {
            if (status === "running") return $.evolve({ error: null });
            // apps/web: the terminal has said why it ended; now its tab closes, unasked.
            if (status === "exited" && accessOf($.queries.access).operate) {
              return closeTerminal($, terminalId);
            }
            return $;
          },
          ChangedActivity: ({ label }) =>
            $.evolve({ sessions: (prev) => ({ ...prev, [terminalId]: { ...session, label } }) }),
          ActivatedPath: ({ path, line }) =>
            $.emit(
              TerminalDrawerEvents.RequestedOpenFile({
                path: workspacePathFor(path, $.props.cwd),
                line,
              }),
            ),
          ActivatedUrl: ({ url }) =>
            $.run(OpenLinkInPreview.make({ threadId: $.props.threadId, url })),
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
                terminalMenuItems(
                  hasSelection,
                  !accessOf($.queries.access).operate,
                  messagesFor($.reads.i18n.locale),
                ),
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
      PressedFindShortcut: ($, { terminalId }) => {
        const open = $.model.find;
        return open?.terminalId === terminalId
          ? $.evolve({ find: { ...open, request: open.request + 1 } })
          : $;
      },
      ChangedFindQuery: ($, { value }) => {
        const find = $.model.find;
        if (find === null) return $;
        return $.evolve({
          find: { ...find, query: value },
          findAction: {
            terminalId: find.terminalId,
            action: TerminalFindAction.Query({ query: value }),
            seq: $.model.findSeq + 1,
          },
          findSeq: $.model.findSeq + 1,
        });
      },
      PressedFindStep: ($, { forward }) => {
        const find = $.model.find;
        if (find === null || find.query.length === 0) return $;
        return $.evolve({
          findAction: {
            terminalId: find.terminalId,
            action: TerminalFindAction.Step({ forward }),
            seq: $.model.findSeq + 1,
          },
          findSeq: $.model.findSeq + 1,
        });
      },
      ClosedFind: ($) => {
        const find = $.model.find;
        if (find === null) return $;
        return $.evolve({
          find: null,
          findAction: {
            terminalId: find.terminalId,
            action: TerminalFindAction.Close(),
            seq: $.model.findSeq + 1,
          },
          findSeq: $.model.findSeq + 1,
        });
      },
      PickedMenuItem: ($, { value }) => {
        const menu = $.model.menu;
        if (menu === null || !isMenuAction(value)) return $.evolve({ menu: null });
        return $.evolve({
          menu: null,
          menuAction: { terminalId: menu.terminalId, action: value, seq: $.model.menuSeq + 1 },
          menuSeq: $.model.menuSeq + 1,
        });
      },
      FocusedPane: ($, { terminalId }) =>
        terminalId === $.model.activeId ? $.model : $.evolve({ activeId: terminalId }),
      PressedNewTerminal: ($) => {
        if (!accessOf($.queries.access).operate) return $;
        const id = newTerminalId($);
        const groups = [...$.model.groups, single(id)];
        return $.evolve({
          groups,
          activeId: id,
          sessions: (prev) => ({ ...prev, [id]: fresh }),
          observed: forget($.model.observed, id),
        }).run(...persistGroups($, groups, id));
      },
      PressedSplit: ($, { direction }) => {
        if (!accessOf($.queries.access).operate) return $;
        const group = groupOf($.model.groups, $.model.activeId);
        if (group === null || group.terminalIds.length >= MAX_TERMINALS_PER_GROUP) return $;
        const id = newTerminalId($);
        const groups = $.model.groups.map((entry) =>
          entry === group
            ? { terminalIds: [...entry.terminalIds, id], splitDirection: direction }
            : entry,
        );
        return $.evolve({
          groups,
          activeId: id,
          sessions: (prev) => ({ ...prev, [id]: fresh }),
          observed: forget($.model.observed, id),
        }).run(...persistGroups($, groups, id));
      },
      ChangedRevealTerminal: ($, { terminalId }) => {
        if ($.model.activeId === terminalId) return $;
        const groups = withTerminal($.model.groups, terminalId);
        return $.evolve({
          groups,
          activeId: terminalId,
          sessions: (prev) => (prev[terminalId] ? prev : { ...prev, [terminalId]: fresh }),
        }).run(...persistGroups($, groups, terminalId));
      },
      SelectedTerminal: ($, { terminalId }) =>
        $.evolve({ activeId: terminalId }).run(...persistGroups($, $.model.groups, terminalId)),
      PressedCloseTerminal: ($, { terminalId }) => {
        if (!accessOf($.queries.access).operate) return $;
        if (!terminalSettingsOf($.queries).confirmClose) return closeTerminal($, terminalId);
        const m = messagesFor($.reads.i18n.locale);
        const label = terminalLabel(
          terminalId,
          serverTerminalsOf($.queries.terminals).find((t) => t.terminalId === terminalId),
          $.model.sessions[terminalId],
          m,
        );
        return $.evolve({
          confirmingClose: ConfirmDialog.opened(
            {
              title: m(msg`Close terminal "${{ label }}"?`),
              description: m(msg("This stops the running process and clears its history.")),
              confirmLabel: m(msg("Confirm")),
              destructive: true,
            },
            terminalId,
          ),
        });
      },
      ConfirmedCloseTerminal: ($) => {
        const confirming = $.model.confirmingClose;
        if (confirming === null || !confirming.open) return $.model;
        // The grant can lapse while the question is open.
        return accessOf($.queries.access).operate
          ? closeTerminal($, confirming.subject, { confirmingClose: ConfirmDialog.closed })
          : $.evolve({ confirmingClose: ConfirmDialog.closed });
      },
      CancelledCloseTerminal: ($) => $.evolve({ confirmingClose: ConfirmDialog.closed }),
      ResizedDrawer: ($, { height }) => $.evolve({ height }).run(...persist($, { height })),
      FailedTerminalCommand: ($, { message }) => $.evolve({ error: message }),
      ReceivedServerTerminals: ($, { ids, snapshotId }) => {
        // The right panel's terminals are its own; only the drawer follows the server's list.
        if ($.props.placement === "panel") return $;
        const previous = $.model.observed;
        // A different manager can start empty before old sessions reattach.
        const previousIds = previous?.snapshotId === snapshotId ? previous.ids : [];
        const closing = $.model.closing.filter((id) => ids.includes(id));
        const serverIds = ids.filter((id) => !closing.includes(id));
        const layout = reconcileLayout(layoutOf($.model), serverIds, previousIds);
        const patch = { observed: { ids: [...ids].sort(), snapshotId }, closing };
        return layout.groups === $.model.groups && layout.activeId === $.model.activeId
          ? $.evolve(patch)
          : applyLayout($, layout, patch);
      },
      OpenedLinkInPreview: ($, { tabId }) =>
        $.emit(TerminalDrawerEvents.RequestedOpenPreview({ tabId })),
      FailedOpenLink: ($, { message }) => {
        const m = messagesFor($.reads.i18n.locale);
        const toast = {
          id: `terminal-link:${$.props.threadId}`,
          variant: "error" as const,
          title: m(msg("Unable to open link")),
          description: message.length > 0 ? message : m(msg("An error occurred.")),
        };
        // apps/web tags terminal toasts with their thread, so they show only while it's open.
        const environmentId = $.props.environmentId;
        return environmentId === undefined
          ? $.send(Toast.Owner, Toast.add(toast))
          : $.send(
              Toast.ScopedOwner,
              Toast.addScoped(
                scopedThreadKey({ environmentId, threadId: $.props.threadId }),
                toast,
              ),
            );
      },
    },
    subscriptions: ({ props }) => [
      Subscription.make("shortcut-context", props.threadId, (threadId) =>
        watchShortcutContext(threadId, (values) =>
          TerminalDrawerMessage.ChangedShortcutContext({ values }),
        ),
      ),
      // Showing the named terminal is idempotent, so a remount that delivers it again is harmless.
      props.revealTerminalId != null &&
        Subscription.make("reveal", props.revealTerminalId, (terminalId) =>
          Stream.succeed(TerminalDrawerMessage.ChangedRevealTerminal({ terminalId })),
        ),
    ],
    view: (h, model) => {
      const props = h.props;
      const settings = terminalSettingsOf(h.queries);
      const m = messagesFor(h.reads.i18n.locale);
      const isPanel = props.placement === "panel";
      const visible = props.hidden !== true;
      const access = accessOf(h.queries.access);
      const canOperate = access.operate;
      const serverTerminals = serverTerminalsOf(h.queries.terminals);
      // apps/web: without the operate grant the drawer shows the server's terminals as they are.
      const groups = canOperate ? model.groups : serverTerminals.map((t) => single(t.terminalId));
      const terminalIds = groups.flatMap((group) => group.terminalIds);
      const activeId = terminalIds.includes(model.activeId)
        ? model.activeId
        : (terminalIds[0] ?? "");
      const activeGroup = groupOf(groups, activeId) ?? single(activeId);
      const theme = props.theme ?? "dark";
      const hasSidebar = terminalIds.length > 1;
      const showGroupHeaders =
        groups.length > 1 || groups.some((group) => group.terminalIds.length > 1);
      const atSplitLimit = activeGroup.terminalIds.length >= MAX_TERMINALS_PER_GROUP;
      const labelOf = (id: string) =>
        terminalLabel(
          id,
          serverTerminals.find((terminal) => terminal.terminalId === id),
          model.sessions[id],
          m,
        );
      // apps/web's canOpenLinksInApp: preview granted and a server that hosts browser tabs.
      const linksInApp =
        access.preview &&
        Option.getOrNull(AsyncResult.value(h.queries.client))?.browserLinkTarget === "app" &&
        Option.match(AsyncResult.value(h.queries.config), {
          onNone: () => false,
          onSome: (config: ServerConfig) => config.environment.capabilities.serverBrowser === true,
        });
      const homeDirectory = Option.getOrNull(AsyncResult.value(h.queries.config))?.homeDirectory;
      const icon = (node: LucideIconNode, className: string) =>
        LucideIcon(h, node, { size: 13 }).attr("class", `pointer-events-none ${className}`);

      const shortcuts = terminalShortcutLabels(props.keybindings);
      const splitLabel = atSplitLimit
        ? m(msg`Split Terminal Horizontally (max ${{ max: MAX_TERMINALS_PER_GROUP }} per group)`)
        : shortcuts.split
          ? m(msg`Split Terminal Horizontally (${{ shortcut: shortcuts.split }})`)
          : m(msg("Split Terminal Horizontally"));
      const splitVerticalLabel = atSplitLimit
        ? m(msg`Split Terminal Vertically (max ${{ max: MAX_TERMINALS_PER_GROUP }} per group)`)
        : shortcuts.splitVertical
          ? m(msg`Split Terminal Vertically (${{ shortcut: shortcuts.splitVertical }})`)
          : m(msg("Split Terminal Vertically"));
      const newLabel = shortcuts.new
        ? m(msg`New Terminal (${{ shortcut: shortcuts.new }})`)
        : m(msg("New Terminal"));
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
          onPress:
            atSplitLimit || !canOperate
              ? undefined
              : TerminalDrawerMessage.PressedSplit({ direction: "horizontal" }),
        },
        {
          key: "split-vertical",
          label: splitVerticalLabel,
          node: SquareSplitVertical,
          onPress:
            atSplitLimit || !canOperate
              ? undefined
              : TerminalDrawerMessage.PressedSplit({ direction: "vertical" }),
        },
        {
          key: "new",
          label: newLabel,
          node: Plus,
          onPress: canOperate ? TerminalDrawerMessage.PressedNewTerminal() : undefined,
        },
        {
          key: "close",
          label: shortcuts.close
            ? m(msg`Close Terminal (${{ shortcut: shortcuts.close }})`)
            : m(msg("Close Terminal")),
          node: Trash2,
          onPress: canOperate
            ? TerminalDrawerMessage.PressedCloseTerminal({ terminalId: activeId })
            : undefined,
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
          ? m(msg({ context: "terminal group with one terminal" })`Single`)
          : group.splitDirection === "vertical"
            ? m(msg({ context: "terminals split vertically" })`Stacked`)
            : m(msg({ context: "terminals split horizontally" })`Side by side`);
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
                const closeLabel =
                  isActive && shortcuts.close
                    ? m(msg`Close ${{ terminal: label }} (${{ shortcut: shortcuts.close }})`)
                    : m(msg`Close ${{ terminal: label }}`);
                return h.div
                  .key(terminalId)
                  .class(
                    "group/tab relative isolate flex h-6 w-full cursor-pointer items-center gap-0.5 rounded-md pr-2 pl-1.5 text-xs",
                    isActive
                      ? "bg-accent text-foreground forced-colors:outline-2 forced-colors:outline-solid forced-colors:-outline-offset-2"
                      : "text-muted-foreground hover:bg-accent/60 hover:text-foreground",
                  )
                  .children(
                    !canOperate
                      ? icon(TerminalSquare, "size-3 shrink-0")
                      : WithTooltip(h, tips, {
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
                      .class(
                        "flex min-w-0 flex-1 cursor-pointer items-center gap-1 text-left before:absolute before:inset-0 before:-z-10 before:rounded-md",
                      )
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
            .children(groups.map(sidebarGroup)),
        );

      const vertical = activeGroup.splitDirection === "vertical";
      const pane = (terminalId: string) => {
        return (
          h.div
            .key(`pane:${terminalId}`)
            .attr("role", "group")
            .attr("aria-label", m(msg`${{ terminal: labelOf(terminalId) }} output`))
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
                  keybindings: props.keybindings,
                  // apps/web's threadShortcutContext, with focus in this terminal.
                  context: { ...threadPanelsContext(model.shortcutContext), ...TERMINAL_CONTEXT },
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
                      groups,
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
                .class("relative min-h-0 min-w-0 flex-1 overflow-hidden bg-(--terminal-background)")
                // apps/web: the find shortcut inside the find bar takes its query again; the
                // terminal answers it itself.
                .on(
                  "keydown",
                  ({ key, code, meta, ctrl, shift, alt, composing }) =>
                    !composing &&
                    isTerminalFindShortcut(
                      { key, code, metaKey: meta, ctrlKey: ctrl, shiftKey: shift, altKey: alt },
                      currentPlatform(),
                    )
                      ? TerminalDrawerMessage.PressedFindShortcut({ terminalId })
                      : undefined,
                  { preventDefault: true },
                )
                .onMount(
                  MountGhosttyTerminal({
                    threadId: props.threadId,
                    terminalId,
                    cwd: props.cwd,
                    theme,
                    locale: h.reads.i18n.locale,
                    fontFamily: settings.fontFamily,
                    fontSize: settings.fontSize,
                    visible,
                    readOnly: !canOperate,
                    canOpenPaths: access.openPaths,
                    ...(homeDirectory === undefined ? {} : { homeDirectory }),
                    linksInApp,
                    menuAction:
                      model.menuAction?.terminalId === terminalId
                        ? { action: model.menuAction.action, seq: model.menuAction.seq }
                        : null,
                    findAction:
                      model.findAction?.terminalId === terminalId
                        ? { action: model.findAction.action, seq: model.findAction.seq }
                        : null,
                  }).pipe(
                    Mount.map((event) =>
                      TerminalDrawerMessage.ReportedTerminal({ terminalId, event }),
                    ),
                  ),
                ),
              model.find?.terminalId === terminalId
                ? FindBar(h, {
                    label: m(msg("Find in terminal")),
                    query: model.find.query,
                    countLabel:
                      model.find.query.length === 0
                        ? ""
                        : model.find.total <= 0
                          ? "0/0"
                          : `${clampFindIndex(model.find.active, model.find.total) + 1}/${model.find.total}`,
                    noResults: model.find.query.length > 0 && model.find.total === 0,
                    navigationDisabled: model.find.total === 0,
                    request: model.find.request,
                    onQuery: (value) => TerminalDrawerMessage.ChangedFindQuery({ value }),
                    onStep: (forward) => TerminalDrawerMessage.PressedFindStep({ forward }),
                    onClose: TerminalDrawerMessage.ClosedFind(),
                    // Over the drawer's split, new and close buttons, which share this corner.
                    className: "top-2 right-2",
                    m,
                  })
                : null,
            )
        );
      };

      const count = activeGroup.terminalIds.length;
      // apps/web's DOM fallback menu on the web; the desktop app shows the OS menu instead.
      const menu = model.menu;
      const menuItems = menu === null ? [] : terminalMenuItems(menu.hasSelection, !canOperate, m);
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
      // apps/web's taller touch target; the sidebar's buttons sit above it.
      const resizeHandle = isPanel
        ? null
        : ResizeHandle(h, {
            edge: "top",
            label: m(msg("Resize terminal")),
            value: model.height,
            min: MIN_HEIGHT,
            max: MAX_HEIGHT,
            maxFraction: MAX_HEIGHT_FRACTION,
            onResize: (height) => TerminalDrawerMessage.ResizedDrawer({ height }),
          }).class("any-pointer-coarse:h-4");
      const drawer = h.aside
        .attr("role", "region")
        .attr("aria-label", m(msg("Terminal")))
        .attr("data-thread-terminal-drawer", "")
        .attr("data-terminal-owner", isPanel ? "right-panel" : "drawer")
        // apps/web's F6 stop; inside the right panel the panel's own area holds it.
        .attr("data-workspace-area", isPanel || !visible ? undefined : "terminal")
        .attr("data-workspace-order", isPanel || !visible ? undefined : "5")
        .attr("tabindex", isPanel || !visible ? undefined : "-1")
        .class(
          "relative flex min-w-0 flex-col overflow-hidden bg-background text-foreground",
          isPanel ? "h-full flex-1" : "z-45 max-h-[75vh] shrink-0 border-t border-border/80",
        )
        .style(isPanel ? {} : { height: `${model.height}px` });
      // apps/web's empty drawer: a read-only client with no server terminals to show.
      const view =
        terminalIds.length === 0
          ? drawer.children(
              resizeHandle,
              h.div
                .class(
                  "flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-4 py-6 text-center text-sm text-muted-foreground",
                )
                .children(
                  h.p.children(m(msg("No terminal sessions for this thread yet."))),
                  Button(h, {
                    size: "xs",
                    variant: "outline",
                    disabled: !canOperate,
                    onPress: TerminalDrawerMessage.PressedNewTerminal(),
                  }).children(newLabel),
                ),
            )
          : drawer.children(
              resizeHandle,
              hasSidebar ? null : floatingToolbar,
              model.error
                ? h.div
                    .attr("role", "alert")
                    .class("bg-error-surface px-3 py-1.5 text-[11px] text-error")
                    .children(model.error)
                : null,
              h.div.class("min-h-0 w-full flex-1").children(
                h.div
                  .class(
                    "flex h-full min-h-0 bg-(--terminal-background)",
                    hasSidebar ? "gap-1.5" : "",
                  )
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
              ConfirmDialog.Root(h, {
                m,
                state: model.confirmingClose,
                onConfirm: TerminalDrawerMessage.ConfirmedCloseTerminal(),
                onCancel: TerminalDrawerMessage.CancelledCloseTerminal(),
              }),
            );
      if (isPanel) return view;
      // apps/web's PersistentThreadTerminalDrawer: a closed drawer collapses rather than unmounts,
      // and the row height animates only while panel animations are on.
      return h.div
        .attr("aria-hidden", visible ? undefined : "true")
        .attr("inert", visible ? undefined : "")
        .class(
          "grid shrink-0 overflow-clip",
          visible ? "grid-rows-[1fr]" : "grid-rows-[0fr]",
          "[[data-panel-animations=true]_&]:transition-[grid-template-rows] [[data-panel-animations=true]_&]:duration-(--panel-animation-duration) [[data-panel-animations=true]_&]:ease-out",
          visible ? "[[data-panel-animations=true]_&]:starting:grid-rows-[0fr]!" : "",
        )
        .children(h.div.class("min-h-0 overflow-clip").children(view));
    },
  })
  .pipe(
    Component.provide([
      ControlTerminal.layer,
      ChangeRightPanel.layer,
      ShowNativeMenu.layer,
      LiveClientSettings.layer,
      LiveDevicePreferences.layer,
      // Built under the thread's environment, whose client and grants they read.
      LiveTerminalSessions.layer,
      GetTerminalAccess.layer,
      OpenLinkInPreview.layer,
    ]),
  );
