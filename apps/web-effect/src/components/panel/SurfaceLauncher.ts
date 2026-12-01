import { Mount } from "@effect/ui";
import type { Html } from "@effect/ui/html";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";
import {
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

export const surfaceActions = (
  m: MFunctionType,
  available: Readonly<Record<Exclude<SurfaceKind, "sideChat">, boolean>>,
  sideChat?: SideChatOffer,
): ReadonlyArray<SurfaceAction> => [
  {
    kind: "browser",
    label: m(msg("Browser")),
    icon: Globe2,
    shortcut: "B",
    available: available.browser,
    hint: m(msg("Only available in the desktop app.")),
    reason: m(msg("Browser previews are only available in the T3 Code desktop app.")),
  },
  {
    kind: "terminal",
    label: m(msg("Terminal")),
    icon: TerminalSquare,
    shortcut: "T",
    available: available.terminal,
    hint: m(msg("Available when a project is open.")),
    reason: m(msg("Terminal surfaces are only available from a project thread.")),
  },
  {
    kind: "files",
    label: m(msg("Files")),
    icon: Files,
    shortcut: "F",
    available: available.files,
    hint: m(msg("Available when a project is open.")),
    reason: m(msg("Files are only available when a project is open.")),
  },
  {
    kind: "diff",
    label: m(msg("Diff")),
    icon: FileDiff,
    shortcut: "D",
    available: available.diff,
    hint: m(msg("Available for Git repositories.")),
    reason: m(msg("Diff is only available for server threads in Git repositories.")),
  },
  {
    kind: "pullRequest",
    label: m(msg("Pull request")),
    icon: GitPullRequestArrow,
    shortcut: "P",
    available: available.pullRequest,
    hint: m(msg("No pull request on this branch yet.")),
    reason: m(msg("This thread's branch has no pull request yet.")),
  },
  {
    kind: "pullRequests",
    label: m(msg("Linked items")),
    icon: Link2,
    shortcut: "L",
    available: available.pullRequests,
    hint: m(msg("No linked items available.")),
    reason: m(msg("This thread has no linked items.")),
  },
  {
    kind: "device",
    label: m(msg("Device")),
    icon: Smartphone,
    shortcut: "M",
    available: available.device,
    hint: m(msg("Available from a thread.")),
    reason: m(msg("Devices are only available from a thread.")),
  },
  ...(sideChat === undefined
    ? []
    : [
        {
          kind: "sideChat" as const,
          label: m(msg("Side chat")),
          icon: MessagesSquare,
          shortcut: "S",
          available: sideChat.disabledReason === null,
          hint: sideChat.disabledReason ?? m(msg("Available after the first message.")),
          reason: sideChat.disabledReason ?? m(msg("Side chats start after the first message.")),
        },
      ]),
];

// Closed popups keep their nodes through the exit transition; only open ones block shortcuts.
const BLOCKING_LAYERS = [
  "dialog-popup",
  "alert-dialog-popup",
  "command-dialog-popup",
  "menu-popup",
  "select-popup",
  "popover-popup",
  "combobox-popup",
  "autocomplete-popup",
]
  .map((slot) => `[data-slot="${slot}"]:is([data-open],[data-ending-style])`)
  .join(",");

/** apps/web's surfaceShortcutKey: non-Latin layouts fall back to the physical key. */
const shortcutKey = (event: KeyboardEvent): string | null => {
  if (event.getModifierState("AltGraph") && !/^[a-z0-9]$/i.test(event.key)) return null;
  const typed = event.key.toLowerCase();
  const physical =
    /^[\p{L}\p{M}]+$/u.test(typed) && !/\p{Script=Latin}/u.test(typed)
      ? event.code.match(/^Key([A-Z])$/)?.[1]?.toLowerCase()
      : undefined;
  return physical ?? typed;
};

/**
 * While mounted, a bare key press anywhere opens the matching surface, as apps/web's launcher
 * does, unless the user is typing or a popup is open. Emits the surface kind.
 */
export const LauncherShortcuts = Mount.makeStream(
  "LauncherShortcuts",
  { args: { keys: Schema.String } },
  (_node: HTMLElement, initial, changes) =>
    Stream.callback<SurfaceKind>((queue) =>
      Effect.gen(function* () {
        let keys = initial.keys;
        yield* Stream.runForEach(changes, (next) =>
          Effect.sync(() => {
            keys = next.keys;
          }),
        ).pipe(Effect.forkScoped);
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            const onKeyDown = (event: KeyboardEvent) => {
              if (event.defaultPrevented || event.isComposing) return;
              if (event.metaKey || event.ctrlKey || event.altKey) return;
              const key = shortcutKey(event);
              if (key === null || key.length !== 1) return;
              const entry = keys.split(",").find((pair) => pair.startsWith(`${key}=`));
              if (entry === undefined) return;
              if (document.querySelector(BLOCKING_LAYERS)) return;
              const target = event.composedPath()[0] ?? event.target;
              if (
                target instanceof Element &&
                target.closest(
                  'input, textarea, select, [contenteditable]:not([contenteditable="false"])',
                )
              ) {
                return;
              }
              const kind = entry.slice(key.length + 1);
              if (!isSurfaceKind(kind)) return;
              event.preventDefault();
              event.stopPropagation();
              Queue.offerUnsafe(queue, kind);
            };
            window.addEventListener("keydown", onKeyDown, true);
            return onKeyDown;
          }),
          (onKeyDown) => Effect.sync(() => window.removeEventListener("keydown", onKeyDown, true)),
        );
      }),
    ),
);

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
          element: parts.trigger({ element: h.button }),
        })
          .attr("aria-label", menu.label)
          .class("absolute top-1/2 right-8 -translate-y-1/2")
          .children(
            LucideIcon(h, ChevronDown, { size: 14 }).attr("class", "pointer-events-none size-3.5"),
          ),
        Menu.Popup(h, parts)
          .class("max-w-56")
          .children(
            menu.profiles.map((profile) =>
              Menu.Item(h, parts, { value: profile.id })
                .key(profile.id)
                .children(h.span.class("min-w-0 truncate").children(profile.name)),
            ),
          ),
      ),
  });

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
    /** The pointer left a row; the row stops being highlighted if it still is. */
    readonly onLeave: (index: number) => M;
    readonly tips: Tips<M>;
    /** Absent while there is only one profile to open a browser in. */
    readonly profileMenu: ProfileMenu<M> | null;
  },
) => {
  const available = options.actions.filter((action) => action.available);
  const highlight = available.length === 0 ? -1 : Math.min(options.highlight, available.length - 1);
  const keys = available.map((action) => `${action.shortcut.toLowerCase()}=${action.kind}`);
  // Only the innermost handler gets a key, so a focused row picks itself on Enter.
  const onKey =
    (own: SurfaceKind | undefined) =>
    ({ key, meta, ctrl, alt }: { key: string; meta: boolean; ctrl: boolean; alt: boolean }) => {
      if (meta || ctrl || alt || available.length === 0) return undefined;
      if (key === "ArrowDown" || key === "ArrowRight") {
        return options.onHighlight((highlight + 1) % available.length);
      }
      if (key === "ArrowUp" || key === "ArrowLeft") {
        return options.onHighlight(
          highlight === -1
            ? available.length - 1
            : (highlight - 1 + available.length) % available.length,
        );
      }
      if (key === "Enter") {
        const kind = own ?? available[highlight]?.kind;
        return kind === undefined ? undefined : options.onPick(kind);
      }
      return undefined;
    };
  return h.div
    .attr("tabindex", "0")
    .attr("data-workspace-focus-default", "")
    .attr("aria-label", options.label)
    .attr("data-surface-launcher-keys", available.map((action) => action.shortcut).join(""))
    .class(
      "scrollbar-gutter-both flex min-h-0 flex-1 items-center justify-center overflow-y-auto px-6 pb-[52px] outline-none",
    )
    .on("keydown", onKey(undefined), { preventDefault: true })
    .onMount(LauncherShortcuts({ keys: keys.join(",") }).pipe(Mount.map(options.onPick)))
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
                      .attr("type", "button")
                      .attr("aria-disabled", "true")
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
                  .attr("type", "button")
                  .attr("aria-keyshortcuts", action.shortcut)
                  .class(
                    "flex h-8 w-full cursor-pointer items-center gap-2.5 rounded-(--control-radius) px-2.5 text-left text-sm transition-colors group-hover:bg-accent/60",
                    index === highlight ? "bg-accent/60" : "",
                  )
                  .on("click", () => options.onPick(action.kind))
                  .on("keydown", onKey(action.kind), { preventDefault: true })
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
