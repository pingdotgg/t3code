import type {
  DesktopBridge,
  DesktopCaptureConfigApplied,
  DesktopCaptureConfigPreview,
  DesktopCaptureConfigRequest,
  DesktopSnapShotEvent,
  DesktopSnapShotSetupAction,
  DesktopSnapShotShortcutAvailability,
  DesktopSnapShotState,
} from "@t3tools/contracts/ipc";
import type { SnapShotShortcut } from "@t3tools/contracts/settings";
import type { SnapShotSource } from "@t3tools/contracts/chatAttachment";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import { DesktopBridgeRef } from "../../lib/desktop.ts";

export class SnapShotError extends Schema.TaggedError<SnapShotError>()("SnapShotError", {
  operation: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    // Electron flattens main-process errors into "Error invoking remote method '…': Tag: text".
    const raw = this.cause instanceof Error ? this.cause.message : String(this.cause);
    return raw.replace(/^Error invoking remote method '[^']*':\s*(\w+Error:\s*)?/u, "");
  }
}

/**
 * A capture the desktop took, ready for the composer to attach; `Started` comes first, while the
 * desktop can still fly it into the composer, and `Failed` reports a lost one.
 */
export type SnapShotArrival =
  | { readonly _tag: "Started"; readonly id: string }
  | {
      readonly _tag: "Captured";
      readonly id: string;
      readonly file: File;
      readonly source: SnapShotSource;
    }
  | { readonly _tag: "Failed"; readonly id: string | null; readonly message: string | null };

/** Who takes captures: the main chat, or the side chat with this thread id. */
export interface SnapShotTaker {
  readonly sideChat: string | null;
}

/** apps/web's desktop SnapShot bridge: window captures the desktop app hands to the draft. */
export class SnapShots extends Context.Service<
  SnapShots,
  {
    /** Only the desktop app captures windows. */
    readonly available: boolean;
    /** The capture setup, re-read when the window regains focus or the shortcut changes. */
    readonly state: Stream.Stream<DesktopSnapShotState, SnapShotError>;
    readonly read: Effect.Effect<DesktopSnapShotState, SnapShotError>;
    readonly setup: (action: DesktopSnapShotSetupAction) => Effect.Effect<void, SnapShotError>;
    readonly requestPermissions: (
      includeAccessibility: boolean,
    ) => Effect.Effect<void, SnapShotError>;
    /** Whether the desktop can register `shortcut`; the renderer cannot see other apps' keys. */
    readonly checkShortcut: (
      shortcut: SnapShotShortcut,
    ) => Effect.Effect<DesktopSnapShotShortcutAvailability, SnapShotError>;
    /** Pauses the registered shortcut while a new one is recorded, so pressing it records it. */
    readonly suppressShortcut: (suppressed: boolean) => Effect.Effect<void, SnapShotError>;
    /** Linux (Niri, Hyprland): the shortcut edit to the desktop's own config file, to review. */
    readonly previewConfig: (
      request: DesktopCaptureConfigRequest,
    ) => Effect.Effect<DesktopCaptureConfigPreview | null, SnapShotError>;
    readonly applyConfig: (
      previewId: string,
    ) => Effect.Effect<DesktopCaptureConfigApplied, SnapShotError>;
    /**
     * Pending captures as image files, then each new one; each is acknowledged once handed over.
     * Takers drain one at a time, so a capture reaches one draft. apps/web's focused side chat:
     * a side chat's taker claims captures while it takes them, and the newest claim wins over
     * the main chat's.
     */
    readonly arrivals: (taker: SnapShotTaker) => Stream.Stream<SnapShotArrival>;
    /**
     * apps/web's setSnapShotAnimationDestination: the desktop flies capture `id` into `target`'s
     * frame. Without one, the capture's overlay goes as soon as it is handed over.
     */
    readonly setAnimationDestination: (id: string, target: HTMLElement) => Effect.Effect<void>;
  }
>()("@t3tools/web-effect/services/desktop/SnapShots") {}

const call = <A>(operation: string, run: () => Promise<A>) =>
  Effect.tryPromise({ try: run, catch: (cause) => new SnapShotError({ operation, cause }) });

const toFile = (dataUrl: string, name: string, mimeType: string) => {
  const comma = dataUrl.indexOf(",");
  const binary = atob(dataUrl.slice(comma + 1));
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return new File([bytes], name, { type: mimeType });
};

const unavailable = SnapShots.of({
  available: false,
  state: Stream.empty,
  read: Effect.fail(
    new SnapShotError({
      operation: "getSnapShotState",
      cause: new Error("Only available in the desktop app."),
    }),
  ),
  setup: Effect.fn("SnapShots.setup")(function* () {}),
  requestPermissions: Effect.fn("SnapShots.requestPermissions")(function* () {}),
  checkShortcut: Effect.fn("SnapShots.checkShortcut")(function* () {
    return yield* Effect.succeed({ available: false, message: null });
  }),
  suppressShortcut: Effect.fn("SnapShots.suppressShortcut")(function* () {}),
  previewConfig: Effect.fn("SnapShots.previewConfig")(function* () {
    return yield* Effect.succeed(null);
  }),
  applyConfig: Effect.fn("SnapShots.applyConfig")(function* () {
    return yield* new SnapShotError({
      operation: "applySnapShotConfig",
      cause: new Error("Only available in the desktop app."),
    });
  }),
  arrivals: () => Stream.empty,
  setAnimationDestination: Effect.fn("SnapShots.setAnimationDestination")(function* () {}),
});

const DESTINATION_TIMEOUT = "2 seconds";

const afterNextPaint = Effect.callback<void>((resume) => {
  if (typeof requestAnimationFrame !== "function") return resume(Effect.void);
  requestAnimationFrame(() => requestAnimationFrame(() => resume(Effect.void)));
}).pipe(Effect.timeoutOrElse({ duration: "100 millis", orElse: () => Effect.void }));

/** Captures skip the fly-in when the OS asks for less motion, as apps/web does. */
export const prefersReducedMotion = () =>
  typeof window !== "undefined" &&
  typeof window.matchMedia === "function" &&
  window.matchMedia("(prefers-reduced-motion: reduce)").matches;

const makeFor = Effect.fnUntraced(function* (bridge: DesktopBridge | undefined) {
  if (!bridge) return unavailable;
  const draining = yield* Semaphore.make(1);
  // Each capture's flight to its composer tile, settled once it lands.
  const destinations = new Map<string, Promise<void>>();
  // The side chats taking captures, in the order they claimed them.
  const claims: Array<string> = [];
  const takes = (taker: SnapShotTaker) =>
    taker.sideChat === null ? claims.length === 0 : claims.at(-1) === taker.sideChat;

  const events = Stream.callback<DesktopSnapShotEvent>((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => bridge.onSnapShotEvent((event) => Queue.offerUnsafe(queue, event))),
      (unsubscribe) => Effect.sync(unsubscribe),
    ),
  );
  const focused: Stream.Stream<void> =
    typeof window === "undefined"
      ? Stream.empty
      : Stream.callback<void>((queue) =>
          Effect.acquireRelease(
            Effect.sync(() => {
              const notify = () => Queue.offerUnsafe(queue, undefined);
              window.addEventListener("focus", notify);
              return () => window.removeEventListener("focus", notify);
            }),
            (stop) => Effect.sync(stop),
          ),
        );

  const state = Stream.merge(
    focused,
    events.pipe(Stream.filter((event) => event.type === "shortcut-changed")),
  ).pipe(
    Stream.prepend([undefined]),
    Stream.mapEffect(() => call("getSnapShotState", () => bridge.getSnapShotState())),
  );

  const drain = (taker: SnapShotTaker, offer: (arrival: SnapShotArrival) => void) =>
    draining.withPermits(1)(
      Effect.gen(function* () {
        // Every taker hears each capture; only the one it is for reads it.
        if (!takes(taker)) return;
        const pending = yield* call("listPendingSnapShots", () => bridge.listPendingSnapShots());
        for (const item of pending) {
          const capture = yield* call("readSnapShot", () => bridge.readSnapShot(item.id));
          offer({
            _tag: "Captured",
            id: item.id,
            file: toFile(capture.dataUrl, capture.name, capture.mimeType),
            source: capture.source,
          });
          const landing = destinations.get(item.id);
          destinations.delete(item.id);
          if (landing) {
            // The overlay holds the capture over its tile until acknowledged, so the composer
            // paints the attachment first.
            yield* afterNextPaint;
            yield* Effect.promise(() => landing).pipe(
              Effect.timeoutOrElse({ duration: DESTINATION_TIMEOUT, orElse: () => Effect.void }),
            );
            yield* afterNextPaint;
          } else {
            yield* call("dismissSnapShotAnimation", () => bridge.dismissSnapShotAnimation(item.id));
          }
          yield* call("acknowledgeSnapShot", () => bridge.acknowledgeSnapShot(item.id));
        }
      }),
    );

  const arrivals = (taker: SnapShotTaker) =>
    Stream.callback<SnapShotArrival>((queue) =>
      Effect.gen(function* () {
        const sideChat = taker.sideChat;
        if (sideChat !== null) {
          yield* Effect.acquireRelease(
            Effect.sync(() => claims.push(sideChat)),
            () =>
              Effect.sync(() => {
                const at = claims.lastIndexOf(sideChat);
                if (at !== -1) claims.splice(at, 1);
              }),
          );
        }
        const deliver = (arrival: SnapShotArrival) => Queue.offerUnsafe(queue, arrival);
        const report = (error: SnapShotError) =>
          Effect.sync(() => deliver({ _tag: "Failed", id: null, message: error.message || null }));
        yield* Stream.merge(focused, events).pipe(
          Stream.prepend([undefined]),
          Stream.runForEach((event) => {
            if (event === undefined || event.type === "ready") {
              return drain(taker, deliver).pipe(Effect.catch(report));
            }
            if (event.type === "started") {
              return Effect.sync(() => {
                if (takes(taker)) deliver({ _tag: "Started", id: event.id });
              });
            }
            if (event.type !== "failed" || !takes(taker)) return Effect.void;
            return Effect.gen(function* () {
              if (event.id !== undefined) {
                const id = event.id;
                destinations.delete(id);
                yield* call("dismissSnapShotAnimation", () => bridge.dismissSnapShotAnimation(id));
              }
              const current = yield* call("getSnapShotState", () => bridge.getSnapShotState());
              deliver({ _tag: "Failed", id: event.id ?? null, message: current.message });
            }).pipe(Effect.catch(report));
          }),
          Effect.forkScoped,
        );
      }),
    );

  return SnapShots.of({
    available: true,
    state,
    read: call("getSnapShotState", () => bridge.getSnapShotState()),
    setup: Effect.fn("SnapShots.setup")(function* (action) {
      yield* call("setupSnapShot", () => bridge.setupSnapShot(action));
    }),
    requestPermissions: Effect.fn("SnapShots.requestPermissions")(function* (includeAccessibility) {
      yield* call("requestSnapShotPermissions", () =>
        bridge.requestSnapShotPermissions(includeAccessibility),
      );
    }),
    checkShortcut: Effect.fn("SnapShots.checkShortcut")(function* (shortcut) {
      return yield* call("checkSnapShotShortcut", () => bridge.checkSnapShotShortcut(shortcut));
    }),
    suppressShortcut: Effect.fn("SnapShots.suppressShortcut")(function* (suppressed) {
      yield* call("setSnapShotShortcutSuppressed", () =>
        bridge.setSnapShotShortcutSuppressed(suppressed),
      );
    }),
    previewConfig: Effect.fn("SnapShots.previewConfig")(function* (request) {
      return yield* call("previewSnapShotConfig", () => bridge.previewSnapShotConfig(request));
    }),
    applyConfig: Effect.fn("SnapShots.applyConfig")(function* (previewId) {
      return yield* call("applySnapShotConfig", () => bridge.applySnapShotConfig(previewId));
    }),
    arrivals,
    setAnimationDestination: Effect.fn("SnapShots.setAnimationDestination")((id, target) =>
      Effect.sync(() => {
        if (!target.isConnected || prefersReducedMotion()) return;
        const frame = target.getBoundingClientRect();
        if (frame.width <= 0 || frame.height <= 0) return;
        const style = window.getComputedStyle(target);
        const cornerRadius = Number.parseFloat(style.borderTopLeftRadius);
        const borderWidth = Number.parseFloat(style.borderTopWidth);
        const flight = bridge
          .setSnapShotAnimationDestination({
            id,
            viewportFrame: { x: frame.x, y: frame.y, width: frame.width, height: frame.height },
            backgroundColor: style.backgroundColor,
            borderColor: style.borderTopColor,
            borderWidth: Number.isFinite(borderWidth) ? borderWidth : 0,
            cornerRadius: Number.isFinite(cornerRadius) ? cornerRadius : 0,
          })
          .catch(() => undefined);
        destinations.set(id, flight);
      }),
    ),
  });
});

export const layer = Layer.effect(
  SnapShots,
  Effect.gen(function* () {
    return yield* makeFor(yield* DesktopBridgeRef);
  }),
);

/** For tests: a fake bridge. */
export const layerFor = (bridge: DesktopBridge) => Layer.effect(SnapShots, makeFor(bridge));

/** Browsers and tests: nothing captures. */
export const layerUnavailable = Layer.succeed(SnapShots, unavailable);
