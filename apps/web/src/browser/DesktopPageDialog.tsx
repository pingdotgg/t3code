import type { DesktopPreviewDialog } from "@t3tools/contracts/ipc";
import { T, useGT } from "gt-react";

import { previewBridge } from "~/components/preview/previewBridge";
import { Button } from "~/components/ui/button";

export function DesktopPageDialog({
  tabId,
  dialog,
}: {
  readonly tabId: string;
  readonly dialog: DesktopPreviewDialog;
}) {
  const gt = useGT();
  const answer = (accept: boolean) => {
    void previewBridge?.answerDialog(tabId, dialog.id, accept).catch(() => undefined);
  };
  return (
    <div
      className="pointer-events-auto absolute inset-x-2 top-2 z-[49] flex max-h-[calc(100%-1rem)] flex-col gap-2 overflow-auto rounded-lg border border-border bg-background p-3 shadow-lg"
      role="dialog"
      aria-label={gt`Browser dialog`}
    >
      <div className="shrink-0 break-all text-xs text-muted-foreground" dir="ltr">
        {dialog.origin}
      </div>
      <p className="min-h-5 overflow-auto whitespace-pre-wrap break-words text-sm" dir="auto">
        {dialog.message}
      </p>
      <div className="flex shrink-0 justify-end gap-2">
        {dialog.confirm ? (
          <Button variant="outline" size="sm" onClick={() => answer(false)}>
            <T>Dismiss</T>
          </Button>
        ) : null}
        <Button size="sm" onClick={() => answer(true)}>
          {dialog.confirm ? <T>Accept</T> : <T>Dismiss</T>}
        </Button>
      </div>
    </div>
  );
}
