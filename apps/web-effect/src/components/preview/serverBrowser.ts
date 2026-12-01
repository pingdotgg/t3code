import { Mount, UiSchema } from "@effect/ui";
import {
  createPreviewFramePainter,
  createPreviewStreamClient,
  type PreviewStreamClient,
  type PreviewStreamInput,
  type PreviewStreamMouseButton,
  previewStreamModifiers,
  type PreviewStreamViewport,
} from "@t3tools/client-runtime/preview/server-browser-stream";
import { PreviewViewportSetting, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as PreviewApi from "../../services/PreviewApi.ts";

/** What the stream reports to the preview surface; frames stay on the canvas. */
export const ServerBrowserEvent = UiSchema.TaggedEnum({
  ChangedConnection: { connected: Schema.Boolean },
  ChangedControl: {
    canOperate: Schema.Boolean,
    controller: Schema.Literals(["agent", "you", "another-viewer", "unclaimed"]),
    dialog: Schema.NullOr(
      Schema.Struct({ type: Schema.String, message: Schema.String, defaultValue: Schema.String }),
    ),
  },
  LostControl: {},
  ChangedViewport: { width: Schema.Number, height: Schema.Number },
  OpenedPopup: { tabId: Schema.String },
  CopiedPageText: { text: Schema.String },
  Downloaded: { fileName: Schema.String, url: Schema.String },
  NeededHostSetup: { need: Schema.Literals(["sandbox", "libraries"]), command: Schema.String },
  RefusedAccess: {},
  PaintedFirstFrame: {},
});
export type ServerBrowserEvent = typeof ServerBrowserEvent.Type;

/** What the preview chrome asks the page to do. */
export const BrowserAction = UiSchema.TaggedEnum({
  Navigate: { url: Schema.String },
  History: { delta: Schema.Literals([-1, 1]) },
  Reload: { ignoreCache: Schema.Boolean },
  StopLoading: {},
  SetViewport: { setting: PreviewViewportSetting },
  TakeControl: {},
  ReleaseControl: {},
  AnswerDialog: { accept: Schema.Boolean, promptText: Schema.String },
});
export type BrowserAction = typeof BrowserAction.Type;

/** A new `id` sends `action` once; the mount ignores a repeated id. */
export const ServerBrowserCommand = Schema.Struct({
  id: Schema.Number,
  action: Schema.NullOr(BrowserAction),
});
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
      return { type: "dialog", accept: action.accept, promptText: action.promptText };
  }
};

const MAX_UNAUTHORIZED_REFUSALS = 3;
const WHEEL_LINE_PX = 16;
const MULTI_CLICK_MS = 500;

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
      command: ServerBrowserCommand,
      /** The page input's accessible name, translated by the caller. */
      inputLabel: Schema.String,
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
            const canvas = document.createElement("canvas");
            canvas.className = "block size-full touch-none object-contain";
            const input = document.createElement("textarea");
            input.className = "sr-only top-0 left-0 text-base";
            input.setAttribute("aria-label", initial.inputLabel);
            input.autocapitalize = "off";
            input.spellcheck = false;
            node.replaceChildren(canvas, input);

            let client: PreviewStreamClient | null = null;
            let viewport: PreviewStreamViewport | null = null;
            let controller = "unclaimed";
            let hasFrame = false;
            let refusals = 0;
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

            // The largest frame this screen can show, so growing the panel never reconnects.
            const ratio = window.devicePixelRatio || 1;
            const cap = {
              width: Math.max(1, Math.round(window.screen.width * ratio)),
              height: Math.max(1, Math.round(window.screen.height * ratio)),
            };

            const connect = () => {
              const painter = createPreviewFramePainter(canvas, () => {
                if (hasFrame) return;
                hasFrame = true;
                report(ServerBrowserEvent.PaintedFirstFrame());
              });
              const next = createPreviewStreamClient(
                {
                  access,
                  threadId: initial.threadId,
                  tabId: initial.tabId,
                  maxWidth: cap.width,
                  maxHeight: cap.height,
                },
                {
                  onFrame: (jpeg) => {
                    refusals = 0;
                    painter.paint(jpeg);
                  },
                  onViewport: (value) => {
                    viewport = value;
                    report(ServerBrowserEvent.ChangedViewport(value));
                  },
                  onControl: (value) => {
                    const wasYou = controller === "you";
                    controller = value.controller;
                    if (controller === "you" && !wasYou) next.send({ type: "resize", ...size() });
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
                  onConnectedChange: (connected) => {
                    if (!connected) {
                      controller = "unclaimed";
                      report(ServerBrowserEvent.LostControl());
                    }
                    report(ServerBrowserEvent.ChangedConnection({ connected }));
                  },
                  onHostSetup: (setup) => report(ServerBrowserEvent.NeededHostSetup(setup)),
                  onUnauthorized: () => {
                    refusals += 1;
                    next.stop();
                    painter.stop();
                    if (refusals >= MAX_UNAUTHORIZED_REFUSALS) {
                      report(ServerBrowserEvent.RefusedAccess());
                      return;
                    }
                    window.setTimeout(connect, 1_000 * 2 ** (refusals - 1));
                  },
                },
              );
              client = next;
              return () => {
                painter.stop();
                next.stop();
              };
            };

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

            yield* Effect.acquireRelease(
              Effect.sync(() => {
                const stop = connect();
                for (const type of ["pointerdown", "pointermove", "pointerup"] as const) {
                  canvas.addEventListener(type, onPointer);
                }
                canvas.addEventListener("wheel", onWheel, { passive: false });
                canvas.addEventListener("contextmenu", preventMenu);
                input.addEventListener("keydown", onKey);
                input.addEventListener("keyup", onKey);
                input.addEventListener("paste", onPaste);
                let last = "";
                const observer = new ResizeObserver(() => {
                  const next = size();
                  const key = `${next.width}x${next.height}`;
                  if (next.width < 1 || next.height < 1 || key === last) return;
                  last = key;
                  send({ type: "resize", ...next });
                });
                observer.observe(node);
                return () => {
                  observer.disconnect();
                  stop();
                };
              }),
              (dispose) => Effect.sync(dispose),
            );

            let commandId = initial.command.id;
            yield* Stream.runForEach(changes, (next) =>
              Effect.sync(() => {
                input.setAttribute("aria-label", next.inputLabel);
                if (next.command.id === commandId) return;
                commandId = next.command.id;
                if (next.command.action !== null) send(toStreamInput(next.command.action));
              }),
            ).pipe(Effect.forkScoped);
          }),
        );
      }),
    ),
);
