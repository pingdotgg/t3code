import {
  createSelectController,
  Select as SelectPrimitive,
  SelectContent as SelectContentPrimitive,
  SelectGroup as SelectGroupPrimitive,
  SelectGroupLabel as SelectGroupLabelPrimitive,
  SelectItem as SelectItemPrimitive,
  SelectList as SelectListPrimitive,
  SelectTrigger as SelectTriggerPrimitive,
  SelectValue as SelectValuePrimitive,
  type ListData,
  type SelectController,
  type SelectOpenChangeReason,
  type SelectOptions,
  type SelectValueChangeReason,
} from "@ui-sdk/react/select";
import { cva, type VariantProps } from "class-variance-authority";
import { ChevronDownIcon } from "lucide-react";
import { use, useImperativeHandle, useRef, useState } from "react";
import type * as React from "react";

import {
  CaptureActiveBeforeOpen,
  composeRefs,
  createFinalFocusTracker,
  defaultPortalContainer,
  definedProps,
  FinalFocusTrackerContext,
  mergeProps,
  renderElement,
  toUiSdkAnchor,
  useCompatFinalFocus,
  withCompatChangeDetails,
  withDataSlot,
  withPopupTriggerAttrs,
  type AllowUndefinedOptional,
  type CompatAnchor,
  type CompatChangeDetails,
  type CompatFinalFocus,
  type PartProps,
  type UiSdkProps,
} from "~/components/ui/primitive";
import { cn } from "~/lib/utils";
import { OpenPopupRegistration, PopupActionsProvider } from "./open-popups";

interface SelectActions {
  close: () => void;
  unmount: () => void;
}

type CompatSelectItems<Value> =
  | ListData<Value>
  | ReadonlyArray<{ readonly value: Value; readonly label: React.ReactNode }>
  | Record<string, React.ReactNode>;

function normalizeSelectItems<Value>(
  items: CompatSelectItems<Value> | undefined,
): ListData<Value> | undefined {
  if (items === undefined) return undefined;
  if (Array.isArray(items)) {
    return items.map((entry) => {
      if (entry !== null && typeof entry === "object" && "value" in entry && "label" in entry) {
        return {
          ...entry,
          label: typeof entry.label === "string" ? entry.label : String(entry.label ?? entry.value),
        };
      }
      return entry;
    }) as ListData<Value>;
  }
  return Object.entries(items).map(([value, label]) => ({
    value: value as Value,
    label: typeof label === "string" ? label : String(label ?? value),
  }));
}

type SelectSharedProps<Value, Multiple extends boolean | undefined> = AllowUndefinedOptional<
  Omit<
    SelectOptions<Value, false>,
    | "items"
    | "multiple"
    | "value"
    | "defaultValue"
    | "onOpenChange"
    | "onValueChange"
    | "controller"
  >
> & {
  children?: React.ReactNode;
  items?: CompatSelectItems<Value> | undefined;
  controller?: SelectController<Value, Multiple> | undefined;
  actionsRef?: React.RefObject<SelectActions | null> | undefined;
  onOpenChange?:
    | ((open: boolean, details: CompatChangeDetails<SelectOpenChangeReason>) => void)
    | undefined;
};

type SelectValueFor<Value, Multiple extends boolean | undefined> = boolean extends Multiple
  ? Value | Value[] | null
  : Multiple extends true
    ? Value[]
    : Value | null;

type SelectProps<Value = string, Multiple extends boolean | undefined = false> = SelectSharedProps<
  Value,
  Multiple
> & {
  multiple?: Multiple | undefined;
  value?: SelectValueFor<Value, Multiple> | undefined;
  defaultValue?: SelectValueFor<Value, Multiple> | undefined;
  onValueChange?:
    | ((
        value: SelectValueFor<Value, Multiple>,
        details: CompatChangeDetails<SelectValueChangeReason>,
      ) => void)
    | undefined;
};

function Select<Value = string, Multiple extends boolean | undefined = false>({
  items,
  controller: controllerProp,
  actionsRef,
  onOpenChange,
  onValueChange,
  ...props
}: SelectProps<Value, Multiple>) {
  const [ownController] = useState(() => createSelectController<Value, Multiple>());
  const controller = controllerProp ?? ownController;
  const [finalFocusTracker] = useState(createFinalFocusTracker);
  const popupActionsRef = useRef<SelectActions | null>(null);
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
    controller,
    items: normalizeSelectItems(items),
  });

  return (
    <PopupActionsProvider value={popupActionsRef}>
      <FinalFocusTrackerContext value={finalFocusTracker}>
        <CaptureActiveBeforeOpen
          open={props.open ?? props.defaultOpen}
          tracker={finalFocusTracker}
        />
        <SelectPrimitive<Value, Multiple>
          {...(primitiveProps as unknown as React.ComponentProps<
            typeof SelectPrimitive<Value, Multiple>
          >)}
          onOpenChange={(open, details) => {
            if (open) {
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
          {...(onValueChange
            ? {
                onValueChange: (
                  nextValue: unknown,
                  details: Parameters<NonNullable<SelectOptions<Value, false>["onValueChange"]>>[1],
                ) => {
                  (
                    onValueChange as (
                      value: unknown,
                      details: CompatChangeDetails<SelectValueChangeReason>,
                    ) => void
                  )(nextValue, withCompatChangeDetails(details));
                },
              }
            : {})}
        />
      </FinalFocusTrackerContext>
    </PopupActionsProvider>
  );
}

const selectTriggerVariants = cva(
  "relative inline-flex cursor-pointer select-none items-center justify-between gap-2 border rounded-lg text-left text-base outline-none transition-[color,box-shadow,background-color] data-disabled:pointer-events-none data-disabled:opacity-64 sm:text-sm [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4.5 sm:[&_svg:not([class*='size-'])]:size-4",
  {
    defaultVariants: {
      size: "default",
      variant: "default",
    },
    variants: {
      variant: {
        default:
          "w-full min-w-36 border-input bg-background not-dark:bg-clip-padding text-foreground shadow-xs/5 ring-ring/24 before:pointer-events-none before:absolute before:inset-0 before:rounded-[calc(var(--radius-lg)-1px)] not-data-disabled:not-focus-visible:not-aria-invalid:not-data-pressed:before:shadow-[0_1px_--theme(--color-black/4%)] pointer-coarse:after:absolute pointer-coarse:after:size-full pointer-coarse:after:min-h-11 focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-inset aria-invalid:border-destructive/36 focus-visible:aria-invalid:border-destructive/64 focus-visible:aria-invalid:ring-destructive/16 dark:bg-input/32 dark:aria-invalid:ring-destructive/24 dark:not-data-disabled:not-focus-visible:not-aria-invalid:not-data-pressed:before:shadow-[0_-1px_--theme(--color-white/6%)] [&_svg:not([class*='opacity-'])]:opacity-80 [&_svg:not([class*='text-'])]:text-icon-muted [[data-disabled],:focus-visible,[aria-invalid=true],[data-pressed]]:shadow-none",
        ghost:
          "border-transparent text-secondary-label focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-pressed:bg-accent [:hover,[data-pressed]]:bg-accent [:hover,[data-pressed]]:text-foreground",
      },
      size: {
        compact:
          "h-7 gap-1 rounded-md px-[calc(--spacing(2)-1px)] text-xs before:rounded-[calc(var(--radius-md)-1px)] [&_svg:not([class*='size-'])]:size-3.5",
        default: "min-h-9 px-[calc(--spacing(3)-1px)] sm:min-h-8",
        lg: "min-h-10 px-[calc(--spacing(3)-1px)] sm:min-h-9",
        sm: "min-h-8 gap-1.5 px-[calc(--spacing(2.5)-1px)] sm:min-h-7",
        xs: "h-7 gap-1 rounded-md px-[calc(--spacing(2)-1px)] text-sm before:rounded-[calc(var(--radius-md)-1px)] sm:h-6 sm:text-xs [&_svg:not([class*='size-'])]:size-4 sm:[&_svg:not([class*='size-'])]:size-3.5",
      },
    },
  },
);

function SelectTrigger({
  className,
  size = "default",
  variant = "default",
  children,
  icon,
  render,
  ...props
}: UiSdkProps<typeof SelectTriggerPrimitive> &
  VariantProps<typeof selectTriggerVariants> & { icon?: React.ReactNode }) {
  return (
    <SelectTriggerPrimitive
      className={cn(selectTriggerVariants({ size, variant }), className)}
      render={withPopupTriggerAttrs("select-trigger", render)}
      {...definedProps(props)}
    >
      {children}
      <span aria-hidden data-slot="select-icon">
        {icon ?? <ChevronDownIcon className="-me-1 size-3.5 opacity-70" />}
      </span>
    </SelectTriggerPrimitive>
  );
}

function SelectButton({
  className,
  size = "default",
  children,
  render,
  ...props
}: PartProps<"button"> & Pick<VariantProps<typeof selectTriggerVariants>, "size">) {
  const defaultProps = {
    className: cn(selectTriggerVariants({ size }), className),
    "data-slot": "select-trigger",
    ...(render ? {} : { type: "button" as const }),
  };
  return renderElement(
    "button",
    {
      ...mergeProps(defaultProps, props),
      children: (
        <>
          <span className="min-w-0 flex-1 truncate text-left">{children}</span>
          <ChevronDownIcon aria-hidden className="-me-1 size-3.5 shrink-0 opacity-70" />
        </>
      ),
    },
    render,
    {},
  );
}

type SelectValueProps<Value = any> = Omit<UiSdkProps<typeof SelectValuePrimitive>, "children"> & {
  children?: React.ReactNode | ((value: Value) => React.ReactNode);
};

function SelectValue<Value = any>({
  className,
  children,
  render,
  ...props
}: SelectValueProps<Value>) {
  return (
    <SelectValuePrimitive
      className={cn("flex-1 truncate data-placeholder:text-placeholder", className)}
      render={withDataSlot("select-value", render, "span")}
      {...definedProps(props)}
    >
      {typeof children === "function" ? (state) => children(state.value as Value) : children}
    </SelectValuePrimitive>
  );
}

type SelectPopupProps = Omit<UiSdkProps<typeof SelectContentPrimitive>, "anchor"> & {
  matchTriggerWidth?: boolean | undefined;
  anchor?: CompatAnchor;
  finalFocus?: CompatFinalFocus;
};

function toSelectFinalFocusCallback(
  focus: CompatFinalFocus,
): ((closeType: string) => HTMLElement | boolean | null | undefined) | undefined {
  if (focus === undefined) return undefined;
  if (typeof focus === "function") return focus;
  if (focus === false || focus === "none" || focus === null) return () => false;
  if (focus === true || focus === "trigger") return () => true;
  if (typeof focus === "string") {
    return () =>
      typeof document !== "undefined" ? document.querySelector<HTMLElement>(focus) : null;
  }
  if ("current" in focus) return () => focus.current ?? false;
  return () => focus;
}

function SelectPopup({
  className,
  children,
  side = "bottom",
  sideOffset = 4,
  align = "start",
  alignOffset = 0,
  alignItemWithTrigger = true,
  matchTriggerWidth = true,
  anchor,
  finalFocus,
  ref,
  render,
  ...props
}: SelectPopupProps) {
  const finalFocusTracker = use(FinalFocusTrackerContext);
  useCompatFinalFocus(toSelectFinalFocusCallback(finalFocus), finalFocusTracker);
  const primitiveProps = definedProps({
    ...props,
    align,
    alignItemWithTrigger,
    alignOffset,
    anchor: toUiSdkAnchor(anchor),
    container: props.container ?? defaultPortalContainer(),
    side,
    sideOffset,
  });

  return (
    <SelectContentPrimitive
      ref={composeRefs((node) => {
        finalFocusTracker?.setPopup(node);
      }, ref)}
      // Electron drag hit-testing ignores z-index; items over a drag region would swallow clicks.
      className="z-[130] select-none origin-(--transform-origin) rounded-lg text-foreground outline-none [-webkit-app-region:no-drag]"
      render={withDataSlot("select-popup", render)}
      {...primitiveProps}
    >
      <OpenPopupRegistration />
      <div
        className={cn(
          "dropdown-glass relative h-full rounded-lg shadow-[0_16px_40px_-18px_rgb(0_0_0/55%)] dark:shadow-[0_18px_44px_-18px_rgb(0_0_0/80%)]",
          matchTriggerWidth && "min-w-(--anchor-width)",
        )}
      >
        <SelectListPrimitive
          className={cn("max-h-(--available-height) overflow-y-auto p-1", className)}
          render={withDataSlot("select-list")}
        >
          {children}
        </SelectListPrimitive>
      </div>
    </SelectContentPrimitive>
  );
}

function SelectItem<T = string>({
  className,
  children,
  hideIndicator: _hideIndicator = false,
  render,
  ...props
}: Omit<UiSdkProps<typeof SelectItemPrimitive<T>>, "value"> & {
  value: T;
  hideIndicator?: boolean | undefined;
}) {
  return (
    <SelectItemPrimitive<T>
      className={cn(
        "flex min-h-8 in-data-[side=none]:min-w-[calc(var(--anchor-width)+1.25rem)] cursor-pointer items-center rounded-sm px-2 py-1 text-base outline-none data-selected:bg-foreground/[0.08] data-disabled:pointer-events-none data-disabled:cursor-not-allowed data-highlighted:bg-accent data-highlighted:text-accent-foreground data-disabled:opacity-64 sm:min-h-7 sm:text-sm [&_svg:not([class*='size-'])]:size-4.5 sm:[&_svg:not([class*='size-'])]:size-4 [&_svg]:pointer-events-none [&_svg]:shrink-0",
        className,
      )}
      render={withDataSlot("select-item", render)}
      {...(definedProps(props) as unknown as React.ComponentProps<typeof SelectItemPrimitive<T>>)}
    >
      <span
        className="min-w-0 flex-1 [&_svg:not([class*='text-'])]:text-muted-foreground"
        data-slot="select-item-text"
      >
        {children}
      </span>
    </SelectItemPrimitive>
  );
}

function SelectGroup({ render, ...props }: UiSdkProps<typeof SelectGroupPrimitive>) {
  return (
    <SelectGroupPrimitive render={withDataSlot("select-group", render)} {...definedProps(props)} />
  );
}

function SelectGroupLabel({
  className,
  render,
  ...props
}: UiSdkProps<typeof SelectGroupLabelPrimitive>) {
  return (
    <SelectGroupLabelPrimitive
      className={cn("px-2 py-1.5 font-medium text-muted-foreground text-xs", className)}
      render={withDataSlot("select-group-label", render)}
      {...definedProps(props)}
    />
  );
}

export {
  Select,
  SelectTrigger,
  SelectButton,
  SelectValue,
  SelectPopup,
  SelectPopup as SelectContent,
  SelectItem,
  SelectGroup,
  SelectGroupLabel,
};
