import type * as React from "react";

import { cn } from "~/lib/utils";

function Kbd({
  className,
  variant = "default",
  children,
  ...props
}: React.ComponentProps<"kbd"> & {
  variant?: "default" | "outline" | "inline" | "keycap";
}) {
  return (
    <kbd
      className={cn(
        // The system font draws key symbols at one size and weight; a chosen interface font may not.
        "pointer-events-none inline-flex select-none items-center justify-center gap-0.5 font-medium [font-family:system-ui] text-2xs [&_svg:not([class*='size-'])]:size-3",
        "h-4.5 min-w-4.5 rounded-[5px] border border-foreground/15 bg-background px-1 leading-none text-foreground shadow-[0_1px_0_var(--border),inset_0_-1px_1px_color-mix(in_srgb,var(--foreground)_5%,transparent)] dark:bg-foreground/8",
        variant === "inline" && "h-4 min-w-4 px-0.5",
        variant === "outline" && "px-1.5",
        variant === "keycap" && "h-5.5 min-w-5.5 text-xs",
        className,
      )}
      data-slot="kbd"
      {...props}
    >
      {/* A slash hangs below the baseline, so it needs lifting to sit in the middle. */}
      {children === "/" ? <span className="-translate-y-0.5">/</span> : children}
    </kbd>
  );
}

function KbdGroup({
  className,
  spaced,
  ...props
}: React.ComponentProps<"kbd"> & { spaced?: boolean }) {
  return (
    <kbd
      className={cn("inline-flex items-center gap-0.5", spaced && "gap-1", className)}
      data-slot="kbd-group"
      {...props}
    />
  );
}

function KbdShortcut({ className, children, ...props }: React.ComponentProps<"kbd">) {
  if (!children) return null;
  // "Ctrl+Shift+N" and "⌘⇧N" become one key each; a trailing "+" is the plus key itself.
  const keys = typeof children === "string" ? children.split(/\+(?!$)|(?<=[⌃⌥⇧⌘])/) : null;
  return (
    <KbdGroup dir="ltr" className={className} {...props}>
      {keys
        ? keys.map((key, index) => <Kbd key={index === keys.length - 1 ? "key" : key}>{key}</Kbd>)
        : children}
    </KbdGroup>
  );
}

export { Kbd, KbdGroup, KbdShortcut };
