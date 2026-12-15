import type { ReactNode } from "react";

import { cn } from "../../lib/utils";

/** One ruled section of the almanac page: a gold rule, a small caps label, then the entries. */
export function Section({
  id,
  label,
  className,
  children,
}: {
  readonly id: string;
  readonly label: ReactNode;
  readonly className?: string;
  readonly children: ReactNode;
}) {
  return (
    <section
      id={id}
      aria-labelledby={`${id}-heading`}
      className={cn("scroll-mt-4 border-t border-arch-gold pt-4", className)}
    >
      <h2 id={`${id}-heading`} className="arch-label text-sm font-medium text-arch-gold">
        {label}
      </h2>
      {children}
    </section>
  );
}
