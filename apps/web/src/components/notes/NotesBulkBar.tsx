import { T, useGT, plural, part } from "gt-react";
import { XIcon } from "lucide-react";

import { Button } from "~/components/ui/button";

export function NotesBulkBar({
  count,
  busy,
  canMarkDone,
  onStartThread,
  onMarkDone,
  onClear,
}: {
  readonly count: number;
  readonly busy: boolean;
  readonly canMarkDone: boolean;
  readonly onStartThread: () => void;
  readonly onMarkDone: () => void;
  readonly onClear: () => void;
}) {
  const gt = useGT();
  const clearLabel = gt`Clear selection`;

  return (
    <div className="flex shrink-0 flex-wrap items-center gap-x-1.5 gap-y-1 border-t border-border px-3 py-2">
      <span role="status" className="me-1 text-xs text-muted-foreground">
        {gt`${plural({ count }, { one: part`${{ count }} selected`, other: part`${{ count }} selected` })}`}
      </span>
      <Button size="compact" variant="outline" disabled={busy} onClick={onStartThread}>
        <T>Start a thread</T>
      </Button>
      <Button size="compact" variant="ghost" disabled={busy || !canMarkDone} onClick={onMarkDone}>
        <T>Mark done</T>
      </Button>
      <div className="ms-auto">
        <Button
          size="icon-xs"
          variant="ghost-muted"
          aria-label={clearLabel}
          title={clearLabel}
          disabled={busy}
          onClick={onClear}
        >
          <XIcon aria-hidden />
        </Button>
      </div>
    </div>
  );
}
