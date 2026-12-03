import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { PluginCardError } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { useGT } from "gt-react";
import {
  BanIcon,
  CheckIcon,
  CircleAlertIcon,
  ClockIcon,
  HistoryIcon,
  MessageSquareReplyIcon,
  MessageSquareTextIcon,
  RotateCcwIcon,
  SendIcon,
  SplitIcon,
  SquareTerminalIcon,
  TriangleAlertIcon,
  type LucideIcon,
} from "lucide-react";
import {
  use,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";

import { TimelineRowCtx } from "~/components/chat/timelineRowContext";
import { WorkLogRow } from "~/components/chat/WorkLog";
import { jarvisTellPrompt } from "~/components/jarvis/jarvisTell";
import { Button, InlineButton } from "~/components/ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { useComposerDraftStore } from "~/composerDraftStore";
import { useComposerHandleContext } from "~/composerHandleContext";
import { cn } from "~/lib/utils";
import { runPluginCardAction } from "~/rpc/pluginCards";
import { useAtomCommand } from "~/state/use-atom-command";
import { formatDayAwareTimestamp } from "~/timestampFormat";
import { PluginCardShell } from "../../core/PluginCardShell";
import type { PluginCardRendererProps } from "../../core/types";
import { usePluginThreadCards } from "../../core/usePluginCards";
import { withUniqueKeys } from "../shared/cardFormat.logic";
import {
  isLeadProposal,
  jarvisActionId,
  jarvisCardView,
  jarvisEffectKey,
  jarvisKindKey,
  jarvisOutcomeNeedsFollowUp,
  jarvisPrimaryKey,
  jarvisReceipt,
  suggestedOptionIndex,
  type JarvisKindKey,
  type JarvisReceipt,
  type JarvisReceiptLabelKey,
} from "./jarvisCard.logic";

export const JARVIS_CANCEL_HOLD_MS = 5000;

const KIND_ICONS = {
  "review-reply": MessageSquareReplyIcon,
  reply: SquareTerminalIcon,
  continue: SquareTerminalIcon,
  stop: SquareTerminalIcon,
  jump: SquareTerminalIcon,
  "retry-pipeline": RotateCcwIcon,
  fallback: SplitIcon,
} as const satisfies Record<JarvisKindKey, LucideIcon>;

const RECEIPT_ICONS = {
  posted: MessageSquareReplyIcon,
  delivered: CheckIcon,
  failed: TriangleAlertIcon,
  unknown: CircleAlertIcon,
  refused: BanIcon,
  "let-go": BanIcon,
  expired: HistoryIcon,
} as const satisfies Record<JarvisReceiptLabelKey, LucideIcon>;

const isPluginCardError = Schema.is(PluginCardError);
const SHORTCUT_OPTIONS = 3;
const FOLD_TRANSITION =
  "grid min-w-0 transition-[grid-template-rows,opacity] duration-150 ease-out motion-reduce:transition-none";

type Pending = { readonly action: "confirm" | "cancel"; readonly effectHash: string };
type Hold = { readonly actionId: string; readonly effectHash: string };
type Failure = {
  readonly message: string;
  readonly outcomeUnknown: boolean;
  readonly effectHash: string;
  readonly updatedAt: string;
};

export function JarvisProposalCard({
  card,
  threadRef,
}: PluginCardRendererProps<"jarvis.proposal">) {
  const gt = useGT();
  const { timestampFormat } = use(TimelineRowCtx);
  const composer = useComposerHandleContext();
  const threadCards = usePluginThreadCards(threadRef)?.cards ?? [];
  const runAction = useAtomCommand(runPluginCardAction, { reportFailure: false });
  const jarvis = card.data.card;
  const proposed = jarvis.state === "proposed";
  const kindKey = jarvisKindKey(jarvis.kind);
  const suggested = suggestedOptionIndex(card);

  const [pendingState, setPending] = useState<Pending | null>(null);
  const [holdState, setHold] = useState<Hold | null>(null);
  const [failure, setFailure] = useState<Failure | null>(null);
  const [picked, setPicked] = useState<{ effectHash: string; index: number } | null>(null);
  // State alone lets a fast double click start a second request before the disabled render lands.
  const inFlight = useRef(false);
  const restoreFocus = useRef(false);
  const cardRef = useRef<HTMLDivElement>(null);
  const receiptRef = useRef<HTMLDivElement>(null);

  const pending =
    pendingState !== null && pendingState.effectHash === jarvis.effectHash
      ? pendingState.action
      : null;
  const hold =
    holdState !== null && proposed && holdState.effectHash === jarvis.effectHash ? holdState : null;
  const local = { pending, heldCancel: hold !== null };
  const view = jarvisCardView(card, local);
  const receipt = jarvisReceipt(card, local);
  const needsFollowUp = jarvisOutcomeNeedsFollowUp(card);
  const folded = view === "receipt" && !needsFollowUp;
  const selected =
    picked !== null && picked.effectHash === jarvis.effectHash ? picked.index : suggested;
  const offPick = selected !== null && selected !== suggested;
  const activeFailure = proposed && failure?.effectHash === jarvis.effectHash ? failure : null;
  const awaitingOutcome =
    activeFailure !== null &&
    activeFailure.outcomeUnknown &&
    activeFailure.updatedAt === card.updatedAt;
  const busy = pending !== null || awaitingOutcome || view !== "decide";
  const confirmId = jarvisActionId(card, "confirm");
  const cancelId = jarvisActionId(card, "cancel");

  const run = (action: "confirm" | "cancel", actionId: string) => {
    inFlight.current = true;
    setFailure(null);
    setPending({ action, effectHash: jarvis.effectHash });
    void runAction({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId, cardId: card.id, actionId },
    }).then((result) => {
      inFlight.current = false;
      // Success only means Jarvis answered; the card stream moves the card on.
      if (result._tag === "Success") return;
      setPending(null);
      if (isAtomCommandInterrupted(result)) return;
      const error = squashAtomCommandFailure(result);
      setFailure({
        message:
          error instanceof Error && error.message.trim().length > 0
            ? error.message
            : gt("The action couldn't be run."),
        outcomeUnknown: isPluginCardError(error) && error.reason === "jarvis-outcome-unknown",
        effectHash: jarvis.effectHash,
        updatedAt: card.updatedAt,
      });
    });
  };

  const confirm = () => {
    if (inFlight.current || busy || offPick || confirmId === null) return;
    run("confirm", confirmId);
  };

  const cancel = () => {
    if (inFlight.current || busy || cancelId === null) return;
    setFailure(null);
    setHold({ actionId: cancelId, effectHash: jarvis.effectHash });
  };

  const undo = () => {
    restoreFocus.current = true;
    setHold(null);
  };

  const sendHeldCancel = useEffectEvent((actionId: string) => {
    setHold(null);
    if (inFlight.current) return;
    run("cancel", actionId);
  });

  const heldActionId = hold?.actionId ?? null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancel is final in Jarvis, so it is held for Undo and dropped on unmount, on a new effect hash or once the card leaves proposed
  useEffect(() => {
    if (heldActionId === null) return;
    const timer = window.setTimeout(() => sendHeldCancel(heldActionId), JARVIS_CANCEL_HOLD_MS);
    return () => window.clearTimeout(timer);
  }, [heldActionId]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps keyboard focus on the visible half when the card folds into its receipt or unfolds on Undo
  useLayoutEffect(() => {
    if (folded) {
      if (cardRef.current?.contains(document.activeElement)) receiptRef.current?.focus();
    } else if (restoreFocus.current) {
      restoreFocus.current = false;
      cardRef.current?.focus();
    }
  }, [folded]);

  const tell = (request?: string) => {
    const draft = useComposerDraftStore.getState().getComposerDraft(threadRef)?.prompt ?? "";
    const prompt = jarvisTellPrompt({ title: jarvis.title, source: jarvis.source }, request, draft);
    // The composer reads its prompt from the draft store; the handle only owns cursor and focus.
    useComposerDraftStore.getState().setPrompt(threadRef, prompt);
    const handle = composer?.current;
    if (!handle) return;
    handle.resetCursorState({ prompt, cursor: prompt.length });
    window.requestAnimationFrame(() => handle.focusAtEnd());
  };

  const pickFromKey = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.metaKey || event.ctrlKey || event.altKey || busy) return;
    const digit = Number.parseInt(event.key, 10);
    if (Number.isNaN(digit) || digit < 1 || digit > SHORTCUT_OPTIONS) return;
    if (digit > jarvis.options.length) return;
    event.preventDefault();
    setPicked({ effectHash: jarvis.effectHash, index: digit - 1 });
  };

  const typeLabel = kindTypeLabel(kindKey, gt);
  const KindIcon = KIND_ICONS[kindKey];
  const iconTone =
    jarvis.state === "failed"
      ? "text-destructive-foreground"
      : proposed || jarvis.state === "ambiguous"
        ? "text-warning-foreground"
        : "text-muted-foreground";
  const labelTone = proposed ? "text-foreground" : "text-muted-foreground";
  const formatAt = (iso: string) => formatDayAwareTimestamp(iso, timestampFormat) || iso;
  const lead = isLeadProposal(card, threadCards);

  return (
    <div className="min-w-0">
      <div
        className={cn(
          FOLD_TRANSITION,
          folded ? "grid-rows-[0fr] opacity-0" : "grid-rows-[1fr] opacity-100",
        )}
        inert={folded}
        data-jarvis-fold="card"
      >
        <div ref={cardRef} tabIndex={-1} className="min-h-0 overflow-hidden outline-none">
          <PluginCardShell
            label={typeLabel}
            title={
              <span className="inline-flex min-w-0 items-center gap-1.5">
                <KindIcon aria-hidden className={cn("size-3.5 shrink-0", iconTone)} />
                <span className={cn("shrink-0", labelTone)}>{typeLabel}</span>
                <span className="truncate font-normal text-muted-foreground">{jarvis.source}</span>
              </span>
            }
            actions={
              <time
                dateTime={jarvis.proposedAt}
                className="text-xs font-normal tabular-nums text-muted-foreground"
              >
                {formatAt(jarvis.proposedAt)}
              </time>
            }
          >
            <div className="px-3 pb-2.5">
              <p className="text-sm text-foreground/85 wrap-anywhere">{jarvis.title}</p>
              {jarvis.context === null ? null : (
                <div className="mt-2 border-t border-border/60 pt-2.5">
                  <p className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
                    <span className="shrink-0 font-medium text-foreground/80">
                      {jarvis.context.author}
                    </span>
                    {jarvis.context.location === null ? null : (
                      <>
                        <span aria-hidden>·</span>
                        <span className="min-w-0 truncate font-mono">
                          {jarvis.context.location}
                        </span>
                      </>
                    )}
                    <span aria-hidden>·</span>
                    <time dateTime={jarvis.context.at} className="shrink-0 tabular-nums">
                      {formatAt(jarvis.context.at)}
                    </time>
                  </p>
                  <p className="mt-1 text-sm whitespace-pre-wrap text-foreground/85 wrap-anywhere">
                    {jarvis.context.text}
                  </p>
                </div>
              )}
              {jarvis.options.length === 0 || needsFollowUp ? null : (
                <div
                  role="group"
                  aria-label={gt("Answers")}
                  className="mt-2.5 flex flex-wrap items-center gap-1.5"
                  onKeyDown={pickFromKey}
                >
                  {withUniqueKeys(jarvis.options, (option) => option.label).map(
                    ({ key, item: option }, index) => {
                      const chip = (
                        <Button
                          key={key}
                          type="button"
                          variant="outline"
                          size="sm-multiline"
                          className="max-w-full text-start wrap-anywhere"
                          disabled={busy}
                          aria-pressed={selected === index}
                          data-pressed={selected === index ? "" : undefined}
                          aria-keyshortcuts={
                            index < SHORTCUT_OPTIONS ? String(index + 1) : undefined
                          }
                          onClick={() => setPicked({ effectHash: jarvis.effectHash, index })}
                        >
                          {selected === index ? <CheckIcon aria-hidden /> : null}
                          {option.label}
                        </Button>
                      );
                      return option.description === null ? (
                        chip
                      ) : (
                        <Tooltip key={key}>
                          <TooltipTrigger render={chip} />
                          <TooltipPopup side="top">{option.description}</TooltipPopup>
                        </Tooltip>
                      );
                    },
                  )}
                  <Button type="button" variant="ghost-muted" size="sm" onClick={() => tell()}>
                    {gt("Something else…")}
                  </Button>
                </div>
              )}
              <div className="mt-2.5 border-t border-border/60 pt-2.5">
                <p className="text-xs text-muted-foreground">
                  {jarvisEffectKey(jarvis.kind) === "your-reply"
                    ? gt("Your reply")
                    : gt("What runs")}
                </p>
                <p
                  data-jarvis-effect
                  className={cn(
                    "mt-1 whitespace-pre-wrap wrap-anywhere",
                    jarvisEffectKey(jarvis.kind) === "your-reply"
                      ? "text-sm leading-relaxed text-foreground"
                      : "font-mono text-xs text-secondary-label",
                  )}
                >
                  {jarvis.effectText}
                </p>
              </div>
              {jarvis.reason === null ? null : (
                <p className="mt-2.5 text-sm text-foreground wrap-anywhere">{jarvis.reason}</p>
              )}
              <p className="mt-0.5 text-xs text-secondary-label wrap-anywhere">{jarvis.ask}</p>
              <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
                {needsFollowUp ? null : (
                  <>
                    <Button
                      type="button"
                      size="sm"
                      variant={lead ? "default" : "outline"}
                      disabled={busy || offPick || confirmId === null}
                      onClick={confirm}
                    >
                      {primaryLabel(jarvis.kind, gt)}
                    </Button>
                    {offPick && selected !== null ? (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        onClick={() =>
                          tell(`Answer "${jarvis.options[selected]?.label ?? ""}" instead.`)
                        }
                      >
                        {gt("Ask Jarvis for this answer")}
                      </Button>
                    ) : null}
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost-muted"
                      disabled={busy || cancelId === null}
                      onClick={cancel}
                    >
                      {gt("Cancel")}
                    </Button>
                    {view === "queued" ? (
                      <DeliveryLine icon={ClockIcon} label={gt("Queued")} />
                    ) : view === "sending" ? (
                      <DeliveryLine icon={SendIcon} label={gt("Sending…")} />
                    ) : null}
                  </>
                )}
                <Button
                  type="button"
                  size="xs"
                  variant="ghost-muted"
                  className="ms-auto"
                  onClick={() => tell()}
                >
                  <MessageSquareTextIcon aria-hidden />
                  {gt("Tell Jarvis…")}
                </Button>
              </div>
              {activeFailure === null ? null : (
                <p
                  role="alert"
                  className="mt-1.5 text-xs text-destructive-foreground wrap-anywhere"
                >
                  {activeFailure.message}
                </p>
              )}
            </div>
          </PluginCardShell>
        </div>
      </div>
      <div
        role="status"
        className={cn(
          FOLD_TRANSITION,
          receipt !== null ? "grid-rows-[1fr] opacity-100" : "grid-rows-[0fr] opacity-0",
        )}
        data-jarvis-fold="receipt"
      >
        <div className="min-h-0 overflow-hidden">
          {receipt === null ? null : (
            <WorkLogRow
              ref={receiptRef}
              tabIndex={-1}
              icon={<ReceiptIcon receipt={receipt} />}
              label={<ReceiptLabel receipt={receipt} />}
              wrapLabel={receiptDetail(receipt) !== null}
              trailing={
                <>
                  {receipt.url === null ? null : (
                    <InlineButton
                      touchTarget="padded"
                      render={<a href={receipt.url} target="_blank" rel="noreferrer" />}
                    >
                      {receipt.linkLabelKey === "view-thread" ? gt("View thread") : gt("View")}
                    </InlineButton>
                  )}
                  {hold === null ? null : (
                    <InlineButton touchTarget="padded" onClick={undo}>
                      {gt("Undo")}
                    </InlineButton>
                  )}
                  <time
                    dateTime={receipt.time}
                    className="me-1 shrink-0 text-xs whitespace-nowrap tabular-nums text-muted-foreground"
                  >
                    {formatAt(receipt.time)}
                  </time>
                </>
              }
            />
          )}
        </div>
      </div>
    </div>
  );
}

function DeliveryLine({ icon: Icon, label }: { icon: LucideIcon; label: string }) {
  return (
    <span
      role="status"
      className="inline-flex min-h-6 items-center gap-1.5 ps-1 text-xs text-muted-foreground"
    >
      <Icon aria-hidden className="size-3 shrink-0" />
      {label}
    </span>
  );
}

const DETAIL_SHOWN: ReadonlySet<JarvisReceiptLabelKey> = new Set([
  "failed",
  "unknown",
  "refused",
  "expired",
]);

function ReceiptIcon({ receipt }: { receipt: JarvisReceipt }) {
  const Icon = RECEIPT_ICONS[receipt.statusLabelKey];
  return (
    <Icon
      aria-hidden
      className={cn(
        "size-4 shrink-0 stroke-2",
        // Work-log rows keep routine outcomes muted and colour only failures and warnings.
        receipt.tone === "destructive"
          ? "text-destructive-foreground"
          : receipt.tone === "warning"
            ? "text-warning-foreground"
            : "text-icon-muted opacity-70 light:brightness-60",
      )}
    />
  );
}

/** Jarvis's detail wraps rather than truncating, since it is the only account of what went wrong. */
function receiptDetail(receipt: JarvisReceipt): string | null {
  return receipt.detail !== null && DETAIL_SHOWN.has(receipt.statusLabelKey)
    ? receipt.detail
    : null;
}

function ReceiptLabel({ receipt }: { receipt: JarvisReceipt }) {
  const gt = useGT();
  const detail = receiptDetail(receipt);
  return (
    <span className={cn("block", detail === null && "truncate")}>
      {receiptStatusLabel(receipt, gt)}
      {detail === null ? null : <span className="text-muted-foreground"> · {detail}</span>}
    </span>
  );
}

type Translate = ReturnType<typeof useGT>;

function receiptStatusLabel(receipt: JarvisReceipt, gt: Translate): string {
  const { title, source } = receipt;
  switch (receipt.statusLabelKey) {
    case "posted":
      return gt("Posted to {source}", { source });
    case "delivered":
      return gt("Delivered · {title}", { title });
    case "failed":
      return gt("Failed · {title}", { title });
    case "unknown":
      return gt("Outcome unknown · {title}", { title });
    case "refused":
      return gt("Jarvis refused · {title}", { title });
    case "let-go":
      return gt("Let go · {title}", { title });
    case "expired":
      return gt("Expired · {title}", { title });
  }
}

function kindTypeLabel(kind: JarvisKindKey, gt: Translate): string {
  switch (kind) {
    case "review-reply":
      return gt("Review reply");
    case "reply":
      return gt("Session waiting");
    case "continue":
      return gt("Continue session");
    case "stop":
      return gt("Stop session");
    case "jump":
      return gt("Jump to session");
    case "retry-pipeline":
      return gt("Retry pipeline");
    case "fallback":
      return gt("Proposal", { $context: "a change Jarvis proposes and waits for you to confirm" });
  }
}

function primaryLabel(kind: string, gt: Translate): string {
  switch (jarvisPrimaryKey(kind)) {
    case "post-reply":
      return gt("Post reply");
    case "send-answer":
      return gt("Send answer");
    case "retry":
      return gt("Retry");
    case "confirm":
      return gt("Confirm");
  }
}
