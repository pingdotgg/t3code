import type {
  DesktopBridge,
  DesktopCaptureConfigApplied,
  DesktopCaptureConfigPreview,
  DesktopCaptureConfigRequest,
  DesktopSnapShotEvent,
  DesktopSnapShotSetupAction,
  DesktopSnapShotShortcutAvailability,
  DesktopSnapShotState,
  SnapShotShortcut,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import { desktopBridge } from "../../../lib/desktop.ts";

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

/** A capture the desktop took, ready for the composer to attach; `failed` reports a lost one. */
export type SnapShotArrival =
  | { readonly _tag: "Captured"; readonly file: File }
  | { readonly _tag: "Failed"; readonly message: string | null };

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
     * Takers drain one at a time, so a capture reaches one draft.
     */
    readonly arrivals: Stream.Stream<SnapShotArrival>;
  }
>()("@t3tools/web-effect/components/desktop/snapshot/SnapShots") {}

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
  arrivals: Stream.empty,
});

const makeFor = Effect.fnUntraced(function* (bridge: DesktopBridge | undefined) {
  if (!bridge) return unavailable;
  const draining = yield* Semaphore.make(1);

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

  const drain = (offer: (arrival: SnapShotArrival) => void) =>
    draining.withPermits(1)(
      Effect.gen(function* () {
        const pending = yield* call("listPendingSnapShots", () => bridge.listPendingSnapShots());
        for (const item of pending) {
          const capture = yield* call("readSnapShot", () => bridge.readSnapShot(item.id));
          offer({
            _tag: "Captured",
            file: toFile(capture.dataUrl, capture.name, capture.mimeType),
          });
          // Nothing here flies the capture into the composer, so its overlay goes now.
          yield* call("dismissSnapShotAnimation", () => bridge.dismissSnapShotAnimation(item.id));
          yield* call("acknowledgeSnapShot", () => bridge.acknowledgeSnapShot(item.id));
        }
      }),
    );

  const arrivals = Stream.callback<SnapShotArrival>((queue) =>
    Effect.gen(function* () {
      const offer = (arrival: SnapShotArrival) => Queue.offerUnsafe(queue, arrival);
      const report = (error: SnapShotError) =>
        Effect.sync(() => offer({ _tag: "Failed", message: error.message || null }));
      yield* Stream.merge(focused, events).pipe(
        Stream.prepend([undefined]),
        Stream.runForEach((event) => {
          if (event === undefined || event.type === "ready") {
            return drain(offer).pipe(Effect.catch(report));
          }
          if (event.type !== "failed") return Effect.void;
          return Effect.gen(function* () {
            if (event.id !== undefined) {
              const id = event.id;
              yield* call("dismissSnapShotAnimation", () => bridge.dismissSnapShotAnimation(id));
            }
            const current = yield* call("getSnapShotState", () => bridge.getSnapShotState());
            offer({ _tag: "Failed", message: current.message });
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
  });
});

export const layer = Layer.effect(SnapShots, makeFor(desktopBridge));

/** For tests: a fake bridge. */
export const layerFor = (bridge: DesktopBridge) => Layer.effect(SnapShots, makeFor(bridge));

/** Browsers and tests: nothing captures. */
export const layerUnavailable = Layer.succeed(SnapShots, unavailable);
