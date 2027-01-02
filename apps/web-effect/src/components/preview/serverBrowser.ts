import * as Mount from "effect/ui/Mount";
import * as UiSchema from "effect/ui/UiSchema";
import {
  createPreviewFramePainter,
  createPreviewStreamClient,
  type PreviewStreamClient,
  type PreviewStreamInput,
  type PreviewStreamMouseButton,
  previewStreamModifiers,
  type PreviewStreamViewport,
} from "@t3tools/client-runtime/preview/server-browser-stream";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { BrowserAction } from "../../domain/preview.ts";
import * as PreviewApi from "../../services/PreviewApi.ts";

/** apps/web's file chooser: the page's `<input type=file>` asked for files, answered by an upload. */
export const FileChooser = Schema.Struct({
  multiple: Schema.Boolean,
  accept: Schema.String,
  uploadUrl: Schema.String,
  credentials: Schema.Boolean,
});
export type FileChooser = typeof FileChooser.Type;

/** What the stream reports to the preview surface; frames stay on the canvas. */
export const ServerBrowserEvent = UiSchema.TaggedEnum({
  ChangedConnection: { connected: Schema.Boolean },
  ChangedControl: {
    canOperate: Schema.Boolean,
    controller: Schema.Literals(["agent", "you", "another-viewer", "unclaimed"]),
    dialog: Schema.NullOr(
      Schema.Struct({
        dialogId: Schema.optionalKey(Schema.String),
        type: Schema.String,
        message: Schema.String,
        defaultValue: Schema.String,
      }),
    ),
  },
  LostControl: {},
  ChangedViewport: { width: Schema.Number, height: Schema.Number },
  OpenedPopup: { tabId: Schema.String },
  CopiedPageText: { text: Schema.String },
  Downloaded: { fileName: Schema.String, url: Schema.String },
  ChangedFileChooser: { chooser: Schema.NullOr(FileChooser) },
  NeededHostSetup: { need: Schema.Literals(["sandbox", "libraries"]), command: Schema.String },
  /** The server's browser cannot start (not installed, still installing, unsupported). */
  BrowserUnavailable: { reason: Schema.String },
  RefusedAccess: {},
  PaintedFirstFrame: {},
  HandledCommand: { seq: Schema.Number },
});
export type ServerBrowserEvent = typeof ServerBrowserEvent.Type;

/**
 * The chrome's pending ask of the page. A mount runs a new `seq` once and reports
 * `HandledCommand`; one already pending when it mounts belonged to an earlier page and is dropped.
 */
export const ServerBrowserCommand = Schema.Struct({ seq: Schema.Number, action: BrowserAction });
export type ServerBrowserCommand = typeof ServerBrowserCommand.Type;

const toStreamInput = (action: BrowserAction): PreviewStreamInput => {
  switch (action._tag) {
    case "Navigate":
      return { type: "navigate", url: action.url };
    case "History":
      return { type: "history", delta: action.delta };
    case "Reload":
      return action.ignoreCache ? { type: "reload", ignoreCache: true } : { type: "reload" };
    case "StopLoading":
      return { type: "stopLoading" };
    case "SetViewport":
      return { type: "viewport", setting: action.setting };
    case "TakeControl":
      return { type: "takeControl" };
    case "ReleaseControl":
      return { type: "releaseControl" };
    case "AnswerDialog":
      return {
        type: "dialog",
        dialogId: action.dialogId,
        accept: action.accept,
        promptText: action.promptText,
      };
  }
};

/** The stream refused this viewer's ticket before showing anything. */
export class StreamRefused extends Schema.TaggedError<StreamRefused>()("StreamRefused", {}) {}

/** A refused ticket is retried after 1 s, then 2 s; the third refusal in a row is final. */
const refusalBackoff = Schedule.exponential("1 second").pipe(Schedule.upTo({ times: 2 }));

/**
 * Keeps one connection open at a time. A connection that ends with `StreamRefused` is retried
 * with backoff; one refused after it showed frames (an expired ticket) starts over with a fresh
 * budget. Each connection's scope closes before the next opens, and interrupting the hold
 * cancels a pending retry.
 */
export const holdStream = <R>(connect: Effect.Effect<void, StreamRefused, R | Scope.Scope>) =>
  Effect.scoped(connect).pipe(
    Effect.retry(refusalBackoff),
    Effect.repeat(Schedule.spaced("1 second")),
  );
const WHEEL_LINE_PX = 16;
const MULTI_CLICK_MS = 500;
// A new frame cap reconnects the stream, so it waits until resizing settles.
const CAP_SETTLE = "300 millis";
// Shrink hysteresis avoids reconnecting the stream on small layout jitter.
const CAP_SHRINK_HYSTERESIS = 0.85;

export interface FrameCap {
  readonly width: number;
  readonly height: number;
}

/**
 * apps/web's frame cap: the panel's size in device pixels. It grows with the panel, and shrinks
 * only once the panel is clearly smaller.
 */
export const nextFrameCap = (
  current: FrameCap | null,
  size: { readonly width: number; readonly height: number },
  ratio: number,
): FrameCap => {
  const width = Math.max(1, Math.round(size.width * ratio));
  const height = Math.max(1, Math.round(size.height * ratio));
  if (current === null) return { width, height };
  const next = (wanted: number, held: number) =>
    wanted > held || wanted <= held * CAP_SHRINK_HYSTERESIS ? wanted : held;
  const nextWidth = next(width, current.width);
  const nextHeight = next(height, current.height);
  return nextWidth === current.width && nextHeight === current.height
    ? current
    : { width: nextWidth, height: nextHeight };
};

const buttonOf = (button: number): PreviewStreamMouseButton =>
  button === 0 ? "left" : button === 1 ? "middle" : button === 2 ? "right" : "none";

/**
 * Streams a server-hosted browser tab onto a canvas in the element, as apps/web's
 * ServerBrowserSurface does on the web: JPEG frames in, pointer, wheel and keys out while
 * this viewer has control, and the panel's size as the page viewport.
 */
export const StreamServerBrowser = Mount.makeStream(
  "StreamServerBrowser",
  {
    args: {
      threadId: ThreadId,
      tabId: Schema.String,
      command: Schema.NullOr(ServerBrowserCommand),
      /** The page input's accessible name, translated by the caller. */
      inputLabel: Schema.String,
      /**
       * Whether the page takes this surface's size while it has control (apps/web's
       * `followSize`). The floating preview shows the page at the panel's size, scaled down.
       */
      followSize: Schema.optional(Schema.Boolean),
    },
  },
  (node: HTMLDivElement, initial, changes) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const preview = yield* PreviewApi.PreviewApi;
        const minted = yield* Effect.option(preview.streamAccess);
        // Another environment's ticket could not be minted: the stream is refused, not broken.
        if (minted._tag === "None") return Stream.succeed(ServerBrowserEvent.RefusedAccess());
        const access = minted.value;
        return Stream.callback<ServerBrowserEvent>((events) =>
          Effect.gen(function* () {
            if (typeof window === "undefined") return;
            const report = (event: ServerBrowserEvent) => Queue.offerUnsafe(events, event);
            // A thread pop-out's surface pauses and takes input by its own window, as apps/web.
            const doc = node.ownerDocument;
            const canvas = doc.createElement("canvas");
            canvas.className = "block size-full touch-none object-contain";
            const input = doc.createElement("textarea");
            input.className = "sr-only top-0 left-0 text-base";
            input.setAttribute("aria-label", initial.inputLabel);
            input.autocapitalize = "off";
            input.spellcheck = false;
            node.replaceChildren(canvas, input);

            let client: PreviewStreamClient | null = null;
            let viewport: PreviewStreamViewport | null = null;
            let controller = "unclaimed";
            let hasFrame = false;
            let buttons = 0;
            let lastClick: { button: string; time: number; count: number } | null = null;
            const send = (message: PreviewStreamInput) => client?.send(message) ?? false;

            const pagePoint = (clientX: number, clientY: number) => {
              if (!viewport || !hasFrame || controller !== "you") return null;
              const rect = canvas.getBoundingClientRect();
              const fit = Math.min(rect.width / canvas.width, rect.height / canvas.height);
              const width = canvas.width * fit;
              const height = canvas.height * fit;
              if (!(width > 0 && height > 0)) return null;
              const x = (clientX - rect.left - (rect.width - width) / 2) * (viewport.width / width);
              const y =
                (clientY - rect.top - (rect.height - height) / 2) * (viewport.height / height);
              return {
                x: Math.min(Math.max(x, 0), viewport.width),
                y: Math.min(Math.max(y, 0), viewport.height),
              };
            };

            const size = () => {
              const rect = node.getBoundingClientRect();
              return { width: Math.round(rect.width), height: Math.round(rect.height) };
            };

            // The panel's sizes, which set the frame cap; each new cap connects again.
            const sizes = yield* Queue.unbounded<{ width: number; height: number }>();

            // A hidden tab streams no frames but keeps its viewer attached, as apps/web pauses it.
            yield* Effect.acquireRelease(
              Effect.sync(() => {
                const sync = () => client?.setPaused(doc.hidden);
                doc.addEventListener("visibilitychange", sync);
                return sync;
              }),
              (sync) => Effect.sync(() => doc.removeEventListener("visibilitychange", sync)),
            );

            // One connection: its painter and client are released when its scope closes, so a
            // reconnect never leaves the previous client running.
            const connect = Effect.fnUntraced(function* (cap: FrameCap) {
              const refused = yield* Deferred.make<boolean>();
              let painted = false;
              const painter = yield* Effect.acquireRelease(
                Effect.sync(() =>
                  createPreviewFramePainter(canvas, () => {
                    if (hasFrame) return;
                    hasFrame = true;
                    report(ServerBrowserEvent.PaintedFirstFrame());
                  }),
                ),
                (painter) => Effect.sync(() => painter.stop()),
              );
              const next: PreviewStreamClient = yield* Effect.acquireRelease(
                Effect.sync(() =>
                  createPreviewStreamClient(
                    {
                      access,
                      threadId: initial.threadId,
                      tabId: initial.tabId,
                      maxWidth: cap.width,
                      maxHeight: cap.height,
                      paused: doc.hidden,
                    },
                    {
                      onFrame: (jpeg) => {
                        painted = true;
                        painter.paint(jpeg);
                      },
                      onViewport: (value) => {
                        viewport = value;
                        report(ServerBrowserEvent.ChangedViewport(value));
                      },
                      onControl: (value) => {
                        const wasYou = controller === "you";
                        controller = value.controller;
                        if (controller === "you" && !wasYou && initial.followSize !== false)
                          next.send({ type: "resize", ...size() });
                        if (controller !== "you") input.blur();
                        report(
                          ServerBrowserEvent.ChangedControl({
                            canOperate: value.canOperate,
                            controller: value.controller,
                            dialog: value.dialog,
                          }),
                        );
                      },
                      onClipboard: (text) => report(ServerBrowserEvent.CopiedPageText({ text })),
                      onDownload: (download) =>
                        report(
                          ServerBrowserEvent.Downloaded({
                            fileName: download.fileName,
                            url: download.url,
                          }),
                        ),
                      onPopup: (tabId) => report(ServerBrowserEvent.OpenedPopup({ tabId })),
                      onFileChooser: (chooser) =>
                        report(
                          ServerBrowserEvent.ChangedFileChooser({
                            chooser:
                              chooser === null
                                ? null
                                : {
                                    multiple: chooser.multiple,
                                    accept: chooser.accept,
                                    uploadUrl: chooser.uploadUrl,
                                    credentials: chooser.credentials,
                                  },
                          }),
                        ),
                      onConnectedChange: (connected) => {
                        if (!connected) {
                          controller = "unclaimed";
                          report(ServerBrowserEvent.LostControl());
                        }
                        report(ServerBrowserEvent.ChangedConnection({ connected }));
                      },
                      onHostSetup: (setup) => report(ServerBrowserEvent.NeededHostSetup(setup)),
                      onUnavailable: (reason) =>
                        report(ServerBrowserEvent.BrowserUnavailable({ reason })),
                      onUnauthorized: () => Deferred.doneUnsafe(refused, Effect.succeed(painted)),
                    },
                  ),
                ),
                (stale) =>
                  Effect.sync(() => {
                    stale.stop();
                    if (client === stale) client = null;
                  }),
              );
              client = next;
              // A tab opened while hidden can have become visible before the client connected.
              next.setPaused(doc.hidden);
              const paintedBeforeRefusal = yield* Deferred.await(refused);
              if (!paintedBeforeRefusal) return yield* new StreamRefused();
            });

            const onPointer = (event: PointerEvent) => {
              const point = pagePoint(event.clientX, event.clientY);
              if (!point) return;
              const modifiers = previewStreamModifiers(event);
              if (event.type === "pointermove") {
                send({
                  type: "mouse",
                  action: "move",
                  ...point,
                  button: "none",
                  buttons,
                  clickCount: 0,
                  modifiers,
                });
                return;
              }
              const button = buttonOf(event.button);
              if (event.type === "pointerdown") {
                input.focus({ preventScroll: true });
                canvas.setPointerCapture(event.pointerId);
                const count =
                  lastClick &&
                  lastClick.button === button &&
                  event.timeStamp - lastClick.time < MULTI_CLICK_MS
                    ? lastClick.count + 1
                    : 1;
                lastClick = { button, time: event.timeStamp, count };
              }
              buttons = event.buttons & 7;
              send({
                type: "mouse",
                action: event.type === "pointerdown" ? "down" : "up",
                ...point,
                button,
                buttons,
                clickCount: lastClick?.count ?? 1,
                modifiers,
              });
            };
            const onWheel = (event: WheelEvent) => {
              const point = pagePoint(event.clientX, event.clientY);
              if (!point) return;
              event.preventDefault();
              const unit =
                event.deltaMode === WheelEvent.DOM_DELTA_LINE
                  ? WHEEL_LINE_PX
                  : event.deltaMode === WheelEvent.DOM_DELTA_PAGE
                    ? (viewport?.height ?? 0)
                    : 1;
              send({
                type: "wheel",
                ...point,
                deltaX: event.deltaX * unit,
                deltaY: event.deltaY * unit,
                modifiers: previewStreamModifiers(event),
              });
            };
            const onKey = (event: KeyboardEvent) => {
              if (controller !== "you") return;
              // Shift+Escape leaves the page, as on apps/web.
              if (event.key === "Escape" && event.shiftKey) {
                input.blur();
                return;
              }
              const modifiers = previewStreamModifiers(event);
              const printable = event.key.length === 1 && !event.ctrlKey && !event.metaKey;
              // Pastes arrive as text through the paste event.
              if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "v") return;
              event.preventDefault();
              send({
                type: "key",
                action: event.type === "keydown" ? "down" : "up",
                key: event.key,
                code: event.code,
                keyCode: event.keyCode,
                ...(printable && event.type === "keydown" ? { text: event.key } : {}),
                modifiers,
              });
            };
            const onPaste = (event: ClipboardEvent) => {
              event.preventDefault();
              const text = event.clipboardData?.getData("text/plain") ?? "";
              if (text) send({ type: "text", text });
            };
            const preventMenu = (event: Event) => event.preventDefault();

            yield* Stream.concat(
              Stream.fromEffect(Queue.take(sizes)),
              Stream.fromQueue(sizes).pipe(Stream.debounce(CAP_SETTLE)),
            ).pipe(
              Stream.scan(
                (): FrameCap | null => null,
                // A thread pop-out's own screen, which may not be the main window's.
                (cap, panel) =>
                  nextFrameCap(
                    cap,
                    panel,
                    (node.ownerDocument.defaultView ?? window).devicePixelRatio || 1,
                  ),
              ),
              Stream.filter((cap): cap is FrameCap => cap !== null),
              Stream.changes,
              Stream.switchMap((cap) => Stream.fromEffect(holdStream(connect(cap)))),
              Stream.runDrain,
              Effect.catch(() => Effect.sync(() => report(ServerBrowserEvent.RefusedAccess()))),
              Effect.forkScoped,
            );
            yield* Effect.acquireRelease(
              Effect.sync(() => {
                for (const type of ["pointerdown", "pointermove", "pointerup"] as const) {
                  canvas.addEventListener(type, onPointer);
                }
                canvas.addEventListener("wheel", onWheel, { passive: false });
                canvas.addEventListener("contextmenu", preventMenu);
                // A canvas click would move focus off the page's input onto the body.
                canvas.addEventListener("mousedown", preventMenu);
                input.addEventListener("keydown", onKey);
                input.addEventListener("keyup", onKey);
                input.addEventListener("paste", onPaste);
                let last = "";
                const observer = new ResizeObserver(() => {
                  const next = size();
                  const key = `${next.width}x${next.height}`;
                  if (next.width < 1 || next.height < 1 || key === last) return;
                  last = key;
                  Queue.offerUnsafe(sizes, next);
                  if (initial.followSize !== false) send({ type: "resize", ...next });
                });
                observer.observe(node);
                return observer;
              }),
              (observer) => Effect.sync(() => observer.disconnect()),
            );

            let appliedSeq = initial.command?.seq ?? 0;
            if (initial.command !== null) {
              report(ServerBrowserEvent.HandledCommand({ seq: initial.command.seq }));
            }
            yield* Stream.runForEach(changes, (next) =>
              Effect.sync(() => {
                input.setAttribute("aria-label", next.inputLabel);
                if (next.command === null || next.command.seq === appliedSeq) return;
                appliedSeq = next.command.seq;
                send(toStreamInput(next.command.action));
                report(ServerBrowserEvent.HandledCommand({ seq: next.command.seq }));
              }),
            ).pipe(Effect.forkScoped);
          }),
        );
      }),
    ),
);
