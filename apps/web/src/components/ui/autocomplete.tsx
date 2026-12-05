import {
  Autocomplete as AutocompletePrimitive,
  AutocompleteClear as AutocompleteClearPrimitive,
  AutocompleteContent as AutocompleteContentPrimitive,
  AutocompleteEmpty as AutocompleteEmptyPrimitive,
  AutocompleteGroup as AutocompleteGroupPrimitive,
  AutocompleteGroupLabel as AutocompleteGroupLabelPrimitive,
  AutocompleteInput as AutocompleteInputPrimitive,
  AutocompleteItem as AutocompleteItemPrimitive,
  AutocompleteList as AutocompleteListPrimitive,
  AutocompleteTrigger as AutocompleteTriggerPrimitive,
  createAutocompleteController,
  type AutocompleteController,
  type AutocompleteOpenChangeReason,
  type AutocompleteValueChangeDetails,
} from "@ui-sdk/react/autocomplete";
import { ChevronsUpDownIcon, XIcon } from "lucide-react";
import * as React from "react";

import { Input } from "~/components/ui/input";
import {
  defaultPortalContainer,
  definedProps,
  renderElement,
  toUiSdkAnchor,
  withCompatChangeDetails,
  withDataSlot,
  withPopupTriggerAttrs,
  type CompatAnchor,
  type CompatChangeDetails,
  type UiSdkProps,
} from "~/components/ui/primitive";
import { ScrollArea } from "~/components/ui/scroll-area";
import { cn } from "~/lib/utils";

interface AutocompleteHighlightDetails {
  index: number;
  reason: "keyboard" | "pointer" | "none";
  event?: Event | undefined;
}

interface AutocompleteContextValue {
  itemToStringValue: ((item: unknown) => string) | undefined;
  itemsByKey: Map<string, unknown>;
  controller: AutocompleteController | null;
  openOnInputClick: boolean;
}

const AutocompleteContext = React.createContext<AutocompleteContextValue>({
  itemToStringValue: undefined,
  itemsByKey: new Map(),
  controller: null,
  openOnInputClick: false,
});

const CollectionItemsContext = React.createContext<ReadonlyArray<unknown>>([]);

function highlightReasonFromEvent(event: Event | undefined): "keyboard" | "pointer" | "none" {
  if (!event) return "none";
  if (event.type.startsWith("key")) return "keyboard";
  if (event.type.startsWith("pointer") || event.type.startsWith("mouse")) return "pointer";
  return "none";
}

function unwrapAutocompleteEntry(entry: unknown, itemsByKey: Map<string, unknown>): unknown {
  const key =
    entry !== null && typeof entry === "object" && "value" in entry
      ? String((entry as { value: unknown }).value)
      : String(entry ?? "");
  return itemsByKey.has(key) ? itemsByKey.get(key) : key;
}

type AutocompleteProps<Item = string> = Omit<
  UiSdkProps<typeof AutocompletePrimitive>,
  "items" | "onOpenChange" | "onValueChange" | "onHighlight" | "autoHighlight"
> & {
  items?: ReadonlyArray<Item> | undefined;
  itemToStringValue?: ((item: Item) => string) | undefined;
  mode?: "list" | "both" | "inline" | "none" | undefined;
  openOnInputClick?: boolean | undefined;
  autoHighlight?: boolean | "always" | undefined;
  onOpenChange?:
    | ((open: boolean, details: CompatChangeDetails<AutocompleteOpenChangeReason>) => void)
    | undefined;
  onValueChange?: ((value: string, details: AutocompleteValueChangeDetails) => void) | undefined;
  onItemHighlighted?:
    | ((value: Item | undefined, details: AutocompleteHighlightDetails) => void)
    | undefined;
};

function Autocomplete<Item = string>({
  items,
  itemToStringValue,
  mode,
  filter,
  openOnInputClick = false,
  openOnFocus,
  autoHighlight,
  controller: controllerProp,
  onOpenChange,
  onValueChange,
  onItemHighlighted,
  ...props
}: AutocompleteProps<Item>) {
  const [ownController] = React.useState(() => createAutocompleteController());
  const controller = controllerProp ?? ownController;
  const toKey = (item: Item) => (itemToStringValue ? itemToStringValue(item) : String(item));
  const itemsByKey = new Map<string, unknown>();
  const stringItems = items
    ? items.map((item) => {
        const key = toKey(item);
        itemsByKey.set(key, item);
        return key;
      })
    : undefined;

  const resolvedFilter = mode === "none" ? false : filter;
  const primitiveProps = definedProps({
    ...props,
    autoHighlight: autoHighlight === undefined ? undefined : Boolean(autoHighlight),
    controller,
    filter: resolvedFilter,
    items: stringItems,
    openOnFocus,
  });

  return (
    <AutocompleteContext
      value={{
        itemToStringValue: itemToStringValue as ((item: unknown) => string) | undefined,
        itemsByKey,
        controller,
        openOnInputClick,
      }}
    >
      <AutocompletePrimitive
        {...primitiveProps}
        {...(onOpenChange
          ? {
              onOpenChange: (open, details) => {
                onOpenChange(open, withCompatChangeDetails(details));
              },
            }
          : {})}
        {...(onValueChange ? { onValueChange } : {})}
        {...(onItemHighlighted
          ? {
              onHighlight: (highlightedKey, details) => {
                const resolved =
                  highlightedKey === null
                    ? undefined
                    : ((itemsByKey.has(highlightedKey)
                        ? itemsByKey.get(highlightedKey)
                        : highlightedKey) as Item);
                onItemHighlighted(resolved, {
                  index: details.index,
                  reason: highlightReasonFromEvent(details.event),
                  event: details.event,
                });
              },
            }
          : {})}
      />
    </AutocompleteContext>
  );
}

function AutocompleteInput({
  className,
  showTrigger = false,
  showClear = false,
  startAddon,
  size,
  onClick,
  ...props
}: Omit<UiSdkProps<typeof AutocompleteInputPrimitive>, "size" | "render"> & {
  showTrigger?: boolean | undefined;
  showClear?: boolean | undefined;
  startAddon?: React.ReactNode;
  size?: "sm" | "default" | "lg" | number | undefined;
  ref?: React.Ref<HTMLInputElement> | undefined;
}) {
  const { controller, openOnInputClick } = React.use(AutocompleteContext);
  const sizeValue = (size ?? "default") as "sm" | "default" | "lg" | number;

  return (
    <div className="relative not-has-[>*.w-full]:w-fit w-full text-foreground has-disabled:opacity-64">
      {startAddon && (
        <div
          aria-hidden="true"
          className="[&_svg]:-mx-0.5 pointer-events-none has-[button]:pointer-events-auto absolute inset-y-0 start-px z-10 flex items-center ps-[calc(--spacing(3)-1px)] opacity-80 has-[+[data-size=sm]]:ps-[calc(--spacing(2.5)-1px)] [&_svg:not([class*='size-'])]:size-4.5 sm:[&_svg:not([class*='size-'])]:size-4"
          data-slot="autocomplete-start-addon"
        >
          {startAddon}
        </div>
      )}
      <AutocompleteInputPrimitive
        className={cn(
          startAddon &&
            "data-[size=sm]:*:data-[slot=autocomplete-input]:ps-[calc(--spacing(7.5)-1px)] *:data-[slot=autocomplete-input]:ps-[calc(--spacing(8.5)-1px)] sm:data-[size=sm]:*:data-[slot=autocomplete-input]:ps-[calc(--spacing(7)-1px)] sm:*:data-[slot=autocomplete-input]:ps-[calc(--spacing(8)-1px)]",
          sizeValue === "sm"
            ? "has-[+[data-slot=autocomplete-trigger],+[data-slot=autocomplete-clear]]:*:data-[slot=autocomplete-input]:pe-6.5"
            : "has-[+[data-slot=autocomplete-trigger],+[data-slot=autocomplete-clear]]:*:data-[slot=autocomplete-input]:pe-7",
          className,
        )}
        onClick={(event) => {
          onClick?.(event);
          if (!event.defaultPrevented && openOnInputClick && controller && !controller.isOpen()) {
            controller.open({ event: event.nativeEvent });
          }
        }}
        render={<Input nativeInput size={sizeValue} />}
        {...definedProps(props)}
      />
      {showTrigger && (
        <AutocompleteTrigger
          className={cn(
            "-translate-y-1/2 absolute top-1/2 inline-flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-md border border-transparent opacity-80 outline-none transition-colors pointer-coarse:after:absolute pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11 hover:opacity-100 has-[+[data-slot=autocomplete-clear]]:hidden sm:size-7 [&_svg:not([class*='size-'])]:size-4.5 sm:[&_svg:not([class*='size-'])]:size-4 [&_svg]:pointer-events-none [&_svg]:shrink-0",
            sizeValue === "sm" ? "end-0" : "end-0.5",
          )}
        >
          <span aria-hidden data-slot="autocomplete-icon">
            <ChevronsUpDownIcon />
          </span>
        </AutocompleteTrigger>
      )}
      {showClear && (
        <AutocompleteClear
          className={cn(
            "-translate-y-1/2 absolute top-1/2 inline-flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-md border border-transparent opacity-80 outline-none transition-colors pointer-coarse:after:absolute pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11 hover:opacity-100 has-[+[data-slot=autocomplete-clear]]:hidden sm:size-7 [&_svg:not([class*='size-'])]:size-4.5 sm:[&_svg:not([class*='size-'])]:size-4 [&_svg]:pointer-events-none [&_svg]:shrink-0",
            sizeValue === "sm" ? "end-0" : "end-0.5",
          )}
        >
          <XIcon />
        </AutocompleteClear>
      )}
    </div>
  );
}

type AutocompletePopupProps = Omit<UiSdkProps<typeof AutocompleteContentPrimitive>, "anchor"> & {
  anchor?: CompatAnchor;
};

function AutocompletePopup({
  className,
  children,
  side = "bottom",
  sideOffset = 4,
  alignOffset,
  align = "start",
  anchor,
  render,
  ...props
}: AutocompletePopupProps) {
  const primitiveProps = definedProps({
    ...props,
    align,
    alignOffset,
    anchor: toUiSdkAnchor(anchor),
    container: props.container ?? defaultPortalContainer(),
    side,
    sideOffset,
  });

  return (
    <AutocompleteContentPrimitive
      className={cn(
        "z-[130] relative flex max-h-full min-w-(--anchor-width) max-w-(--available-width) origin-(--transform-origin) select-none rounded-lg border bg-popover not-dark:bg-clip-padding shadow-lg/5 transition-[scale,opacity] data-anchor-hidden:pointer-events-none data-anchor-hidden:opacity-0 before:pointer-events-none before:absolute before:inset-0 before:rounded-[calc(var(--radius-lg)-1px)] before:shadow-[0_1px_--theme(--color-black/4%)] dark:before:shadow-[0_-1px_--theme(--color-white/6%)]",
        className,
      )}
      render={(contentProps, state) =>
        renderElement(
          "div",
          { ...contentProps, "data-slot": "autocomplete-popup", role: "presentation" },
          render,
          state,
        )
      }
      {...primitiveProps}
    >
      <div
        // Electron drag hit-testing ignores z-index; items over a drag region would swallow clicks.
        className="flex max-h-[min(var(--available-height),23rem)] flex-1 flex-col text-foreground [-webkit-app-region:no-drag]"
      >
        {children}
      </div>
    </AutocompleteContentPrimitive>
  );
}

function AutocompleteItem<Value = string>({
  className,
  children,
  value,
  render,
  ...props
}: Omit<UiSdkProps<typeof AutocompleteItemPrimitive>, "value"> & {
  value: Value;
}) {
  const { itemToStringValue } = React.use(AutocompleteContext);
  const stringValue =
    typeof value === "string"
      ? value
      : itemToStringValue
        ? itemToStringValue(value)
        : String(value ?? "");

  return (
    <AutocompleteItemPrimitive
      className={cn(
        "flex min-h-8 cursor-default select-none items-center gap-2 rounded-sm px-2 py-1 text-base outline-none hover:bg-accent data-disabled:pointer-events-none data-selected:bg-accent/50 data-selected:text-foreground data-highlighted:bg-accent data-highlighted:text-accent-foreground [&[data-highlighted][data-selected]]:bg-accent [&[data-highlighted][data-selected]]:text-accent-foreground data-disabled:opacity-64 sm:min-h-7 sm:text-sm [&_svg:not([class*='text-'])]:text-muted-foreground",
        className,
      )}
      render={withDataSlot("autocomplete-item", render)}
      value={stringValue}
      {...definedProps(props)}
    >
      {children}
    </AutocompleteItemPrimitive>
  );
}

function AutocompleteGroup<Item = unknown>({
  className,
  items,
  render,
  children,
  ...props
}: UiSdkProps<typeof AutocompleteGroupPrimitive> & {
  items?: ReadonlyArray<Item> | undefined;
}) {
  return (
    <CollectionItemsContext value={items ?? []}>
      <AutocompleteGroupPrimitive
        className={cn("[[role=group]+&]:mt-1.5", className)}
        render={withDataSlot("autocomplete-group", render)}
        {...definedProps(props)}
      >
        {children}
      </AutocompleteGroupPrimitive>
    </CollectionItemsContext>
  );
}

const GROUP_LABEL_CLASS_NAME = "px-2 py-1.5 font-medium text-muted-foreground text-xs";

function AutocompleteGroupLabel({
  className,
  render,
  ...props
}: UiSdkProps<typeof AutocompleteGroupLabelPrimitive>) {
  return (
    <AutocompleteGroupLabelPrimitive
      className={cn(GROUP_LABEL_CLASS_NAME, className)}
      render={withDataSlot("autocomplete-group-label", render)}
      {...definedProps(props)}
    />
  );
}

function AutocompleteListHeading({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      className={cn(GROUP_LABEL_CLASS_NAME, className)}
      data-slot="autocomplete-group-label"
      role="presentation"
      {...props}
    />
  );
}

function AutocompleteListVirtualized({
  className,
  render,
  ...props
}: UiSdkProps<typeof AutocompleteListPrimitive>) {
  return (
    <AutocompleteListPrimitive
      className={cn("size-full min-w-0", className)}
      render={withDataSlot("autocomplete-list", render)}
      {...definedProps(props)}
    />
  );
}

function AutocompleteEmpty({
  className,
  render,
  ...props
}: UiSdkProps<typeof AutocompleteEmptyPrimitive>) {
  return (
    <AutocompleteEmptyPrimitive
      className={cn(
        "not-empty:p-2 text-center text-base text-muted-foreground sm:text-sm",
        className,
      )}
      render={withDataSlot("autocomplete-empty", render)}
      {...definedProps(props)}
    />
  );
}

type AutocompleteListChildren<Item = any> =
  | React.ReactNode
  | ((item: Item, index: number) => React.ReactNode);

function AutocompleteList<Item = any>({
  className,
  scrollAreaClassName,
  children,
  render,
  ...props
}: Omit<UiSdkProps<typeof AutocompleteListPrimitive>, "children"> & {
  children?: AutocompleteListChildren<Item>;
  /** Put height caps here, not on `className`: a capped list never resizes, so the scrollbar goes stale. */
  scrollAreaClassName?: string | undefined;
}) {
  const { itemsByKey } = React.use(AutocompleteContext);
  return (
    // A flex column lets the viewport shrink with a height-capped parent instead of overflowing it.
    <ScrollArea
      className={cn("flex flex-col", scrollAreaClassName)}
      observeContent
      scrollbarGutter
      scrollFade
    >
      <AutocompleteListPrimitive
        className={cn("not-empty:scroll-py-1 not-empty:p-1", className)}
        render={withDataSlot("autocomplete-list", render)}
        {...definedProps(props)}
      >
        {typeof children === "function"
          ? (state) =>
              state.items.map((entry, index) =>
                children(unwrapAutocompleteEntry(entry, itemsByKey) as Item, index),
              )
          : children}
      </AutocompleteListPrimitive>
    </ScrollArea>
  );
}

function AutocompleteClear({
  className,
  render,
  ...props
}: UiSdkProps<typeof AutocompleteClearPrimitive>) {
  return (
    <AutocompleteClearPrimitive
      className={cn(
        "-translate-y-1/2 absolute end-0.5 top-1/2 inline-flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-md border border-transparent opacity-80 outline-none transition-[color,background-color,box-shadow,opacity] pointer-coarse:after:absolute pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11 hover:opacity-100 sm:size-7 [&_svg:not([class*='size-'])]:size-4.5 sm:[&_svg:not([class*='size-'])]:size-4 [&_svg]:pointer-events-none [&_svg]:shrink-0",
        className,
      )}
      render={withDataSlot("autocomplete-clear", render, "button")}
      {...definedProps(props)}
    >
      <XIcon />
    </AutocompleteClearPrimitive>
  );
}

function AutocompleteCollection<Item = any>({
  children,
}: {
  children: (item: Item, index: number) => React.ReactNode;
}) {
  const items = React.use(CollectionItemsContext);
  return <>{items.map((item, index) => children(item as Item, index))}</>;
}

function AutocompleteTrigger({
  className,
  children,
  render,
  ...props
}: UiSdkProps<typeof AutocompleteTriggerPrimitive>) {
  return (
    <AutocompleteTriggerPrimitive
      render={withPopupTriggerAttrs("autocomplete-trigger", render)}
      {...definedProps({ ...props, className })}
    >
      {children}
    </AutocompleteTriggerPrimitive>
  );
}

export {
  Autocomplete,
  AutocompleteInput,
  AutocompleteTrigger,
  AutocompletePopup,
  AutocompleteItem,
  AutocompleteGroup,
  AutocompleteGroupLabel,
  AutocompleteEmpty,
  AutocompleteList,
  AutocompleteListHeading,
  AutocompleteListVirtualized,
  AutocompleteClear,
  AutocompleteCollection,
};
