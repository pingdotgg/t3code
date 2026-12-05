import {
  Radio as RadioPrimitive,
  RadioGroup as RadioGroupPrimitive,
  RadioIndicator as RadioIndicatorPrimitive,
  type RadioGroupValueChangeReason,
} from "@ui-sdk/react/radio";
import type { ChangeDetails } from "@ui-sdk/core";

import { definedProps, type UiSdkProps } from "~/components/ui/primitive";
import { cn } from "~/lib/utils";

type RadioGroupProps = Omit<UiSdkProps<typeof RadioGroupPrimitive>, "onValueChange"> & {
  onValueChange?:
    | ((value: string, details: ChangeDetails<RadioGroupValueChangeReason>) => void)
    | undefined;
};

function RadioGroup({ className, onValueChange, ...props }: RadioGroupProps) {
  const primitiveProps = definedProps({
    ...props,
    onValueChange: onValueChange
      ? (next: string | null, details: ChangeDetails<RadioGroupValueChangeReason>) => {
          if (next !== null) {
            onValueChange(next, details);
          }
        }
      : undefined,
  });

  return (
    <RadioGroupPrimitive
      className={cn("flex flex-col gap-3", className)}
      data-slot="radio-group"
      {...primitiveProps}
    />
  );
}

function Radio({ className, ...props }: UiSdkProps<typeof RadioPrimitive>) {
  return (
    <RadioPrimitive
      className={cn(
        "relative inline-flex size-4.5 shrink-0 items-center justify-center rounded-full border border-foreground/55 bg-background not-dark:bg-clip-padding shadow-xs/5 outline-none transition-shadow before:pointer-events-none before:absolute before:inset-0 before:rounded-full not-data-disabled:not-data-checked:not-aria-invalid:before:shadow-[0_1px_--theme(--color-black/4%)] focus-visible:outline-2 focus-visible:outline-solid focus-visible:-outline-offset-2 focus-visible:outline-ring aria-invalid:border-destructive/36 focus-visible:aria-invalid:border-destructive/64 focus-visible:aria-invalid:outline-destructive/48 data-disabled:opacity-64 sm:size-4 dark:not-data-checked:bg-input/32 dark:focus-visible:aria-invalid:outline-destructive/24 dark:not-data-disabled:not-data-checked:not-aria-invalid:before:shadow-[0_-1px_--theme(--color-white/6%)] [[data-disabled],[data-checked],[aria-invalid=true]]:shadow-none",
        className,
      )}
      data-slot="radio"
      {...definedProps(props)}
    >
      <RadioIndicatorPrimitive
        className="-inset-px absolute flex size-4.5 items-center justify-center rounded-full before:size-2 before:rounded-full before:bg-primary-foreground data-unchecked:hidden data-checked:bg-primary sm:size-4 sm:before:size-1.5 in-[[data-slot=radio]:focus-visible]:inset-shadow-[0_0_0_3px_var(--background)] in-[[data-slot=radio]:focus-visible]:outline-2 in-[[data-slot=radio]:focus-visible]:outline-solid in-[[data-slot=radio]:focus-visible]:-outline-offset-2 in-[[data-slot=radio]:focus-visible]:outline-inherit"
        data-slot="radio-indicator"
      />
    </RadioPrimitive>
  );
}

export { RadioGroup, Radio, Radio as RadioGroupItem };
