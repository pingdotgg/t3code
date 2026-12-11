import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  type ChatAttachment,
  type EnvironmentId,
  type GuestMessageId,
  type ScopedThreadRef,
  type ThreadGuestShare,
  type ThreadGuestShareSummary,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { msg, T, useGT, plural, part } from "gt-react";
import { CheckIcon, CopyIcon, UserIcon } from "lucide-react";
import { useRef, useState } from "react";

import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { useHostDeadlinePassed } from "~/hooks/useDeadline";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import {
  useQuietThreadProjection,
  useQuietThreadShell,
  useThreadUpdatedAt,
} from "~/state/entities";
import { serverEnvironment } from "~/state/server";
import { useEnvironmentScope } from "~/state/session";
import { threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import { cn } from "~/lib/utils";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import { Button, type ButtonSize, type ButtonVariant } from "../ui/button";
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
import { guestShareDialogThreadAtom } from "./guestShareDialogState";

function useThreadGuestShare(threadRef: ScopedThreadRef | null): ThreadGuestShare | null {
  return useQuietThreadProjection(threadRef)?.projection.thread.guestShare ?? null;
}

export function GuestShareDialogHost() {
  const threadRef = useAtomValue(guestShareDialogThreadAtom);
  if (threadRef === null) return null;
  return (
    <GuestShareDialog
      key={`${threadRef.environmentId}:${threadRef.threadId}`}
      threadRef={threadRef}
      onClose={() => appAtomRegistry.set(guestShareDialogThreadAtom, null)}
    />
  );
}

type CreateState =
  | { readonly status: "idle" }
  | { readonly status: "creating" }
  | { readonly status: "created"; readonly url: string; readonly share: ThreadGuestShare }
  | { readonly status: "failed"; readonly message: string };

/**
 * Whether the link this dialog made is still the thread's unused link. Each source counts once it
 * has the link's creation; until then the new link stays, so it can be copied at once. A link
 * that ended never comes back, so either source can end it: the thread can be a copy that no
 * longer updates. A shell row without a link proves nothing on older servers, which never send one.
 */
function isCreatedShareCurrent(input: {
  readonly created: ThreadGuestShare;
  readonly threadShare: ThreadGuestShare | null;
  readonly threadUpdatedAt: DateTime.Utc | null;
  readonly shell: EnvironmentThreadShell | null;
  readonly shellSendsLinks: boolean;
}): boolean {
  const { created, threadShare, shell } = input;
  const createdAtMs = Date.parse(created.createdAt);
  if (
    input.threadUpdatedAt !== null &&
    DateTime.toEpochMillis(input.threadUpdatedAt) >= createdAtMs &&
    !(threadShare?.id === created.id && threadShare.guestName === null)
  ) {
    return false;
  }
  if (
    shell !== null &&
    (input.shellSendsLinks || shell.guestLink != null) &&
    Date.parse(shell.updatedAt) >= createdAtMs &&
    !(shell.guestLink?.expiresAt === created.expiresAt && shell.guestLink.guestName === null)
  ) {
    return false;
  }
  return true;
}

function GuestShareDialog({
  threadRef,
  onClose,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  // The shell row has the share before the thread loads; older servers send it on the thread only.
  const shell = useQuietThreadShell(threadRef);
  const shellShare = shell?.guestLink;
  const threadShare = useThreadGuestShare(threadRef);
  const threadUpdatedAt = useThreadUpdatedAt(threadRef);
  // Once the shell row has shown a link, this server sends them, and a row without one means the
  // link ended. The thread may not be loaded, or may be a copy that no longer updates. No row
  // proves nothing: the shell drops an old thread once its link expires, and the link stays.
  const [shellSendsLinks, setShellSendsLinks] = useState(false);
  if (shellShare != null && !shellSendsLinks) setShellSendsLinks(true);
  const activeShare: ThreadGuestShareSummary | null =
    shellShare ?? (shell !== null && shellSendsLinks ? null : threadShare);
  const canCreate = useAtomValue(
    serverEnvironment.createGuestShare.permissionAtom(threadRef.environmentId),
  );
  const createGuestShare = useAtomCommand(serverEnvironment.createGuestShare, {
    reportFailure: false,
  });
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    target: {
      target: "guest link",
      unavailableMessage: msg("Clipboard API is unavailable while copying guest link."),
      failureMessage: msg("Failed to copy guest link to the clipboard."),
    },
  });
  const [state, setState] = useState<CreateState>({ status: "idle" });
  const [stopping, setStopping] = useState(false);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const createdExpired = useHostDeadlinePassed(
    threadRef.environmentId,
    state.status === "created" ? Date.parse(state.share.expiresAt) : null,
  );
  const createdLink =
    state.status === "created" &&
    !createdExpired &&
    isCreatedShareCurrent({
      created: state.share,
      threadShare,
      threadUpdatedAt,
      shell,
      shellSendsLinks,
    })
      ? state
      : null;

  const create = async () => {
    if (stopping) return;
    setState({ status: "creating" });
    const result = await createGuestShare({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId },
    });
    if (result._tag === "Success") {
      setState({ status: "created", url: result.value.url, share: result.value.share });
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
      {/* The first control can be Stop sharing, so a second Enter from the command palette must not land on it. */}
      <DialogPopup className="max-w-lg" initialFocus={cancelRef}>
        <DialogHeader>
          <DialogTitle>
            <T>Share with guest</T>
          </DialogTitle>
          <DialogDescription>
            <T>
              The guest sees the thread as you do, including command output and the agent&apos;s
              reasoning. Each message they send waits for you.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          {activeShare !== null ? (
            <div className="flex items-center justify-between gap-2 text-sm">
              <span className="flex min-w-0 items-center gap-1.5">
                <UserIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
                <GuestShareStatus environmentId={threadRef.environmentId} share={activeShare} />
              </span>
              <StopSharingButton
                threadRef={threadRef}
                variant="destructive-outline"
                disabled={state.status === "creating"}
                onStoppingChange={setStopping}
                onStopped={() => setState({ status: "idle" })}
              />
            </div>
          ) : null}
          {createdLink !== null ? (
            <div className="flex items-center gap-2">
              <Input
                readOnly
                aria-label={gt`Guest link`}
                value={createdLink.url}
                onFocus={(event) => event.currentTarget.select()}
              />
              <Button size="sm" variant="outline" onClick={() => copyToClipboard(createdLink.url)}>
                {isCopied ? <CheckIcon /> : <CopyIcon />}
                {isCopied ? gt`Copied` : gt({ context: "verb, copy the link" })`Copy`}
              </Button>
            </div>
          ) : (
            <p className="text-muted-foreground text-sm">
              {activeShare !== null
                ? gt`A new link ends the current one.`
                : gt`The link works once and expires in 24 hours.`}
            </p>
          )}
          {state.status === "failed" ? (
            <p role="alert" className="text-destructive text-xs">
              {state.message}
            </p>
          ) : null}
        </DialogPanel>
        <DialogFooter>
          {createdLink !== null ? (
            <Button size="sm" onClick={onClose}>
              <T context="button that closes the dialog">Done</T>
            </Button>
          ) : (
            <>
              <Button
                ref={cancelRef}
                variant="outline"
                size="sm"
                onClick={onClose}
                disabled={state.status === "creating"}
              >
                <T>Cancel</T>
              </Button>
              <Button
                size="sm"
                onClick={() => void create()}
                disabled={!canCreate || stopping || state.status === "creating"}
              >
                {state.status === "creating" ? gt`Creating...` : gt`Create link`}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

/** Ends the thread's guest link: the header, the share dialog, and Settings all stop it here. */
export function StopSharingButton({
  threadRef,
  size = "xs",
  variant = "ghost-muted",
  disabled = false,
  onStoppingChange,
  onStopped,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly size?: ButtonSize;
  readonly variant?: ButtonVariant;
  readonly disabled?: boolean;
  readonly onStoppingChange?: (stopping: boolean) => void;
  readonly onStopped?: () => void;
}) {
  const canOperate = useEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope);
  const closeGuestShare = useOrchestrationCommand(threadEnvironment.closeGuestShare, {
    label: "stop guest share",
  });
  const [closing, setClosing] = useState(false);
  return (
    <Button
      size={size}
      variant={variant}
      disabled={disabled || closing || !canOperate}
      onClick={async () => {
        setClosing(true);
        onStoppingChange?.(true);
        const result = await closeGuestShare({
          environmentId: threadRef.environmentId,
          input: { threadId: threadRef.threadId },
        });
        setClosing(false);
        onStoppingChange?.(false);
        if (result._tag === "Success") onStopped?.();
      }}
    >
      <T>Stop sharing</T>
    </Button>
  );
}

/** Header status for a shared thread, with the way to end the share. */
export function GuestShareIndicator({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const share = useThreadGuestShare(threadRef);
  if (share === null) return null;
  return (
    <div className="flex shrink-0 items-center gap-1 text-muted-foreground text-xs">
      <UserIcon aria-hidden className="size-3.5" />
      <GuestShareStatus environmentId={threadRef.environmentId} share={share} />
      <StopSharingButton threadRef={threadRef} />
    </div>
  );
}

export function GuestShareStatus({
  environmentId,
  share,
}: {
  readonly environmentId: EnvironmentId;
  readonly share: ThreadGuestShareSummary;
}) {
  const gt = useGT();
  const expired = useHostDeadlinePassed(environmentId, Date.parse(share.expiresAt));
  // The share stays on the thread after it expires, until the owner clears it.
  if (expired) {
    return (
      <span>
        <T>Guest link expired</T>
      </span>
    );
  }
  return (
    <span>
      {share.guestName !== null
        ? gt`${{ guestName: share.guestName }} is a guest`
        : gt`Guest link active`}
    </span>
  );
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
  const guestName = share.guestName ?? gt`Guest`;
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
