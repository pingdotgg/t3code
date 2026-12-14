import type { MouseEventHandler } from "react";

import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";
import { CheckboxMark } from "../ui/checkbox";
import { Kbd } from "../ui/kbd";

export function ComposerQuestionOption({
  label,
  description,
  multiSelect,
  selected,
  disabled,
  shortcut,
  onClick,
}: {
  readonly label: string;
  readonly description?: string | null | undefined;
  readonly multiSelect?: boolean | undefined;
  readonly selected: boolean;
  readonly disabled: boolean;
  readonly shortcut: string | null;
  readonly onClick: MouseEventHandler<HTMLButtonElement>;
}) {
  return (
    <button
      type="button"
      aria-pressed={selected}
      disabled={disabled}
      onClick={onClick}
      className={cn(
        "group flex w-full items-start gap-2.5 rounded-md bg-transparent py-1.5 ps-2 text-start outline-none transition-colors duration-150 focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-primary/25 sm:ps-1.5",
        selected ? "text-foreground" : "text-foreground/70 hover:bg-muted/30",
        disabled ? "cursor-not-allowed opacity-50" : "cursor-pointer",
      )}
    >
      <span className="pointer-events-none flex h-5 shrink-0 items-center">
        {multiSelect ? (
          <CheckboxMark checked={selected} variant="contrast" />
        ) : (
          <OptionRadio checked={selected} />
        )}
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="text-sm font-medium" dir={textDirection(label)}>
          {label}
        </span>
        {description && description !== label ? (
          <span className="text-2xs text-secondary-label" dir={textDirection(description)}>
            {description}
          </span>
        ) : null}
      </span>
      {shortcut !== null ? (
        <span className="flex h-5 min-w-7 shrink-0 items-center justify-end sm:min-w-6">
          <Kbd>{shortcut}</Kbd>
        </span>
      ) : null}
    </button>
  );
}

// Drawn with ui/radio-group's look instead of using its Radio: Radio only checks inside a
// RadioGroup, whose arrow keys select options and would trip the single-select auto-advance.
function OptionRadio({ checked }: { checked: boolean }) {
  return (
    <span
      aria-hidden
      className={cn(
        "relative inline-flex size-4.5 shrink-0 items-center justify-center rounded-full border border-foreground/55 bg-background not-dark:bg-clip-padding sm:size-4 dark:bg-input/32",
        checked ? "shadow-none" : "shadow-xs/5",
      )}
    >
      {checked ? (
        <span className="-inset-px absolute flex items-center justify-center rounded-full bg-primary before:size-2 before:rounded-full before:bg-primary-foreground sm:before:size-1.5 forced-colors:bg-[Highlight]" />
      ) : null}
    </span>
  );
}
