import { useAtomValue } from "@effect/atom-react";
import {
  GUEST_DURATION_ERROR,
  GUEST_DURATION_LABEL,
  GUEST_DURATION_UNITS,
  GUEST_DURATION_UNIT_LABEL,
  GUEST_SHARE_MODES,
  GUEST_SHARE_MODE_DESCRIPTION,
  GUEST_SHARE_MODE_LABEL,
  getGuestDirectModeHint,
  getGuestFullAccessHint,
  guestDurationMinutes,
  guestLinkMatchesRequest,
  type GuestDurationUnit,
} from "@t3tools/client-runtime/state/guest-share";
import type { EnvironmentThreadStructure } from "@t3tools/client-runtime/state/shell";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  GUEST_SHARE_DEFAULT_MINUTES,
  type ChatAttachment,
  type GuestMessageId,
  type GuestShareMode,
  type ScopedThreadRef,
  type ThreadGuestShare,
} from "@t3tools/contracts";
import { msg, T, useGT, useMessages, plural, part } from "gt-react";
import { CheckIcon, CopyIcon, UserIcon } from "lucide-react";
import { useState } from "react";
import { Atom } from "effect/reactivity";

import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { useDeadlinePassed } from "~/hooks/useDeadline";
import { useClientSettings } from "~/hooks/useSettings";
import { formatDateTimeTimestamp } from "~/timestampFormat";
import { environmentPresentations } from "~/state/presentation";
import { serverEnvironment } from "~/state/server";
import { useEnvironmentScope } from "~/state/session";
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
import { Tooltip, TooltipTrigger, TooltipPopup } from "../ui/tooltip";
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

type CreateState =
  | { readonly status: "idle" }
  | { readonly status: "creating" }
  | { readonly status: "created"; readonly url: string; readonly expiresAt: string }
  | { readonly status: "failed"; readonly message: string };

function useExpiryLabel(expiresAt: string | undefined) {
  const gt = useGT();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  if (!expiresAt) return undefined;
  return gt`Expires ${{ time: formatDateTimeTimestamp(expiresAt, timestampFormat) }}`;
}

type DurationInput = { readonly value: string; readonly unit: GuestDurationUnit };

function GuestDurationPicker({
  duration,
  onChange,
  disabled,
  invalid,
}: {
  readonly duration: DurationInput;
  readonly onChange: (duration: DurationInput) => void;
  readonly disabled: boolean;
  readonly invalid: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const presets = [
    { value: "15", unit: "minutes", label: gt`15 min` },
    { value: "1", unit: "hours", label: gt`1 hour` },
    { value: "24", unit: "hours", label: gt`24 hours` },
    { value: "7", unit: "days", label: gt`7 days` },
  ] as const;
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <label className="text-sm font-medium" htmlFor="guest-duration">
          {m(GUEST_DURATION_LABEL)}
        </label>
        <div className="flex items-center gap-2">
          <div className="w-20">
            <Input
              id="guest-duration"
              inputMode="numeric"
              dir="ltr"
              value={duration.value}
              disabled={disabled}
              aria-invalid={invalid}
              aria-describedby={invalid ? "guest-duration-error" : undefined}
              onChange={(event) => onChange({ ...duration, value: event.currentTarget.value })}
            />
          </div>
          <Select<GuestDurationUnit>
            value={duration.unit}
            disabled={disabled}
            onValueChange={(unit) => unit && onChange({ ...duration, unit })}
          >
            <SelectTrigger size="sm" aria-label={gt`Duration unit`}>
              <SelectValue>{m(GUEST_DURATION_UNIT_LABEL[duration.unit])}</SelectValue>
            </SelectTrigger>
            <SelectPopup>
              {GUEST_DURATION_UNITS.map((unit) => (
                <SelectItem key={unit} value={unit}>
                  {m(GUEST_DURATION_UNIT_LABEL[unit])}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </div>
      </div>
      <div className="flex flex-wrap justify-end gap-1.5">
        {presets.map(({ label, value, unit }) => {
          const selected = duration.value === value && duration.unit === unit;
          return (
            <Button
              key={label}
              size="xs"
              variant={selected ? "secondary" : "outline"}
              aria-pressed={selected}
              disabled={disabled}
              onClick={() => onChange({ value, unit })}
            >
              {label}
            </Button>
          );
        })}
      </div>
      {invalid ? (
        <p role="alert" id="guest-duration-error" className="text-xs text-destructive">
          {m(GUEST_DURATION_ERROR)}
        </p>
      ) : null}
    </div>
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
  const activeShare = useThreadGuestShare(threadRef);
  const config = useAtomValue(environmentPresentations.serverConfigsAtom, (configs) =>
    configs.get(threadRef.environmentId),
  );
  const supportsModes = config?.supportsGuestShareModes === true;
  const supportsOptions = supportsModes && config?.supportsGuestShareOptions === true;
  const runtimeMode = useAtomValue(
    environmentThreadDetails.quietThreadAtom(threadRef),
    (thread) => thread?.projection.thread.runtimeMode,
  );
  const canOperate = useEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope);
  const directHint = getGuestDirectModeHint(canOperate, runtimeMode);
  const canShareFullAccess = useAtomValue(
    serverEnvironment.createGuestShare.permissionAtom(threadRef.environmentId, {
      threadId: threadRef.threadId,
      mode: "full-access",
    }),
  );
  const fullAccessHint = getGuestFullAccessHint(canShareFullAccess, runtimeMode);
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
  const [mode, setMode] = useState<GuestShareMode>("review");
  const [duration, setDuration] = useState<DurationInput>({ value: "24", unit: "hours" });
  const durationMinutes = guestDurationMinutes(duration.value, duration.unit);
  const expiryLabel = useExpiryLabel(
    state.status === "created" ? state.expiresAt : activeShare?.expiresAt,
  );
  const canSubmit =
    canCreate &&
    state.status !== "creating" &&
    durationMinutes !== null &&
    (supportsOptions || durationMinutes === GUEST_SHARE_DEFAULT_MINUTES) &&
    (supportsModes || mode === "review") &&
    (mode !== "direct" || directHint === undefined) &&
    (mode !== "full-access" || (supportsOptions && fullAccessHint === undefined));

  const create = async () => {
    if (!canSubmit) return;
    setState({ status: "creating" });
    const result = await createGuestShare({
      environmentId: threadRef.environmentId,
      input: {
        threadId: threadRef.threadId,
        ...(supportsModes ? { mode } : {}),
        ...(supportsOptions ? { durationMinutes } : {}),
      },
    });
    if (result._tag === "Success") {
      if (!guestLinkMatchesRequest(result.value.share, mode, durationMinutes)) {
        setState({
          status: "failed",
          message: gt`The host did not apply your link settings. Update the host and try again.`,
        });
        return;
      }
      setState({
        status: "created",
        url: result.value.url,
        expiresAt: result.value.share.expiresAt,
      });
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
              Guests can see this thread, including files, command output and the agent&apos;s
              reasoning.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          {state.status === "created" || !supportsModes ? (
            <p className="mb-3 text-sm">
              <span className="font-medium">{m(GUEST_SHARE_MODE_LABEL[mode])}</span>
              {" · "}
              {m(GUEST_SHARE_MODE_DESCRIPTION[mode])}
            </p>
          ) : (
            <div className="mb-4">
              <RadioGroup
                aria-label={gt`Guest access`}
                value={mode}
                onValueChange={(value) => setMode(value as GuestShareMode)}
                disabled={state.status === "creating"}
              >
                {GUEST_SHARE_MODES.map((option) => {
                  if (option === "full-access" && !supportsOptions) return null;
                  const hint =
                    option === "direct"
                      ? directHint
                      : option === "full-access"
                        ? fullAccessHint
                        : undefined;
                  return (
                    <label
                      key={option}
                      className={cn(
                        "flex items-start gap-3 rounded-lg border px-3 py-2",
                        mode !== option
                          ? "border-border"
                          : option === "full-access"
                            ? "border-warning/50 bg-warning-surface"
                            : "border-primary bg-muted/50",
                        hint ? "cursor-not-allowed" : "cursor-pointer",
                      )}
                    >
                      <span className="mt-0.5 flex">
                        <Radio value={option} disabled={hint !== undefined} />
                      </span>
                      <span className="min-w-0">
                        <span className="block text-sm font-medium">
                          {m(GUEST_SHARE_MODE_LABEL[option])}
                        </span>
                        <span className="block text-xs text-muted-foreground">
                          {m(hint ?? GUEST_SHARE_MODE_DESCRIPTION[option])}
                        </span>
                      </span>
                    </label>
                  );
                })}
              </RadioGroup>
            </div>
          )}
          {supportsOptions && state.status !== "created" ? (
            <GuestDurationPicker
              duration={duration}
              onChange={setDuration}
              disabled={state.status === "creating"}
              invalid={durationMinutes === null}
            />
          ) : null}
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
              <p className="text-xs text-muted-foreground">{expiryLabel}</p>
            </>
          ) : (
            <p className="text-muted-foreground text-xs">
              {activeShare !== null ? (
                <>
                  <span className="block">
                    {m(GUEST_SHARE_MODE_LABEL[activeShare.mode ?? "review"])} · {expiryLabel}
                  </span>
                  {gt`A new link ends the current one.`}
                </>
              ) : supportsOptions ? (
                gt`The link works once in one browser.`
              ) : (
                gt`The link works once and expires in 24 hours.`
              )}
            </p>
          )}
          {state.status === "failed" ? (
            <p role="alert" className="text-destructive text-xs">
              {state.message}
            </p>
          ) : null}
        </DialogPanel>
        <DialogFooter>
          {state.status === "created" ? (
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
              <Button
                size="sm"
                variant={mode === "full-access" ? "warning-outline" : "default"}
                onClick={() => void create()}
                disabled={!canSubmit}
              >
                {state.status === "creating"
                  ? gt`Creating...`
                  : mode === "full-access"
                    ? gt`Create full access link`
                    : gt`Create link`}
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
  const gt = useGT();
  const m = useMessages();
  const expired = useDeadlinePassed(Date.parse(share.expiresAt));
  const expiryLabel = useExpiryLabel(share.expiresAt);
  // The share stays on the thread after it expires, until the owner clears it.
  if (expired) {
    return (
      <span>
        <T>Guest link expired</T>
      </span>
    );
  }
  return (
    <Tooltip>
      <TooltipTrigger render={<span />}>
        {share.guestName !== null
          ? gt`${{ guestName: share.guestName }} is a guest`
          : gt`Guest link active`}
        {" · "}
        {m(GUEST_SHARE_MODE_LABEL[share.mode ?? "review"])}
      </TooltipTrigger>
      <TooltipPopup>{expiryLabel}</TooltipPopup>
    </Tooltip>
  );
}

/**
 * In review mode, messages wait at the end of the timeline for the owner to send or dismiss.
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
