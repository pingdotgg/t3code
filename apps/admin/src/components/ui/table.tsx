import type { ComponentProps, ReactNode } from "react";

import { cn } from "../../lib/utils";

/** Scrolls sideways on its own, so a narrow window never scrolls the page. */
export function Table({
  label,
  columns,
  children,
}: {
  readonly label: string;
  /** An empty string is a column of actions. */
  readonly columns: ReadonlyArray<string>;
  readonly children: ReactNode;
}) {
  return (
    // Positioned, or the hidden text inside would widen the page instead of scrolling with it.
    <div className="relative overflow-x-auto rounded-xl border bg-card shadow-xs/5">
      <table aria-label={label} className="w-full border-collapse text-left">
        <thead>
          <tr className="border-b text-xs text-muted-foreground">
            {columns.map((column) => (
              <th key={column} scope="col" className="h-10 px-3 font-medium whitespace-nowrap">
                {column || <span className="sr-only">Actions</span>}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y *:transition-colors *:hover:bg-muted">{children}</tbody>
      </table>
    </div>
  );
}

export function Cell({ className, ...props }: ComponentProps<"td">) {
  return <td className={cn("h-12 px-3 py-2", className)} {...props} />;
}

export function EmptyRow({
  columns,
  children,
}: {
  readonly columns: number;
  readonly children: ReactNode;
}) {
  return (
    <tr>
      <td colSpan={columns} className="px-3 py-10 text-center text-muted-foreground">
        {children}
      </td>
    </tr>
  );
}
