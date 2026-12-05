import {
  Command as CommandPrimitive,
  CommandGroup as CommandGroupPrimitive,
  CommandGroupLabel as CommandGroupLabelPrimitive,
  CommandInput as CommandInputPrimitive,
  CommandItem as CommandItemPrimitive,
  CommandList as CommandListPrimitive,
  createCommandController,
  type CommandQueryChangeReason,
} from "@ui-sdk/react/command";
import {
  createDialogController,
  Dialog as CommandDialogPrimitive,
  DialogBackdrop as CommandDialogBackdropPrimitive,
  DialogContent as CommandDialogContentPrimitive,
  DialogTrigger as CommandDialogTriggerPrimitive,
  type DialogController,
} from "@ui-sdk/react/dialog";
import { SearchIcon } from "lucide-react";
import { createContext, use, useEffect, useLayoutEffect, useRef, useState } from "react";
import type * as React from "react";

import { Button } from "~/components/ui/button";
import { DIALOG_BACKDROP_CLASS, DIALOG_POPUP_CLASS } from "~/components/ui/dialog-styles";
import { Input } from "~/components/ui/input";
import { closeOpenPopups } from "~/components/ui/open-popups";
import {
  CaptureActiveBeforeOpen,
  composeRefs,
  createFinalFocusTracker,
  definedProps,
  FinalFocusTrackerContext,
  renderElement,
  toUiSdkFinalFocus,
  useCompatFinalFocus,
  withCompatChangeDetails,
  withDataSlot,
  type CompatChangeDetails,
  type CompatFinalFocus,
  type UiSdkProps,
} from "~/components/ui/primitive";
import { ScrollArea } from "~/components/ui/scroll-area";
import { cn } from "~/lib/utils";
import { useNativeTitlebarHeight } from "~/lib/windowControlsOverlay";

const CommandCollectionItemsContext = createContext<ReadonlyArray<unknown>>([]);
const CommandDialogControllerContext = createContext<DialogController | null>(null);

interface CommandHighlightDetails {
  index: number;
  reason: "keyboard" | "pointer" | "none";
  event?: Event | undefined;
}

type CommandQueryChangeEventDetails = CompatChangeDetails<CommandQueryChangeReason> & {
  readonly event: Event;
};

function commandHighlightReason(reason: string): "keyboard" | "pointer" | "none" {
  if (reason === "list-navigation") return "keyboard";
  if (reason === "item-hover") return "pointer";
  return "none";
}

function unwrapCommandItem(entry: unknown): string {
  if (entry !== null && typeof entry === "object" && "value" in entry) {
    return String((entry as { value: unknown }).value);
  }
  return String(entry ?? "");
}

function CommandDialog({
  controller: controllerProp,
  disablePointerDismissal,
  closeOnOutsidePress,
  onOpenChange,
  ...props
}: UiSdkProps<typeof CommandDialogPrimitive> & {
  disablePointerDismissal?: boolean | undefined;
}) {
  const [localController] = useState(() => createDialogController());
  const [finalFocusTracker] = useState(createFinalFocusTracker);
  const controller = controllerProp ?? localController;
  const primitiveProps = definedProps({
    ...props,
    closeOnOutsidePress: disablePointerDismissal ? false : closeOnOutsidePress,
    controller,
  });
  return (
    <CommandDialogControllerContext value={controller}>
      <FinalFocusTrackerContext value={finalFocusTracker}>
        <CaptureActiveBeforeOpen
          open={props.open ?? props.defaultOpen}
          tracker={finalFocusTracker}
        />
        <CommandDialogPrimitive
          {...primitiveProps}
          onOpenChange={(open, details) => {
            if (open) {
              finalFocusTracker.capture(
                document.activeElement instanceof HTMLElement ? document.activeElement : null,
              );
            }
            onOpenChange?.(open, details);
            if (!open && !details.canceled) {
              if (props.open !== undefined) {
                finalFocusTracker.recordCloseRequest(details);
              } else {
                finalFocusTracker.runOnClose(details);
              }
            }
          }}
        />
      </FinalFocusTrackerContext>
    </CommandDialogControllerContext>
  );
}

function CommandDialogTrigger(props: UiSdkProps<typeof CommandDialogTriggerPrimitive>) {
  return (
    <CommandDialogTriggerPrimitive data-slot="command-dialog-trigger" {...definedProps(props)} />
  );
}

function CommandDialogBackdrop({
  className,
  render,
  ...props
}: UiSdkProps<typeof CommandDialogBackdropPrimitive>) {
  return (
    <CommandDialogBackdropPrimitive
      className={cn(DIALOG_BACKDROP_CLASS, "data-ending-style:pointer-events-none", className)}
      render={withDataSlot("command-dialog-backdrop", render)}
      {...definedProps(props)}
    />
  );
}

const POPUP =
  '[data-open]:is([data-slot="menu-popup"],[data-slot="select-popup"],[data-slot="popover-popup"],[data-slot="combobox-popup"])';
const canFocus = (el: HTMLElement | null): el is HTMLElement =>
  !!(el && el !== document.body && !el.closest(":disabled,[inert]")) &&
  el.checkVisibility({ visibilityProperty: true });
// Rendered inside the popup, so it mounts each time the palette opens.
function CloseOpenPopups({ triggerRef }: { triggerRef: React.RefObject<HTMLElement | null> }) {
  const finalFocusTracker = use(FinalFocusTrackerContext);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- capture the open popup trigger before focus moves or popups close
  useLayoutEffect(() => {
    const byId = (el: Element) => document.getElementById(el.getAttribute("aria-controls") ?? "");
    const open = [
      ...document.querySelectorAll<HTMLElement>(
        "[data-open][aria-controls], [data-popup-open][aria-controls]",
      ),
    ];
    const trigger = open.find((el) => !el.closest(POPUP) && byId(el)?.closest(POPUP)) ?? null;
    triggerRef.current = trigger;
    finalFocusTracker?.setFallbackTarget(trigger);
  }, [finalFocusTracker, triggerRef]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- popups opened before the palette would stay drawn above it
  useEffect(closeOpenPopups, []);
  return null;
}

function CommandDialogPopup({
  className,
  children,
  finalFocus,
  onBackdropPointerDown,
  ref,
  render,
  style,
  ...props
}: Omit<UiSdkProps<typeof CommandDialogContentPrimitive>, "finalFocus"> & {
  finalFocus?: CompatFinalFocus;
  onBackdropPointerDown?: React.PointerEventHandler<HTMLDivElement> | undefined;
}) {
  const popupRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLElement | null>(null);
  const finalFocusTracker = use(FinalFocusTrackerContext);
  const nativeTitlebarHeight = useNativeTitlebarHeight();
  const compatFinalFocus = useCompatFinalFocus(finalFocus, finalFocusTracker);
  // A popup open under the palette had focus, and that element is hidden once the popup closes,
  // so fall back to the popup's trigger.
  const resolveFinalFocus = () => {
    const resolved = toUiSdkFinalFocus(finalFocus);
    if (resolved === "none") return null;
    const active = document.activeElement;
    if (
      (resolved === undefined || resolved === "trigger") &&
      active &&
      active !== document.body &&
      !popupRef.current?.contains(active)
    ) {
      return null;
    }
    const target =
      typeof resolved === "function"
        ? (resolved() ?? null)
        : resolved instanceof HTMLElement
          ? resolved
          : null;
    if (canFocus(target)) return target;
    const trigger = triggerRef.current;
    return canFocus(trigger) ? trigger : (target ?? undefined);
  };
  const resolvedFinalFocus =
    finalFocus === false || typeof finalFocus === "function"
      ? (compatFinalFocus ?? "none")
      : resolveFinalFocus;
  const primitiveProps = definedProps({
    ...props,
    style: {
      "--command-titlebar-height": `${nativeTitlebarHeight}px`,
      ...style,
    } as React.CSSProperties,
  });

  return (
    <>
      <CommandDialogBackdrop onPointerDown={onBackdropPointerDown} />
      <CommandDialogContentPrimitive
        // The first tabbable can be an input addon, such as a submenu's Back button.
        // Skip disabled inputs so focus lands on the search input.
        initialFocus={() =>
          popupRef.current?.querySelector<HTMLInputElement>(
            'input:not(:disabled):not([aria-hidden="true"])',
          ) ?? undefined
        }
        finalFocus={resolvedFinalFocus}
        ref={composeRefs(
          popupRef,
          (node) => {
            finalFocusTracker?.setPopup(node);
          },
          ref,
        )}
        className={cn(
          DIALOG_POPUP_CLASS,
          "bottom-auto top-[max(--spacing(4),4vh,calc(var(--command-titlebar-height)+--spacing(2)))] sm:top-[max(min(25vh,calc(90vh-26.25rem)),10vh,calc(var(--command-titlebar-height)+--spacing(2)))] pointer-events-auto max-h-105 max-w-xl text-foreground data-ending-style:pointer-events-none",
          className,
        )}
        render={withDataSlot("command-dialog-popup", render)}
        {...primitiveProps}
      >
        <CloseOpenPopups triggerRef={triggerRef} />
        {children}
      </CommandDialogContentPrimitive>
    </>
  );
}

type CommandProps = Omit<
  UiSdkProps<typeof CommandPrimitive>,
  "value" | "defaultValue" | "onValueChange" | "autoHighlight" | "items"
> & {
  value?: string | undefined;
  defaultValue?: string | undefined;
  onValueChange?: ((query: string, details: CommandQueryChangeEventDetails) => void) | undefined;
  autoHighlight?: boolean | "always" | undefined;
  keepHighlight?: boolean | undefined;
  mode?: "list" | "both" | "inline" | "none" | undefined;
  items?: ReadonlyArray<string> | undefined;
  virtualized?: boolean | undefined;
  onItemHighlighted?:
    | ((value: string | undefined, details: CommandHighlightDetails) => void)
    | undefined;
};

function Command({
  className,
  value,
  defaultValue,
  query,
  defaultQuery,
  onValueChange,
  onQueryChange,
  autoHighlight = "always",
  keepHighlight = true,
  mode,
  filter,
  items,
  virtualized: _virtualized,
  onItemHighlighted,
  controller: controllerProp,
  ...props
}: CommandProps) {
  const dialogController = use(CommandDialogControllerContext);
  const [ownController] = useState(() => createCommandController());
  const controller = controllerProp ?? ownController;
  const lastNavIndexRef = useRef<number | null>(null);
  const resolvedFilter = mode === "none" ? false : filter;
  const primitiveProps = definedProps({
    ...props,
    autoHighlight: Boolean(autoHighlight),
    controller,
    defaultQuery: defaultQuery ?? defaultValue,
    filter: resolvedFilter,
    items: items ? [...items] : undefined,
    query: query ?? value,
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- preserves highlighted row index when async search results replace the highlighted item under keepHighlight
  useEffect(() => {
    if (!keepHighlight || !items || items.length === 0) return;
    const savedIndex = lastNavIndexRef.current;
    if (savedIndex === null) return;
    const current = controller.getValue();
    if (current !== null && items.includes(current)) {
      const currentIdx = items.indexOf(current);
      if (currentIdx !== savedIndex && savedIndex > 0) {
        const clamped = items[Math.min(savedIndex, items.length - 1)];
        if (clamped !== undefined) {
          controller.setValue(clamped, { reason: "list-navigation" });
        }
      }
    }
  }, [controller, items, keepHighlight]);

  return (
    <CommandPrimitive
      className={cn("contents", className)}
      {...primitiveProps}
      {...(onValueChange || onQueryChange || dialogController
        ? {
            onQueryChange: (nextQuery, details) => {
              if (details.reason === "escape-key" && dialogController) {
                details.cancel();
                dialogController.close({
                  reason: "escape-key",
                  ...(details.event ? { event: details.event } : {}),
                });
                return;
              }
              if (details.reason === "input-change") {
                lastNavIndexRef.current = null;
              }
              onQueryChange?.(nextQuery, details);
              if (onValueChange) {
                const compat = withCompatChangeDetails(details);
                onValueChange(nextQuery, {
                  ...compat,
                  event: details.event ?? ({ target: null } as unknown as Event),
                });
              }
            },
          }
        : {})}
      {...(onItemHighlighted || keepHighlight
        ? {
            onValueChange: (highlighted, details) => {
              if (details.reason === "list-navigation" && details.index >= 0) {
                lastNavIndexRef.current = details.index;
              } else if (details.reason === "item-hover") {
                lastNavIndexRef.current = null;
              } else if (
                details.reason === "item-removed" &&
                keepHighlight &&
                items &&
                items.length > 0 &&
                lastNavIndexRef.current !== null
              ) {
                const clampedIndex = Math.min(lastNavIndexRef.current, items.length - 1);
                const clamped = items[clampedIndex];
                if (clamped !== undefined && clamped !== highlighted) {
                  controller.setValue(clamped, { reason: "list-navigation" });
                  return;
                }
              }
              onItemHighlighted?.(highlighted === null ? undefined : highlighted, {
                index: details.index,
                reason: commandHighlightReason(details.reason),
                event: details.event,
              });
            },
          }
        : {})}
    />
  );
}

type CommandInputProps = Omit<UiSdkProps<typeof CommandInputPrimitive>, "size" | "render"> & {
  startAddon?: React.ReactNode;
  size?: "sm" | "default" | "lg" | number | undefined;
  ref?: React.Ref<HTMLInputElement> | undefined;
};

function CommandInput({
  className,
  placeholder,
  startAddon,
  size = "lg",
  autoFocus = true,
  ...props
}: CommandInputProps) {
  const addon = startAddon ?? <SearchIcon className="translate-x-0.5 text-icon-muted" />;

  return (
    <div className="px-[var(--command-shell-inset)] py-1.5 [&_[data-slot=autocomplete-start-addon]]:ps-[calc(var(--command-shell-inset)+0.0625rem)]">
      <div className="relative not-has-[>*.w-full]:w-fit w-full text-foreground has-disabled:opacity-64">
        <div
          aria-hidden="true"
          className="[&_svg]:-mx-0.5 pointer-events-none has-[button]:pointer-events-auto absolute inset-y-0 start-px z-10 flex items-center ps-[calc(--spacing(3)-1px)] opacity-80 has-[+[data-size=sm]]:ps-[calc(--spacing(2.5)-1px)] [&_svg:not([class*='size-'])]:size-4.5 sm:[&_svg:not([class*='size-'])]:size-4"
          data-slot="autocomplete-start-addon"
        >
          {addon}
        </div>
        <CommandInputPrimitive
          aria-label={props["aria-label"] ?? (props["aria-labelledby"] ? undefined : placeholder)}
          autoFocus={autoFocus}
          className={cn(
            "data-[size=sm]:*:data-[slot=autocomplete-input]:ps-[calc(--spacing(7.5)-1px)] *:data-[slot=autocomplete-input]:ps-[calc(--spacing(8.5)-1px)] sm:data-[size=sm]:*:data-[slot=autocomplete-input]:ps-[calc(--spacing(7)-1px)] sm:*:data-[slot=autocomplete-input]:ps-[calc(--spacing(8)-1px)]",
            "border-transparent! bg-transparent! shadow-none before:hidden has-focus-visible:ring-0 placeholder:text-placeholder *:data-[slot=autocomplete-input]:ps-9! sm:*:data-[slot=autocomplete-input]:ps-[calc(var(--command-shell-inset)+1.5rem)]!",
            className,
          )}
          placeholder={placeholder}
          render={<Input data-slot="autocomplete-input" nativeInput size={size} />}
          {...definedProps(props)}
        />
      </div>
    </div>
  );
}

type CommandListChildren<Item = string> =
  | React.ReactNode
  | ((item: Item, index: number) => React.ReactNode);

function CommandList<Item = string>({
  className,
  scrollAreaClassName,
  children,
  render,
  ...props
}: Omit<UiSdkProps<typeof CommandListPrimitive>, "children"> & {
  children?: CommandListChildren<Item>;
  scrollAreaClassName?: string | undefined;
}) {
  return (
    <ScrollArea
      className={cn("flex flex-col", scrollAreaClassName)}
      observeContent
      scrollbarGutter
      scrollFade
    >
      <CommandListPrimitive
        className={cn("not-empty:scroll-py-2 not-empty:p-2", className)}
        render={withDataSlot("command-list", render)}
        {...definedProps(props)}
      >
        {typeof children === "function"
          ? (state) =>
              state.items.map((entry, index) => children(unwrapCommandItem(entry) as Item, index))
          : children}
      </CommandListPrimitive>
    </ScrollArea>
  );
}

function CommandListVirtualized({
  className,
  render,
  ...props
}: UiSdkProps<typeof CommandListPrimitive>) {
  return (
    <CommandListPrimitive
      className={cn("flex max-h-[inherit] min-h-0 size-full min-w-0 flex-col", className)}
      render={withDataSlot("command-list", render)}
      {...definedProps(props)}
    />
  );
}

const GROUP_LABEL_CLASS_NAME = "px-2 py-1.5 font-medium text-muted-foreground text-xs";

function CommandListHeading({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      className={cn(GROUP_LABEL_CLASS_NAME, className)}
      data-slot="command-group-label"
      role="presentation"
      {...props}
    />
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

function CommandGroup<Item = unknown>({
  className,
  items,
  render,
  children,
  ...props
}: UiSdkProps<typeof CommandGroupPrimitive> & {
  items?: ReadonlyArray<Item> | undefined;
}) {
  return (
    <CommandCollectionItemsContext value={items ?? []}>
      <CommandGroupPrimitive
        className={cn("[[role=group]+&]:mt-1.5", className)}
        render={withDataSlot("command-group", render)}
        {...definedProps(props)}
      >
        {children}
      </CommandGroupPrimitive>
    </CommandCollectionItemsContext>
  );
}

function CommandGroupLabel({
  className,
  render,
  ...props
}: UiSdkProps<typeof CommandGroupLabelPrimitive>) {
  return (
    <CommandGroupLabelPrimitive
      className={cn(GROUP_LABEL_CLASS_NAME, className)}
      render={withDataSlot("command-group-label", render)}
      {...definedProps(props)}
    />
  );
}

function CommandCollection<Item = any>({
  children,
}: {
  children: (item: Item, index: number) => React.ReactNode;
}) {
  const items = use(CommandCollectionItemsContext);
  return <>{items.map((item, index) => children(item as Item, index))}</>;
}

// Pass active to override primitive hover/keyboard highlights when the palette tracks its own row.
function CommandItem({
  className,
  active,
  disabled,
  onClick,
  onSelect,
  ref,
  render,
  "aria-selected": ariaSelected,
  ...props
}: UiSdkProps<typeof CommandItemPrimitive> & { active?: boolean | undefined }) {
  const primitiveProps = definedProps({
    ...props,
    disabled,
  });

  const observeAriaSelected = (el: HTMLDivElement | null) => {
    if (!el || ariaSelected === undefined) return;
    const expected = String(ariaSelected);
    if (el.getAttribute("aria-selected") !== expected) {
      el.setAttribute("aria-selected", expected);
    }
    const observer = new MutationObserver(() => {
      if (el.getAttribute("aria-selected") !== expected) {
        el.setAttribute("aria-selected", expected);
      }
    });
    observer.observe(el, { attributes: true, attributeFilter: ["aria-selected"] });
    return () => {
      observer.disconnect();
    };
  };

  return (
    <CommandItemPrimitive
      ref={composeRefs(observeAriaSelected, ref)}
      className={cn(
        "flex min-h-8 cursor-default select-none items-center gap-2 rounded-lg px-2 py-1.5 text-base outline-none hover:bg-accent data-disabled:pointer-events-none data-selected:bg-(--contrast-command-selected) data-selected:text-foreground data-highlighted:bg-(--contrast-command-highlight) data-highlighted:text-foreground [&[data-highlighted][data-selected]]:bg-(--contrast-command-highlight) [&[data-highlighted][data-selected]]:text-foreground data-disabled:opacity-64 sm:min-h-7 sm:text-sm [&_svg:not([class*='text-'])]:text-muted-foreground",
        active !== undefined &&
          "cursor-pointer hover:bg-transparent hover:text-inherit data-highlighted:bg-transparent data-highlighted:text-inherit data-selected:bg-transparent data-selected:text-inherit [&[data-highlighted][data-selected]]:bg-transparent [&[data-highlighted][data-selected]]:text-inherit",
        active && "bg-accent! text-accent-foreground!",
        className,
      )}
      data-active={active || undefined}
      onClick={disabled ? undefined : onClick}
      onSelect={(event) => {
        onSelect?.(event);
        if (onClick && event.type !== "click" && !disabled) {
          onClick(event as unknown as React.MouseEvent<HTMLDivElement>);
        }
      }}
      render={(itemProps, state) =>
        renderElement(
          "div",
          {
            ...itemProps,
            "data-slot": "command-item",
            ...(ariaSelected !== undefined ? { "aria-selected": ariaSelected } : {}),
          },
          render,
          state,
        )
      }
      {...primitiveProps}
    />
  );
}

function CommandShortcut({ className, ...props }: React.ComponentProps<"kbd">) {
  return (
    <kbd
      className={cn(
        "ms-auto font-medium font-sans text-secondary-label text-xs tracking-widest",
        className,
      )}
      data-slot="command-shortcut"
      {...props}
    />
  );
}

function CommandFooter({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      className={cn(
        "flex items-center justify-between gap-2 rounded-b-[calc(var(--radius-2xl)-1px)] border-t border-border/70 px-4 py-2.5 text-muted-foreground text-xs",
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
}: Omit<React.ComponentProps<typeof Button>, "variant" | "size">) {
  return (
    <Button
      className={cn(
        "h-auto min-h-0 gap-1.5 rounded-sm px-1.5 py-0.5 text-xs font-normal text-muted-foreground hover:text-foreground",
        className,
      )}
      size="xs"
      variant="ghost"
      {...props}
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
