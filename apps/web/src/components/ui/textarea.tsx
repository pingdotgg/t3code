import { Textarea as TextareaPrimitive } from "@ui-sdk/react/textarea";
import type * as React from "react";

import { definedProps, type UiSdkProps } from "~/components/ui/primitive";
import { cn } from "~/lib/utils";

type TextareaProps = UiSdkProps<typeof TextareaPrimitive> & {
  size?: "sm" | "default" | "lg" | number | undefined;
  unstyled?: boolean | undefined;
  onSelect?: React.ReactEventHandler<HTMLTextAreaElement> | undefined;
};

function Textarea({
  className,
  size = "default",
  unstyled = false,
  rows,
  style,
  ...props
}: TextareaProps) {
  const rowStyle =
    rows === undefined
      ? undefined
      : {
          minHeight: `calc(${rows}lh + 2 * (var(--spacing) * ${size === "sm" ? 1 : size === "lg" ? 2 : 1.5} - 1px))`,
        };
  const resolvedStyle = rowStyle ? { ...rowStyle, ...style } : style;
  const primitiveProps = definedProps({
    ...props,
    rows,
    style: resolvedStyle,
  });

  return (
    <span
      className={
        cn(
          !unstyled &&
            "relative inline-flex w-full rounded-lg border border-input bg-background not-dark:bg-clip-padding text-base text-foreground shadow-xs/5 ring-ring/24 transition-shadow before:pointer-events-none before:absolute before:inset-0 before:rounded-[calc(var(--radius-lg)-1px)] has-focus-visible:has-aria-invalid:border-destructive/64 has-focus-visible:has-aria-invalid:ring-destructive/16 has-aria-invalid:border-destructive/36 has-focus-visible:border-ring has-disabled:opacity-64 has-[:disabled,:focus-visible,[aria-invalid=true]]:shadow-none has-focus-visible:ring-[3px] has-focus-visible:ring-inset not-has-disabled:has-not-focus-visible:not-has-aria-invalid:before:shadow-[0_1px_--theme(--color-black/4%)] sm:text-sm dark:bg-input/32 dark:has-aria-invalid:ring-destructive/24 dark:not-has-disabled:has-not-focus-visible:not-has-aria-invalid:before:shadow-[0_-1px_--theme(--color-white/6%)]",
          className,
        ) || undefined
      }
      data-size={size}
      data-slot="textarea-control"
    >
      <TextareaPrimitive
        className={cn(
          "field-sizing-content max-h-64 w-full rounded-[inherit] px-[calc(--spacing(3)-1px)] py-[calc(--spacing(1.5)-1px)] outline-none wrap-anywhere",
          rows === undefined && "min-h-17.5 max-sm:min-h-20.5",
          size === "sm" && "px-[calc(--spacing(2.5)-1px)] py-[calc(--spacing(1)-1px)]",
          size === "sm" && rows === undefined && "min-h-16.5 max-sm:min-h-19.5",
          size === "lg" && "py-[calc(--spacing(2)-1px)]",
          size === "lg" && rows === undefined && "min-h-18.5 max-sm:min-h-21.5",
        )}
        data-slot="textarea"
        {...primitiveProps}
      />
    </span>
  );
}

export { Textarea, type TextareaProps };
