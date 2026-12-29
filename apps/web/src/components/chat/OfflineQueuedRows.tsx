import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { stripAttachmentOnlyBootstrapPrompt } from "@t3tools/shared/composerContextReferences";
import { msg, useMessages } from "gt-react";
import { AlertCircleIcon, ClockIcon, PencilIcon, RotateCcwIcon, XIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import {
  editWebOutboxMessage,
  holdWebOutboxMessage,
  isWebOutboxMessageInFlightAtom,
  readWebOutboxBlob,
  removeWebOutboxMessage,
  retryWebOutboxMessage,
  webOutboxForThreadAtom,
  type WebQueuedThreadMessage,
} from "../../state/threadOutbox";
import { Button } from "../ui/button";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

function OfflineQueuedRow(props: {
  readonly entry: WebQueuedThreadMessage;
  readonly previewUrls: ReadonlyMap<string, string>;
}) {
  const m = useMessages();
  const inFlight = useAtomValue(isWebOutboxMessageInFlightAtom(props.entry.messageId));
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const releaseHoldRef = useRef<(() => void) | null>(null);
  const failed = props.entry.failure !== undefined;
  const editable = !busy && !inFlight && props.entry.dispatchAttempted !== true;
  const rawEditableText = stripAttachmentOnlyBootstrapPrompt(
    props.entry.text || props.entry.draftText,
  );
  const label =
    rawEditableText.trim() ||
    (props.entry.attachments.length > 0 ? m(msg("Attachments")) : m(msg("Queued message")));

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- releases outbox edit hold on unmount
  useEffect(
    () => () => {
      releaseHoldRef.current?.();
      releaseHoldRef.current = null;
    },
    [],
  );

  const releaseHold = () => {
    releaseHoldRef.current?.();
    releaseHoldRef.current = null;
  };

  const handleBeginEdit = () => {
    if (!editable) return;
    releaseHold();
    releaseHoldRef.current = holdWebOutboxMessage(props.entry.messageId);
    setDraft(rawEditableText);
    setEditing(true);
  };

  const handleCancelEdit = () => {
    setEditing(false);
    releaseHold();
  };

  const handleSaveEdit = () => {
    const trimmed = draft.trim();
    if (busy || (trimmed.length === 0 && props.entry.attachments.length === 0)) return;
    setBusy(true);
    void editWebOutboxMessage(props.entry.messageId, trimmed)
      .then((saved) => {
        if (!saved) {
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: m(msg("Could not update queued message")),
            }),
          );
          return;
        }
        setEditing(false);
        releaseHold();
      })
      .catch(() => {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: m(msg("Could not update queued message")),
          }),
        );
      })
      .finally(() => setBusy(false));
  };

  const handleRetry = () => {
    if (busy || inFlight) return;
    setBusy(true);
    void retryWebOutboxMessage(props.entry.messageId)
      .catch(() => {
        toastManager.add(
          stackedThreadToast({ type: "error", title: m(msg("Could not retry queued message")) }),
        );
      })
      .finally(() => setBusy(false));
  };

  const handleRemove = () => {
    if (busy || inFlight) return;
    setBusy(true);
    void removeWebOutboxMessage(props.entry.messageId)
      .catch(() => {
        toastManager.add(
          stackedThreadToast({ type: "error", title: m(msg("Could not remove queued message")) }),
        );
      })
      .finally(() => setBusy(false));
  };

  return (
    <div className="flex flex-col items-end gap-1">
      <div className="max-w-[85%] rounded-2xl border border-dashed border-border/80 bg-muted/40 px-3.5 py-2 text-sm text-foreground">
        {props.entry.attachments.some((a) => a.type === "image" && a.blobKey) ? (
          <div className="mb-1.5 flex flex-wrap gap-1.5">
            {props.entry.attachments.map((att) => {
              const url =
                att.type === "image" && att.blobKey
                  ? props.previewUrls.get(att.blobKey)
                  : undefined;
              return url ? (
                <img
                  key={att.id}
                  src={url}
                  alt={att.name}
                  className="h-12 w-12 rounded-md object-cover"
                />
              ) : null;
            })}
          </div>
        ) : null}
        {editing ? (
          <div className="flex min-w-[260px] flex-col gap-2">
            <textarea
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Escape") {
                  event.preventDefault();
                  handleCancelEdit();
                } else if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                  event.preventDefault();
                  handleSaveEdit();
                }
              }}
              rows={2}
              className="w-full resize-none rounded-md border border-border bg-background px-2 py-1 text-sm text-foreground focus:outline-none"
            />
            <div className="flex justify-end gap-1.5">
              <Button
                type="button"
                variant="ghost"
                size="xs"
                disabled={busy}
                onClick={handleCancelEdit}
              >
                {m(msg("Cancel"))}
              </Button>
              <Button
                type="button"
                size="xs"
                disabled={
                  busy || (draft.trim().length === 0 && props.entry.attachments.length === 0)
                }
                onClick={handleSaveEdit}
              >
                {m(msg("Save"))}
              </Button>
            </div>
          </div>
        ) : (
          <p className="whitespace-pre-wrap break-words">{label}</p>
        )}
      </div>
      <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
        {failed ? (
          <AlertCircleIcon className="size-3.5 text-destructive" />
        ) : (
          <ClockIcon className="size-3.5" />
        )}
        {failed ? (
          <Tooltip>
            <TooltipTrigger render={<span className="max-w-[320px] truncate text-destructive" />}>
              {props.entry.failure}
            </TooltipTrigger>
            <TooltipPopup>{props.entry.failure}</TooltipPopup>
          </Tooltip>
        ) : (
          <span>{inFlight ? m(msg("Sending…")) : m(msg("Queued offline"))}</span>
        )}
        {failed ? (
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            disabled={busy || inFlight || editing}
            aria-label={m(msg({ context: "verb, retries a failed queued message" })`Retry`)}
            onClick={handleRetry}
          >
            <RotateCcwIcon className="size-3.5" />
          </Button>
        ) : null}
        {!editing ? (
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            disabled={!editable}
            aria-label={m(msg({ context: "verb, menu action" })`Edit`)}
            onClick={handleBeginEdit}
          >
            <PencilIcon className="size-3.5" />
          </Button>
        ) : null}
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          disabled={busy || inFlight || editing}
          aria-label={m(msg({ context: "verb, menu action" })`Remove`)}
          onClick={handleRemove}
        >
          <XIcon className="size-3.5" />
        </Button>
      </div>
    </div>
  );
}

export function OfflineQueuedRows(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const threadKey = scopedThreadKey({
    environmentId: props.environmentId,
    threadId: props.threadId,
  });
  const rows = useAtomValue(webOutboxForThreadAtom(threadKey));
  const urlCacheRef = useRef<Map<string, string>>(new Map());
  const [previewUrls, setPreviewUrls] = useState<ReadonlyMap<string, string>>(() => new Map());

  const imageKeysSignature = rows
    .flatMap((row) =>
      row.attachments.flatMap((att) => (att.type === "image" && att.blobKey ? [att.blobKey] : [])),
    )
    .join("\u0000");

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- incrementally caches object URLs for visible offline image thumbnails
  useEffect(() => {
    const wanted = new Set(imageKeysSignature ? imageKeysSignature.split("\u0000") : []);
    const cache = urlCacheRef.current;
    let changed = false;
    for (const [key, url] of cache) {
      if (!wanted.has(key)) {
        URL.revokeObjectURL(url);
        cache.delete(key);
        changed = true;
      }
    }
    if (changed) setPreviewUrls(new Map(cache));
    let cancelled = false;
    for (const key of wanted) {
      if (cache.has(key)) continue;
      void readWebOutboxBlob(key)
        .then((blob) => {
          if (cancelled || !blob || cache.has(key)) return;
          cache.set(key, URL.createObjectURL(blob));
          setPreviewUrls(new Map(cache));
        })
        .catch(() => undefined);
    }
    return () => {
      cancelled = true;
    };
  }, [imageKeysSignature]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- revokes cached blob object URLs on unmount
  useEffect(
    () => () => {
      for (const url of urlCacheRef.current.values()) URL.revokeObjectURL(url);
      urlCacheRef.current.clear();
    },
    [],
  );

  if (rows.length === 0) return null;
  return (
    <div className="mx-auto flex w-full max-w-3xl flex-col gap-2 px-4 pb-2">
      {rows.map((entry) => (
        <OfflineQueuedRow
          key={entry.messageId as MessageId}
          entry={entry}
          previewUrls={previewUrls}
        />
      ))}
    </div>
  );
}
