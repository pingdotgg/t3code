import { T } from "gt-react";

import { Spinner } from "./ui/spinner";

/** Stands in for a whole page until its data arrives, so nothing drawn early has to move. */
export function LoadingLine() {
  return (
    <p role="status" className="inline-flex items-center gap-2 text-sm text-muted-foreground">
      <Spinner size="sm" tone="muted" aria-hidden />
      <T>Loading…</T>
    </p>
  );
}
