import type { ComponentProps, ReactNode, Ref } from "react";
import { useGT } from "gt-react";

import { cn } from "../../lib/utils";
import {
  NumberField,
  NumberFieldDecrement,
  NumberFieldGroup,
  NumberFieldIncrement,
  NumberFieldInput,
} from "../ui/number-field";
import { commitNumberFieldOnEnter } from "./commitNumberFieldOnEnter";

const NO_GROUPING: Intl.NumberFormatOptions = { useGrouping: false };

export interface SettingsNumberStepperProps {
  readonly value: number | null;
  readonly min?: number;
  readonly max?: number;
  readonly step?: number;
  readonly disabled?: boolean;
  readonly format?: Intl.NumberFormatOptions | null;
  readonly ariaLabel: string;
  readonly decrementLabel?: string;
  readonly incrementLabel?: string;
  readonly placeholder?: string | undefined;
  readonly unit?: ReactNode;
  readonly autoFocus?: boolean;
  readonly inputRef?: Ref<HTMLInputElement>;
  readonly className?: string;
  readonly fieldClassName?: string;
  readonly onValueChange?: ComponentProps<typeof NumberField>["onValueChange"];
  readonly onValueCommitted?: ComponentProps<typeof NumberField>["onValueCommitted"];
  readonly onInputChange?: ComponentProps<typeof NumberFieldInput>["onChange"];
  readonly onInputPaste?: ComponentProps<typeof NumberFieldInput>["onPaste"];
  readonly onInputBlur?: ComponentProps<typeof NumberFieldInput>["onBlur"];
  readonly onInputKeyDown?: ComponentProps<typeof NumberFieldInput>["onKeyDown"];
}

/** Shared numeric stepper with centered input, step buttons, and an external unit label. */
export function SettingsNumberStepper({
  value,
  min,
  max,
  step = 1,
  disabled,
  format = NO_GROUPING,
  ariaLabel,
  decrementLabel,
  incrementLabel,
  placeholder,
  unit,
  autoFocus,
  inputRef,
  className,
  fieldClassName,
  onValueChange,
  onValueCommitted,
  onInputChange,
  onInputPaste,
  onInputBlur,
  onInputKeyDown,
}: SettingsNumberStepperProps) {
  const gt = useGT();
  return (
    <div
      data-slot="settings-number-stepper"
      className={cn("inline-flex items-center gap-2", className)}
    >
      <div className={cn("w-28 shrink-0", fieldClassName)}>
        <NumberField
          value={value}
          step={step}
          size="sm"
          {...(min !== undefined ? { min } : {})}
          {...(max !== undefined ? { max } : {})}
          {...(disabled !== undefined ? { disabled } : {})}
          {...(format !== null ? { format } : {})}
          {...(onValueChange !== undefined ? { onValueChange } : {})}
          {...(onValueCommitted !== undefined ? { onValueCommitted } : {})}
        >
          <NumberFieldGroup>
            <NumberFieldDecrement
              aria-label={decrementLabel ?? gt`Decrease ${{ label: ariaLabel }}`}
            />
            <NumberFieldInput
              ref={inputRef}
              aria-label={ariaLabel}
              placeholder={placeholder}
              autoFocus={autoFocus}
              onChange={onInputChange}
              onPaste={onInputPaste}
              onBlur={onInputBlur}
              onKeyDown={onInputKeyDown ?? commitNumberFieldOnEnter}
            />
            <NumberFieldIncrement
              aria-label={incrementLabel ?? gt`Increase ${{ label: ariaLabel }}`}
            />
          </NumberFieldGroup>
        </NumberField>
      </div>
      {unit ? (
        <span
          aria-hidden="true"
          data-slot="settings-number-stepper-unit"
          className="shrink-0 text-xs text-muted-foreground"
        >
          {unit}
        </span>
      ) : null}
    </div>
  );
}
