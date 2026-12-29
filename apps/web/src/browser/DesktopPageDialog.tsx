import type { DesktopPreviewDialog } from "@t3tools/contracts/ipc";
import { T, useGT } from "gt-react";
import { useEffect, useRef } from "react";

import { previewBridge } from "~/components/preview/previewBridge";
import { Button } from "~/components/ui/button";
import { announce, cancelAnnouncement } from "~/lib/announce";
import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";

export function DesktopPageDialog({
  tabId,
  dialog,
  floating = false,
}: {
  readonly tabId: string;
  readonly dialog: DesktopPreviewDialog;
  readonly floating?: boolean;
}) {
  const gt = useGT();
  const originRef = useRef<HTMLElement | null>(null);
  const label = gt`Browser dialog`;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- announce the visible dialog without moving focus out of chat
  useEffect(() => {
    const source = `browser-dialog-${dialog.id}`;
    announce(`${label}. ${dialog.origin}. ${dialog.message}`, source);
    return () => cancelAnnouncement(source);
  }, [label, dialog.id, dialog.origin, dialog.message]);

  const answer = (accept: boolean) => {
    void previewBridge?.answerDialog(tabId, dialog.id, accept).catch(() => undefined);
  };
  return (
    <div
      className={cn(
        "pointer-events-auto absolute inset-x-2 z-[49] flex flex-col overflow-auto rounded-lg border border-border bg-background shadow-lg",
        floating
          ? "top-12 max-h-[calc(100%-3.5rem)] gap-1 p-2"
          : "top-2 max-h-[calc(100%-1rem)] gap-2 p-3",
      )}
      role="dialog"
      aria-label={label}
      tabIndex={-1}
      ref={(node) => {
        if (!node) return;
        const doc = node.ownerDocument;
        const takePageFocus = () => {
          const active = doc.activeElement;
          if (active instanceof HTMLElement && active.dataset.previewTab === tabId) {
            originRef.current = active;
          } else if (!originRef.current || active !== doc.body) return;
          node.focus({ preventScroll: true });
        };
        takePageFocus();
        // The card is inert while the page is fullscreen, so it takes focus once the host has exited it.
        doc.addEventListener("fullscreenchange", takePageFocus);
        return () => {
          doc.removeEventListener("fullscreenchange", takePageFocus);
          const page = originRef.current;
          if (!page || !node.contains(doc.activeElement)) return;
          // Wait for React to remove the card and clear inert on the guest.
          queueMicrotask(() => {
            if (
              doc.activeElement === doc.body &&
              page.isConnected &&
              !page.closest('[inert], [aria-hidden="true"]')
            ) {
              page.focus({ preventScroll: true });
            }
          });
        };
      }}
    >
      <div className="shrink-0 break-all text-xs text-muted-foreground" dir="ltr">
        {dialog.origin}
      </div>
      <p
        className="min-h-5 overflow-auto whitespace-pre-wrap break-words text-sm"
        dir={textDirection(dialog.message)}
      >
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
