import { Dialog as CommandDialogPrimitive } from "@base-ui/react/dialog";
import { SearchIcon } from "lucide-react";
import { useEffect, useLayoutEffect, useRef } from "react";
import type * as React from "react";
import { cn } from "~/lib/utils";
import { useNativeTitlebarHeight } from "~/lib/windowControlsOverlay";
import {
  Autocomplete,
  AutocompleteCollection,
  AutocompleteGroup,
  AutocompleteGroupLabel,
  AutocompleteInput,
  AutocompleteItem,
  AutocompleteList,
  AutocompleteListHeading,
  AutocompleteListVirtualized,
} from "~/components/ui/autocomplete";
import { COMMAND_DIALOG_POPUP_CLASS, DIALOG_BACKDROP_CLASS } from "~/components/ui/dialog-styles";
import { Button } from "~/components/ui/button";
import { Kbd, KbdGroup } from "~/components/ui/kbd";
import { closeOpenPopups } from "~/components/ui/open-popups";
import { usePortalContainer } from "./portal-container";

const CommandDialog = CommandDialogPrimitive.Root;

function CommandDialogPortal(props: CommandDialogPrimitive.Portal.Props) {
  return <CommandDialogPrimitive.Portal container={usePortalContainer()} {...props} />;
}

function CommandDialogTrigger(props: CommandDialogPrimitive.Trigger.Props) {
  return <CommandDialogPrimitive.Trigger data-slot="command-dialog-trigger" {...props} />;
}

function CommandDialogBackdrop({ className, ...props }: CommandDialogPrimitive.Backdrop.Props) {
  return (
    <CommandDialogPrimitive.Backdrop
      className={cn(
        DIALOG_BACKDROP_CLASS,
        "z-[80] data-ending-style:pointer-events-none",
        className,
      )}
      data-slot="command-dialog-backdrop"
      {...props}
    />
  );
}

function CommandDialogViewport({
  className,
  size = "default",
  ...props
}: CommandDialogPrimitive.Viewport.Props & { size?: "default" | "content" }) {
  // Short desktop windows would put the search field under the native window controls.
  const nativeTitlebarHeight = useNativeTitlebarHeight();
  const titlebarStyle = {
    "--command-titlebar-height": `${nativeTitlebarHeight}px`,
  } as React.CSSProperties;
  return (
    <CommandDialogPrimitive.Viewport
      className={cn(
        // Keep palette actions above the toast stack (z-70).
        "pointer-events-none fixed inset-0 z-[80] flex flex-col items-center px-4 [-webkit-app-region:no-drag] pt-[max(--spacing(4),4vh,calc(var(--command-titlebar-height)+--spacing(2)))] pb-[max(--spacing(4),4vh)]",
        size === "content"
          ? "sm:pt-[max(--spacing(22),calc(var(--command-titlebar-height)+--spacing(2)))] sm:pb-22"
          : "sm:pt-[max(--spacing(24),calc(var(--command-titlebar-height)+--spacing(2)))] sm:pb-24",
        className,
      )}
      data-slot="command-dialog-viewport"
      style={titlebarStyle}
      {...props}
    />
  );
}

const POPUP =
  '[data-open]:is([data-slot="menu-popup"],[data-slot="select-popup"],[data-slot="popover-popup"],[data-slot="combobox-popup"])';
const canFocus = (el: HTMLElement | null): el is HTMLElement =>
  !!(el && el !== document.body && !el.closest(":disabled,[inert]")) &&
  el.checkVisibility({ visibilityProperty: true });
// Rendered inside the portal, so it mounts each time the palette opens.
function CloseOpenPopups({ triggerRef }: { triggerRef: React.RefObject<HTMLElement | null> }) {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- capture the open popup trigger before focus moves or popups close
  useLayoutEffect(() => {
    const byId = (el: Element) => document.getElementById(el.getAttribute("aria-controls") ?? "");
    const open = [...document.querySelectorAll<HTMLElement>("[data-popup-open][aria-controls]")];
    triggerRef.current = open.find((el) => !el.closest(POPUP) && byId(el)?.closest(POPUP)) ?? null;
  }, [triggerRef]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- popups opened before the palette would stay drawn above it
  useEffect(closeOpenPopups, []);
  return null;
}

function CommandDialogPopup({
  className,
  children,
  finalFocus,
  onBackdropPointerDown,
  surface = "palette",
  size = "default",
  ...props
}: CommandDialogPrimitive.Popup.Props & {
  onBackdropPointerDown?: React.PointerEventHandler<HTMLDivElement>;
  surface?: "palette" | "dialog";
  size?: "default" | "content";
}) {
  const popupRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLElement | null>(null);
  // A popup open under the palette had focus, and that element is hidden once the popup closes,
  // so fall back to the popup's trigger.
  const resolveFinalFocus: CommandDialogPrimitive.Popup.Props["finalFocus"] = (closeType) => {
    const next = typeof finalFocus === "function" ? finalFocus(closeType) : (finalFocus ?? true);
    if (next === false || next === undefined) return false;
    // A function makes the return explicit, which drops Base UI's check that focus has not
    // already moved elsewhere; keep that check for the default.
    const active = document.activeElement;
    if (
      next === true &&
      typeof finalFocus !== "function" &&
      active &&
      active !== document.body &&
      !popupRef.current?.contains(active)
    )
      return false;
    const target = next === true || next === null ? null : "current" in next ? next.current : next;
    if (canFocus(target)) return target;
    const trigger = triggerRef.current;
    return canFocus(trigger) ? trigger : (target ?? true);
  };
  return (
    <CommandDialogPortal>
      <CloseOpenPopups triggerRef={triggerRef} />
      <CommandDialogBackdrop onPointerDown={onBackdropPointerDown} />
      <CommandDialogViewport size={size}>
        <CommandDialogPrimitive.Popup
          // The first tabbable can be an input addon, such as a submenu's Back button.
          // Skip disabled inputs and Autocomplete's hidden sync input so Base UI focuses the popup.
          initialFocus={() =>
            popupRef.current?.querySelector<HTMLInputElement>(
              'input:not(:disabled):not([aria-hidden="true"])',
            ) ?? true
          }
          finalFocus={resolveFinalFocus}
          ref={popupRef}
          className={cn(
            COMMAND_DIALOG_POPUP_CLASS,
            surface === "dialog" && "[--surface-shadow:var(--dialog-shadow)]!",
            "pointer-events-auto max-h-[min(36rem,calc(100dvh-8rem))] text-foreground data-ending-style:pointer-events-none",
            size === "content" ? "max-w-150" : "max-w-140",
            className,
          )}
          data-slot="command-dialog-popup"
          data-surface={surface}
          {...props}
        >
          {children}
        </CommandDialogPrimitive.Popup>
      </CommandDialogViewport>
    </CommandDialogPortal>
  );
}

function Command({
  autoHighlight = "always",
  keepHighlight = true,
  ...props
}: React.ComponentProps<typeof Autocomplete>) {
  return (
    <Autocomplete
      autoHighlight={autoHighlight}
      inline
      keepHighlight={keepHighlight}
      open
      {...props}
    />
  );
}

function CommandInput({
  className,
  placeholder,
  iconSize = "default",
  endAddon,
  ...props
}: React.ComponentProps<typeof AutocompleteInput> & {
  iconSize?: "default" | "sm";
  /** Non-interactive hint pinned to the end of the field, such as the esc key. */
  endAddon?: React.ReactNode;
}) {
  // The glyph centers on the rows' icon column (phones draw it 18px, so it starts
  // 1px sooner) and the text starts on their label line: content inset, then a
  // 14px icon and 8px gap, less the field's 1px border.
  return (
    <div className="relative [box-shadow:inset_0_-1px_var(--divider)] px-[var(--command-shell-inset)] py-2 [&_[data-slot=autocomplete-start-addon]]:ps-[calc(var(--command-content-inset)-var(--command-shell-inset)-1px)] sm:[&_[data-slot=autocomplete-start-addon]]:ps-[calc(var(--command-content-inset)-var(--command-shell-inset))]">
      <AutocompleteInput
        autoFocus
        className={cn(
          "border-transparent! bg-transparent! bg-none! shadow-none! before:hidden has-focus-visible:ring-0 text-[0.9375rem] placeholder:text-placeholder *:data-[slot=autocomplete-input]:ps-[calc(var(--command-content-inset)-var(--command-shell-inset)+1.3125rem)]!",
          endAddon && "*:data-[slot=autocomplete-input]:pe-14!",
          className,
        )}
        placeholder={placeholder}
        size="lg"
        startAddon={
          <SearchIcon className={cn("text-icon-muted", iconSize === "sm" && "size-[15px]")} />
        }
        {...props}
      />
      {endAddon ? (
        <span className="pointer-events-none absolute inset-e-[var(--command-content-inset)] top-1/2 flex -translate-y-1/2">
          {endAddon}
        </span>
      ) : null}
    </div>
  );
}

function CommandList({
  className,
  inset = "default",
  ...props
}: React.ComponentProps<typeof AutocompleteList> & { inset?: "default" | "compact" }) {
  return (
    <AutocompleteList
      className={cn(
        inset === "compact"
          ? "not-empty:scroll-py-1 not-empty:p-1"
          : "not-empty:scroll-py-1.5 not-empty:p-1.5",
        className,
      )}
      data-slot="command-list"
      {...props}
    />
  );
}

function CommandListVirtualized({
  className,
  ...props
}: React.ComponentProps<typeof AutocompleteListVirtualized>) {
  return (
    <AutocompleteListVirtualized
      className={cn("flex max-h-[inherit] min-h-0 flex-col", className)}
      data-slot="command-list"
      {...props}
    />
  );
}

function CommandListHeading({
  className,
  ...props
}: React.ComponentProps<typeof AutocompleteListHeading>) {
  return (
    <AutocompleteListHeading className={className} data-slot="command-group-label" {...props} />
  );
}

function CommandPanel({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      className={cn(
        "relative min-h-0 overflow-hidden rounded-t-pane not-has-[+[data-slot=command-footer]]:rounded-b-pane bg-transparent **:data-[slot=scroll-area-scrollbar]:mt-2 [touch-action:pan-y]",
        className,
      )}
      {...props}
    />
  );
}

function CommandGroup({ className, ...props }: React.ComponentProps<typeof AutocompleteGroup>) {
  return <AutocompleteGroup className={className} data-slot="command-group" {...props} />;
}

function CommandGroupLabel({
  className,
  ...props
}: React.ComponentProps<typeof AutocompleteGroupLabel>) {
  return (
    <AutocompleteGroupLabel
      className={cn("px-2.5 pt-2 pb-1 text-caption", className)}
      data-slot="command-group-label"
      {...props}
    />
  );
}

function CommandCollection({ ...props }: React.ComponentProps<typeof AutocompleteCollection>) {
  return <AutocompleteCollection data-slot="command-collection" {...props} />;
}

// Pass active to override primitive hover/keyboard highlights when the palette tracks its own row.
function CommandItem({
  className,
  active,
  spacing = "default",
  ...props
}: Omit<React.ComponentProps<typeof AutocompleteItem>, "automaticHighlight"> & {
  active?: boolean;
  spacing?: "default" | "composer";
}) {
  return (
    <AutocompleteItem
      automaticHighlight={false}
      className={cn(
        "min-h-8.5 px-2.5 py-1.5 text-control sm:min-h-8.5",
        spacing === "composer" && "px-2.5 gap-2.5",
        active === undefined
          ? "hover:surface-selected data-highlighted:surface-selected data-highlighted:text-strong-foreground data-selected:surface-selected data-selected:text-strong-foreground"
          : "cursor-pointer",
        active && "surface-selected text-strong-foreground",
        active &&
          "forced-colors:bg-[Highlight]! forced-colors:text-[HighlightText]! forced-colors:forced-color-adjust-none forced-colors:[&_*]:text-[HighlightText]! forced-colors:[&_[data-slot=kbd]]:bg-transparent!",
        className,
      )}
      data-active={active || undefined}
      data-slot="command-item"
      {...props}
    />
  );
}

function CommandShortcut({ className, children, ...props }: React.ComponentProps<"kbd">) {
  // "Ctrl+Shift+N" and "⌘⇧N" become one key each; a trailing "+" is the plus key itself.
  const keys = typeof children === "string" ? children.split(/\+(?!$)|(?<=[⌃⌥⇧⌘])/) : null;
  return (
    <KbdGroup className={cn("ms-auto", className)} data-slot="command-shortcut" {...props}>
      {keys
        ? keys.map((key, index) => <Kbd key={index === keys.length - 1 ? "key" : key}>{key}</Kbd>)
        : children}
    </KbdGroup>
  );
}

function CommandFooter({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      className={cn(
        "relative flex items-center justify-between gap-2 rounded-b-[calc(var(--radius-pane)-1px)] [box-shadow:inset_0_1px_var(--divider)] bg-transparent px-[var(--command-content-inset)] py-1.5 text-caption text-muted-foreground [&_[data-slot=kbd-group]]:font-sans",
        "in-[[data-slot=command-dialog-popup][data-surface=dialog]]:[--kbd-background:var(--kbd-fill)] in-[[data-slot=command-dialog-popup][data-surface=dialog]]:[--kbd-radius:var(--radius-badge)] in-[[data-slot=command-dialog-popup][data-surface=dialog]]:font-normal in-[[data-slot=command-dialog-popup][data-surface=dialog]]:text-dim-foreground",
        className,
      )}
      data-slot="command-footer"
      {...props}
    />
  );
}

function CommandFooterAction({
  className,
  ...props
}: Omit<React.ComponentProps<typeof Button>, "size" | "variant">) {
  return (
    <Button
      {...props}
      variant="ghost-muted"
      size="xs"
      className={cn("h-auto px-2 text-meta hover:bg-transparent", className)}
    />
  );
}

export {
  Command,
  CommandCollection,
  CommandDialog,
  CommandDialogPopup,
  CommandDialogTrigger,
  CommandFooter,
  CommandFooterAction,
  CommandGroup,
  CommandGroupLabel,
  CommandInput,
  CommandItem,
  CommandList,
  CommandListHeading,
  CommandListVirtualized,
  CommandPanel,
  CommandShortcut,
};
