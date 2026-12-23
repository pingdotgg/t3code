import { useAtomValue } from "@effect/atom-react";
import {
  guestLinkCapacityMessage,
  guestLinkReplacementMessage,
  guestShareCreateInput,
  guestShareStatusMessage,
  type GuestShareCreateState,
  PENDING_GUEST_MESSAGES_NOTICE,
  visibleGuestLink,
} from "@t3tools/client-runtime/state/guest-share";
import type { EnvironmentThreadStructure } from "@t3tools/client-runtime/state/shell";
import { threadErrorText } from "@t3tools/client-runtime/state/threads";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  guestMessageAuthor,
  pendingGuestMessageCount,
  type ChatAttachment,
  type GuestMessageId,
  type ScopedThreadRef,
  type ThreadGuestShare,
} from "@t3tools/contracts";
import { msg, T, useGT, useMessages, plural, part } from "gt-react";
import { CheckIcon, CopyIcon, UserIcon } from "lucide-react";
import { useState } from "react";
import { Atom } from "effect/reactivity";

import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { useDeadlinePassed } from "~/hooks/useDeadline";
import { serverEnvironment } from "~/state/server";
import { useEnvironmentScope } from "~/state/session";
import { environmentThreadDetails, threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import { cn } from "~/lib/utils";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import { DialogWindow } from "../DialogWindow";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { useAssetUrls } from "~/assets/assetUrls";
import { type ChatFileAttachment, isImageAttachment } from "../../types";
import { buildExpandedImagePreview, type ExpandedImagePreview } from "./ExpandedImagePreview";
import { GuestMessageAttachments } from "./GuestMessageAttachments";
import { GuestMessageName, guestBubbleClassName } from "./guestMessageStyle";
import { guestShareDialog } from "./guestShareDialogState";

const NO_THREAD = Atom.make(null);
const selectGuestShare = (thread: EnvironmentThreadStructure | null) =>
  thread?.projection.thread.guestShare ?? null;

function useThreadGuestShare(threadRef: ScopedThreadRef | null): ThreadGuestShare | null {
  return useAtomValue(
    threadRef === null ? NO_THREAD : environmentThreadDetails.quietThreadAtom(threadRef),
    selectGuestShare,
  );
}

export function GuestShareDialogHost() {
  const request = useAtomValue(guestShareDialog.atom);
  if (request === null) return null;
  const close = () => guestShareDialog.close(request);
  return (
    <DialogWindow key={request.id} onWindowClosed={close}>
      <GuestShareDialog threadRef={request.threadRef} onClose={close} />
    </DialogWindow>
  );
}

function CopyGuestLinkButton({ url }: { readonly url: string }) {
  const gt = useGT();
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    target: {
      target: "guest link",
      unavailableMessage: msg("Clipboard API is unavailable while copying guest link."),
      failureMessage: msg("Failed to copy guest link to the clipboard."),
    },
  });
  return (
    <Button size="sm" variant="outline" onClick={() => copyToClipboard(url)}>
      {isCopied ? <CheckIcon /> : <CopyIcon />}
      {isCopied ? gt`Copied` : gt({ context: "verb, copy the link" })`Copy`}
    </Button>
  );
}

function GuestShareDialog({
  threadRef,
  onClose,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const thread = useAtomValue(
    environmentThreadDetails.threadAtom(threadRef),
    (detail) => detail?.projection.thread,
  );
  const threadDeleted = useAtomValue(
    environmentThreadDetails.statusAtom(threadRef),
    (status) => status === "deleted",
  );
  const threadLoadError = useAtomValue(environmentThreadDetails.errorAtom(threadRef));
  const share = thread?.guestShare;
  const hasPendingMessages = pendingGuestMessageCount(share) > 0;
  const shareExpired = useDeadlinePassed(share ? Date.parse(share.expiresAt) : null);
  const canCreate = useAtomValue(
    serverEnvironment.createGuestShare.permissionAtom(threadRef.environmentId),
  );
  const createGuestShare = useAtomCommand(serverEnvironment.createGuestShare, {
    reportFailure: false,
  });
  const [state, setState] = useState<GuestShareCreateState>({ status: "idle" });
  const createdExpired = useDeadlinePassed(
    state.status === "created" ? Date.parse(state.share.expiresAt) : null,
  );
  const sequence = useAtomValue(environmentThreadDetails.sequenceAtom(threadRef));
  const createdLink = visibleGuestLink(state, thread, {
    sequence,
    deleted: threadDeleted,
    expired: createdExpired,
  });
  const supportsGuestLimit = useAtomValue(
    serverEnvironment.configValueAtom(threadRef.environmentId),
    (config) => config?.guestShareLimits === true,
  );
  const [guestLimit, setGuestLimit] = useState("1");
  const [unlimited, setUnlimited] = useState(false);
  const input = guestShareCreateInput(
    threadRef.threadId,
    supportsGuestLimit ? { text: guestLimit, unlimited } : undefined,
  );

  const canSubmit =
    canCreate &&
    thread !== undefined &&
    !threadDeleted &&
    !hasPendingMessages &&
    state.status !== "creating" &&
    input !== null;
  const create = async () => {
    if (!canSubmit) return;
    setState({ status: "creating" });
    const result = await createGuestShare({
      environmentId: threadRef.environmentId,
      input,
    });
    if (result._tag === "Success") {
      setState({ status: "created", ...result.value });
      return;
    }
    if (isAtomCommandInterrupted(result)) {
      setState({ status: "idle" });
      return;
    }
    const error = squashAtomCommandFailure(result);
    setState({
      status: "failed",
      message: error instanceof Error ? error.message : gt`Could not create a guest link.`,
    });
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && state.status !== "creating") onClose();
      }}
    >
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>
            <T>Share with guest</T>
          </DialogTitle>
          <DialogDescription>
            <T>
              Guests see the thread as you do, including command output and the agent&apos;s
              reasoning. You approve each message they send.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col gap-3">
            {createdLink !== null ? (
              <>
                <div className="flex items-center gap-2">
                  <Input
                    data-broadcast-field
                    readOnly
                    aria-label={gt`Guest link`}
                    value={createdLink.url}
                    onFocus={(event) => event.currentTarget.select()}
                  />
                  <CopyGuestLinkButton key={createdLink.share.id} url={createdLink.url} />
                </div>
                <p className="text-muted-foreground text-sm">
                  {m(guestLinkCapacityMessage(createdLink.share))}
                </p>
              </>
            ) : threadDeleted || thread === undefined ? (
              <p role="status" className="text-muted-foreground text-sm">
                {threadDeleted
                  ? gt`This thread was deleted.`
                  : threadLoadError !== null
                    ? threadErrorText(threadLoadError, m)
                    : gt`Checking for an active link…`}
              </p>
            ) : (
              <>
                {supportsGuestLimit ? (
                  <div className="flex items-end gap-3">
                    <label className="flex w-28 flex-col gap-1.5 text-sm">
                      <T>Guest limit</T>
                      <Input
                        inputMode="numeric"
                        value={unlimited ? "" : guestLimit}
                        disabled={unlimited || state.status === "creating"}
                        onChange={(event) => setGuestLimit(event.target.value)}
                      />
                    </label>
                    <label className="flex h-9 items-center gap-2 text-sm">
                      <Checkbox
                        checked={unlimited}
                        disabled={state.status === "creating"}
                        onCheckedChange={setUnlimited}
                      />
                      <T>No limit</T>
                    </label>
                  </div>
                ) : null}
                <p role="status" className="text-muted-foreground text-sm">
                  {share && !shareExpired
                    ? m(guestLinkReplacementMessage(share))
                    : supportsGuestLimit
                      ? gt`The link expires in 24 hours.`
                      : gt`The link works once and expires in 24 hours.`}
                </p>
                {hasPendingMessages ? (
                  <p className="text-muted-foreground text-sm">
                    {m(PENDING_GUEST_MESSAGES_NOTICE)}
                  </p>
                ) : null}
              </>
            )}
            {state.status === "failed" ? (
              <p role="alert" className="text-destructive text-xs">
                {state.message}
              </p>
            ) : null}
          </div>
        </DialogPanel>
        <DialogFooter>
          {createdLink !== null ? (
            <Button size="sm" onClick={onClose}>
              <T context="button that closes the dialog">Done</T>
            </Button>
          ) : (
            <>
              <Button
                variant="outline"
                size="sm"
                onClick={onClose}
                disabled={state.status === "creating"}
              >
                <T>Cancel</T>
              </Button>
              <Button size="sm" onClick={() => void create()} disabled={!canSubmit}>
                {state.status === "creating" ? gt`Creating...` : gt`Create link`}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

/** Header status for a shared thread, with the way to end the share. */
export function GuestShareIndicator({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const share = useThreadGuestShare(threadRef);
  const closeGuestShare = useOrchestrationCommand(threadEnvironment.closeGuestShare, {
    label: "stop guest share",
  });
  const [closing, setClosing] = useState(false);
  if (share === null) return null;
  return (
    <div className="flex shrink-0 items-center gap-1 text-muted-foreground text-xs">
      <UserIcon aria-hidden className="size-3.5" />
      <GuestShareStatus share={share} />
      <Button
        size="xs"
        variant="ghost-muted"
        disabled={closing}
        onClick={async () => {
          setClosing(true);
          await closeGuestShare({
            environmentId: threadRef.environmentId,
            input: { threadId: threadRef.threadId },
          });
          setClosing(false);
        }}
      >
        <T>Stop sharing</T>
      </Button>
    </div>
  );
}

function GuestShareStatus({ share }: { readonly share: ThreadGuestShare }) {
  const m = useMessages();
  const expired = useDeadlinePassed(Date.parse(share.expiresAt));
  return <span>{m(guestShareStatusMessage(share, expired))}</span>;
}

/**
 * A guest's messages wait at the end of the timeline until the owner sends or dismisses each one.
 * Sent ones then show in the timeline as normal user messages with the guest's name.
 */
export function GuestPendingMessages({
  threadRef,
  onImageExpand,
  onFileOpen,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly onImageExpand: (preview: ExpandedImagePreview) => void;
  readonly onFileOpen: (attachment: ChatFileAttachment) => void;
}) {
  const gt = useGT();
  const share = useThreadGuestShare(threadRef);
  const canOperate = useEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope);
  const resolveGuestMessage = useOrchestrationCommand(threadEnvironment.resolveGuestMessage, {
    label: "resolve guest message",
  });
  const [busyIds, setBusyIds] = useState<ReadonlySet<GuestMessageId>>(new Set());
  const pending = share?.messages.filter((message) => message.status === "pending") ?? [];
  // The files are the thread's attachments, which the owner's environment serves like any other.
  const images = pending.flatMap((message) => message.attachments ?? []).filter(isImageAttachment);
  const imageUrls = useAssetUrls(
    threadRef.environmentId,
    images.map((image) => ({ _tag: "attachment" as const, attachmentId: image.id })),
  );
  const imageUrlById = new Map(
    images.flatMap((image, index) => {
      const url = imageUrls[index];
      return url ? [[image.id, url] as const] : [];
    }),
  );
  if (share === null || pending.length === 0) return null;
  const openImage = (attachment: ChatAttachment) => {
    const preview = buildExpandedImagePreview(
      images.map((image) => ({ ...image, previewUrl: imageUrlById.get(image.id) ?? "" })),
      attachment.id,
    );
    if (preview) onImageExpand(preview);
  };

  const resolve = async (guestMessageId: GuestMessageId, decision: "send" | "dismiss") => {
    setBusyIds((ids) => new Set(ids).add(guestMessageId));
    await resolveGuestMessage({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId, guestMessageId, decision },
    });
    setBusyIds((ids) => {
      const next = new Set(ids);
      next.delete(guestMessageId);
      return next;
    });
  };

  return (
    <ol
      className="chat-content-lane flex flex-col gap-4 pb-4"
      aria-label={gt`${plural(
        { count: pending.length },
        {
          one: part`${{ count: pending.length }} guest message waiting`,
          other: part`${{ count: pending.length }} guest messages waiting`,
        },
      )}`}
      aria-live="polite"
    >
      {pending.map((message) => {
        const guestName = guestMessageAuthor(share, message)?.name ?? gt`Guest`;
        const busy = busyIds.has(message.id);
        return (
          <li key={message.id} className="flex flex-col items-end gap-1">
            <GuestMessageName name={guestName} />
            <div
              className={cn(
                "flex min-w-0 max-w-[80%] flex-col gap-2 rounded-2xl p-3 text-foreground",
                guestBubbleClassName(true),
              )}
            >
              <GuestMessageAttachments
                attachments={message.attachments ?? []}
                imageUrl={(attachment) => imageUrlById.get(attachment.id)}
                onOpenImage={openImage}
                onOpenFile={onFileOpen}
              />
              {message.text ? (
                <p className="text-sm leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere]">
                  {message.text}
                </p>
              ) : null}
            </div>
            {canOperate ? (
              <div className="flex items-center gap-1 pe-1">
                <Button
                  size="xs"
                  variant="ghost-muted"
                  disabled={busy}
                  aria-label={gt`Dismiss message from ${{ guestName }}`}
                  onClick={() => void resolve(message.id, "dismiss")}
                >
                  <T>Dismiss</T>
                </Button>
                <Button
                  size="xs"
                  disabled={busy}
                  aria-label={gt`Send message from ${{ guestName }}`}
                  onClick={() => void resolve(message.id, "send")}
                >
                  <T>Send</T>
                </Button>
              </div>
            ) : null}
          </li>
        );
      })}
    </ol>
  );
}
