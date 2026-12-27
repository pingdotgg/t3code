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
    <div className="relative overflow-x-auto rounded-md border border-border bg-panel">
      <table aria-label={label} className="w-full border-collapse text-left">
        <thead>
          <tr className="border-b border-border text-xs text-muted-foreground">
            {columns.map((column) => (
              <th key={column} scope="col" className="h-8 px-3 font-medium whitespace-nowrap">
                {column || <span className="sr-only">Actions</span>}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-border">{children}</tbody>
      </table>
    </div>
  );
}

export function Cell({ className, ...props }: ComponentProps<"td">) {
  return <td className={cn("h-11 px-3 py-1.5", className)} {...props} />;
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
      <td colSpan={columns} className="px-3 py-8 text-center text-muted-foreground">
        {children}
      </td>
    </tr>
  );
}
