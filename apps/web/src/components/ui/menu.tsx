import {
  createMenuController,
  Menu as MenuPrimitive,
  MenuCheckboxItem as MenuCheckboxItemPrimitive,
  MenuContent as MenuContentPrimitive,
  MenuGroup as MenuGroupPrimitive,
  MenuGroupLabel as MenuGroupLabelPrimitive,
  MenuItem as MenuItemPrimitive,
  MenuItemIndicator as MenuItemIndicatorPrimitive,
  MenuRadioGroup as MenuRadioGroupPrimitive,
  MenuRadioItem as MenuRadioItemPrimitive,
  MenuSeparator as MenuSeparatorPrimitive,
  MenuSub as MenuSubPrimitive,
  MenuSubContent as MenuSubContentPrimitive,
  MenuSubTrigger as MenuSubTriggerPrimitive,
  MenuTrigger as MenuTriggerPrimitive,
  type MenuController,
  type MenuOpenChangeReason,
} from "@ui-sdk/react/menu";
import { CheckIcon, ChevronRightIcon, SearchIcon } from "lucide-react";
import {
  createContext,
  use,
  useEffect,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import type * as React from "react";

import {
  CaptureActiveBeforeOpen,
  composeRefs,
  createFinalFocusTracker,
  defaultPortalContainer,
  definedProps,
  FinalFocusTrackerContext,
  renderElement,
  toUiSdkAnchor,
  toUiSdkFinalFocus,
  useCompatFinalFocus,
  withCompatChangeDetails,
  withDataSlot,
  withPopupTriggerAttrs,
  type CompatAnchor,
  type CompatChangeDetails,
  type CompatFinalFocus,
  type UiSdkProps,
} from "~/components/ui/primitive";
import { cn } from "~/lib/utils";
import { buttonVariants } from "./button";
import { Input, type InputProps } from "./input";
import { OpenPopupRegistration, PopupActionsProvider } from "./open-popups";
import { Spinner } from "./spinner";

interface MenuActions {
  close: () => void;
  unmount: () => void;
}

type MenuProps<Payload = unknown> = Omit<
  UiSdkProps<typeof MenuPrimitive>,
  "onOpenChange" | "controller"
> & {
  controller?: MenuController<Payload> | undefined;
  actionsRef?: React.RefObject<MenuActions | null> | undefined;
  highlightItemOnHover?: boolean | undefined;
  onOpenChange?:
    | ((open: boolean, details: CompatChangeDetails<MenuOpenChangeReason>) => void)
    | undefined;
};

function MenuControlledInitialFocus({
  open,
  popupRef,
}: {
  open: boolean;
  popupRef: React.RefObject<HTMLDivElement | null>;
}) {
  const wasOpenRef = useRef(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- focuses a controlled Menu when opened programmatically so keyboard navigation and surface shortcuts work
  useEffect(() => {
    const prevOpen = wasOpenRef.current;
    wasOpenRef.current = open;
    if (!open || prevOpen) return;
    let cancelled = false;
    queueMicrotask(() => {
      if (cancelled) return;
      const popup = popupRef.current;
      if (!popup || !popup.isConnected) return;
      const active = document.activeElement;
      if (active && popup.contains(active)) return;
      popup.focus({ preventScroll: true });
    });
    return () => {
      cancelled = true;
    };
  }, [open, popupRef]);
  return null;
}

const MenuPortalHostContext = createContext<DocumentFragment | Element | null | undefined>(
  undefined,
);

function Menu<Payload = unknown>({
  controller: controllerProp,
  actionsRef,
  highlightItemOnHover: _highlightItemOnHover,
  onOpenChange,
  container,
  ...props
}: MenuProps<Payload>) {
  const [ownController] = useState(() => createMenuController<Payload>());
  const [finalFocusTracker] = useState(createFinalFocusTracker);
  const [portalHost] = useState<HTMLElement | null>(() => {
    if (typeof document === "undefined") return null;
    const host = document.createElement("div");
    host.setAttribute("data-slot", "menu-portal");
    return host;
  });
  const controller = controllerProp ?? ownController;
  const popupActionsRef = useRef<MenuActions | null>(null);
  const isOpenProp = props.open;
  const defaultOpenProp = props.defaultOpen;

  const ensurePortalHost = () => {
    if (container !== undefined || typeof document === "undefined" || !portalHost) return null;
    if (!portalHost.isConnected) {
      document.body.append(portalHost);
    }
    return portalHost;
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- attaches the transient portal wrapper div to document.body when controlled-open or defaultOpen
  useLayoutEffect(() => {
    if (
      container === undefined &&
      (isOpenProp === true || defaultOpenProp === true) &&
      portalHost &&
      !portalHost.isConnected
    ) {
      document.body.append(portalHost);
    }
  }, [container, defaultOpenProp, isOpenProp, portalHost]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- removes transient menu portal host from document.body when unmounted
  useEffect(() => {
    return () => {
      portalHost?.remove();
    };
  }, [portalHost]);

  useImperativeHandle(
    popupActionsRef,
    () => ({
      close: () => {
        controller.close();
      },
      unmount: () => {
        controller.close();
      },
    }),
    [controller],
  );
  useImperativeHandle(
    actionsRef,
    () => ({
      close: () => {
        controller.close();
      },
      unmount: () => {
        controller.close();
      },
    }),
    [controller],
  );
  const primitiveProps = definedProps({
    ...props,
    container,
    controller,
  });

  return (
    <PopupActionsProvider value={popupActionsRef}>
      <FinalFocusTrackerContext value={finalFocusTracker}>
        <MenuPortalHostContext value={container === undefined ? portalHost : container}>
          <CaptureActiveBeforeOpen
            open={props.open ?? props.defaultOpen}
            tracker={finalFocusTracker}
          />
          <MenuPrimitive
            {...primitiveProps}
            onOpenChange={(open, details) => {
              if (open) {
                ensurePortalHost();
                finalFocusTracker.capture(
                  document.activeElement instanceof HTMLElement ? document.activeElement : null,
                );
              }
              onOpenChange?.(open, withCompatChangeDetails(details));
              if (!open && !details.canceled) {
                if (props.open !== undefined) {
                  finalFocusTracker.recordCloseRequest(details);
                } else {
                  finalFocusTracker.runOnClose(details);
                }
              }
            }}
          />
        </MenuPortalHostContext>
      </FinalFocusTrackerContext>
    </PopupActionsProvider>
  );
}

type MenuTriggerProps = UiSdkProps<typeof MenuTriggerPrimitive> & {
  nativeButton?: boolean | undefined;
};

function MenuTrigger({
  className,
  children,
  nativeButton: _nativeButton,
  render,
  ...props
}: MenuTriggerProps) {
  const primitiveProps = definedProps({
    ...props,
    className,
  });

  return (
    <MenuTriggerPrimitive
      render={withPopupTriggerAttrs("menu-trigger", render)}
      {...primitiveProps}
    >
      {children}
    </MenuTriggerPrimitive>
  );
}

type MenuPopupProps = Omit<UiSdkProps<typeof MenuContentPrimitive>, "anchor" | "finalFocus"> & {
  anchor?: CompatAnchor;
  finalFocus?: CompatFinalFocus;
  collisionAvoidance?: unknown;
  width?: "default" | "content" | undefined;
};

function MenuPopup({
  children,
  className,
  sideOffset = 4,
  align = "center",
  alignOffset,
  side = "bottom",
  collisionAvoidance: _collisionAvoidance,
  anchor,
  finalFocus,
  keepMounted = false,
  width = "default",
  ref,
  render,
  ...props
}: MenuPopupProps) {
  const popupRef = useRef<HTMLDivElement | null>(null);
  const finalFocusTracker = use(FinalFocusTrackerContext);
  const portalHost = use(MenuPortalHostContext);
  const resolvedFinalFocus = useCompatFinalFocus(finalFocus, finalFocusTracker);
  const primitiveProps = definedProps({
    ...props,
    align,
    alignOffset,
    anchor: toUiSdkAnchor(anchor),
    container:
      props.container !== undefined
        ? props.container
        : portalHost !== undefined
          ? portalHost
          : defaultPortalContainer(),
    finalFocus: resolvedFinalFocus,
    keepMounted,
    side,
    sideOffset,
  });

  return (
    <MenuContentPrimitive
      ref={composeRefs(
        popupRef,
        (node) => {
          finalFocusTracker?.setPopup(node);
        },
        ref,
      )}
      className={cn(
        "z-[130] dropdown-glass relative flex origin-(--transform-origin) rounded-lg shadow-[0_16px_40px_-18px_rgb(0_0_0/55%)] outline-none focus:outline-none dark:shadow-[0_18px_44px_-18px_rgb(0_0_0/80%)]",
        // Electron drag hit-testing ignores z-index; opt portaled menus out to keep overlapping rows
        // hoverable.
        "[-webkit-app-region:no-drag]",
        "max-w-[calc(100vw-2rem)] data-anchor-hidden:pointer-events-none data-anchor-hidden:opacity-0",
        width === "content" ? "w-max min-w-0" : "min-w-[min(10rem,calc(100vw-2rem))]",
        className,
      )}
      render={(contentProps, state) =>
        renderElement(
          "div",
          {
            ...contentProps,
            "data-slot": "menu-popup",
            children: (
              <>
                <MenuControlledInitialFocus open={state.open} popupRef={popupRef} />
                {contentProps.children as React.ReactNode}
              </>
            ),
          },
          render,
          state,
        )
      }
      {...primitiveProps}
    >
      {/* A kept-mounted popup stays mounted while closed, so it cannot tell when it is open. */}
      {keepMounted ? null : <OpenPopupRegistration />}
      <div className="max-h-(--available-height) w-full overflow-y-auto p-1">{children}</div>
    </MenuContentPrimitive>
  );
}

/** A menu's filter field, drawn like `ComboboxSearchInput` so every searchable popup matches. */
function MenuSearchInput({
  busy = false,
  autoFocus,
  onKeyDown,
  ref,
  ...props
}: Omit<InputProps, "className" | "size" | "unstyled" | "nativeInput"> & { busy?: boolean }) {
  return (
    <label className="block min-w-0 shrink-0 cursor-text px-2 pt-1.5 pb-1">
      <div className="relative -translate-y-px border-b border-border/70 pb-1.5 transition-colors focus-within:border-ring">
        {busy ? (
          <Spinner
            aria-hidden="true"
            size="md"
            tone="muted"
            className="pointer-events-none absolute top-1.5 left-0"
          />
        ) : (
          <SearchIcon
            aria-hidden="true"
            className="pointer-events-none absolute top-1.5 left-0 size-4 shrink-0 text-muted-foreground/55"
          />
        )}
        <Input
          {...props}
          autoFocus={autoFocus}
          ref={composeRefs(ref, (node) => {
            if (!node || !autoFocus) return;
            let cancelled = false;
            const focusInput = () => {
              if (cancelled || !node.isConnected) return;
              const active = document.activeElement;
              const menu = node.closest('[role="menu"]');
              if (
                active instanceof HTMLElement &&
                active !== node &&
                active !== document.body &&
                menu &&
                !menu.contains(active) &&
                active.getAttribute("data-slot") !== "menu-trigger"
              ) {
                return;
              }
              node.focus({ preventScroll: true });
            };
            queueMicrotask(focusInput);
            const rafId = requestAnimationFrame(focusInput);
            return () => {
              cancelled = true;
              cancelAnimationFrame(rafId);
            };
          })}
          className="rounded-none bg-transparent text-sm [&_input]:h-6.5 [&_input]:ps-5 [&_input]:font-sans [&_input]:leading-6.5"
          size="sm"
          unstyled
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.keyCode === 229) {
              onKeyDown?.(event);
              return;
            }
            // Menu typeahead would otherwise take the letters; arrows still reach the items.
            const { key, shiftKey, ctrlKey, altKey, metaKey } = event;
            if (
              (key === "ArrowDown" || key === "ArrowUp") &&
              !(shiftKey || ctrlKey || altKey || metaKey)
            ) {
              const menu = event.currentTarget.closest<HTMLElement>('[role="menu"]');
              const items = menu
                ? [
                    ...menu.querySelectorAll<HTMLElement>(
                      '[role="menuitem"]:not([aria-disabled="true"]), [role="menuitemcheckbox"]:not([aria-disabled="true"]), [role="menuitemradio"]:not([aria-disabled="true"])',
                    ),
                  ]
                : [];
              const target = key === "ArrowDown" ? items[0] : items.at(-1);
              if (target) {
                event.preventDefault();
                event.stopPropagation();
                target.focus({ preventScroll: true });
                onKeyDown?.(event);
                return;
              }
            }
            const emptyHorizontal =
              (key === "ArrowLeft" || key === "ArrowRight") &&
              !(shiftKey || ctrlKey || altKey || metaKey) &&
              event.currentTarget.value === "";
            if (!emptyHorizontal && key !== "ArrowDown" && key !== "ArrowUp" && key !== "Escape") {
              event.stopPropagation();
            }
            onKeyDown?.(event);
          }}
        />
      </div>
    </label>
  );
}

function MenuGroup({ render, ...props }: UiSdkProps<typeof MenuGroupPrimitive>) {
  return (
    <MenuGroupPrimitive render={withDataSlot("menu-group", render)} {...definedProps(props)} />
  );
}

type MenuItemProps = UiSdkProps<typeof MenuItemPrimitive> & {
  inset?: boolean | undefined;
  density?: "default" | "touch" | undefined;
  variant?: "default" | "destructive" | "ghost" | undefined;
  closeOnClick?: boolean | undefined;
};

function MenuItem({
  className,
  inset,
  density = "default",
  variant = "default",
  closeOnClick,
  closeOnSelect,
  destructive,
  disabled,
  onClick,
  onSelect,
  render,
  ...props
}: MenuItemProps) {
  const primitiveProps = definedProps({
    ...props,
    closeOnSelect: closeOnSelect ?? closeOnClick,
    destructive: destructive ?? (variant === "destructive" ? true : undefined),
    disabled,
  });

  return (
    <MenuItemPrimitive
      className={cn(
        "[&>svg]:-mx-0.5 flex min-h-8 cursor-pointer select-none items-center gap-2 rounded-sm px-2 py-1 text-base text-foreground outline-none data-disabled:pointer-events-none data-disabled:cursor-not-allowed data-highlighted:bg-accent data-inset:ps-8 data-[variant=destructive]:text-destructive-foreground data-highlighted:text-accent-foreground data-disabled:opacity-64 sm:min-h-7 sm:text-sm [&>svg:not([class*='opacity-'])]:opacity-80 [&>svg:not([class*='size-'])]:size-4.5 sm:[&>svg:not([class*='size-'])]:size-4 [&>svg:not([class*='text-'])]:text-muted-foreground data-[variant=destructive]:[&>svg:not([class*='text-'])]:text-current [&>svg]:pointer-events-none [&>svg]:shrink-0",
        variant === "ghost" &&
          buttonVariants({
            variant: "ghost",
            size: "compact",
            className: "h-auto min-h-7 w-full sm:text-xs",
          }),
        density === "touch" && "min-h-10 sm:min-h-10",
        className,
      )}
      data-density={density}
      data-inset={inset ? "" : undefined}
      data-variant={variant}
      onClick={disabled ? undefined : onClick}
      onSelect={(event) => {
        onSelect?.(event);
        if (onClick && event.type !== "click" && !disabled) {
          onClick(event as unknown as React.MouseEvent<HTMLDivElement>);
        }
      }}
      render={withDataSlot("menu-item", render)}
      {...primitiveProps}
    />
  );
}

function MenuItemLabel({ className, ...props }: React.ComponentProps<"span">) {
  return (
    <span
      data-slot="menu-item-label"
      className={cn(
        "min-w-0 truncate in-data-[density=touch]:[text-box:trim-both_cap_alphabetic] supports-[text-box:trim-both_cap_alphabetic]:in-data-[density=touch]:py-[0.5em]",
        className,
      )}
      {...props}
    />
  );
}

type MenuCheckboxItemProps = Omit<UiSdkProps<typeof MenuCheckboxItemPrimitive>, "value"> & {
  value?: string | undefined;
  variant?: "default" | "icon" | "switch" | undefined;
  indicatorPlacement?: "start" | "end" | undefined;
  closeOnClick?: boolean | undefined;
};

function MenuCheckboxItem({
  className,
  children,
  value,
  checked,
  variant = "default",
  indicatorPlacement = "start",
  closeOnClick,
  closeOnSelect,
  render,
  ...props
}: MenuCheckboxItemProps) {
  const fallbackValue = useId();
  const trailingIndicator = variant !== "switch" && indicatorPlacement === "end";
  const primitiveProps = definedProps({
    ...props,
    checked,
    closeOnSelect: closeOnSelect ?? closeOnClick,
    value: value ?? fallbackValue,
  });
  return (
    <MenuCheckboxItemPrimitive
      className={cn(
        "grid min-h-8 in-data-[side=none]:min-w-[calc(var(--anchor-width)+1.25rem)] cursor-pointer items-center gap-2 rounded-sm py-1 ps-2 text-base text-foreground outline-none data-disabled:pointer-events-none data-disabled:cursor-not-allowed data-highlighted:bg-accent data-highlighted:text-accent-foreground data-disabled:opacity-64 sm:min-h-7 sm:text-sm [&_svg:not([class*='size-'])]:size-4.5 sm:[&_svg:not([class*='size-'])]:size-4 [&_svg]:pointer-events-none [&_svg]:shrink-0",
        variant === "switch"
          ? "grid-cols-[1fr_auto] gap-4 pe-1.5"
          : trailingIndicator
            ? "grid-cols-[minmax(0,1fr)_1rem] gap-3 pe-2"
            : "grid-cols-[1rem_minmax(0,1fr)] pe-4",
        variant === "icon" && !trailingIndicator && "grid-cols-[0.625rem_minmax(0,1fr)]",
        className,
      )}
      render={withDataSlot("menu-checkbox-item", render)}
      {...primitiveProps}
    >
      {variant === "switch" ? (
        <>
          <span className="col-start-1">{children}</span>
          <MenuItemIndicatorPrimitive
            className="inset-shadow-[0_1px_--theme(--color-black/4%)] inline-flex h-[calc(var(--thumb-size)+2px)] w-[calc(var(--thumb-size)*2-2px)] shrink-0 items-center rounded-full p-px outline-none transition-[background-color,box-shadow] duration-200 [--thumb-size:--spacing(4)] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background data-checked:bg-primary data-unchecked:bg-input data-disabled:opacity-64 sm:[--thumb-size:--spacing(3)]"
            keepMounted
          >
            <span className="pointer-events-none block aspect-square h-full in-[[data-slot=menu-checkbox-item][data-checked]]:origin-[var(--thumb-size)_50%] origin-left in-[[data-slot=menu-checkbox-item][data-checked]]:translate-x-[calc(var(--thumb-size)-4px)] in-[[data-slot=menu-checkbox-item]:active]:not-data-disabled:scale-x-110 in-[[data-slot=menu-checkbox-item]:active]:rounded-[var(--thumb-size)/calc(var(--thumb-size)*1.10)] rounded-(--thumb-size) bg-background shadow-sm/5 [transition:translate_.15s,border-radius_.15s,scale_.1s_.1s,transform-origin_.15s]" />
          </MenuItemIndicatorPrimitive>
        </>
      ) : (
        <>
          <MenuItemIndicatorPrimitive
            className={cn(
              trailingIndicator ? "col-start-2 flex items-center justify-center" : "col-start-1",
              variant === "icon" && !trailingIndicator && "-mx-0.5",
            )}
          >
            <svg
              className={variant === "icon" ? "size-3.5" : undefined}
              fill="none"
              height="24"
              stroke="currentColor"
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth="1.75"
              viewBox="0 0 24 24"
              width="24"
              xmlns="http://www.w3.org/2000/svg"
            >
              <path d="M5.252 12.7 10.2 18.63 18.748 5.37" />
            </svg>
          </MenuItemIndicatorPrimitive>
          <span className={trailingIndicator ? "col-start-1 row-start-1" : "col-start-2"}>
            {children}
          </span>
        </>
      )}
    </MenuCheckboxItemPrimitive>
  );
}

const MenuRadioGroupValuesContext = createContext<Map<string, unknown> | null>(null);

type MenuRadioGroupProps = Omit<
  UiSdkProps<typeof MenuRadioGroupPrimitive>,
  "value" | "defaultValue" | "onValueChange"
> & {
  value?: any;
  defaultValue?: any;
  onValueChange?:
    | ((value: any, details: CompatChangeDetails<"item-press" | "imperative">) => void)
    | undefined;
};

function MenuRadioGroup({
  value,
  defaultValue,
  onValueChange,
  render,
  ...props
}: MenuRadioGroupProps) {
  const [valuesByKey] = useState(() => new Map<string, unknown>());
  const stringValue = value === undefined || value === null ? value : String(value);
  const stringDefaultValue =
    defaultValue === undefined || defaultValue === null ? defaultValue : String(defaultValue);
  const primitiveProps = definedProps({
    ...props,
    defaultValue: stringDefaultValue,
    value: stringValue,
  });
  return (
    <MenuRadioGroupValuesContext value={valuesByKey}>
      <MenuRadioGroupPrimitive
        render={withDataSlot("menu-radio-group", render)}
        {...primitiveProps}
        {...(onValueChange
          ? {
              onValueChange: (nextValue, details) => {
                const resolved = valuesByKey.has(nextValue)
                  ? valuesByKey.get(nextValue)
                  : typeof value === "number"
                    ? Number(nextValue)
                    : nextValue;
                onValueChange(resolved, withCompatChangeDetails(details));
              },
            }
          : {})}
      />
    </MenuRadioGroupValuesContext>
  );
}

type MenuRadioItemProps = Omit<UiSdkProps<typeof MenuRadioItemPrimitive>, "value"> & {
  value: any;
  hideIndicator?: boolean | undefined;
  closeOnClick?: boolean | undefined;
};

function MenuRadioItem({
  className,
  children,
  value,
  hideIndicator: _hideIndicator = false,
  closeOnClick,
  closeOnSelect,
  render,
  ...props
}: MenuRadioItemProps) {
  const valuesByKey = use(MenuRadioGroupValuesContext);
  const stringValue = String(value);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers non-string radio item values for MenuRadioGroup onValueChange lookup
  useEffect(() => {
    valuesByKey?.set(stringValue, value);
  }, [stringValue, value, valuesByKey]);
  const primitiveProps = definedProps({
    ...props,
    closeOnSelect: closeOnSelect ?? closeOnClick,
    value: stringValue,
  });

  return (
    <MenuRadioItemPrimitive
      className={cn(
        "[&_svg]:-mx-0.5 flex min-h-8 in-data-[side=none]:min-w-[calc(var(--anchor-width)+1.25rem)] cursor-pointer items-center rounded-sm px-2 py-1 text-base text-foreground outline-none data-checked:bg-foreground/[0.08] data-disabled:pointer-events-none data-disabled:cursor-not-allowed data-highlighted:bg-accent data-highlighted:text-accent-foreground data-disabled:opacity-64 sm:min-h-7 sm:text-sm [&_svg:not([class*='size-'])]:size-4.5 sm:[&_svg:not([class*='size-'])]:size-4 [&_svg]:pointer-events-none [&_svg]:shrink-0",
        className,
      )}
      render={withDataSlot("menu-radio-item", render)}
      {...primitiveProps}
    >
      <span className="min-w-0 flex-1">{children}</span>
    </MenuRadioItemPrimitive>
  );
}

function MenuRadioItemIndicator({
  className,
  children,
  render,
  ...props
}: UiSdkProps<typeof MenuItemIndicatorPrimitive>) {
  return (
    <MenuItemIndicatorPrimitive
      aria-hidden
      className={cn("flex shrink-0", className)}
      render={withDataSlot("menu-radio-item-indicator", render, "span")}
      {...definedProps(props)}
    >
      {children ?? <CheckIcon className="size-3.5" />}
    </MenuItemIndicatorPrimitive>
  );
}

function MenuGroupLabel({
  className,
  inset,
  render,
  ...props
}: UiSdkProps<typeof MenuGroupLabelPrimitive> & {
  inset?: boolean | undefined;
}) {
  return (
    <MenuGroupLabelPrimitive
      className={cn(
        "px-2 py-1.5 font-medium text-muted-foreground text-xs data-inset:ps-9 sm:data-inset:ps-8",
        className,
      )}
      data-inset={inset ? "" : undefined}
      render={withDataSlot("menu-label", render)}
      {...definedProps(props)}
    />
  );
}

function MenuSeparator({ className, render, ...props }: UiSdkProps<typeof MenuSeparatorPrimitive>) {
  return (
    <MenuSeparatorPrimitive
      className={cn("mx-2 my-1 h-px bg-border", className)}
      render={withDataSlot("menu-separator", render)}
      {...definedProps(props)}
    />
  );
}

function MenuShortcut({ className, ...props }: React.ComponentProps<"kbd">) {
  return (
    <kbd
      className={cn(
        "ms-auto font-medium font-sans text-secondary-label text-xs tracking-widest",
        className,
      )}
      data-slot="menu-shortcut"
      {...props}
    />
  );
}

// Trailing value on a menu row, such as the time a snooze preset wakes at.
// Reads as text at the row's size; MenuShortcut is only for key chords.
function MenuItemDetail({ className, ...props }: React.ComponentProps<"span">) {
  return (
    <span
      className={cn("ms-auto shrink-0 ps-4 text-secondary-label tabular-nums", className)}
      data-slot="menu-item-detail"
      {...props}
    />
  );
}

function MenuSub(props: UiSdkProps<typeof MenuSubPrimitive>) {
  return <MenuSubPrimitive {...definedProps(props)} />;
}

function MenuSubTrigger({
  className,
  inset,
  density = "default",
  children,
  render,
  ...props
}: UiSdkProps<typeof MenuSubTriggerPrimitive> & {
  inset?: boolean | undefined;
  density?: "default" | "touch" | undefined;
}) {
  return (
    <MenuSubTriggerPrimitive
      className={cn(
        // Exclude the last SVG so leading-icon margin rules cannot remove the chevron's ms-auto alignment.
        "[&>svg:not(:last-child)]:-mx-0.5 flex min-h-8 cursor-pointer items-center gap-2 rounded-sm px-2 py-1 text-base text-foreground outline-none data-disabled:cursor-not-allowed data-disabled:pointer-events-none data-highlighted:bg-accent data-open:bg-accent data-popup-open:bg-accent data-inset:ps-8 data-highlighted:text-accent-foreground data-open:text-accent-foreground data-popup-open:text-accent-foreground data-disabled:opacity-64 sm:min-h-7 sm:text-sm [&_svg:not([class*='size-'])]:size-4.5 sm:[&_svg:not([class*='size-'])]:size-4 [&_svg:not([class*='text-'])]:text-muted-foreground [&>svg:not(:last-child):not([class*='opacity-'])]:opacity-80 [&_svg]:pointer-events-none [&>svg]:shrink-0",
        density === "touch" && "min-h-10 sm:min-h-10",
        className,
      )}
      data-density={density}
      data-inset={inset ? "" : undefined}
      render={withPopupTriggerAttrs("menu-sub-trigger", render, "div")}
      {...definedProps(props)}
    >
      {children}
      <ChevronRightIcon className="-me-0.5 ms-auto opacity-80" />
    </MenuSubTriggerPrimitive>
  );
}

type MenuSubPopupProps = Omit<
  UiSdkProps<typeof MenuSubContentPrimitive>,
  "anchor" | "finalFocus"
> & {
  anchor?: CompatAnchor;
  finalFocus?: CompatFinalFocus;
  collisionAvoidance?: unknown;
  width?: "default" | "content" | undefined;
};

function MenuSubPopup({
  children,
  className,
  sideOffset = 0,
  alignOffset,
  align = "start",
  side,
  collisionAvoidance: _collisionAvoidance,
  anchor,
  finalFocus,
  keepMounted = false,
  width = "default",
  render,
  ...props
}: MenuSubPopupProps) {
  const defaultAlignOffset = align !== "center" ? -5 : undefined;
  const primitiveProps = definedProps({
    ...props,
    align,
    alignOffset: alignOffset ?? defaultAlignOffset,
    anchor: toUiSdkAnchor(anchor),
    container: props.container ?? defaultPortalContainer(),
    finalFocus: toUiSdkFinalFocus(finalFocus),
    keepMounted,
    side,
    sideOffset,
  });

  return (
    <MenuSubContentPrimitive
      className={cn(
        "z-[130] dropdown-glass relative flex origin-(--transform-origin) rounded-lg shadow-[0_16px_40px_-18px_rgb(0_0_0/55%)] outline-none focus:outline-none dark:shadow-[0_18px_44px_-18px_rgb(0_0_0/80%)]",
        "[-webkit-app-region:no-drag]",
        "max-w-[calc(100vw-2rem)] data-anchor-hidden:pointer-events-none data-anchor-hidden:opacity-0",
        width === "content" ? "w-max min-w-0" : "min-w-[min(10rem,calc(100vw-2rem))]",
        className,
      )}
      render={withDataSlot("menu-sub-content", render)}
      {...primitiveProps}
    >
      {keepMounted ? null : <OpenPopupRegistration />}
      <div className="max-h-(--available-height) w-full overflow-y-auto p-1">{children}</div>
    </MenuSubContentPrimitive>
  );
}

export {
  Menu,
  Menu as DropdownMenu,
  MenuTrigger,
  MenuTrigger as DropdownMenuTrigger,
  MenuPopup,
  MenuPopup as DropdownMenuContent,
  MenuSearchInput,
  MenuGroup,
  MenuGroup as DropdownMenuGroup,
  MenuItem,
  MenuItemLabel,
  MenuItem as DropdownMenuItem,
  MenuCheckboxItem,
  MenuCheckboxItem as DropdownMenuCheckboxItem,
  MenuRadioGroup,
  MenuRadioGroup as DropdownMenuRadioGroup,
  MenuRadioItem,
  MenuRadioItem as DropdownMenuRadioItem,
  MenuRadioItemIndicator,
  MenuGroupLabel,
  MenuGroupLabel as DropdownMenuLabel,
  MenuSeparator,
  MenuSeparator as DropdownMenuSeparator,
  MenuItemDetail,
  MenuShortcut,
  MenuShortcut as DropdownMenuShortcut,
  MenuSub,
  MenuSub as DropdownMenuSub,
  MenuSubTrigger,
  MenuSubTrigger as DropdownMenuSubTrigger,
  MenuSubPopup,
  MenuSubPopup as DropdownMenuSubContent,
};
