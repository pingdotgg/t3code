// Ported from apps/web/src/components/device/{deviceStreamSession,DeviceStreamView,mountDeviceViewer,
// DevicePhoneViewport,DeviceDuoViewport}: one mount owns the video, input and 3D viewer.
import * as Mount from "effect/ui/Mount";
import { createDuoPinch } from "@t3tools/client-runtime/device/duo-control";
import { createCanvasFrameSink } from "@t3tools/client-runtime/device/frame";
import { createPhoneInteraction } from "@t3tools/client-runtime/device/phone-interaction";
import { resolveDeviceShape } from "@t3tools/client-runtime/device/shape-profile";
import {
  createDeviceStreamClient,
  type DeviceScreenSize,
  type DeviceStreamClient,
} from "@t3tools/client-runtime/device/stream";
import { DeviceHostId, DeviceId } from "@t3tools/contracts/device";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FiberSet from "effect/FiberSet";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { msg } from "gt-i18n";

import { messagesFor } from "../../i18n/messages.ts";
import * as DeviceApi from "../../services/DeviceApi.ts";
import { type DeviceAxElement, fetchDeviceAxElements } from "./deviceHubApi.ts";
import { fitDeviceFrame, screenAspect, screenRotation } from "./deviceLogic.ts";
import { deviceKeyboard, deviceModel } from "./deviceModels.ts";
import { bindPhoneTrackpad } from "./phoneTrackpad.ts";
import { isPressMove } from "../../lib/pressPointer.ts";

export const DeviceOrientation = Schema.Literals([
  "portrait",
  "portrait_upside_down",
  "landscape_left",
  "landscape_right",
]);

export const DeviceScreen = Schema.Struct({
  width: Schema.Number,
  height: Schema.Number,
  orientation: DeviceOrientation,
  screenId: Schema.optionalKey(Schema.Number),
  supportsHingeAngle: Schema.optionalKey(Schema.Boolean),
  supportsPhysicalOrientation: Schema.optionalKey(Schema.Boolean),
  hingeAngle: Schema.optionalKey(Schema.Number),
  hingePose: Schema.optionalKey(
    Schema.NullOr(Schema.Literals(["closed", "book", "open", "laptop", "tent"])),
  ),
  tableMode: Schema.optionalKey(Schema.Boolean),
  tableModeAvailable: Schema.optionalKey(Schema.Boolean),
});
export type DeviceScreen = typeof DeviceScreen.Type;

/** What the stream tells its view; frames never leave the mount. */
export const DeviceStreamReport = Schema.Struct({
  status: Schema.Literals(["connecting", "streaming", "error"]),
  detail: Schema.NullOr(Schema.String),
  /** A frame arrived during this session, so a reconnect can keep showing it. */
  hasFrame: Schema.Boolean,
  screen: Schema.NullOr(DeviceScreen),
  mjpeg: Schema.Boolean,
  inputConnected: Schema.Boolean,
  inputDetail: Schema.NullOr(Schema.String),
  duoPending: Schema.Boolean,
  duoRequested: Schema.NullOr(Schema.String),
  duoRequestedAngle: Schema.NullOr(Schema.Number),
  duoError: Schema.NullOr(Schema.String),
  phoneUnavailable: Schema.Boolean,
});
export type DeviceStreamReport = typeof DeviceStreamReport.Type;

export const IDLE_STREAM_REPORT: DeviceStreamReport = {
  status: "connecting",
  detail: null,
  hasFrame: false,
  screen: null,
  mjpeg: false,
  inputConnected: false,
  inputDetail: null,
  duoPending: false,
  duoRequested: null,
  duoRequestedAngle: null,
  duoError: null,
  phoneUnavailable: false,
};

/** The imperative side of a mounted stream, for the controls rail's Commands. */
export interface DeviceViewHandle {
  readonly client: DeviceStreamClient;
  readonly screen: () => DeviceScreenSize | null;
  readonly resetPose: () => void;
  readonly cancelInput: () => void;
}

/**
 * The mounted streams of one workspace, by view key: the mount registers its handle for its
 * lifetime, and the rail's Commands find it here.
 */
export class DeviceViews extends Context.Service<
  DeviceViews,
  {
    readonly register: (
      viewKey: string,
      handle: DeviceViewHandle,
    ) => Effect.Effect<void, never, Scope.Scope>;
    readonly get: (viewKey: string) => Option.Option<DeviceViewHandle>;
  }
>()("@t3tools/web-effect/components/device/deviceStream/DeviceViews") {
  static readonly layer = Layer.sync(DeviceViews, () => {
    const handles = new Map<string, DeviceViewHandle>();
    return DeviceViews.of({
      register: Effect.fn("DeviceViews.register")(function* (viewKey, handle) {
        yield* Effect.acquireRelease(
          Effect.sync(() => handles.set(viewKey, handle)),
          () =>
            Effect.sync(() => {
              if (handles.get(viewKey) === handle) handles.delete(viewKey);
            }),
        );
      }),
      get: (viewKey) => Option.fromNullishOr(handles.get(viewKey)),
    });
  });
}

const AX_POLL = "2 seconds";

interface ActiveViewer {
  readonly update: () => void;
  readonly resetPose: () => void;
  readonly cancelInput: () => void;
  readonly dispose: () => void;
}

interface MountableViewer {
  readonly resize: (width: number, height: number, pixelRatio: number) => void;
  readonly screenPoint: (
    x: number,
    y: number,
    captured?: boolean,
  ) => { x: number; y: number } | null;
  readonly orbit: (deltaX: number, deltaY: number) => void;
  readonly setInteractionActive: (active: boolean, mode: "touch" | "orbit") => void;
  readonly resetPose: () => void;
  readonly dispose: () => void;
}

/**
 * Hosts a built 3D viewer on its canvas: resizing, pointer and trackpad input, and teardown.
 * Ported from apps/web's mountDeviceViewer; Electron's trackpad-end signal is desktop-only.
 */
function attachViewer<V extends MountableViewer>(
  canvas: HTMLCanvasElement,
  host: HTMLElement,
  viewer: V,
  options: {
    readonly touch: (phase: "begin" | "move" | "end", point: { x: number; y: number }) => void;
    readonly cancelInput?: () => void;
    readonly pinch?: Parameters<typeof bindPhoneTrackpad>[2];
  },
) {
  const interaction = createPhoneInteraction({
    screenPoint: (point, captured) => viewer.screenPoint(point.x, point.y, captured),
    touch: options.touch,
    orbit: viewer.orbit,
    zoomBy: () => {},
    onInteractionActive: viewer.setInteractionActive,
  });
  const resize = () => {
    const { width, height } = host.getBoundingClientRect();
    viewer.resize(width, height, window.devicePixelRatio);
  };
  const observer = new ResizeObserver(resize);
  observer.observe(host);
  resize();
  const trackpad = bindPhoneTrackpad(canvas, interaction, options.pinch);
  const cancel = () => {
    interaction.end();
    trackpad.cancel();
    options.cancelInput?.();
  };
  window.addEventListener("blur", cancel);
  const point = (event: PointerEvent) => {
    const rect = canvas.getBoundingClientRect();
    return {
      x: (event.clientX - rect.left) / rect.width,
      y: (event.clientY - rect.top) / rect.height,
    };
  };
  let press: { readonly pointerId: number; readonly pointerType: string } | null = null;
  const down = (event: PointerEvent) => {
    if (event.button !== 0) return;
    if (!interaction.begin(event.pointerId, point(event), event.altKey)) return;
    press = { pointerId: event.pointerId, pointerType: event.pointerType };
    event.preventDefault();
    canvas.setPointerCapture(event.pointerId);
    (canvas.closest('[role="application"]') as HTMLElement | null)?.focus();
  };
  const move = (event: PointerEvent) => {
    if (press !== null && isPressMove(press, event))
      interaction.move(press.pointerId, point(event));
  };
  const up = (event: PointerEvent) => {
    interaction.move(event.pointerId, point(event));
    interaction.end(event.pointerId);
  };
  const end = (event: PointerEvent) => interaction.end(event.pointerId);
  canvas.addEventListener("pointerdown", down);
  canvas.addEventListener("pointermove", move);
  canvas.addEventListener("pointerup", up);
  canvas.addEventListener("pointercancel", end);
  canvas.addEventListener("lostpointercapture", end);
  return {
    interaction,
    cancel,
    cancelTrackpad: () => trackpad.cancel(),
    dispose: () => {
      trackpad.dispose();
      interaction.end();
      observer.disconnect();
      window.removeEventListener("blur", cancel);
      viewer.dispose();
    },
  };
}

export const StreamDeviceArgs = {
  /** Names this view's handle; unique per panel and device. */
  viewKey: Schema.String,
  platform: Schema.Literals(["ios", "android"]),
  hostId: DeviceHostId,
  deviceId: DeviceId,
  deviceName: Schema.String,
  /** The host serves only serve-sim's stream and input socket (Simlock). */
  serveSimOnly: Schema.Boolean,
  hubBasePath: Schema.String,
  /** Show the 3D device; the flat frame stays laid out underneath for input fallback. */
  phone: Schema.Boolean,
  axOverlay: Schema.Boolean,
  keyboard: Schema.Boolean,
  foldAngle: Schema.NullOr(Schema.Number),
  hingePreview: Schema.NullOr(Schema.Number),
  /** Room the controls rail takes on the right. */
  inset: Schema.Number,
  /** A new value reconnects the stream. */
  attempt: Schema.Number,
  locale: Schema.String,
};

/**
 * Streams one device into the element: video onto a canvas (or an MJPEG image), touch, keys and
 * paste back to the device, the accessibility overlay and the 3D viewers. Frames and input stay
 * here; only connection state reaches the component.
 */
export const StreamDevice = Mount.makeStream(
  "StreamDevice",
  { args: StreamDeviceArgs },
  (node: HTMLDivElement, initial, changes) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const api = yield* DeviceApi.DeviceApi;
        const views = yield* DeviceViews;
        return Stream.callback<DeviceStreamReport>((reports) =>
          Effect.gen(function* () {
            if (typeof window === "undefined") return;
            // Input callbacks start the viewer and AX polling; the set interrupts both with the mount.
            const runFork = yield* FiberSet.makeRuntime<never>();
            let args = initial;
            const { platform, deviceId } = initial;
            const m = messagesFor(initial.locale);
            const model = deviceModel(platform, initial.deviceName);
            const isDuo = model?.id === "iphone-duo";
            const keyboardSource = deviceKeyboard(platform, initial.deviceName);

            const frame = document.createElement("div");
            frame.className = "relative select-none";
            const media = document.createElement("div");
            media.className = "absolute top-0 left-0";
            const canvas = document.createElement("canvas");
            canvas.style.display = "block";
            canvas.style.width = "100%";
            canvas.style.height = "100%";
            media.append(canvas);
            const axLayer = document.createElement("div");
            axLayer.className = "pointer-events-none absolute inset-0";
            axLayer.setAttribute("aria-hidden", "true");
            frame.append(media, axLayer);
            const phoneLayer = document.createElement("div");
            phoneLayer.className = "absolute inset-0";
            phoneLayer.hidden = true;
            node.append(frame, phoneLayer);

            let report = IDLE_STREAM_REPORT;
            let image: HTMLImageElement | null = null;
            let frameListener: (() => void) | null = null;
            let controlRejected: (() => void) | null = null;
            let viewer: ActiveViewer | null = null;
            let viewerFiber: Fiber.Fiber<unknown, unknown> | null = null;
            let axFiber: Fiber.Fiber<unknown, unknown> | null = null;
            let pointer: { pointerId: number; pointerType: string; x: number; y: number } | null =
              null;

            const layout = () => {
              const rect = node.getBoundingClientRect();
              const fitted = fitDeviceFrame(
                screenAspect(platform, report.screen),
                rect.width,
                rect.height,
                args.inset,
              );
              frame.style.width = `${fitted.width}px`;
              frame.style.height = `${fitted.height}px`;
              const rotation = screenRotation(platform, report.screen);
              const sideways = rotation === 90 || rotation === -90;
              for (const element of [media, image]) {
                if (!element) continue;
                element.style.width = `${sideways ? fitted.height : fitted.width}px`;
                element.style.height = `${sideways ? fitted.width : fitted.height}px`;
                element.style.left = sideways ? `${(fitted.width - fitted.height) / 2}px` : "0";
                element.style.top = sideways ? `${(fitted.height - fitted.width) / 2}px` : "0";
                element.style.transform = rotation ? `rotate(${rotation}deg)` : "";
              }
              const phone = args.phone && viewerFiber !== null;
              frame.style.visibility = phone ? "hidden" : "";
              frame.style.pointerEvents = phone ? "none" : "";
              phoneLayer.hidden = !phone;
            };

            const update = (patch: Partial<DeviceStreamReport>) => {
              report = { ...report, ...patch };
              Queue.offerUnsafe(reports, report);
              layout();
            };

            const access = yield* api
              .hubAccess({ hostId: initial.hostId, hubBasePath: initial.hubBasePath })
              .pipe(
                Effect.catch((error) =>
                  Effect.sync(() => {
                    update({ status: "error", detail: DeviceApi.deviceErrorText(error) });
                    return null;
                  }),
                ),
              );
            if (access === null) return;

            const client = createDeviceStreamClient(
              { platform, deviceId, access, serveSimOnly: initial.serveSimOnly },
              createCanvasFrameSink(canvas, () => frameListener?.()),
              {
                onDuoControl: (duo) => {
                  if (duo.error && duo.error !== report.duoError) controlRejected?.();
                  update({
                    duoPending: duo.pending,
                    duoRequested: duo.requested?.control ?? null,
                    duoRequestedAngle:
                      duo.requested?.control === "angle" ? duo.requested.value : null,
                    duoError: duo.error,
                  });
                },
                onDuoUnavailable: () => update({ phoneUnavailable: true }),
                onStatus: (status, detail) =>
                  update({
                    status,
                    detail: detail ?? null,
                    ...(status === "streaming" ? { hasFrame: true } : {}),
                  }),
                onScreen: (screen) => {
                  update({ screen: { ...screen } });
                  viewer?.update();
                },
                // Same-origin hub access rides the session cookie, so there is no ticket to renew.
                onUnauthorized: () => {},
                onMjpegFallback: () => {
                  image?.remove();
                  image = document.createElement("img");
                  image.alt = "";
                  image.draggable = false;
                  image.className = "absolute top-0 left-0 object-contain";
                  media.hidden = true;
                  frame.insertBefore(image, axLayer);
                  client.setMjpegImage(image);
                  update({ mjpeg: true });
                },
                onCanvasVideo: () => {
                  client.setMjpegImage(null);
                  image?.remove();
                  image = null;
                  media.hidden = false;
                  update({ mjpeg: false });
                },
                onInputConnected: (connected, detail) => {
                  if (!connected) pointer = null;
                  update({ inputConnected: connected, inputDetail: detail ?? null });
                },
              },
              m,
            );

            const markUnavailable = () => update({ phoneUnavailable: true });
            const onModelError = (cause: unknown) =>
              console.warn("Device 3D asset could not load", cause);

            const buildPhone = (
              threeCanvas: HTMLCanvasElement,
              create: typeof import("@t3tools/client-runtime/device/phone-viewer").createPhoneViewer,
            ): ActiveViewer => {
              const profileFor = () => {
                const aspect = screenAspect(platform, report.screen);
                return resolveDeviceShape({
                  platform,
                  name: initial.deviceName,
                  portraitAspect: Math.min(aspect, 1 / aspect),
                });
              };
              const accessory = () => (args.keyboard ? keyboardSource : null);
              const phone = create({
                canvas: threeCanvas,
                source: canvas,
                onUnavailable: markUnavailable,
                onModelError,
                profile: profileFor(),
                model,
                accessory: accessory(),
                foldAngle: args.foldAngle,
              });
              const attached = attachViewer(threeCanvas, phoneLayer, phone, {
                touch: (phase, point) => client.sendTouch(phase, point.x, point.y),
              });
              phone.setScreen(report.screen);
              frameListener = phone.frameUpdated;
              phone.frameUpdated();
              let shown = { screen: report.screen, keyboard: args.keyboard, fold: args.foldAngle };
              return {
                update: () => {
                  if (shown.fold !== args.foldAngle) phone.setFoldAngle(args.foldAngle);
                  if (shown.screen !== report.screen || shown.keyboard !== args.keyboard) {
                    attached.interaction.end();
                    phone.setModel(model);
                    phone.setAccessory(accessory());
                    phone.setScreen(report.screen, profileFor());
                  }
                  shown = { screen: report.screen, keyboard: args.keyboard, fold: args.foldAngle };
                },
                resetPose: phone.resetPose,
                cancelInput: attached.cancel,
                dispose: () => {
                  frameListener = null;
                  attached.dispose();
                },
              };
            };

            const buildDuo = (
              threeCanvas: HTMLCanvasElement,
              create: typeof import("@t3tools/client-runtime/device/duo-viewer").createDuoViewer,
            ): ActiveViewer | null => {
              if (model === null) return null;
              const sources = {
                1: document.createElement("canvas"),
                3: document.createElement("canvas"),
              };
              const duo = create({
                canvas: threeCanvas,
                sources,
                model,
                onUnavailable: markUnavailable,
                onModelError,
                onPanelRequested: (panel) =>
                  client.controlDuo({
                    control: "physical",
                    value: panel === 1 ? "facedown" : "faceup",
                  }),
                onOrientationRequested: (value) =>
                  client.controlDuo({ control: "orientation", value }),
              });
              let screen = report.screen;
              let pinchActive = false;
              const pinch = createDuoPinch({
                angle: () =>
                  args.hingePreview ?? screen?.hingeAngle ?? (screen?.screenId === 1 ? 0 : 180),
                contains: (x, y) => !!screen && duo.beginHinge(x, y),
                change: (angle) => {
                  pinchActive = angle !== null;
                  duo.setHingePreview(angle ?? args.hingePreview, true);
                  if (angle !== null) client.controlDuo({ control: "angle", value: angle });
                },
              });
              const attached = attachViewer(
                threeCanvas,
                phoneLayer,
                {
                  ...duo,
                  setInteractionActive: (active, mode) => duo.setInteractionActive(active, mode),
                },
                {
                  touch: (phase, point) => client.sendRawTouch(phase, point.x, point.y),
                  cancelInput: () => duo.cancelInput(),
                  pinch: {
                    begin: (x, y) => pinch.begin(x, y),
                    move: pinch.move,
                    end: pinch.end,
                  },
                },
              );
              controlRejected = () => {
                attached.cancelTrackpad();
                duo.rejectOrientation();
              };
              duo.setScreen(screen);
              duo.setHingePreview(args.hingePreview);
              client.setDuoPanels({
                onScreen: (next) => {
                  screen = next;
                  attached.interaction.end();
                  duo.setScreen(next);
                },
                cover: createCanvasFrameSink(sources[1], () => duo.frameUpdated(1)),
                inner: createCanvasFrameSink(sources[3], () => duo.frameUpdated(3)),
              });
              frameListener = () => {
                const panel = screen?.screenId;
                if (panel === 1 || panel === 3) duo.frameUpdated(panel, canvas);
              };
              let preview = args.hingePreview;
              return {
                update: () => {
                  if (preview !== args.hingePreview && !pinchActive)
                    duo.setHingePreview(args.hingePreview);
                  preview = args.hingePreview;
                },
                resetPose: duo.resetPose,
                cancelInput: attached.cancel,
                dispose: () => {
                  frameListener = null;
                  controlRejected = null;
                  client.setDuoPanels(null);
                  attached.dispose();
                },
              };
            };

            const startViewer = () => {
              const shadow = document.createElement("div");
              shadow.setAttribute("aria-hidden", "true");
              shadow.className =
                "pointer-events-none absolute bottom-[6%] left-1/2 h-5 w-2/5 -translate-x-1/2 rounded-full bg-foreground/10 blur-xl";
              const threeCanvas = document.createElement("canvas");
              threeCanvas.className = "size-full touch-none";
              threeCanvas.setAttribute(
                "aria-label",
                isDuo
                  ? m(
                      msg(
                        "Interactive 3D iPhone Duo. Drag the screen to interact. Drag outside it or swipe with two fingers to turn. Pinch over the device to open or close its hinge.",
                      ),
                    )
                  : m(
                      msg(
                        "Interactive 3D device. Drag the screen to interact. Drag outside it or swipe with two fingers to turn.",
                      ),
                    ),
              );
              phoneLayer.replaceChildren(shadow, threeCanvas);
              const load = isDuo
                ? Effect.tryPromise({
                    try: () => import("@t3tools/client-runtime/device/duo-viewer"),
                    catch: String,
                  }).pipe(Effect.map((module) => buildDuo(threeCanvas, module.createDuoViewer)))
                : Effect.tryPromise({
                    try: () => import("@t3tools/client-runtime/device/phone-viewer"),
                    catch: String,
                  }).pipe(
                    Effect.map((module) => buildPhone(threeCanvas, module.createPhoneViewer)),
                  );
              viewerFiber = runFork(
                load.pipe(
                  Effect.flatMap((built) =>
                    Effect.sync(() => {
                      if (built === null) markUnavailable();
                      viewer = built;
                    }),
                  ),
                  Effect.catchCause(() => Effect.sync(markUnavailable)),
                ),
              );
            };

            const stopViewer = () => {
              if (viewerFiber) runFork(Fiber.interrupt(viewerFiber));
              viewerFiber = null;
              viewer?.dispose();
              viewer = null;
              phoneLayer.replaceChildren();
            };

            const syncViewer = () => {
              const wanted = args.phone && !report.phoneUnavailable;
              if (wanted && viewerFiber === null) startViewer();
              else if (!wanted && viewerFiber !== null) stopViewer();
              viewer?.update();
              layout();
            };

            const drawAx = (elements: ReadonlyArray<DeviceAxElement>) => {
              axLayer.replaceChildren(
                ...elements.map((element) => {
                  const box = document.createElement("div");
                  box.className = "absolute border border-info/80 bg-info/10";
                  box.style.left = `${element.x * 100}%`;
                  box.style.top = `${element.y * 100}%`;
                  box.style.width = `${element.width * 100}%`;
                  box.style.height = `${element.height * 100}%`;
                  if (element.label) {
                    const label = document.createElement("span");
                    label.className =
                      "absolute -top-3.5 left-0 max-w-full truncate rounded-sm bg-info px-1 text-3xs leading-3.5 text-white";
                    label.textContent = element.label;
                    box.append(label);
                  }
                  return box;
                }),
              );
            };

            const syncAx = () => {
              if (args.axOverlay && axFiber === null) {
                // A failed poll keeps the last frames on screen; the next poll replaces them.
                axFiber = runFork(
                  fetchDeviceAxElements({ access, platform, deviceId }).pipe(
                    Effect.tap((elements) => Effect.sync(() => drawAx(elements))),
                    Effect.ignore,
                    Effect.repeat(Schedule.spaced(AX_POLL)),
                  ),
                );
              } else if (!args.axOverlay && axFiber !== null) {
                runFork(Fiber.interrupt(axFiber));
                axFiber = null;
                axLayer.replaceChildren();
              }
            };

            const normalized = (event: PointerEvent) => {
              const rect = frame.getBoundingClientRect();
              return {
                x: Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width)),
                y: Math.min(1, Math.max(0, (event.clientY - rect.top) / rect.height)),
              };
            };
            const endPointer = (event: PointerEvent) => {
              if (pointer?.pointerId !== event.pointerId) return;
              const last = pointer;
              pointer = null;
              const { x, y } = event.type === "lostpointercapture" ? last : normalized(event);
              client.sendTouch("end", x, y);
            };
            const listeners: Array<[EventTarget, string, (event: never) => void]> = [
              [
                frame,
                "pointerdown",
                (event: PointerEvent) => {
                  if (event.button !== 0 || !report.inputConnected || pointer !== null) return;
                  frame.setPointerCapture(event.pointerId);
                  node.focus();
                  const { x, y } = normalized(event);
                  pointer = { pointerId: event.pointerId, pointerType: event.pointerType, x, y };
                  client.sendTouch("begin", x, y);
                },
              ],
              [
                frame,
                "pointermove",
                (event: PointerEvent) => {
                  const current = pointer;
                  if (current === null || !isPressMove(current, event)) return;
                  const { x, y } = normalized(event);
                  pointer = { ...current, x, y };
                  client.sendTouch("move", x, y);
                },
              ],
              [frame, "pointerup", endPointer],
              [frame, "pointercancel", endPointer],
              [frame, "lostpointercapture", endPointer],
              [
                node,
                "keydown",
                (event: KeyboardEvent) => {
                  // A disconnected input takes no keys, so Tab still leaves the screen.
                  if (event.target !== node || !report.inputConnected) return;
                  if (event.metaKey && !["r", "R"].includes(event.key)) return;
                  // Let browser paste chords fire the paste event.
                  if (
                    (event.ctrlKey && (event.key === "v" || event.key === "V")) ||
                    (event.shiftKey && event.key === "Insert")
                  )
                    return;
                  event.preventDefault();
                  client.sendKey(event, "down");
                },
              ],
              [
                node,
                "keyup",
                (event: KeyboardEvent) => {
                  if (event.target === node) client.sendKey(event, "up");
                },
              ],
              [
                node,
                "paste",
                (event: ClipboardEvent) => {
                  if (event.target !== node) return;
                  event.preventDefault();
                  client.sendText(event.clipboardData?.getData("text/plain") ?? "");
                },
              ],
            ];
            for (const [target, type, listener] of listeners)
              target.addEventListener(type, listener as EventListener);
            const observer = new ResizeObserver(layout);
            observer.observe(node);

            yield* views.register(initial.viewKey, {
              client,
              screen: () => report.screen,
              resetPose: () => viewer?.resetPose(),
              cancelInput: () => viewer?.cancelInput(),
            });

            yield* Effect.addFinalizer(() =>
              Effect.sync(() => {
                observer.disconnect();
                for (const [target, type, listener] of listeners)
                  target.removeEventListener(type, listener as EventListener);
                stopViewer();
                client.stop();
                frame.remove();
                phoneLayer.remove();
              }),
            );

            client.start();
            syncAx();
            syncViewer();

            yield* Stream.runForEach(changes, (next) =>
              Effect.sync(() => {
                const previous = args;
                args = next;
                if (next.attempt !== previous.attempt) {
                  client.stop();
                  update({ phoneUnavailable: false });
                  client.start();
                }
                syncAx();
                syncViewer();
              }),
            ).pipe(Effect.forkScoped);
          }),
        );
      }),
    ),
);
