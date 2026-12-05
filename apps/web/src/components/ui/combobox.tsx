import {
  Combobox as ComboboxPrimitive,
  ComboboxClear as ComboboxClearPrimitive,
  ComboboxContent as ComboboxContentPrimitive,
  ComboboxEmpty as ComboboxEmptyPrimitive,
  ComboboxInput as ComboboxInputPrimitive,
  ComboboxItem as ComboboxItemPrimitive,
  ComboboxList as ComboboxListPrimitive,
  ComboboxStatus as ComboboxStatusPrimitive,
  ComboboxTrigger as ComboboxTriggerPrimitive,
  createComboboxController,
  type ComboboxController,
  type ComboboxOpenChangeReason,
  type ComboboxOptions,
  type ComboboxQueryChangeReason,
  type ComboboxValueChangeReason,
  type ListData,
  type ListFilter,
} from "@ui-sdk/react/combobox";
import { ChevronsUpDownIcon, SearchIcon, XIcon } from "lucide-react";
import * as React from "react";

import { Input } from "~/components/ui/input";
import {
  composeRefs,
  defaultPortalContainer,
  definedProps,
  renderElement,
  toUiSdkAnchor,
  withCompatChangeDetails,
  withDataSlot,
  type AllowUndefinedOptional,
  type CompatAnchor,
  type CompatChangeDetails,
  type CompatFinalFocus,
  type UiSdkProps,
} from "~/components/ui/primitive";
import { ScrollArea } from "~/components/ui/scroll-area";
import { cn } from "~/lib/utils";
import { OpenPopupRegistration, PopupActionsProvider } from "./open-popups";

interface ComboboxActions {
  close: () => void;
  unmount: () => void;
}

interface ComboboxHighlightDetails {
  index: number;
  reason: "keyboard" | "pointer" | "none";
  event?: Event | undefined;
}

interface ComboboxContextValue {
  chipsRef: React.RefObject<Element | null> | null;
  standaloneTrigger: HTMLElement | null;
  setStandaloneTrigger: ((el: HTMLElement | null) => void) | null;
  multiple: boolean;
  controller: ComboboxController<unknown, boolean> | null;
  filteredItems: ReadonlyArray<unknown> | undefined;
  itemToLabel: ((item: unknown) => string) | undefined;
  itemToValue: ((item: unknown) => string) | undefined;
  onReselect: ((value: unknown, event: MouseEvent) => void) | undefined;
}

const ComboboxContext = React.createContext<ComboboxContextValue>({
  chipsRef: null,
  standaloneTrigger: null,
  setStandaloneTrigger: null,
  multiple: false,
  controller: null,
  filteredItems: undefined,
  itemToLabel: undefined,
  itemToValue: undefined,
  onReselect: undefined,
});

function highlightReasonFromEvent(event: Event | undefined): "keyboard" | "pointer" | "none" {
  if (!event) return "none";
  if (event.type.startsWith("key")) return "keyboard";
  if (event.type.startsWith("pointer") || event.type.startsWith("mouse")) return "pointer";
  return "none";
}

function unwrapListEntry(entry: unknown): unknown {
  if (entry !== null && typeof entry === "object" && "value" in entry && "label" in entry) {
    return (entry as { value: unknown }).value;
  }
  return entry;
}

function defaultLabelOf(item: unknown): string {
  if (typeof item === "string") return item;
  if (item !== null && typeof item === "object") {
    if ("label" in item && typeof (item as { label: unknown }).label === "string") {
      return (item as { label: string }).label;
    }
    if ("name" in item && typeof (item as { name: unknown }).name === "string") {
      return (item as { name: string }).name;
    }
    if ("value" in item && typeof (item as { value: unknown }).value === "string") {
      return (item as { value: string }).value;
    }
    if ("id" in item && typeof (item as { id: unknown }).id === "string") {
      return (item as { id: string }).id;
    }
  }
  return String(item ?? "");
}

type CompatComboboxFilter<Value> =
  | null
  | false
  | "contains"
  | "startsWith"
  | ((item: Value, query: string, itemToString?: (item: Value) => string) => boolean);

type ComboboxSharedProps<Value, Multiple extends boolean | undefined> = AllowUndefinedOptional<
  Omit<
    ComboboxOptions<Value, false>,
    | "items"
    | "filter"
    | "multiple"
    | "value"
    | "defaultValue"
    | "onOpenChange"
    | "onValueChange"
    | "onQueryChange"
    | "onHighlight"
    | "controller"
  >
> & {
  children?: React.ReactNode;
  inline?: boolean | undefined;
  items?: ReadonlyArray<Value> | undefined;
  filteredItems?: ReadonlyArray<Value> | undefined;
  filter?: CompatComboboxFilter<Value> | undefined;
  itemToStringLabel?: ((item: Value) => string) | undefined;
  itemToStringValue?: ((item: Value) => string) | undefined;
  inputValue?: string | undefined;
  defaultInputValue?: string | undefined;
  onInputValueChange?:
    | ((value: string, details: CompatChangeDetails<ComboboxQueryChangeReason>) => void)
    | undefined;
  onItemHighlighted?:
    | ((value: Value | undefined, details: ComboboxHighlightDetails) => void)
    | undefined;
  virtualized?: boolean | undefined;
  controller?: ComboboxController<Value, Multiple> | undefined;
  actionsRef?: React.RefObject<ComboboxActions | null> | undefined;
  onOpenChange?:
    | ((open: boolean, details: CompatChangeDetails<ComboboxOpenChangeReason>) => void)
    | undefined;
};

type ComboboxValueFor<Value, Multiple extends boolean | undefined> = boolean extends Multiple
  ? Value | Value[] | null
  : Multiple extends true
    ? Value[]
    : Value | null;

type ComboboxProps<
  Value = string,
  Multiple extends boolean | undefined = false,
> = ComboboxSharedProps<Value, Multiple> & {
  multiple?: Multiple | undefined;
  value?: ComboboxValueFor<Value, Multiple> | undefined;
  defaultValue?: ComboboxValueFor<Value, Multiple> | undefined;
  onValueChange?:
    | ((
        value: ComboboxValueFor<Value, Multiple>,
        details: CompatChangeDetails<ComboboxValueChangeReason>,
      ) => void)
    | undefined;
};

function Combobox<Value = string, Multiple extends boolean | undefined = false>({
  inline = false,
  items,
  filteredItems,
  filter: filterProp,
  itemToStringLabel,
  itemToStringValue,
  itemToLabel,
  itemToValue,
  inputValue,
  defaultInputValue,
  query,
  defaultQuery,
  onInputValueChange,
  onItemHighlighted,
  virtualized: _virtualized,
  controller: controllerProp,
  actionsRef,
  onOpenChange,
  onValueChange,
  ...props
}: ComboboxProps<Value, Multiple>) {
  const chipsRef = React.useRef<Element | null>(null);
  const [standaloneTrigger, setStandaloneTrigger] = React.useState<HTMLElement | null>(null);
  const [ownController] = React.useState(() => createComboboxController<Value, Multiple>());
  const controller = controllerProp ?? ownController;
  const popupActionsRef = React.useRef<ComboboxActions | null>(null);
  React.useImperativeHandle(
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
  React.useImperativeHandle(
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

  const labelFn = itemToLabel ?? itemToStringLabel;
  const valueFn = itemToValue ?? itemToStringValue;
  const sourceItems = filteredItems ?? items;
  const dataItems: ListData<Value> | undefined =
    !inline && sourceItems
      ? sourceItems.map((item) => ({
          value: item,
          label: labelFn ? labelFn(item) : defaultLabelOf(item),
        }))
      : undefined;

  const resolvedFilter: ListFilter<Value> | undefined =
    filteredItems !== undefined
      ? false
      : filterProp === null || filterProp === false
        ? false
        : typeof filterProp === "function"
          ? (entry, q) => filterProp(entry.value, q, labelFn)
          : filterProp;

  const contextValue: ComboboxContextValue = {
    chipsRef,
    standaloneTrigger,
    setStandaloneTrigger,
    multiple: !!props.multiple,
    controller: controller as unknown as ComboboxController<unknown, boolean>,
    filteredItems,
    itemToLabel: labelFn as ((item: unknown) => string) | undefined,
    itemToValue: valueFn as ((item: unknown) => string) | undefined,
    onReselect:
      !props.multiple && onValueChange
        ? (nextValue, event) => {
            onValueChange(
              nextValue as ComboboxValueFor<Value, Multiple>,
              withCompatChangeDetails({
                reason: "item-press",
                event,
                source: "mouse",
                canceled: false,
                cancel: () => {},
              }),
            );
          }
        : undefined,
  };

  const primitiveProps = definedProps({
    ...props,
    controller,
    defaultQuery:
      defaultQuery ?? defaultInputValue ?? (inline || filteredItems !== undefined ? "" : undefined),
    filter: resolvedFilter,
    itemToLabel: labelFn,
    itemToValue: valueFn,
    items: dataItems,
    query: query ?? inputValue,
  });

  return (
    <ComboboxContext value={contextValue}>
      <PopupActionsProvider value={popupActionsRef}>
        <ComboboxPrimitive<Value, Multiple>
          {...(primitiveProps as unknown as React.ComponentProps<
            typeof ComboboxPrimitive<Value, Multiple>
          >)}
          {...(onOpenChange
            ? {
                onOpenChange: (open, details) => {
                  onOpenChange(open, withCompatChangeDetails(details));
                },
              }
            : {})}
          {...(onValueChange
            ? {
                onValueChange: (
                  nextValue: unknown,
                  details: Parameters<
                    NonNullable<ComboboxOptions<Value, false>["onValueChange"]>
                  >[1],
                ) => {
                  onValueChange(
                    nextValue as ComboboxValueFor<Value, Multiple>,
                    withCompatChangeDetails(details),
                  );
                },
              }
            : {})}
          {...(onInputValueChange
            ? {
                onQueryChange: (nextQuery, details) => {
                  onInputValueChange(nextQuery, withCompatChangeDetails(details));
                },
              }
            : {})}
          {...(onItemHighlighted
            ? {
                onHighlight: (highlighted, details) => {
                  onItemHighlighted(highlighted === null ? undefined : highlighted, {
                    index: details.index,
                    reason: highlightReasonFromEvent(details.event),
                    event: details.event,
                  });
                },
              }
            : {})}
        />
      </PopupActionsProvider>
    </ComboboxContext>
  );
}

type ComboboxInputProps = Omit<
  UiSdkProps<typeof ComboboxInputPrimitive>,
  "size" | "render" | "value" | "defaultValue"
> & {
  showTrigger?: boolean | undefined;
  showClear?: boolean | undefined;
  startAddon?: React.ReactNode;
  size?: "sm" | "default" | "lg" | number | undefined;
  unstyled?: boolean | undefined;
  value?: string | undefined;
  defaultValue?: string | undefined;
  ref?: React.Ref<HTMLInputElement> | undefined;
};

function ComboboxInput({
  className,
  showTrigger = true,
  showClear = false,
  startAddon,
  size,
  unstyled = false,
  value,
  defaultValue: _defaultValue,
  ...props
}: ComboboxInputProps) {
  const { controller } = React.use(ComboboxContext);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps @ui-sdk/core combobox query in sync when callers control value directly on ComboboxInput
  React.useEffect(() => {
    if (value !== undefined && controller && controller.getQuery() !== value) {
      controller.setQuery(value);
    }
  }, [controller, value]);

  const sizeValue = (size ?? "default") as "sm" | "default" | "lg" | number;
  const primitiveProps = definedProps(props);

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
      <ComboboxInputPrimitive
        className={cn(
          startAddon &&
            "data-[size=sm]:*:data-[slot=combobox-input]:ps-[calc(--spacing(7.5)-1px)] *:data-[slot=combobox-input]:ps-[calc(--spacing(8.5)-1px)] sm:data-[size=sm]:*:data-[slot=combobox-input]:ps-[calc(--spacing(7)-1px)] sm:*:data-[slot=combobox-input]:ps-[calc(--spacing(8)-1px)]",
          sizeValue === "sm"
            ? "has-[+[data-slot=combobox-trigger],+[data-slot=combobox-clear]]:*:data-[slot=combobox-input]:pe-6.5"
            : "has-[+[data-slot=combobox-trigger],+[data-slot=combobox-clear]]:*:data-[slot=combobox-input]:pe-7",
          className,
        )}
        render={
          <Input
            className={cn(
              "has-disabled:opacity-100",
              unstyled && "rounded-none bg-transparent text-sm",
            )}
            nativeInput
            size={sizeValue}
            unstyled={unstyled}
          />
        }
        {...primitiveProps}
      />
      {showTrigger && (
        <ComboboxTrigger
          role="button"
          className={cn(
            "-translate-y-1/2 absolute top-1/2 inline-flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-md border border-transparent opacity-80 outline-none transition-opacity pointer-coarse:after:absolute pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11 hover:opacity-100 has-[+[data-slot=combobox-clear]]:hidden sm:size-7 [&_svg:not([class*='size-'])]:size-4.5 sm:[&_svg:not([class*='size-'])]:size-4 [&_svg]:pointer-events-none [&_svg]:shrink-0",
            sizeValue === "sm" ? "end-0" : "end-0.5",
          )}
        >
          <span aria-hidden data-slot="combobox-icon">
            <ChevronsUpDownIcon />
          </span>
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

function ComboboxSearchInput({ ref, ...props }: React.ComponentProps<typeof ComboboxInput>) {
  return (
    <label className="block min-w-0 shrink-0 cursor-text px-3 pt-2.5">
      <div className="relative -translate-y-px border-b border-border/70 pb-1.5 transition-colors focus-within:border-ring">
        <SearchIcon
          aria-hidden="true"
          className="pointer-events-none absolute top-1.5 left-0 size-4 shrink-0 text-muted-foreground/55"
        />
        <ComboboxInput
          {...props}
          ref={composeRefs(ref, (node) => {
            if (!node?.closest('[data-slot="combobox-content"]')) return;
            let cancelled = false;
            const focusInput = () => {
              if (cancelled || !node.isConnected) return;
              const active = document.activeElement;
              const popup = node.closest('[data-slot="combobox-content"]');
              if (
                active instanceof HTMLElement &&
                active !== node &&
                active !== document.body &&
                popup &&
                !popup.contains(active) &&
                active.getAttribute("data-slot") !== "combobox-trigger"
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
          className="flex w-full [&_input]:h-6.5 [&_input]:ps-5 [&_input]:font-sans [&_input]:leading-6.5"
          showTrigger={false}
          size="sm"
          unstyled
        />
      </div>
    </label>
  );
}

function ComboboxTrigger({
  className,
  children,
  role,
  ref,
  render,
  ...props
}: UiSdkProps<typeof ComboboxTriggerPrimitive>) {
  const { setStandaloneTrigger } = React.use(ComboboxContext);
  const isInternalInputTrigger = role === "button";
  return (
    <ComboboxTriggerPrimitive
      ref={composeRefs(ref, (node) => {
        if (!isInternalInputTrigger && setStandaloneTrigger) {
          setStandaloneTrigger(node);
        }
      })}
      render={(triggerProps, state) =>
        renderElement(
          "button",
          {
            ...triggerProps,
            role: role ?? (triggerProps.tabIndex === -1 ? undefined : "combobox"),
            "data-slot": "combobox-trigger",
            "data-popup-open": state.open ? "" : undefined,
          },
          render,
          state,
        )
      }
      {...definedProps({ ...props, className })}
    >
      {children}
    </ComboboxTriggerPrimitive>
  );
}

type ComboboxPopupProps = Omit<UiSdkProps<typeof ComboboxContentPrimitive>, "anchor"> & {
  anchor?: CompatAnchor;
  finalFocus?: CompatFinalFocus;
  collisionAvoidance?: unknown;
};

function ComboboxPopup({
  className,
  children,
  side = "bottom",
  sideOffset = 4,
  alignOffset,
  align = "start",
  collisionAvoidance: _collisionAvoidance,
  finalFocus: _finalFocus,
  anchor: anchorProp,
  render,
  ...props
}: ComboboxPopupProps) {
  const { chipsRef, standaloneTrigger, multiple } = React.use(ComboboxContext);
  const anchor = anchorProp ?? (multiple ? chipsRef : (standaloneTrigger ?? undefined));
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
    <ComboboxContentPrimitive
      className={cn(
        "z-[130] dropdown-glass fixed flex max-h-[min(var(--available-height),23rem)] min-w-(--anchor-width) max-w-(--available-width) origin-(--transform-origin) select-none rounded-lg shadow-[0_16px_40px_-18px_rgb(0_0_0/55%)] transition-[scale,opacity] data-anchor-hidden:pointer-events-none data-anchor-hidden:opacity-0 dark:shadow-[0_18px_44px_-18px_rgb(0_0_0/80%)]",
        className,
      )}
      render={(contentProps, state) => {
        const hasDialogLabel =
          props["aria-label"] !== undefined || props["aria-labelledby"] !== undefined;
        return renderElement(
          "div",
          {
            ...contentProps,
            ...(hasDialogLabel
              ? {
                  role: "dialog",
                  ...(props["aria-label"] !== undefined
                    ? { "aria-label": props["aria-label"] }
                    : {}),
                  ...(props["aria-labelledby"] !== undefined
                    ? { "aria-labelledby": props["aria-labelledby"] }
                    : {}),
                }
              : { role: "presentation" }),
          },
          render,
          state,
        );
      }}
      {...primitiveProps}
    >
      <OpenPopupRegistration />
      <div className="contents" data-slot="combobox-positioner">
        <div
          // Electron drag hit-testing ignores z-index; items over a drag region would swallow clicks.
          className="flex min-h-0 min-w-0 max-h-[min(var(--available-height),23rem)] flex-1 flex-col overflow-hidden text-foreground [-webkit-app-region:no-drag]"
          data-open=""
          data-slot="combobox-popup"
        >
          {children}
        </div>
      </div>
    </ComboboxContentPrimitive>
  );
}

function ComboboxItem<T = string>({
  className,
  children,
  hideIndicator: _hideIndicator = false,
  selectedFill = true,
  label,
  value,
  onClick,
  render,
  ...props
}: Omit<UiSdkProps<typeof ComboboxItemPrimitive<T>>, "value"> & {
  value: T;
  hideIndicator?: boolean | undefined;
  /** Off for rows that mark selection themselves, so a fill only means hover or highlight. */
  selectedFill?: boolean | undefined;
}) {
  const { itemToLabel, itemToValue, controller, multiple, onReselect } = React.use(ComboboxContext);
  const resolvedLabel = label ?? (itemToLabel ? itemToLabel(value) : undefined);
  const primitiveProps = definedProps({
    ...props,
    label: resolvedLabel,
    value,
  });

  return (
    <ComboboxItemPrimitive<T>
      className={cn(
        "flex min-h-8 in-data-[side=none]:min-w-[calc(var(--anchor-width)+1.25rem)] cursor-pointer items-center rounded-sm px-2 py-1 text-base outline-none not-data-disabled:hover:bg-foreground/[0.09] data-disabled:pointer-events-none data-disabled:cursor-not-allowed data-selected:text-foreground data-highlighted:bg-foreground/[0.09] data-highlighted:text-accent-foreground [&[data-highlighted][data-selected]]:bg-foreground/[0.09] [&[data-highlighted][data-selected]]:text-accent-foreground data-disabled:opacity-64 sm:min-h-7 sm:text-sm [&_svg:not([class*='size-'])]:size-4.5 sm:[&_svg:not([class*='size-'])]:size-4 [&_svg]:pointer-events-none [&_svg]:shrink-0",
        selectedFill && "data-selected:bg-foreground/[0.06]",
        className,
      )}
      onClick={(event) => {
        onClick?.(event);
        if (event.defaultPrevented || props.disabled || multiple || !onReselect || !controller) {
          return;
        }
        const current = controller.getValue();
        const same =
          Object.is(current, value) ||
          (current != null &&
            itemToValue !== undefined &&
            itemToValue(current) === itemToValue(value));
        if (same) {
          onReselect(value, event.nativeEvent);
        }
      }}
      render={withDataSlot("combobox-item", render)}
      {...(primitiveProps as unknown as React.ComponentProps<typeof ComboboxItemPrimitive<T>>)}
    >
      <div
        className="flex min-w-0 flex-1 items-center gap-2 [&_svg:not([class*='text-'])]:text-muted-foreground"
        data-slot="combobox-item-content"
      >
        {children}
      </div>
    </ComboboxItemPrimitive>
  );
}

function ComboboxEmpty({ className, render, ...props }: UiSdkProps<typeof ComboboxEmptyPrimitive>) {
  return (
    <ComboboxEmptyPrimitive
      className={cn(
        "not-empty:p-2 text-center text-base text-muted-foreground sm:text-sm",
        className,
      )}
      render={withDataSlot("combobox-empty", render)}
      {...definedProps(props)}
    />
  );
}

type ComboboxListChildren<Item = any> =
  | React.ReactNode
  | ((item: Item, index: number) => React.ReactNode);

function ComboboxList<Item = any>({
  className,
  scrollAreaClassName,
  children,
  render,
  ...props
}: Omit<UiSdkProps<typeof ComboboxListPrimitive>, "children"> & {
  children?: ComboboxListChildren<Item>;
  /** Put height caps here, not on `className`: a capped list never resizes, so the scrollbar goes stale. */
  scrollAreaClassName?: string | undefined;
}) {
  const { filteredItems } = React.use(ComboboxContext);
  return (
    <ScrollArea
      className={cn("flex min-h-0 flex-1 flex-col", scrollAreaClassName)}
      observeContent
      scrollbarGutter
      scrollFade
    >
      <ComboboxListPrimitive
        className={cn("not-empty:scroll-py-1 not-empty:px-1 not-empty:py-1", className)}
        render={withDataSlot("combobox-list", render)}
        {...definedProps(props)}
      >
        {typeof children === "function"
          ? filteredItems !== undefined
            ? filteredItems.map((item, index) => children(item as Item, index))
            : (state) =>
                state.items.map((entry, index) => children(unwrapListEntry(entry) as Item, index))
          : children}
      </ComboboxListPrimitive>
    </ScrollArea>
  );
}

/** Omits ScrollArea when an external virtualizer owns scrolling. */
function ComboboxListVirtualized({
  className,
  render,
  ...props
}: UiSdkProps<typeof ComboboxListPrimitive>) {
  return (
    <ComboboxListPrimitive
      className={cn("size-full min-w-0 not-empty:px-1 not-empty:py-1", className)}
      render={withDataSlot("combobox-list", render)}
      {...definedProps(props)}
    />
  );
}

function ComboboxClear({ className, render, ...props }: UiSdkProps<typeof ComboboxClearPrimitive>) {
  return (
    <ComboboxClearPrimitive
      render={withDataSlot("combobox-clear", render, "button")}
      {...definedProps({ ...props, className })}
    />
  );
}

function ComboboxStatus({
  className,
  render,
  ...props
}: UiSdkProps<typeof ComboboxStatusPrimitive>) {
  return (
    <ComboboxStatusPrimitive
      className={cn(
        "px-3 py-2 font-medium text-muted-foreground text-xs empty:m-0 empty:p-0",
        className,
      )}
      render={withDataSlot("combobox-status", render)}
      {...definedProps(props)}
    />
  );
}

function createComboboxFilter(options?: Intl.CollatorOptions) {
  const collator = new Intl.Collator(undefined, {
    usage: "search",
    sensitivity: "base",
    ...options,
  });

  const toText = <T,>(item: T, itemToString?: (item: T) => string): string =>
    itemToString ? itemToString(item) : String(item ?? "");

  return {
    contains<T>(item: T, query: string, itemToString?: (item: T) => string): boolean {
      const normalizedQuery = query.normalize("NFC");
      if (normalizedQuery.length === 0) return true;
      const text = toText(item, itemToString).normalize("NFC");
      const length = normalizedQuery.length;
      if (text.length < length) return false;
      for (let index = 0; index <= text.length - length; index++) {
        if (collator.compare(text.slice(index, index + length), normalizedQuery) === 0) {
          return true;
        }
      }
      return false;
    },
    startsWith<T>(item: T, query: string, itemToString?: (item: T) => string): boolean {
      const normalizedQuery = query.normalize("NFC");
      if (normalizedQuery.length === 0) return true;
      const text = toText(item, itemToString).normalize("NFC");
      if (text.length < normalizedQuery.length) return false;
      return collator.compare(text.slice(0, normalizedQuery.length), normalizedQuery) === 0;
    },
    endsWith<T>(item: T, query: string, itemToString?: (item: T) => string): boolean {
      const normalizedQuery = query.normalize("NFC");
      if (normalizedQuery.length === 0) return true;
      const text = toText(item, itemToString).normalize("NFC");
      if (text.length < normalizedQuery.length) return false;
      return (
        collator.compare(text.slice(text.length - normalizedQuery.length), normalizedQuery) === 0
      );
    },
  };
}

function useComboboxFilter(options?: Intl.CollatorOptions) {
  const [filter] = React.useState(() => createComboboxFilter(options));
  return filter;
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
