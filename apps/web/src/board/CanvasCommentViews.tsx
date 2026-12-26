import { T, useGT, useMessages, Var } from "gt-react";
import {
  ArrowUpIcon,
  BotIcon,
  CheckCheckIcon,
  CheckIcon,
  CircleCheckIcon,
  ListPlusIcon,
  MessageCircleIcon,
  MousePointer2Icon,
  PlusIcon,
  RotateCcwIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import { type ReactNode, useState } from "react";

import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Kbd } from "~/components/ui/kbd";
import { Textarea } from "~/components/ui/textarea";
import { Toggle, ToggleGroup } from "~/components/ui/toggle-group";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { observeResize } from "~/lib/observeResize";
import { cn } from "~/lib/utils";
import { formatRelativeTimeLabel } from "@t3tools/client-runtime/relative-time";

import {
  type CanvasCommentEntry,
  type CanvasCommentKind,
  type CanvasCommentOutcomeKind,
  type CanvasCommentPin,
  type CanvasCommentStatus,
  type CanvasMark,
} from "@t3tools/client-runtime/preview/canvas-comments";
import type { CanvasPoint } from "@t3tools/client-runtime/preview/canvas-rows";

/**
 * Comments on canvas items, drawn the way design tools draw them: a numbered pin whose corner
 * sits on the spot, its first line on hover, a card beside it on click with the agent's answer
 * to it and a box to reply in, and a box beside a new pin to write in. A comment can point at
 * several places: spots, areas, or words selected in a page.
 */

export type CanvasTool = "move" | "comment";

/** A pin's side on screen, in px. */
const PIN_SIZE = 24;
const CARD_WIDTH = 320;
const BOX_WIDTH = 340;
/** About how tall the box is, to keep it clear of the message box. */
const BOX_HEIGHT = 112;
/** The tallest the card gets; its thread scrolls past that. */
const CARD_MAX_HEIGHT = 480;

/** The canvas's floating surfaces (card, box, offer) share one look: a 1px edge, a short drop. */
const FLOATING_SURFACE = "bg-popover text-popover-foreground shadow-md ring-1 ring-border";

/**
 * Keeps a control drawn over the canvas above its pages. Safari draws each page on a layer of its own
 * and can paint that layer over a control meant to cover it, unless the control has a layer too.
 */
export const ABOVE_PAGES = "will-change-transform";

/** Opens from its pin with a quick fade and a slight grow; with reduced motion, the fade only. */
const OPENS_FROM_PIN =
  "transition-[scale,opacity] duration-150 ease-out starting:scale-97 starting:opacity-0 motion-reduce:starting:scale-100";

/** The empty pin, drawn on a 28px grid at `size` px: grey edge and a plus of the same 1px weight. */
function cursorPin(size: number): string {
  return `url("data:image/svg+xml,${encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 28 28" fill="none">` +
      '<path d="M2.5 23.5V13A11 11 0 0 1 13.5 2A11 11 0 0 1 24.5 13A11 11 0 0 1 13.5 24H3A.5.5 0 0 1 2.5 23.5Z" fill="white" stroke="#a1a1aa"/>' +
      '<path d="M13.5 10v7M10 13.5h7" stroke="#71717b" stroke-linecap="round"/>' +
      "</svg>",
  )}")`;
}

/**
 * The comment tool's cursor: the empty pin alone, its sharp corner on the spot it will mark.
 * Browsers draw an SVG cursor at 1x, blurry on Retina, so a 2x image goes first where supported.
 */
export const COMMENT_CURSOR =
  [
    `image-set(${cursorPin(56)} 2x) 2 24, default`,
    `-webkit-image-set(${cursorPin(56)} 2x) 2 24, default`,
  ].find((value) => typeof CSS !== "undefined" && CSS.supports("cursor", value)) ??
  `${cursorPin(28)} 2 24, default`;

/** The pin's shape: round with one sharp corner, the corner on the spot. */
function PinShape(props: {
  /** Open: its grey edge darkens, as it does while still yours (written, or waiting to be sent). */
  readonly selected: boolean;
  readonly hovered: boolean;
  /** Resolved, and shown anyway: it steps back. */
  readonly resolved?: boolean;
  readonly children?: ReactNode;
}) {
  return (
    <span
      className={cn(
        "absolute bottom-0 left-0 grid size-6 place-items-center rounded-full rounded-bl-xs border bg-popover text-xs font-medium tabular-nums shadow-sm transition-[scale,border-color] duration-150 ease-out group-active/pin:scale-92 motion-reduce:transition-none",
        props.resolved ? "text-muted-foreground" : "text-foreground",
        props.selected || props.hovered ? "border-muted-foreground/60" : "border-border",
      )}
    >
      {props.children}
    </span>
  );
}

/** Undoes the canvas's zoom, which its layer carries as `--z`, for parts kept at screen size. */
export const UNZOOM = "scale(calc(1 / var(--z)))";

/** Keeps a pin a constant size on screen, its corner on the spot. */
function PinAnchor(props: {
  readonly at: { readonly x: number; readonly y: number };
  readonly raised: boolean;
  readonly children: ReactNode;
}) {
  return (
    <div
      className={cn("absolute size-0 origin-top-left", props.raised ? "z-20" : "z-10")}
      style={{
        left: `${props.at.x * 100}%`,
        top: `${props.at.y * 100}%`,
        transform: UNZOOM,
      }}
    >
      {props.children}
    </div>
  );
}

/**
 * The places a comment points at, drawn on its item: areas outlined, and, when there are
 * several places, each one numbered. Lines keep their width on screen at any zoom.
 */
function CommentMarks(props: { readonly marks: ReadonlyArray<CanvasMark> }) {
  const numbered = props.marks.length > 1;
  return props.marks.map((mark, index) =>
    mark.kind === "area" ? (
      <div
        // oxlint-disable-next-line react/no-array-index-key -- a comment's places keep their order
        key={index}
        data-canvas-comment-area
        className="pointer-events-none absolute z-10 rounded-xs bg-info/8 outline-solid outline-info"
        style={{
          left: `${mark.area.x * 100}%`,
          top: `${mark.area.y * 100}%`,
          width: `${mark.area.w * 100}%`,
          height: `${mark.area.h * 100}%`,
          outlineWidth: "calc(2px / var(--z))",
        }}
      >
        {numbered ? (
          <span
            className="absolute top-0 left-0 grid size-4 origin-top-left place-items-center rounded-br-sm bg-info text-3xs text-info-foreground tabular-nums"
            style={{ transform: UNZOOM }}
          >
            {index + 1}
          </span>
        ) : null}
      </div>
    ) : numbered ? (
      <PinAnchor
        // oxlint-disable-next-line react/no-array-index-key -- a comment's places keep their order
        key={index}
        at={mark.at}
        raised={false}
      >
        <span
          data-canvas-comment-spot
          className="pointer-events-none absolute bottom-0 left-0 grid size-4 place-items-center rounded-full rounded-bl-xs border border-muted-foreground/60 bg-popover text-3xs text-foreground tabular-nums shadow-xs/5"
        >
          {index + 1}
        </span>
      </PinAnchor>
    ) : null,
  );
}

/** A comment's pin: its first line on hover, its card on click. */
export function CommentPinView(props: {
  readonly pin: CanvasCommentPin;
  readonly open: boolean;
  readonly resolved: boolean;
  readonly onToggle: () => void;
}) {
  const [hovered, setHovered] = useState(false);
  const { pin } = props;
  const lit = hovered || props.open;
  return (
    <>
      {lit ? <CommentMarks marks={pin.marks} /> : null}
      <PinAnchor at={pin.at} raised={lit}>
        <button
          type="button"
          data-canvas-comment-pin={pin.status}
          data-canvas-comment-number={pin.number}
          data-canvas-comment-resolved={props.resolved || undefined}
          aria-label={pin.comment}
          aria-expanded={props.open}
          className="group/pin absolute bottom-0 left-0 size-6 cursor-pointer outline-none"
          onPointerEnter={() => setHovered(true)}
          onPointerLeave={() => setHovered(false)}
          onPointerDown={(event) => {
            // Opens the comment, rather than moving the item or placing a new pin.
            event.stopPropagation();
            event.preventDefault();
          }}
          onClick={(event) => {
            event.stopPropagation();
            props.onToggle();
          }}
        >
          <PinShape
            selected={props.open || pin.status === "queued"}
            hovered={hovered}
            resolved={props.resolved}
          >
            {props.resolved ? <CheckIcon className="size-3" strokeWidth={2.5} /> : pin.number}
          </PinShape>
          {hovered && !props.open ? (
            <span className="pointer-events-none absolute bottom-0.5 left-8 max-w-64 truncate rounded-md border bg-popover px-2 py-1 text-xs whitespace-nowrap text-popover-foreground shadow-md/5">
              {pin.kind === "question" ? "? " : ""}
              {pin.comment.split("\n", 1)[0]}
            </span>
          ) : null}
        </button>
      </PinAnchor>
    </>
  );
}

/**
 * The places of the comment being written, and its pin once it has a place; while an area is
 * being dragged out, its outline alone.
 */
export function DraftPinView(props: {
  readonly marks: ReadonlyArray<CanvasMark>;
  readonly pinAt: CanvasPoint | null;
}) {
  return (
    <>
      <CommentMarks marks={props.marks} />
      {props.pinAt === null ? null : (
        <PinAnchor at={props.pinAt} raised>
          <span data-canvas-comment-draft-pin className="absolute bottom-0 left-0 size-6">
            <PinShape selected hovered={false}>
              <MessageCircleIcon className="size-3.5" />
            </PinShape>
          </span>
        </PinAnchor>
      )}
    </>
  );
}

interface PinPosition {
  readonly left: number;
  readonly top: number;
  /** A drawn selection extends down and left from its pin. */
  readonly area: { readonly w: number; readonly h: number } | null;
}

/** Keep the card off the selected region, preferring the nearest available side. */
function besidePin(
  pin: PinPosition,
  size: { readonly w: number; readonly h: number },
  viewport: { readonly w: number; readonly h: number },
  bottomInset: number,
) {
  const right = pin.left + PIN_SIZE + 10;
  const onRight = right + size.w <= viewport.w - 8;
  const before = pin.left - (pin.area?.w ?? 0) - 10 - size.w;
  const left = Math.max(8, Math.min(viewport.w - size.w - 8, onRight ? right : before));
  const bottom = viewport.h - bottomInset - 8;
  // In the narrow preview panel a card may be as wide as the entire canvas.
  // Keep the pin accessible and leave room to Shift-click the design.
  if (!onRight && before < 8) {
    const above = pin.top - PIN_SIZE - 10;
    const below = pin.top + (pin.area?.h ?? 0) + 10;
    const useBottom = bottom - below >= above - 8;
    const top = Math.max(8, Math.min(useBottom ? below : above - size.h, bottom - size.h));
    const aligned = Math.max(8, Math.min(viewport.w - size.w - 8, pin.left - size.w + PIN_SIZE));
    return { left: aligned, top, origin: `${pin.left - aligned}px ${useBottom ? 0 : size.h}px` };
  }
  const top = Math.max(8, Math.min(pin.top - PIN_SIZE, bottom - size.h));
  // It grows out of the pin: from its edge nearest the pin, level with the pin's middle.
  const origin = `${onRight ? 0 : size.w}px ${pin.top - PIN_SIZE / 2 - top}px`;
  return { left, top, origin };
}

function StatusLabel(props: {
  readonly status: CanvasCommentStatus;
  readonly outcome: CanvasCommentOutcomeKind | null;
  readonly resolved: boolean;
}) {
  if (props.resolved) return <T>Resolved</T>;
  switch (props.status) {
    case "queued":
      return <T>In the message box</T>;
    case "sent":
      return <T>Sent to the agent</T>;
    case "working":
      return <T>The agent is working on it</T>;
    case "answered":
      switch (props.outcome) {
        case "done":
          return <T>Done</T>;
        case "not-changed":
          return <T>Not changed</T>;
        case "question":
          return <T>The agent asks</T>;
        default:
          return <T>Answered</T>;
      }
  }
}

/** What the agent said it did about one message, in a word. */
function OutcomeLabel(props: { readonly outcome: CanvasCommentOutcomeKind }) {
  switch (props.outcome) {
    case "done":
      return <T>Done</T>;
    case "not-changed":
      return <T>Not changed</T>;
    case "question":
      return <T>Asks</T>;
    case "answer":
      return <T>Answer</T>;
  }
}

/** One message in a comment's thread, and the agent's answer to it. */
function ThreadEntry(props: {
  readonly entry: CanvasCommentEntry;
  readonly first: boolean;
  readonly latest: boolean;
  readonly onRemove: () => void;
}) {
  const { entry } = props;
  const answer = entry.outcome?.text ?? entry.reply;
  return (
    <div
      data-canvas-comment-entry={entry.status}
      className={cn("px-3", !props.first && "mt-2.5 border-t border-border pt-2.5")}
    >
      <p className="text-sm break-words whitespace-pre-wrap">{entry.comment}</p>
      {entry.status === "queued" ? (
        <div className="mt-1 flex items-center justify-between gap-2 text-xs text-muted-foreground">
          <span>
            <T>Goes with your next message</T>
          </span>
          <Button variant="ghost" size="xs" onClick={props.onRemove}>
            <Trash2Icon />
            <T>Remove</T>
          </Button>
        </div>
      ) : null}
      {answer === null ? null : (
        <div className="mt-2">
          <div className="mb-0.5 flex items-center gap-1.5 text-xs text-muted-foreground">
            <BotIcon className="size-3.5" />
            <T>Agent</T>
            {!props.latest && entry.outcome?.kind ? (
              <span>
                · <OutcomeLabel outcome={entry.outcome.kind} />
              </span>
            ) : null}
          </div>
          <p
            className={cn(
              "text-sm break-words whitespace-pre-wrap",
              entry.outcome === null ? "text-muted-foreground" : "text-foreground",
            )}
          >
            {answer}
          </p>
        </div>
      )}
    </div>
  );
}

/**
 * A comment opened from its pin: where it stands, what it points at, its thread with the
 * agent, and a box to reply in.
 */
export function CommentCard(
  props: PinPosition & {
    readonly replyDrafts: Map<string, string>;
    readonly pin: CanvasCommentPin;
    readonly viewport: { readonly w: number; readonly h: number };
    readonly bottomInset: number;
    readonly resolved: boolean;
    readonly onClose: () => void;
    readonly onResolve: (resolved: boolean) => void;
    /** Takes one of its messages that waits in the message box out of it. */
    readonly onRemove: (annotationId: string) => void;
    readonly onReply: (text: string, how: "send" | "queue") => void;
  },
) {
  const gt = useGT();
  const messages = useMessages();
  const [reply, changeReply] = useState(() => props.replyDrafts.get(props.pin.annotationId) ?? "");
  const setReply = (text: string) => {
    changeReply(text);
    if (text) props.replyDrafts.set(props.pin.annotationId, text);
    else props.replyDrafts.delete(props.pin.annotationId);
  };
  /** Its height once drawn, so it stays clear of the message box as its thread grows. */
  const [height, setHeight] = useState<number | null>(null);
  const measure = (element: HTMLDivElement) => {
    setHeight(element.offsetHeight);
    return observeResize(element, () => setHeight(element.offsetHeight));
  };
  const { pin } = props;
  const outcome = pin.outcome?.kind ?? null;
  // A comment still in the message box has no thread yet.
  const sent = pin.entries[0]?.status !== "queued";
  const maxHeight = Math.min(CARD_MAX_HEIGHT, props.viewport.h - props.bottomInset - 16);
  const place = besidePin(
    props,
    { w: CARD_WIDTH, h: height ?? Math.min(maxHeight, 200) },
    props.viewport,
    props.bottomInset,
  );
  const time = pin.time === null ? "" : formatRelativeTimeLabel(pin.time, messages);
  const empty = reply.trim().length === 0;
  const submit = (how: "send" | "queue") => {
    if (empty) return;
    props.onReply(reply, how);
    setReply("");
  };
  return (
    <div
      ref={measure}
      data-canvas-comment-card
      className={cn(
        "absolute z-30 flex flex-col rounded-xl",
        FLOATING_SURFACE,
        OPENS_FROM_PIN,
        ABOVE_PAGES,
      )}
      style={{
        left: place.left,
        top: place.top,
        width: CARD_WIDTH,
        maxWidth: "calc(100% - 16px)",
        maxHeight,
        transformOrigin: place.origin,
      }}
      onPointerDown={(event) => event.stopPropagation()}
    >
      <div className="flex shrink-0 items-center gap-2 py-1.5 pr-1.5 pl-3 text-xs text-muted-foreground">
        <span className="shrink-0 font-medium text-foreground tabular-nums">#{pin.number}</span>
        <span className="min-w-0 truncate text-foreground">
          <StatusLabel status={pin.status} outcome={outcome} resolved={props.resolved} />
        </span>
        {time ? <span className="shrink-0">· {time}</span> : null}
        <span className="flex-1" />
        {pin.kind === "question" ? (
          <Badge variant="outline" size="sm">
            <T>Question</T>
          </Badge>
        ) : null}
        {sent ? (
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  variant="ghost"
                  size="icon-xs"
                  aria-label={props.resolved ? gt`Reopen` : gt`Resolve`}
                  onClick={() => props.onResolve(!props.resolved)}
                />
              }
            >
              {props.resolved ? <RotateCcwIcon /> : <CircleCheckIcon />}
            </TooltipTrigger>
            <TooltipPopup side="bottom">
              {props.resolved ? <T>Reopen</T> : <T>Resolve and hide it</T>}
            </TooltipPopup>
          </Tooltip>
        ) : null}
        <Button variant="ghost" size="icon-xs" aria-label={gt`Close`} onClick={props.onClose}>
          <XIcon />
        </Button>
      </div>
      <div
        // Opens on the thread's latest word.
        ref={(element) => {
          element?.scrollTo({ top: element.scrollHeight });
        }}
        className="min-h-0 overflow-y-auto pb-3"
      >
        {pin.entries.map((entry, index) => (
          <ThreadEntry
            key={entry.annotationId}
            entry={entry}
            first={index === 0}
            latest={index === pin.entries.length - 1}
            onRemove={() => props.onRemove(entry.annotationId)}
          />
        ))}
      </div>
      {sent ? (
        <div className="flex shrink-0 items-end gap-1 border-t border-border py-1.5 pr-1.5 [&_textarea]:resize-none">
          <Textarea
            unstyled
            rows={1}
            value={reply}
            placeholder={gt`Reply`}
            aria-label={gt`Reply to the agent`}
            className="flex-1"
            onChange={(event) => setReply(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                props.onClose();
                return;
              }
              if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                event.stopPropagation();
                submit(event.altKey ? "queue" : "send");
              }
            }}
          />
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  size="icon-sm-pill"
                  aria-label={gt`Send`}
                  disabled={empty}
                  onClick={() => submit("send")}
                />
              }
            >
              <ArrowUpIcon />
            </TooltipTrigger>
            <TooltipPopup side="bottom">
              <span className="flex flex-col gap-0.5">
                <KeyHint label={<T>Send to the agent now</T>} keys={["↵"]} />
                <KeyHint label={<T>Add to message, send later</T>} keys={["⌥", "↵"]} />
              </span>
            </TooltipPopup>
          </Tooltip>
        </div>
      ) : null}
    </div>
  );
}

function KeyHint(props: { readonly label: ReactNode; readonly keys: ReadonlyArray<string> }) {
  return (
    <span className="inline-flex items-center gap-1.5">
      {props.label}
      {props.keys.map((key) => (
        <Kbd key={key}>{key}</Kbd>
      ))}
    </span>
  );
}

/** Where a new comment is written, beside its pin. */
export function CommentComposer(
  props: PinPosition & {
    readonly text: string;
    readonly kind: CanvasCommentKind;
    readonly viewport: { readonly w: number; readonly h: number };
    readonly bottomInset: number;
    readonly onChange: (text: string) => void;
    readonly onKind: (kind: CanvasCommentKind) => void;
    readonly onCancel: () => void;
    readonly onMinimize: () => void;
    readonly onSubmit: (how: "send" | "queue") => void;
  },
) {
  const gt = useGT();
  const place = besidePin(
    props,
    { w: BOX_WIDTH, h: BOX_HEIGHT },
    props.viewport,
    props.bottomInset,
  );
  const empty = props.text.trim().length === 0;
  return (
    <div
      data-canvas-comment-box
      className={cn(
        "absolute z-30 flex flex-col rounded-xl text-sm [&_textarea]:resize-none",
        FLOATING_SURFACE,
        OPENS_FROM_PIN,
        ABOVE_PAGES,
      )}
      style={{
        left: place.left,
        top: place.top,
        width: BOX_WIDTH,
        maxWidth: "calc(100% - 16px)",
        transformOrigin: place.origin,
      }}
      onPointerDown={(event) => event.stopPropagation()}
    >
      <div className="absolute top-1.5 right-1.5">
        <Button variant="ghost" size="icon-xs" aria-label={gt`Cancel`} onClick={props.onCancel}>
          <XIcon />
        </Button>
      </div>
      <Textarea
        unstyled
        autoFocus
        rows={2}
        value={props.text}
        placeholder={
          props.kind === "question" ? gt`Ask the agent about this` : gt`Describe the change`
        }
        aria-label={gt`Comment for the agent`}
        className="mt-1 mr-7"
        onChange={(event) => props.onChange(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            props.onMinimize();
            return;
          }
          if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
            event.preventDefault();
            event.stopPropagation();
            props.onSubmit(event.altKey ? "queue" : "send");
          }
        }}
      />
      <div className="flex items-center gap-1 px-2 pt-1.5 pb-2">
        <ToggleGroup
          value={[props.kind]}
          onValueChange={(next) => {
            const chosen = next[0];
            if (chosen === "change" || chosen === "question") props.onKind(chosen);
          }}
          aria-label={gt`Kind of comment`}
        >
          <Tooltip>
            <TooltipTrigger render={<Toggle value="change" />}>
              <T>Change</T>
            </TooltipTrigger>
            <TooltipPopup side="bottom">
              <T>The agent changes the work</T>
            </TooltipPopup>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger render={<Toggle value="question" />}>
              <T>Question</T>
            </TooltipTrigger>
            <TooltipPopup side="bottom">
              <T>The agent answers and changes nothing</T>
            </TooltipPopup>
          </Tooltip>
        </ToggleGroup>
        <span className="flex-1" />
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label={gt`Add to message`}
                disabled={empty}
                onClick={() => props.onSubmit("queue")}
              />
            }
          >
            <ListPlusIcon />
          </TooltipTrigger>
          <TooltipPopup side="bottom">
            <KeyHint label={<T>Add to message, send later</T>} keys={["⌥", "↵"]} />
          </TooltipPopup>
        </Tooltip>
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                size="icon-sm-pill"
                aria-label={gt`Send`}
                disabled={empty}
                onClick={() => props.onSubmit("send")}
              />
            }
          >
            <ArrowUpIcon />
          </TooltipTrigger>
          <TooltipPopup side="bottom">
            <KeyHint label={<T>Send to the agent now</T>} keys={["↵"]} />
          </TooltipPopup>
        </Tooltip>
      </div>
    </div>
  );
}

/** Offers a comment on the words selected in a page, beside the selection. */
export function SelectionCommentButton(props: {
  /** The selection's end on screen. */
  readonly left: number;
  readonly top: number;
  readonly onComment: () => void;
}) {
  return (
    <div
      data-canvas-selection-comment
      className={cn(
        "absolute z-30 rounded-lg p-0.5",
        FLOATING_SURFACE,
        OPENS_FROM_PIN,
        ABOVE_PAGES,
      )}
      style={{ left: props.left, top: props.top, transformOrigin: "0 100%" }}
      onPointerDown={(event) => {
        // Keeps the selection: a press here must not clear it before the comment opens.
        event.preventDefault();
        event.stopPropagation();
      }}
    >
      <Button variant="ghost" size="xs" onClick={props.onComment}>
        <MessageCircleIcon />
        <T>Comment</T>
      </Button>
    </div>
  );
}

/** A page section's number and label: a press comments on the whole section. */
export function SectionCommentButton(props: {
  readonly number: number;
  readonly label: string;
  /** The most room it has on screen, as a CSS length: the width of its page there. */
  readonly maxWidth: string;
  readonly onComment: () => void;
}) {
  const gt = useGT();
  return (
    <div
      className={cn("pointer-events-auto flex rounded-lg p-0.5", FLOATING_SURFACE)}
      style={{ maxWidth: `max(72px, ${props.maxWidth})` }}
      onPointerDown={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
    >
      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              variant="ghost"
              size="xs"
              className="max-w-full min-w-0"
              aria-label={gt`Comment on section ${props.number}, ${props.label}`}
              data-canvas-section-comment={props.number}
              onClick={(event) => {
                event.stopPropagation();
                props.onComment();
              }}
            />
          }
        >
          <span className="text-muted-foreground tabular-nums">{props.number}</span>
          <span className="min-w-0 truncate">{props.label}</span>
          <PlusIcon aria-hidden="true" className="size-3" />
        </TooltipTrigger>
        <TooltipPopup side="top">
          <T>Comment on this section</T>
        </TooltipPopup>
      </Tooltip>
    </div>
  );
}

/** The canvas's tools, in the outline look of the controls beside them: move, or comment. */
export function CanvasToolbar(props: {
  readonly tool: CanvasTool;
  readonly onTool: (tool: CanvasTool) => void;
}) {
  const gt = useGT();
  const tools = [
    {
      id: "move" as const,
      label: gt`Move`,
      key: "V",
      hint: gt`Drag empty canvas to select, hold Space to pan. Double-click a page to use it.`,
      icon: MousePointer2Icon,
    },
    {
      id: "comment" as const,
      label: gt`Comment`,
      key: "C",
      hint: gt`Click a spot or drag an area; Shift adds a place. Drag across frames to comment on them all.`,
      icon: MessageCircleIcon,
    },
  ];
  return (
    <ToggleGroup
      variant="segmented"
      className="pointer-events-auto"
      value={[props.tool]}
      onValueChange={(next) => {
        const chosen = next[0];
        if (chosen === "move" || chosen === "comment") props.onTool(chosen);
      }}
      aria-label={gt`Tools`}
    >
      {tools.map((tool) => (
        <Tooltip key={tool.id}>
          <TooltipTrigger
            render={
              <Toggle
                value={tool.id}
                className="h-5 min-w-5"
                aria-label={`${tool.label} (${tool.key})`}
              />
            }
          >
            <tool.icon className="size-3.5" />
          </TooltipTrigger>
          <TooltipPopup side="bottom">
            <span className="flex flex-col gap-0.5">
              <KeyHint label={tool.label} keys={[tool.key]} />
              <span className="text-muted-foreground">{tool.hint}</span>
            </span>
          </TooltipPopup>
        </Tooltip>
      ))}
    </ToggleGroup>
  );
}

/** Shows the resolved comments, which the canvas hides, or hides them again. */
export function ResolvedCommentsButton(props: {
  readonly count: number;
  readonly shown: boolean;
  readonly onShown: (shown: boolean) => void;
}) {
  return (
    <Button
      variant="outline"
      size="xs"
      className="pointer-events-auto"
      aria-pressed={props.shown}
      onClick={() => props.onShown(!props.shown)}
    >
      <CheckCheckIcon />
      {props.shown ? (
        <T>Hide resolved</T>
      ) : (
        <T>
          <Var>{props.count}</Var> resolved
        </T>
      )}
    </Button>
  );
}
