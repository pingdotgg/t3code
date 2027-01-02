import { physicalShortcutLetter } from "@t3tools/shared/keybindings";
import { textDirection } from "@t3tools/shared/textDirection";
import * as Html from "effect/ui/html/Html";
import type * as HtmlSubscription from "effect/ui/html/HtmlSubscription";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";
import type { M as Messages } from "gt-i18n";
import {
  Bot,
  ChevronDown,
  FileDiff,
  Files,
  GitPullRequestArrow,
  Globe2,
  Link2,
  MessagesSquare,
  Smartphone,
  TerminalSquare,
} from "lucide";

import { Button, Kbd, LucideIcon, type LucideIconNode, Menu } from "../../ui/index.ts";
import { type Tips, WithTooltip } from "./chrome.ts";

// apps/web's RightPanelTabs launcher: the "Open a surface" list an empty panel shows and the
// "+" menu, in the same order, with the same single-key shortcuts and unavailable hints.

export const SurfaceKind = Schema.Literals([
  "browser",
  "terminal",
  "files",
  "diff",
  "pullRequest",
  "pullRequests",
  "device",
  "subagents",
  "sideChat",
]);
export type SurfaceKind = typeof SurfaceKind.Type;
export const isSurfaceKind = Schema.is(SurfaceKind);

export interface SurfaceAction {
  readonly kind: SurfaceKind;
  readonly label: string;
  readonly icon: LucideIconNode;
  readonly shortcut: string;
  readonly available: boolean;
  /** The launcher's short hint for an unavailable row. */
  readonly hint: string;
  /** The "+" menu's longer reason for an unavailable item. */
  readonly reason: string;
}

/** Given, the thread offers side chats; `disabledReason` says why one cannot start now. */
export interface SideChatOffer {
  readonly disabledReason: string | null;
}

/** The single key that opens each surface from the empty panel, as apps/web's launcher. */
const SHORTCUTS: Readonly<Record<SurfaceKind, string>> = {
  browser: "B",
  terminal: "T",
  files: "F",
  diff: "D",
  pullRequest: "P",
  pullRequests: "L",
  device: "M",
  subagents: "A",
  sideChat: "S",
};

export const surfaceActions = (
  m: Messages,
  available: Readonly<Record<Exclude<SurfaceKind, "sideChat" | "subagents">, boolean>>,
  sideChat?: SideChatOffer,
  /** Given on a thread's panel: whether the thread has subagents to show. */
  subagents?: { readonly available: boolean },
): ReadonlyArray<SurfaceAction> => [
  {
    kind: "browser",
    label: m(msg("Browser")),
    icon: Globe2,
    shortcut: SHORTCUTS.browser,
    available: available.browser,
    hint: m(msg("Only available in the desktop app.")),
    reason: m(msg("Browser previews are only available in the T3 Code desktop app.")),
  },
  {
    kind: "terminal",
    label: m(msg("Terminal")),
    icon: TerminalSquare,
    shortcut: SHORTCUTS.terminal,
    available: available.terminal,
    hint: m(msg("Available when a project is open.")),
    reason: m(msg("Terminal surfaces are only available from a project thread.")),
  },
  {
    kind: "files",
    label: m(msg("Files")),
    icon: Files,
    shortcut: SHORTCUTS.files,
    available: available.files,
    hint: m(msg("Available when a project is open.")),
    reason: m(msg("Files are only available when a project is open.")),
  },
  {
    kind: "diff",
    label: m(msg("Diff")),
    icon: FileDiff,
    shortcut: SHORTCUTS.diff,
    available: available.diff,
    hint: m(msg("Available for Git repositories.")),
    reason: m(msg("Diff is only available for server threads in Git repositories.")),
  },
  {
    kind: "pullRequest",
    label: m(msg("Pull request")),
    icon: GitPullRequestArrow,
    shortcut: SHORTCUTS.pullRequest,
    available: available.pullRequest,
    hint: m(msg("No pull request on this branch yet.")),
    reason: m(msg("This thread's branch has no pull request yet.")),
  },
  {
    kind: "pullRequests",
    label: m(msg("Linked items")),
    icon: Link2,
    shortcut: SHORTCUTS.pullRequests,
    available: available.pullRequests,
    hint: m(msg("No linked items available.")),
    reason: m(msg("This thread has no linked items.")),
  },
  {
    kind: "device",
    label: m(msg("Device")),
    icon: Smartphone,
    shortcut: SHORTCUTS.device,
    available: available.device,
    hint: m(msg("Available from a thread.")),
    reason: m(msg("Devices are only available from a thread.")),
  },
  ...(subagents === undefined
    ? []
    : [
        {
          kind: "subagents" as const,
          label: m(msg("Subagents")),
          icon: Bot,
          shortcut: SHORTCUTS.subagents,
          available: subagents.available,
          hint: m(msg("No subagents in this thread yet.")),
          reason: m(msg("This thread has no subagents yet.")),
        },
      ]),
  ...(sideChat === undefined
    ? []
    : [
        {
          kind: "sideChat" as const,
          label: m(msg("Side chat")),
          icon: MessagesSquare,
          shortcut: SHORTCUTS.sideChat,
          available: sideChat.disabledReason === null,
          hint: sideChat.disabledReason ?? m(msg("Available after the first message.")),
          reason: sideChat.disabledReason ?? m(msg("Side chats start after the first message.")),
        },
      ]),
];

/** apps/web's surfaceShortcutKey: non-Latin layouts fall back to the physical key. */
const shortcutKey = (press: Html.KeyPayload): string => {
  const typed = press.key.toLowerCase();
  return physicalShortcutLetter(typed, press.code) ?? typed;
};

/**
 * The surface a bare key press opens while the empty panel's launcher shows, as apps/web's
 * launcher: never while typing, behind a modal, or for a press something else handled.
 * `available` lists the surfaces the launcher can open.
 */
export const launcherShortcut = (
  press: HtmlSubscription.GlobalPayload<Html.KeyPayload>,
  available: ReadonlyArray<SurfaceKind>,
): SurfaceKind | null => {
  if (press.defaultPrevented || press.composing || press.editable || press.modal) return null;
  if (press.meta || press.ctrl || press.alt) return null;
  const key = shortcutKey(press);
  if (key.length !== 1) return null;
  return available.find((kind) => SHORTCUTS[kind].toLowerCase() === key) ?? null;
};

const actionIcon = <M>(h: Html.H<M>, action: SurfaceAction) =>
  h.span
    .class("relative inline-flex shrink-0")
    .children(LucideIcon(h, action.icon, { size: 16 }).attr("class", "pointer-events-none size-4"));

/** The browser profiles a new browser tab can open in, as apps/web's launcher lists them. */
export interface BrowserProfileChoice {
  readonly id: string;
  readonly name: string;
}

/** The launcher's browser profile menu: its items, its open state and what picking one sends. */
export interface ProfileMenu<M> {
  readonly profiles: ReadonlyArray<BrowserProfileChoice>;
  readonly open: boolean;
  readonly label: string;
  readonly onOpen: () => M;
  readonly onClose: () => M;
  readonly onPick: (profileId: string) => M;
}

const profileMenu = <M>(h: Html.H<M>, menu: ProfileMenu<M>) =>
  Menu.Root(h, {
    key: "browser-profiles",
    props: {
      open: menu.open,
      items: menu.profiles.map((profile) => ({ value: profile.id, label: profile.name })),
      side: "bottom",
      align: "end",
      sideOffset: 6,
    },
    onEmit: Menu.events(h, {
      onOpen: menu.onOpen,
      onClose: menu.onClose,
      onPick: (value) => menu.onPick(value),
    }),
    view: (parts) =>
      h.span.class("contents").children(
        Button(h, {
          variant: "ghost-muted",
          size: "icon-xs",
          position: "absolute",
          element: parts.trigger({ element: h.button }),
        })
          .attr("aria-label", menu.label)
          .class("top-1/2 right-8 -translate-y-1/2")
          .children(
            LucideIcon(h, ChevronDown, { size: 14 }).attr("class", "pointer-events-none size-3.5"),
          ),
        Menu.Popup(h, parts, { maxWidth: "56" }).children(
          menu.profiles.map((profile) =>
            Menu.Item(h, parts, { value: profile.id })
              .key(profile.id)
              .children(
                h.span
                  .class("min-w-0 truncate")
                  .attr("dir", textDirection(profile.name))
                  .children(profile.name),
              ),
          ),
        ),
      ),
  });

/** Each launcher row, which the arrow keys move focus to. */
export const launcherRowRef = (kind: SurfaceKind) => LAUNCHER_ROWS[kind];
const launcherRow = (kind: SurfaceKind) => Html.ref(`SurfaceLauncherRow:${kind}`, "button");
const LAUNCHER_ROWS = Object.fromEntries(
  SurfaceKind.literals.map((kind) => [kind, launcherRow(kind)]),
) as Record<SurfaceKind, ReturnType<typeof launcherRow>>;

/** The empty panel's "Open a surface" list. */
export const SurfaceLauncher = <M>(
  h: Html.H<M>,
  options: {
    readonly label: string;
    readonly actions: ReadonlyArray<SurfaceAction>;
    /** Index into the available actions, or -1. */
    readonly highlight: number;
    readonly onPick: (kind: SurfaceKind) => M;
    readonly onHighlight: (index: number) => M;
    /** The arrow keys moved to this row, which takes focus. */
    readonly onMoveFocus: (kind: SurfaceKind) => M;
    /** The pointer left a row; the row stops being highlighted if it still is. */
    readonly onLeave: (index: number) => M;
    readonly tips: Tips<M>;
    /** Absent while there is only one profile to open a browser in. */
    readonly profileMenu: ProfileMenu<M> | null;
  },
) => {
  const available = options.actions.filter((action) => action.available);
  const highlight = available.length === 0 ? -1 : Math.min(options.highlight, available.length - 1);
  const { actions } = options;
  // Only the innermost handler gets a key, so each row says which it is. apps/web: the arrows
  // move focus, from an unavailable row too, so Enter opens the row they reached.
  const onKey =
    (own: SurfaceAction | undefined) =>
    ({ key, meta, ctrl, alt }: { key: string; meta: boolean; ctrl: boolean; alt: boolean }) => {
      if (meta || ctrl || alt || available.length === 0) return undefined;
      const forward = key === "ArrowDown" || key === "ArrowRight";
      if (forward || key === "ArrowUp" || key === "ArrowLeft") {
        const current =
          own !== undefined ? actions.indexOf(own) : actions.indexOf(available[highlight]!);
        const next = forward
          ? (actions.slice(current + 1).find((action) => action.available) ?? available[0])
          : (actions.slice(0, Math.max(current, 0)).findLast((action) => action.available) ??
            available.at(-1));
        return next === undefined ? undefined : options.onMoveFocus(next.kind);
      }
      if (key === "Enter") {
        if (own !== undefined && !own.available) return undefined;
        const kind = own?.kind ?? available[highlight]?.kind;
        return kind === undefined ? undefined : options.onPick(kind);
      }
      return undefined;
    };
  return h.div
    .attr("tabindex", "0")
    .attr("data-workspace-focus-default", "")
    .attr("role", "group")
    .attr("aria-label", options.label)
    .attr("data-surface-launcher-keys", available.map((action) => action.shortcut).join(""))
    .class(
      "scrollbar-gutter-both flex min-h-0 flex-1 items-center justify-center overflow-y-auto px-6 pb-[52px] outline-none",
    )
    .on("keydown", onKey(undefined), { preventDefault: true })
    .children(
      h.div.class("w-full max-w-xs py-6").children(
        h.h3.class("mb-3 text-center font-medium text-foreground text-sm").children(options.label),
        h.div.class("flex flex-col gap-0.5").children(
          options.actions.map((action) => {
            const index = available.indexOf(action);
            if (!action.available) {
              return h.div.key(action.kind).children(
                WithTooltip(h, options.tips, {
                  id: `launcher:${action.kind}`,
                  label: action.hint,
                  trigger: (tooltip) =>
                    tooltip
                      .trigger(h.button)
                      .ref(launcherRowRef(action.kind))
                      .attr("type", "button")
                      .attr("aria-disabled", "true")
                      .on("keydown", onKey(action), { preventDefault: true })
                      .class(
                        "flex h-8 w-full cursor-default items-center gap-2.5 rounded-(--control-radius) px-2.5 text-left text-sm opacity-50 outline-none",
                      )
                      .children(
                        actionIcon(h, action),
                        h.span.class("min-w-0 flex-1 truncate").children(action.label),
                        Kbd(h).children(action.shortcut),
                      ),
                }),
              );
            }
            const profiles = action.kind === "browser" ? options.profileMenu : null;
            return h.div
              .key(action.kind)
              .class("group relative")
              .on("pointerenter", () => options.onHighlight(index))
              .on("pointerleave", () => options.onLeave(index))
              .children(
                h.button
                  .ref(launcherRowRef(action.kind))
                  .attr("type", "button")
                  .attr("aria-keyshortcuts", action.shortcut)
                  .class(
                    "flex h-8 w-full cursor-pointer items-center gap-2.5 rounded-(--control-radius) px-2.5 text-left text-sm transition-colors group-hover:bg-accent/60",
                    index === highlight
                      ? "bg-accent/60 forced-colors:outline-2 forced-colors:outline-solid forced-colors:-outline-offset-2"
                      : "",
                  )
                  .on("click", () => options.onPick(action.kind))
                  .on("focus", () => options.onHighlight(index))
                  .on("keydown", onKey(action), { preventDefault: true })
                  .children(
                    actionIcon(h, action),
                    h.span
                      .class("min-w-0 flex-1 truncate", profiles !== null ? "pr-7" : "")
                      .children(action.label),
                    Kbd(h).children(action.shortcut),
                  ),
                profiles !== null ? profileMenu(h, profiles) : null,
              );
          }),
        ),
      ),
    );
};

/** A launcher icon for the "+" menu and tabs. */
export const surfaceIcon = <M>(h: Html.H<M>, node: LucideIconNode, size: number) =>
  LucideIcon(h, node, { size });

export { FileDiff, Files, Globe2, MessagesSquare, Smartphone, TerminalSquare };
