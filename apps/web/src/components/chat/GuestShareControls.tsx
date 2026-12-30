import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { guestLinkIgnoredViewOnly } from "@t3tools/client-runtime/state/guest-share";
import { canTakeHandoff } from "@t3tools/client-runtime/state/peerLinks";
import type { EnvironmentThreadStructure } from "@t3tools/client-runtime/state/shell";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type {
  EnvironmentId,
  GuestMessageId,
  GuestShareId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  type GuestShareAccess,
  guestShareAccess,
  pendingGuestMessageCount,
  type ThreadGuestShare,
} from "@t3tools/contracts/guestShare";
import { msg, T, useGT, plural, part, Var } from "gt-react";
import { CheckIcon, CopyIcon, UserIcon } from "lucide-react";
import { useState } from "react";
import * as Atom from "effect/reactivity/Atom";

import { readLinkState } from "~/cloud/linkEnvironmentAtoms";
import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { useDeadlinePassed } from "~/hooks/useDeadline";
import { useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import { useEnvironmentScope } from "~/state/session";
import { canMoveThreadsAtom, threadHandoffEnvironment } from "~/state/threadHandoff";
import { environmentThreadDetails, threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import { cn } from "~/lib/utils";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import { DialogWindow } from "../DialogWindow";
import { Button } from "../ui/button";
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
import { Radio, RadioGroup } from "../ui/radio-group";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { useAssetUrls } from "~/assets/assetUrls";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { type ChatFileAttachment, isImageAttachment } from "../../types";
import { buildExpandedImagePreview, type ExpandedImagePreview } from "./ExpandedImagePreview";
import { GuestMessageAttachments } from "./GuestMessageAttachments";
import { GuestMessageName, guestBubbleClassName } from "./guestMessageStyle";
import { canIssueGuestLinkAtom, guestLinkDestinations } from "./guestShareAvailability";
import { guestShareDialog } from "./guestShareDialogState";
import { useHandoffProject } from "./useHandoffProject";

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
  const isOpen = () => appAtomRegistry.get(guestShareDialog.atom)?.id === request.id;
  return (
    <DialogWindow key={request.id} onWindowClosed={close}>
      <GuestShareDialog
        threadRef={request.threadRef}
        onClose={close}
        isOpen={isOpen}
        onMovePending={(pending) => guestShareDialog.hold(request, pending)}
        onMoved={(destination) => guestShareDialog.retain(request, destination)}
      />
    </DialogWindow>
  );
}

type CreateState =
  | { readonly status: "idle" }
  | { readonly status: "moving"; readonly machine: string }
  | { readonly status: "creating" }
  | {
      readonly status: "created";
      readonly url: string;
      /** A server older than access levels ignored `view` and made a `propose` link. */
      readonly olderServer: boolean;
    }
  | { readonly status: "failed"; readonly message: string };

/** The machine picker's value for the machine the thread is on now. */
const HERE = "here";

function GuestShareDialog({
  threadRef,
  onClose,
  isOpen,
  onMovePending,
  onMoved,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly onClose: () => void;
  readonly isOpen?: () => boolean;
  readonly onMovePending?: (pending: boolean) => void;
  readonly onMoved?: (destination: ScopedThreadRef) => void;
}) {
  const gt = useGT();
  const activeShare = useThreadGuestShare(threadRef);
  const canCreateHere = useAtomValue(
    serverEnvironment.createGuestShare.permissionAtom(threadRef.environmentId),
  );
  const canMove = useAtomValue(canMoveThreadsAtom(threadRef.environmentId));
  const createGuestShare = useAtomCommand(serverEnvironment.createGuestShare, {
    reportFailure: false,
  });
  const readDestination = useAtomCommand(readLinkState, { reportFailure: false });
  const startHandoff = useAtomCommand(threadHandoffEnvironment.start, { reportFailure: false });
  const closeGuestShare = useOrchestrationCommand(threadEnvironment.closeGuestShare, {
    label: "stop guest share",
  });
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    target: {
      target: "guest link",
      unavailableMessage: msg("Clipboard API is unavailable while copying guest link."),
      failureMessage: msg("Failed to copy guest link to the clipboard."),
    },
  });
  const [state, setState] = useState<CreateState>({ status: "idle" });
  const [access, setAccess] = useState<GuestShareAccess>("propose");
  const [machine, setMachine] = useState<string>(HERE);
  // Where the thread went once a move succeeded, so trying again only makes the link there.
  const [moved, setMoved] = useState<{
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly label: string;
  } | null>(null);
  const movedTo = moved?.environmentId ?? threadRef.environmentId;
  const canIssueMoved = useAtomValue(canIssueGuestLinkAtom(movedTo));
  const canCreate = moved === null ? canCreateHere : canIssueMoved;
  // Asked only when this client can move the thread; each read asks every linked machine.
  const targets = useEnvironmentQuery(
    canMove
      ? threadHandoffEnvironment.options({
          environmentId: threadRef.environmentId,
          input: { threadId: threadRef.threadId },
        })
      : null,
  );
  const movable = (targets.data?.options ?? []).filter(canTakeHandoff);
  const destinations = useAtomValue(
    guestLinkDestinations(movable.map((option) => option.environmentId)),
  );
  const machines = movable.filter((option) => destinations.has(option.environmentId));
  const target =
    machine === HERE ? undefined : machines.find((option) => option.environmentId === machine);
  // Still named when it stops qualifying (for example, a dropped connection).
  const picked =
    target ??
    (machine === HERE ? undefined : movable.find((option) => option.environmentId === machine));
  const needsProject = moved === null && target?.projectSelectionRequired === true;
  const busy = state.status === "moving" || state.status === "creating";
  const project = useHandoffProject(
    threadRef,
    target?.environmentId,
    needsProject,
    busy,
    target?.projectChoices,
  );

  /** What a failed command reports, or null when it was interrupted and nothing is shown. */
  const failureText = (result: AtomCommandResult<unknown, unknown>, fallback: string) => {
    if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return null;
    const error = squashAtomCommandFailure(result);
    return error instanceof Error ? error.message : fallback;
  };
  const showFailure = (message: string | null) =>
    setState(message === null ? { status: "idle" } : { status: "failed", message });

  const issueLink = async (environmentId: EnvironmentId, threadId: ThreadId) => {
    setState({ status: "creating" });
    const result = await createGuestShare({ environmentId, input: { threadId, access } });
    if (result._tag !== "Success") return result;
    setState({
      status: "created",
      url: result.value.url,
      olderServer: guestLinkIgnoredViewOnly(access, result.value.share),
    });
    return null;
  };

  const issueMovedLink = async (destination: NonNullable<typeof moved>) => {
    const failure = await issueLink(destination.environmentId, destination.threadId);
    if (failure === null) return;
    const reason = failureText(failure, gt`Could not create a guest link.`);
    showFailure(
      reason === null
        ? null
        : gt`The thread moved to ${{ machine: destination.label }}, but no link was made there: ${{ reason }}`,
    );
  };

  // A link is made only where the thread ends up: after a move that succeeded, on that machine.
  // A move that fails or is still under way makes no link, here or there.
  const create = async (projectId?: ProjectId) => {
    const couldNotCreate = gt`Could not create a guest link.`;
    if (moved !== null) {
      if (!appAtomRegistry.get(canIssueGuestLinkAtom(moved.environmentId))) {
        showFailure(couldNotCreate);
        return;
      }
      await issueMovedLink(moved);
      return;
    }
    if (machine === HERE) {
      const failure = await issueLink(threadRef.environmentId, threadRef.threadId);
      if (failure !== null) showFailure(failureText(failure, couldNotCreate));
      return;
    }
    // Checked again now: the move comes first, so a machine that would refuse the link must not
    // get the thread.
    if (target === undefined || !appAtomRegistry.get(canIssueGuestLinkAtom(target.environmentId))) {
      showFailure(couldNotCreate);
      return;
    }
    const machineLabel = target.label;
    setState({ status: "moving", machine: machineLabel });
    const link = await readDestination({ target: { environmentId: target.environmentId } });
    // Leaving the thread closes the dialog, so the one-time link would never be seen.
    if (isOpen?.() === false) return;
    if (link._tag !== "Success") {
      showFailure(failureText(link, couldNotCreate));
      return;
    }
    if (
      !link.value?.tunnelHostname ||
      link.value.linkRevoked ||
      link.value.reachability?.status === "unreachable"
    ) {
      showFailure(gt`${{ environment: machineLabel }}'s T3 Connect is offline`);
      return;
    }
    // Read now: a guest can write while the destination answers. Servers older than access levels
    // move the thread anyway, and its owner could no longer send the message.
    const sourceThread = appAtomRegistry.get(environmentThreadDetails.quietThreadAtom(threadRef));
    if (sourceThread === null) {
      showFailure(couldNotCreate);
      return;
    }
    const sourceShare = selectGuestShare(sourceThread);
    if (pendingGuestMessageCount(sourceShare) > 0) {
      showFailure(gt`Send or dismiss the waiting guest messages, then move the thread.`);
      return;
    }
    // Moving the thread triggers a route navigation to the destination; hold the dialog open
    // across the handoff so the owner still sees the one-time link created there.
    onMovePending?.(true);
    const handoff = await startHandoff({
      environmentId: threadRef.environmentId,
      input: {
        threadId: threadRef.threadId,
        environmentId: target.environmentId,
        ...(projectId === undefined ? {} : { projectId }),
      },
    });
    if (handoff._tag !== "Success") {
      onMovePending?.(false);
      showFailure(
        failureText(handoff, gt`Could not move the thread to ${{ machine: machineLabel }}.`),
      );
      return;
    }
    if (handoff.value.state !== "departed") {
      onMovePending?.(false);
      showFailure(
        gt`The thread has not finished moving to ${{ machine: machineLabel }}, so no link was made. Share it from there once it arrives.`,
      );
      return;
    }
    const destination = {
      environmentId: handoff.value.environmentId,
      threadId: handoff.value.threadId,
      label: machineLabel,
    };
    // A server older than access levels leaves the old copy's link working. A newer one does nothing.
    if (sourceShare !== null) {
      await closeGuestShare({
        environmentId: threadRef.environmentId,
        input: { threadId: threadRef.threadId, shareId: sourceShare.id },
      });
    }
    onMoved?.(scopeThreadRef(destination.environmentId, destination.threadId));
    onMovePending?.(false);
    if (isOpen?.() === false) return;
    setMoved(destination);
    await issueMovedLink(destination);
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>
            <T>Share with guest</T>
          </DialogTitle>
          <DialogDescription>
            <T>
              The guest sees the thread as you do, including command output and the agent&apos;s
              reasoning. Only you can change who it is shared with or stop sharing.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col gap-4">
            {state.status === "created" ? (
              <>
                <div className="flex items-center gap-2">
                  <Input
                    data-broadcast-field
                    readOnly
                    aria-label={gt`Guest link`}
                    value={state.url}
                    onFocus={(event) => event.currentTarget.select()}
                  />
                  <Button size="sm" variant="outline" onClick={() => copyToClipboard(state.url)}>
                    {isCopied ? <CheckIcon /> : <CopyIcon />}
                    {isCopied ? gt`Copied` : gt({ context: "verb, copy the link" })`Copy`}
                  </Button>
                </div>
                {state.olderServer ? (
                  <p className="text-muted-foreground text-xs">
                    <T>
                      This machine runs an older T3 Code, so the guest can also propose messages;
                      each waits for you.
                    </T>
                  </p>
                ) : null}
              </>
            ) : (
              <>
                <RadioGroup
                  aria-label={gt`What the guest can do`}
                  value={access}
                  onValueChange={(value) => setAccess(value as GuestShareAccess)}
                >
                  <label className="flex items-start gap-2.5 text-sm">
                    <Radio className="mt-0.5" value="propose" disabled={busy} />
                    <span className="flex min-w-0 flex-col gap-0.5">
                      <span className="font-medium">
                        <T context="guest link access level">Can propose</T>
                      </span>
                      <span className="text-muted-foreground text-xs">
                        <T>Each message they send waits for you to send or dismiss.</T>
                      </span>
                    </span>
                  </label>
                  <label className="flex items-start gap-2.5 text-sm">
                    <Radio className="mt-0.5" value="view" disabled={busy} />
                    <span className="flex min-w-0 flex-col gap-0.5">
                      <span className="font-medium">
                        <T context="guest link access level">Can view</T>
                      </span>
                      <span className="text-muted-foreground text-xs">
                        <T>Watches the thread live. They cannot send messages.</T>
                      </span>
                    </span>
                  </label>
                </RadioGroup>
                {machines.length > 0 || machine !== HERE ? (
                  <div className="flex flex-col gap-1.5">
                    <span className="text-sm font-medium">
                      <T context="machine the shared thread runs on">Run on</T>
                    </span>
                    <Select
                      value={machine}
                      disabled={busy || moved !== null}
                      onValueChange={(value) => {
                        if (value) setMachine(value);
                      }}
                    >
                      <SelectTrigger size="sm" aria-label={gt`Machine the thread runs on`}>
                        <SelectValue>
                          {machine === HERE ? (
                            gt`This machine`
                          ) : (
                            <Var>{moved?.label ?? picked?.label ?? machine}</Var>
                          )}
                        </SelectValue>
                      </SelectTrigger>
                      <SelectPopup alignItemWithTrigger={false}>
                        <SelectItem value={HERE}>{gt`This machine`}</SelectItem>
                        {machines.map((option) => (
                          <SelectItem key={option.environmentId} value={option.environmentId}>
                            <Var>{option.label}</Var>
                          </SelectItem>
                        ))}
                      </SelectPopup>
                    </Select>
                    {target !== undefined && moved === null ? (
                      <p className="text-muted-foreground text-xs">
                        <T>
                          The thread moves there first, with its code, and this copy becomes
                          read-only. The link is made there only once the move succeeds.
                        </T>
                      </p>
                    ) : null}
                    {moved === null ? project.picker : null}
                  </div>
                ) : null}
                <p className="text-muted-foreground text-sm">
                  {activeShare !== null
                    ? gt`A new link ends the current one.`
                    : gt`The link works once and expires in 24 hours.`}
                </p>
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
          {state.status === "created" ? (
            <Button size="sm" onClick={onClose}>
              <T context="button that closes the dialog">Done</T>
            </Button>
          ) : (
            <>
              <Button variant="outline" size="sm" onClick={onClose} disabled={busy}>
                <T>Cancel</T>
              </Button>
              <Button
                size="sm"
                onClick={() => {
                  if (target !== undefined && moved === null && project.clone) {
                    project.clone((projectId) => {
                      if (isOpen?.() === false) return;
                      void create(projectId);
                    });
                  } else void create(project.projectId);
                }}
                disabled={
                  !canCreate ||
                  busy ||
                  (machine !== HERE && moved === null && !target) ||
                  (needsProject && !project.projectId && !project.clone)
                }
              >
                {state.status === "moving"
                  ? gt`Moving to ${{ machine: state.machine }}...`
                  : state.status === "creating"
                    ? gt`Creating...`
                    : machine === HERE || moved !== null
                      ? gt`Create link`
                      : gt`Move and create link`}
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
  if (share === null) return null;
  return (
    <div className="flex shrink-0 items-center gap-1 text-muted-foreground text-xs">
      <UserIcon aria-hidden className="size-3.5" />
      <GuestShareStatus share={share} />
      <StopSharingButton threadRef={threadRef} shareId={share.id} />
    </div>
  );
}

export function StopSharingButton({
  threadRef,
  shareId,
  onStopped,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly shareId: GuestShareId;
  readonly onStopped?: () => void;
}) {
  const gt = useGT();
  const canOperate = useEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope);
  const closeGuestShare = useOrchestrationCommand(threadEnvironment.closeGuestShare, {
    label: "stop guest share",
  });
  const [closing, setClosing] = useState(false);
  return (
    <Button
      size="xs"
      variant="ghost-muted"
      disabled={closing || !canOperate}
      onClick={async () => {
        setClosing(true);
        const result = await closeGuestShare({
          environmentId: threadRef.environmentId,
          input: { threadId: threadRef.threadId, shareId },
        });
        setClosing(false);
        if (result._tag === "Success") onStopped?.();
        else if (!isAtomCommandInterrupted(result)) {
          toastManager.add(
            stackedThreadToast({ type: "error", title: gt`Could not stop sharing` }),
          );
        }
      }}
    >
      <T>Stop sharing</T>
    </Button>
  );
}

function GuestShareStatus({ share }: { readonly share: ThreadGuestShare }) {
  const gt = useGT();
  const expired = useDeadlinePassed(Date.parse(share.expiresAt));
  // The share stays on the thread after it expires, until the owner clears it.
  if (expired) {
    return (
      <span>
        <T>Guest link expired</T>
      </span>
    );
  }
  const base =
    share.guestName !== null
      ? gt`${{ guestName: share.guestName }} is a guest`
      : gt`Guest link active`;
  return (
    <span>
      {guestShareAccess(share) === "view"
        ? `${base} · ${gt({ context: "guest link access level" })`Can view`}`
        : base}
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
