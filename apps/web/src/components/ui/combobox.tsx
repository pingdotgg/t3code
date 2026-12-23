import { Combobox as ComboboxPrimitive } from "@base-ui/react/combobox";
import { ChevronsUpDownIcon, SearchIcon, XIcon } from "lucide-react";
import * as React from "react";

import { cn } from "~/lib/utils";
import { Input } from "~/components/ui/input";
import { MENU_ROW_TEXT_CLASS } from "./menu-row-text";
import { ScrollArea } from "~/components/ui/scroll-area";
import { RELAXED_PICKER_CLASS } from "./picker-styles";
import { OpenPopupRegistration, PopupActionsProvider, usePopupActionsRef } from "./open-popups";
import { usePortalContainer } from "./portal-container";

const ComboboxContext = React.createContext<{
  chipsRef: React.RefObject<Element | null> | null;
  multiple: boolean;
}>({
  chipsRef: null,
  multiple: false,
});

function Combobox<Value, Multiple extends boolean | undefined = false>(
  props: ComboboxPrimitive.Root.Props<Value, Multiple>,
) {
  const chipsRef = React.useRef<Element | null>(null);
  const actionsRef = usePopupActionsRef(props.actionsRef);
  const value = { chipsRef, multiple: !!props.multiple };
  return (
    <ComboboxContext value={value}>
      <PopupActionsProvider value={actionsRef}>
        <ComboboxPrimitive.Root {...props} actionsRef={actionsRef} />
      </PopupActionsProvider>
    </ComboboxContext>
  );
}

function ComboboxInput({
  className,
  showTrigger = true,
  showClear = false,
  startAddon,
  size,
  unstyled = false,
  ...props
}: Omit<ComboboxPrimitive.Input.Props, "size"> & {
  showTrigger?: boolean;
  showClear?: boolean;
  startAddon?: React.ReactNode;
  size?: "sm" | "default" | "lg" | number;
  unstyled?: boolean;
  ref?: React.Ref<HTMLInputElement>;
}) {
  const sizeValue = (size ?? "default") as "sm" | "default" | "lg" | number;

  return (
    <div className="relative not-has-[>*.w-full]:w-fit w-full text-foreground has-disabled:opacity-64">
      {startAddon && (
        <div
          aria-hidden="true"
          className="[&_svg]:-mx-0.5 pointer-events-none absolute inset-y-0 start-px z-10 flex items-center ps-[calc(--spacing(3)-1px)] opacity-80 has-[+[data-size=sm]]:ps-[calc(--spacing(2.5)-1px)] [&_svg:not([class*='size-'])]:size-4.5 sm:[&_svg:not([class*='size-'])]:size-4"
          data-slot="combobox-start-addon"
        >
          {startAddon}
        </div>
      )}
      <ComboboxPrimitive.Input
        className={cn(
          startAddon &&
            "data-[size=sm]:*:data-[slot=combobox-input]:ps-[calc(--spacing(7.5)-1px)] *:data-[slot=combobox-input]:ps-[calc(--spacing(8.5)-1px)] sm:data-[size=sm]:*:data-[slot=combobox-input]:ps-[calc(--spacing(7)-1px)] sm:*:data-[slot=combobox-input]:ps-[calc(--spacing(8)-1px)]",
          // Room for the trigger or clear button that follows the input.
          (showTrigger || showClear) &&
            (sizeValue === "sm"
              ? "*:data-[slot=combobox-input]:pe-6.5"
              : "*:data-[slot=combobox-input]:pe-7"),
          className,
        )}
        data-slot="combobox-input"
        render={
          <Input
            className={cn(
              "has-disabled:opacity-100",
              unstyled && "rounded-none bg-transparent text-label",
            )}
            nativeInput
            size={sizeValue}
            unstyled={unstyled}
          />
        }
        {...props}
      />
      {showTrigger && (
        <ComboboxTrigger
          className={cn(
            "-translate-y-1/2 absolute top-1/2 inline-flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-md border border-transparent opacity-80 outline-none transition-opacity pointer-coarse:after:absolute pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11 hover:opacity-100 has-[+[data-slot=combobox-clear]]:hidden sm:size-7 [&_svg:not([class*='size-'])]:size-4.5 sm:[&_svg:not([class*='size-'])]:size-4 [&_svg]:pointer-events-none [&_svg]:shrink-0",
            sizeValue === "sm" ? "end-0" : "end-0.5",
          )}
        >
          <ComboboxPrimitive.Icon data-slot="combobox-icon">
            <ChevronsUpDownIcon />
          </ComboboxPrimitive.Icon>
        </ComboboxTrigger>
      )}
      {showClear && (
        <ComboboxClear
          className={cn(
            "-translate-y-1/2 absolute top-1/2 inline-flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-md border border-transparent opacity-80 outline-none transition-opacity pointer-coarse:after:absolute pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11 hover:opacity-100 has-[+[data-slot=combobox-clear]]:hidden sm:size-7 [&_svg:not([class*='size-'])]:size-4.5 sm:[&_svg:not([class*='size-'])]:size-4 [&_svg]:pointer-events-none [&_svg]:shrink-0",
            sizeValue === "sm" ? "end-0" : "end-0.5",
          )}
        >
          <XIcon />
        </ComboboxClear>
      )}
    </div>
  );
}

/**
 * The search row at the top of a combobox popup. `inset` draws a sunken field inside the
 * popover padding, like the sidebar search; the default is an underlined row.
 */
function ComboboxSearchInput({
  separator = true,
  variant = "underline",
  ...props
}: React.ComponentProps<typeof ComboboxInput> & {
  separator?: boolean;
  variant?: "underline" | "inset";
}) {
  if (variant === "inset") {
    return (
      <label className="block min-w-0 shrink-0 cursor-text px-2 pt-1.5">
        <div className="relative isolate flex h-7 items-center gap-2 rounded-control px-2.5 before:pointer-events-none before:absolute before:inset-0 before:-z-10 before:rounded-[inherit] before:surface-well">
          <SearchIcon aria-hidden="true" className="size-[13px] shrink-0 text-dim-foreground" />
          <ComboboxInput
            {...props}
            className="min-w-0 flex-1 [&_input]:h-6.5 [&_input]:px-0 [&_input]:font-sans [&_input]:leading-6.5"
            showTrigger={false}
            size="sm"
            unstyled
          />
        </div>
      </label>
    );
  }
  return (
    <label className="block min-w-0 shrink-0 cursor-text px-3 pt-2.5">
      <div
        className={cn(
          "relative -translate-y-px border-b pb-1.5 transition-colors",
          separator ? "surface-search-separator focus-within:border-ring" : "border-transparent",
        )}
      >
        <SearchIcon
          aria-hidden="true"
          className="pointer-events-none absolute top-1.5 left-0 size-4 shrink-0 text-muted-foreground opacity-70"
        />
        <ComboboxInput
          // The wrapping label has no text, so without this the field has no accessible name.
          aria-label={props.placeholder}
          {...props}
          className="flex w-full [&_input]:h-6.5 [&_input]:ps-5 [&_input]:font-sans [&_input]:leading-6.5"
          showTrigger={false}
          size="sm"
          unstyled
        />
      </div>
    </label>
  );
}

function ComboboxTrigger({ className, children, ...props }: ComboboxPrimitive.Trigger.Props) {
  return (
    <ComboboxPrimitive.Trigger className={className} data-slot="combobox-trigger" {...props}>
      {children}
    </ComboboxPrimitive.Trigger>
  );
}

function ComboboxPopup({
  className,
  children,
  side = "bottom",
  sideOffset = 4,
  alignOffset,
  align = "start",
  collisionAvoidance,
  anchor: anchorProp,
  spacing = "default",
  ...props
}: ComboboxPrimitive.Popup.Props & {
  spacing?: "default" | "relaxed";
  align?: ComboboxPrimitive.Positioner.Props["align"];
  sideOffset?: ComboboxPrimitive.Positioner.Props["sideOffset"];
  alignOffset?: ComboboxPrimitive.Positioner.Props["alignOffset"];
  side?: ComboboxPrimitive.Positioner.Props["side"];
  anchor?: ComboboxPrimitive.Positioner.Props["anchor"];
  collisionAvoidance?: ComboboxPrimitive.Positioner.Props["collisionAvoidance"];
}) {
  const { chipsRef, multiple } = React.use(ComboboxContext);
  const anchor = anchorProp ?? (multiple ? chipsRef : undefined);

  return (
    <ComboboxPrimitive.Portal container={usePortalContainer()}>
      <OpenPopupRegistration />
      <ComboboxPrimitive.Positioner
        align={align}
        alignOffset={alignOffset}
        anchor={anchor}
        collisionAvoidance={collisionAvoidance}
        className="z-[130] select-none data-anchor-hidden:pointer-events-none data-anchor-hidden:opacity-0"
        data-slot="combobox-positioner"
        side={side}
        sideOffset={sideOffset}
      >
        <span
          className={cn(
            "surface-popover kbd-in-popover relative flex max-h-full min-w-(--anchor-width) max-w-(--available-width) origin-(--transform-origin) rounded-card transition-[scale,opacity]",
            spacing === "relaxed" && RELAXED_PICKER_CLASS,
            className,
          )}
        >
          <ComboboxPrimitive.Popup
            // Electron drag hit-testing ignores z-index; items over a drag region would swallow clicks.
            className="flex min-w-0 max-h-[min(var(--available-height),23rem)] flex-1 flex-col overflow-hidden text-foreground [-webkit-app-region:no-drag]"
            data-slot="combobox-popup"
            {...props}
          >
            {children}
          </ComboboxPrimitive.Popup>
        </span>
      </ComboboxPrimitive.Positioner>
    </ComboboxPrimitive.Portal>
  );
}

function ComboboxItem({
  className,
  children,
  hideIndicator: _hideIndicator = false,
  radius = "item",
  selectedFill = true,
  ...props
}: ComboboxPrimitive.Item.Props & {
  hideIndicator?: boolean;
  radius?: "item" | "row";
  /** Off for rows that mark selection themselves, so a fill only means hover or highlight. */
  selectedFill?: boolean;
}) {
  return (
    <ComboboxPrimitive.Item
      className={cn(
        `flex min-h-8 in-data-[side=none]:min-w-[calc(var(--anchor-width)+1.25rem)] cursor-pointer items-center rounded-[8px] data-[radius=row]:rounded-row px-2 py-1 ${MENU_ROW_TEXT_CLASS} text-foreground outline-none not-data-disabled:hover:surface-selected-soft data-disabled:pointer-events-none data-disabled:cursor-not-allowed data-selected:text-strong-foreground data-highlighted:surface-selected-soft data-highlighted:text-strong-foreground [&[data-highlighted][data-selected]]:surface-selected-soft [&[data-highlighted][data-selected]]:text-strong-foreground data-disabled:opacity-45 sm:min-h-7 [&_svg:not([class*='size-'])]:size-[15px] [&_svg]:pointer-events-none [&_svg]:shrink-0`,
        selectedFill && "data-selected:surface-selected-soft",
        className,
        "forced-colors:data-highlighted:bg-[Highlight]! forced-colors:data-highlighted:text-[HighlightText]! forced-colors:data-highlighted:forced-color-adjust-none forced-colors:data-highlighted:[&_*]:text-[HighlightText]! forced-colors:data-highlighted:[&_*]:bg-transparent! forced-colors:data-highlighted:[&_*]:border-[ButtonText]!",
      )}
      data-radius={radius}
      data-slot="combobox-item"
      {...props}
    >
      <div
        className="flex min-w-0 flex-1 items-center gap-2 [&_svg:not([class*='text-'])]:text-muted-foreground"
        data-slot="combobox-item-content"
      >
        {children}
      </div>
    </ComboboxPrimitive.Item>
  );
}

function ComboboxEmpty({ className, ...props }: ComboboxPrimitive.Empty.Props) {
  return (
    <ComboboxPrimitive.Empty
      className={cn("not-empty:p-2 text-center text-body text-muted-foreground", className)}
      data-slot="combobox-empty"
      {...props}
    />
  );
}

function ComboboxList({
  className,
  scrollAreaClassName,
  ...props
}: ComboboxPrimitive.List.Props & {
  /** Put height caps here, not on `className`: a capped list never resizes, so the scrollbar goes stale. */
  scrollAreaClassName?: string;
}) {
  return (
    <ScrollArea className={scrollAreaClassName} observeContent scrollbarGutter scrollFade>
      <ComboboxPrimitive.List
        className={cn("not-empty:scroll-py-1 not-empty:px-1 not-empty:py-1", className)}
        data-slot="combobox-list"
        {...props}
      />
    </ScrollArea>
  );
}

/** Omits ScrollArea when an external virtualizer owns scrolling. */
function ComboboxListVirtualized({
  className,
  flush = false,
  ...props
}: ComboboxPrimitive.List.Props & {
  /** Lets the inner virtualizer own list padding and scrollbar gutters directly. */
  flush?: boolean;
}) {
  return (
    <ComboboxPrimitive.List
      className={cn("size-full min-w-0", !flush && "not-empty:px-1 not-empty:py-1", className)}
      data-slot="combobox-list"
      {...props}
    />
  );
}

function ComboboxClear({ className, ...props }: ComboboxPrimitive.Clear.Props) {
  return <ComboboxPrimitive.Clear className={className} data-slot="combobox-clear" {...props} />;
}

function ComboboxStatus({ className, ...props }: ComboboxPrimitive.Status.Props) {
  return (
    <ComboboxPrimitive.Status
      className={cn("px-3 py-2 text-meta text-muted-foreground empty:m-0 empty:p-0", className)}
      data-slot="combobox-status"
      {...props}
    />
  );
}

type ComboboxFilter = ReturnType<typeof ComboboxPrimitive.useFilter>;

// Base UI compares query-length slices of the label, so an accent stored as a separate mark (as
// in folder names from macOS) never lined up with the composed accent a keyboard types.
function composeAccents(match: ComboboxFilter["contains"]): ComboboxFilter["contains"] {
  return (item, query, itemToString) =>
    match(
      typeof item === "string" ? (item.normalize("NFC") as typeof item) : item,
      query.normalize("NFC"),
      itemToString && ((value) => itemToString(value).normalize("NFC")),
    );
}

function useComboboxFilter(
  options?: Parameters<typeof ComboboxPrimitive.useFilter>[0],
): ComboboxFilter {
  const filter = ComboboxPrimitive.useFilter(options);
  return {
    contains: composeAccents(filter.contains),
    startsWith: composeAccents(filter.startsWith),
    endsWith: composeAccents(filter.endsWith),
  };
}

export {
  Combobox,
  ComboboxInput,
  ComboboxSearchInput,
  ComboboxTrigger,
  ComboboxPopup,
  ComboboxItem,
  ComboboxEmpty,
  ComboboxList,
  ComboboxListVirtualized,
  ComboboxClear,
  ComboboxStatus,
  useComboboxFilter,
};
