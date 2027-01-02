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
import {
  DIALOG_BACKDROP_CLASS,
  DIALOG_POPUP_CLASS,
  DIALOG_POPUP_LAYOUT_CLASS,
  DIALOG_SURFACE_CLASS,
} from "~/components/ui/dialog-styles";
import { Button } from "~/components/ui/button";
import {
  closeOpenPopups,
  PopupActionsProvider,
  renderWithCloseOnBack,
  usePopupActionsRef,
} from "~/components/ui/open-popups";
import { Kbd, KbdGroup } from "./kbd";
import { usePortalContainer } from "./portal-container";

function CommandDialog<Payload>(props: CommandDialogPrimitive.Root.Props<Payload>) {
  const actionsRef = usePopupActionsRef(props.actionsRef);
  return (
    <PopupActionsProvider value={actionsRef}>
      <CommandDialogPrimitive.Root {...props} actionsRef={actionsRef} />
    </PopupActionsProvider>
  );
}

function CommandDialogPortal(props: CommandDialogPrimitive.Portal.Props) {
  return <CommandDialogPrimitive.Portal container={usePortalContainer()} {...props} />;
}

function CommandDialogTrigger(props: CommandDialogPrimitive.Trigger.Props) {
  return <CommandDialogPrimitive.Trigger data-slot="command-dialog-trigger" {...props} />;
}

function CommandDialogBackdrop({ className, ...props }: CommandDialogPrimitive.Backdrop.Props) {
  return (
    <CommandDialogPrimitive.Backdrop
      className={cn(DIALOG_BACKDROP_CLASS, "data-ending-style:pointer-events-none", className)}
      data-slot="command-dialog-backdrop"
      {...props}
    />
  );
}

const COMMAND_POPUP_CLASS = "pointer-events-auto max-h-105 max-w-xl text-foreground";

const COMMAND_VIEWPORT_CLASS =
  "pointer-events-none fixed inset-0 z-50 flex flex-col items-center px-4 [-webkit-app-region:no-drag] pt-[max(--spacing(4),4vh,calc(var(--command-titlebar-height)+--spacing(2)))] pb-[max(--spacing(4),4vh)] sm:pt-[max(min(25vh,calc(90vh-26.25rem)),10vh,calc(var(--command-titlebar-height)+--spacing(2)))] sm:pb-[10vh]";

// Short desktop windows would put the search field under the native window controls.
function useCommandViewportStyle() {
  const nativeTitlebarHeight = useNativeTitlebarHeight();
  return { "--command-titlebar-height": `${nativeTitlebarHeight}px` } as React.CSSProperties;
}

function CommandDialogViewport({ className, ...props }: CommandDialogPrimitive.Viewport.Props) {
  const viewportStyle = useCommandViewportStyle();
  return (
    <CommandDialogPrimitive.Viewport
      className={cn(COMMAND_VIEWPORT_CLASS, className)}
      data-slot="command-dialog-viewport"
      style={viewportStyle}
      {...props}
    />
  );
}

const POPUP =
  '[data-open]:is([data-slot="menu-popup"],[data-slot="select-popup"],[data-slot="popover-popup"],[data-slot="combobox-popup"])';
const canFocus = (el: HTMLElement | null): el is HTMLElement =>
  !!(el && el !== el.ownerDocument.body && !el.closest(":disabled,[inert]")) &&
  el.checkVisibility({ visibilityProperty: true });
// Rendered inside the portal, so it mounts each time the palette opens.
function CloseOpenPopups({
  ownerDocument,
  triggerRef,
}: {
  ownerDocument: Document;
  triggerRef: React.RefObject<HTMLElement | null>;
}) {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- capture the open popup trigger before focus moves or popups close
  useLayoutEffect(() => {
    const byId = (el: Element) =>
      ownerDocument.getElementById(el.getAttribute("aria-controls") ?? "");
    const open = [
      ...ownerDocument.querySelectorAll<HTMLElement>("[data-popup-open][aria-controls]"),
    ];
    triggerRef.current = open.find((el) => !el.closest(POPUP) && byId(el)?.closest(POPUP)) ?? null;
  }, [ownerDocument, triggerRef]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- popups opened before the palette would stay drawn above it
  useEffect(closeOpenPopups, []);
  return null;
}

function CommandDialogPopup({
  className,
  children,
  finalFocus,
  onBackdropPointerDown,
  ...props
}: CommandDialogPrimitive.Popup.Props & {
  onBackdropPointerDown?: React.PointerEventHandler<HTMLDivElement>;
}) {
  const popupRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLElement | null>(null);
  const ownerDocument = usePortalContainer()?.ownerDocument ?? document;
  // A popup open under the palette had focus, and that element is hidden once the popup closes,
  // so fall back to the popup's trigger.
  const resolveFinalFocus: CommandDialogPrimitive.Popup.Props["finalFocus"] = (closeType) => {
    const next = typeof finalFocus === "function" ? finalFocus(closeType) : (finalFocus ?? true);
    if (next === false || next === undefined) return false;
    // A function makes the return explicit, which drops Base UI's check that focus has not
    // already moved elsewhere; keep that check for the default.
    const active = ownerDocument.activeElement;
    if (
      next === true &&
      typeof finalFocus !== "function" &&
      active &&
      active !== ownerDocument.body &&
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
      <CloseOpenPopups ownerDocument={ownerDocument} triggerRef={triggerRef} />
      <CommandDialogBackdrop onPointerDown={onBackdropPointerDown} />
      <CommandDialogViewport>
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
            DIALOG_POPUP_CLASS,
            COMMAND_POPUP_CLASS,
            "data-ending-style:pointer-events-none",
            className,
          )}
          data-slot="command-dialog-popup"
          render={renderWithCloseOnBack}
          {...props}
        >
          {children}
        </CommandDialogPrimitive.Popup>
      </CommandDialogViewport>
    </CommandDialogPortal>
  );
}

/** The palette's surface and placement without its dialog: no backdrop, and it takes no focus. */
function CommandOverlayPopup({ className, ...props }: React.ComponentProps<"div">) {
  const viewportStyle = useCommandViewportStyle();
  return (
    <div className={COMMAND_VIEWPORT_CLASS} style={viewportStyle}>
      <div
        className={cn(
          DIALOG_SURFACE_CLASS,
          DIALOG_POPUP_LAYOUT_CLASS,
          COMMAND_POPUP_CLASS,
          "overflow-hidden",
          className,
        )}
        data-slot="command-overlay-popup"
        {...props}
      />
    </div>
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
  ...props
}: React.ComponentProps<typeof AutocompleteInput>) {
  return (
    <div className="px-[var(--command-shell-inset)] py-1.5 [&_[data-slot=autocomplete-start-addon]]:ps-[calc(var(--command-shell-inset)+0.0625rem)]">
      <AutocompleteInput
        autoFocus
        className={cn(
          "border-transparent! bg-transparent! shadow-none before:hidden has-focus-visible:ring-0 placeholder:text-placeholder [--command-start:--spacing(9)] sm:[--command-start:calc(var(--command-shell-inset)+1.5rem)]",
          // The input has dir=auto. Reserve physical space using the shell direction instead.
          "ltr:*:data-[slot=autocomplete-input]:pl-(--command-start)! rtl:*:data-[slot=autocomplete-input]:pr-(--command-start)!",
          className,
        )}
        placeholder={placeholder}
        size="lg"
        startAddon={<SearchIcon className="translate-x-0.5 text-icon-muted" />}
        {...props}
      />
    </div>
  );
}

function CommandList({ className, ...props }: React.ComponentProps<typeof AutocompleteList>) {
  return (
    <AutocompleteList
      className={cn("not-empty:scroll-py-2 not-empty:p-2", className)}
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
        "relative min-h-0 overflow-hidden rounded-t-xl not-has-[+[data-slot=command-footer]]:rounded-b-2xl bg-transparent **:data-[slot=scroll-area-scrollbar]:mt-2 [touch-action:pan-y]",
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
    <AutocompleteGroupLabel className={className} data-slot="command-group-label" {...props} />
  );
}

function CommandCollection({ ...props }: React.ComponentProps<typeof AutocompleteCollection>) {
  return <AutocompleteCollection data-slot="command-collection" {...props} />;
}

// Pass active to override primitive hover/keyboard highlights when the palette tracks its own row.
function CommandItem({
  className,
  active,
  ...props
}: React.ComponentProps<typeof AutocompleteItem> & { active?: boolean }) {
  return (
    <AutocompleteItem
      className={cn(
        "rounded-lg py-1.5 data-selected:bg-(--contrast-command-selected) data-highlighted:bg-(--contrast-command-highlight) data-highlighted:text-foreground [&[data-highlighted][data-selected]]:bg-(--contrast-command-highlight) [&[data-highlighted][data-selected]]:text-foreground",
        active &&
          "forced-colors:bg-[Highlight]! forced-colors:text-[HighlightText]! forced-colors:forced-color-adjust-none forced-colors:[&_*]:text-[HighlightText]! forced-colors:[&_[data-slot=kbd]]:bg-transparent!",
        active !== undefined &&
          "cursor-pointer hover:bg-transparent hover:text-inherit data-highlighted:bg-transparent data-highlighted:text-inherit data-selected:bg-transparent data-selected:text-inherit [&[data-highlighted][data-selected]]:bg-transparent [&[data-highlighted][data-selected]]:text-inherit",
        active &&
          "bg-accent! text-accent-foreground! dark:not-forced-colors:bg-foreground/8! dark:not-forced-colors:text-foreground!",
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
    <KbdGroup
      className={cn("ms-auto rtl:flex-row-reverse", className)}
      data-slot="command-shortcut"
      {...props}
    >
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
        "relative flex items-center justify-between gap-2 rounded-b-[calc(var(--radius-2xl)-1px)] border-t border-foreground/[0.07] bg-foreground/[0.025] px-[var(--command-content-inset)] py-2.5 font-medium text-sm text-muted-foreground [&_[data-slot=kbd-group]]:font-sans [&_[data-slot=kbd]]:bg-foreground/[0.08] [&_[data-slot=kbd]]:text-foreground [&_[data-slot=kbd]]:ring-0",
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
      className={cn("h-auto px-2 text-xs hover:bg-transparent", className)}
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
  CommandOverlayPopup,
  CommandPanel,
  CommandShortcut,
};
