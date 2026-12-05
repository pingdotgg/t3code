import {
  NumberInput as NumberInputPrimitive,
  NumberInputControl as NumberInputControlPrimitive,
  NumberInputDecrement as NumberInputDecrementPrimitive,
  NumberInputGroup as NumberInputGroupPrimitive,
  NumberInputIncrement as NumberInputIncrementPrimitive,
  type NumberInputValueChangeReason,
} from "@ui-sdk/react/number-input";
import { MinusIcon, PlusIcon } from "lucide-react";
import * as React from "react";

import { composeRefs, definedProps, type UiSdkProps } from "~/components/ui/primitive";
import { cn } from "~/lib/utils";

type NumberFieldChangeDetails = Omit<
  Parameters<NonNullable<UiSdkProps<typeof NumberInputPrimitive>["onValueChange"]>>[1],
  "reason"
> & {
  reason: NumberInputValueChangeReason | "input-paste";
};

type NumberFieldCommitDetails = {
  reason: NumberInputValueChangeReason | "input-blur";
  event?: Event | undefined;
};

type NumberFieldProps = Omit<UiSdkProps<typeof NumberInputPrimitive>, "step" | "onValueChange"> & {
  size?: "sm" | "default" | "lg" | undefined;
  step?: number | "any" | undefined;
  onValueChange?: ((value: number | null, details: NumberFieldChangeDetails) => void) | undefined;
  onValueCommitted?:
    | ((value: number | null, details: NumberFieldCommitDetails) => void)
    | undefined;
};

const NumberFieldIdContext = React.createContext<string | undefined>(undefined);

export function NumberField({
  id,
  className,
  size = "default",
  step,
  format,
  onValueChange,
  onValueCommit,
  onValueCommitted,
  ref,
  ...props
}: NumberFieldProps): React.ReactElement {
  const isAnyStep = step === "any";
  const resolvedStep = isAnyStep ? undefined : step;
  const resolvedFormat = isAnyStep ? { maximumFractionDigits: 10, ...format } : format;
  const rootRef = React.useRef<HTMLDivElement | null>(null);
  const pendingBlurEventRef = React.useRef<FocusEvent | undefined>(undefined);
  const pendingPasteRef = React.useRef(false);
  const lastTypedInBoundsValueRef = React.useRef<number | null>(null);
  const primitiveProps = definedProps({
    ...props,
    format: resolvedFormat,
    step: resolvedStep,
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- captures focusout/paste before @ui-sdk/core commits so onValueChange/onValueCommitted receive input-paste and FocusEvent with relatedTarget
  React.useEffect(() => {
    const node = rootRef.current;
    if (!node) return;
    const handleFocusOut = (event: FocusEvent) => {
      pendingBlurEventRef.current = event;
      setTimeout(() => {
        if (pendingBlurEventRef.current === event) {
          pendingBlurEventRef.current = undefined;
        }
      }, 0);
    };
    const handlePaste = () => {
      pendingPasteRef.current = true;
      setTimeout(() => {
        pendingPasteRef.current = false;
      }, 0);
    };
    node.addEventListener("focusout", handleFocusOut, { capture: true });
    node.addEventListener("paste", handlePaste, { capture: true });
    return () => {
      node.removeEventListener("focusout", handleFocusOut, { capture: true });
      node.removeEventListener("paste", handlePaste, { capture: true });
    };
  }, []);

  return (
    <NumberFieldIdContext value={id}>
      <NumberInputPrimitive
        ref={composeRefs(rootRef, ref)}
        className={cn("flex w-full flex-col items-start gap-2", className)}
        data-size={size}
        data-slot="number-field"
        onValueChange={(value, details) => {
          const isPaste = details.reason === "input-change" && pendingPasteRef.current;
          if (isPaste) pendingPasteRef.current = false;
          if (isAnyStep) {
            if (details.reason === "input-change") {
              lastTypedInBoundsValueRef.current = value;
            } else if (details.reason === "input-commit") {
              const typedValue = lastTypedInBoundsValueRef.current;
              lastTypedInBoundsValueRef.current = null;
              const rawText = rootRef.current?.querySelector("input")?.value.trim() ?? "";
              const parsed = rawText === "" ? null : Number(rawText);
              if (
                typedValue !== null &&
                parsed !== null &&
                Number.isFinite(parsed) &&
                Object.is(parsed, typedValue)
              ) {
                details.cancel();
                return;
              }
            } else {
              lastTypedInBoundsValueRef.current = null;
            }
          }
          onValueChange?.(value, isPaste ? { ...details, reason: "input-paste" } : details);
        }}
        onValueCommit={(value, details) => {
          lastTypedInBoundsValueRef.current = null;
          onValueCommit?.(value, details);
          if (onValueCommitted) {
            const blurEvent = pendingBlurEventRef.current;
            const isInputCommit =
              details.reason === "input-commit" || details.reason === "input-change";
            const reason = isInputCommit ? "input-blur" : details.reason;
            const event = isInputCommit ? (blurEvent ?? details.event) : details.event;
            onValueCommitted(value, { reason, event });
          }
        }}
        {...primitiveProps}
      />
    </NumberFieldIdContext>
  );
}

export function NumberFieldGroup({
  className,
  ...props
}: UiSdkProps<typeof NumberInputGroupPrimitive>): React.ReactElement {
  return (
    <NumberInputGroupPrimitive
      className={cn(
        "relative flex w-full justify-between rounded-lg border border-input bg-background not-dark:bg-clip-padding text-base text-foreground shadow-xs/5 ring-ring/24 transition-shadow before:pointer-events-none before:absolute before:inset-0 before:rounded-[calc(var(--radius-lg)-1px)] not-data-disabled:not-focus-within:not-aria-invalid:before:shadow-[0_1px_--theme(--color-black/4%)] focus-within:border-ring focus-within:ring-[3px] focus-within:ring-inset has-aria-invalid:border-destructive/36 has-autofill:bg-foreground/4 focus-within:has-aria-invalid:border-destructive/64 focus-within:has-aria-invalid:ring-destructive/48 data-disabled:pointer-events-none data-disabled:opacity-64 sm:text-sm dark:bg-input/32 dark:has-autofill:bg-foreground/8 dark:has-aria-invalid:ring-destructive/24 dark:not-data-disabled:not-focus-within:not-aria-invalid:before:shadow-[0_-1px_--theme(--color-white/6%)] [&_svg:not([class*='size-'])]:size-4.5 sm:[&_svg:not([class*='size-'])]:size-4 [&_svg]:pointer-events-none [&_svg]:shrink-0 [[data-disabled],:focus-within,[aria-invalid=true]]:shadow-none",
        className,
      )}
      data-slot="number-field-group"
      {...definedProps(props)}
    />
  );
}

export function NumberFieldDecrement({
  className,
  ...props
}: UiSdkProps<typeof NumberInputDecrementPrimitive>): React.ReactElement {
  return (
    <NumberInputDecrementPrimitive
      className={cn(
        "relative flex shrink-0 cursor-pointer items-center justify-center rounded-s-[calc(var(--radius-lg)-1px)] in-data-[size=sm]:px-[calc(--spacing(2.5)-1px)] px-[calc(--spacing(3)-1px)] transition-colors pointer-coarse:after:absolute pointer-coarse:after:size-full pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11 hover:bg-accent",
        className,
      )}
      data-slot="number-field-decrement"
      {...definedProps(props)}
    >
      <MinusIcon />
    </NumberInputDecrementPrimitive>
  );
}

export function NumberFieldIncrement({
  className,
  ...props
}: UiSdkProps<typeof NumberInputIncrementPrimitive>): React.ReactElement {
  return (
    <NumberInputIncrementPrimitive
      className={cn(
        "relative flex shrink-0 cursor-pointer items-center justify-center rounded-e-[calc(var(--radius-lg)-1px)] in-data-[size=sm]:px-[calc(--spacing(2.5)-1px)] px-[calc(--spacing(3)-1px)] transition-colors pointer-coarse:after:absolute pointer-coarse:after:size-full pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11 hover:bg-accent",
        className,
      )}
      data-slot="number-field-increment"
      {...definedProps(props)}
    >
      <PlusIcon />
    </NumberInputIncrementPrimitive>
  );
}

export function NumberFieldInput({
  className,
  id,
  ...props
}: UiSdkProps<typeof NumberInputControlPrimitive>): React.ReactElement {
  const fieldInputId = React.use(NumberFieldIdContext);
  return (
    <NumberInputControlPrimitive
      className={cn(
        "h-8.5 in-data-[size=lg]:h-9.5 in-data-[size=sm]:h-7.5 w-full min-w-0 grow bg-transparent in-data-[size=sm]:px-[calc(--spacing(2.5)-1px)] px-[calc(--spacing(3)-1px)] text-center tabular-nums in-data-[size=lg]:leading-9.5 in-data-[size=sm]:leading-7.5 leading-8.5 outline-none [transition:background-color_5000000s_ease-in-out_0s] sm:h-7.5 sm:in-data-[size=lg]:h-8.5 sm:in-data-[size=sm]:h-6.5 sm:in-data-[size=lg]:leading-8.5 sm:in-data-[size=sm]:leading-8.5 sm:leading-7.5",
        className,
      )}
      data-slot="number-field-input"
      {...definedProps({ ...props, id: id ?? fieldInputId })}
    />
  );
}
