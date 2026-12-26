import type {
  ContextMenuItem,
  ContextMenuSource,
  DesktopBridge,
  DesktopTheme,
  QuitShortcutHintEvent,
} from "@t3tools/contracts/ipc";
import type {
  DesktopAppActivationRequest,
  DesktopAppActivationResponse,
} from "@t3tools/contracts/desktopAppActivation";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { DesktopBridgeRef } from "../../lib/desktop.ts";

export class DesktopShellCallError extends Schema.TaggedError<DesktopShellCallError>()(
  "DesktopShellCallError",
  { operation: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `The desktop ${this.operation} failed.`;
  }
}

/**
 * The Electron window around the app: menu actions, window state, deep links, native menus.
 * Without the bridge streams are empty and actions do nothing. Failed bridge calls are logged
 * and dropped, as apps/web's `.catch(() => undefined)`: a caller can't fix a lost IPC call.
 */
export class DesktopShell extends Context.Service<
  DesktopShell,
  {
    readonly available: boolean;
    /** Application menu items and shortcuts a focused preview forwards, by command name. */
    readonly menuActions: Stream.Stream<string>;
    /** Whether the window is in native fullscreen, current first; empty without the bridge. */
    readonly windowFullscreen: Stream.Stream<boolean>;
    /** The OS dismissed the dock badge (macOS activation), so pending notifications are read. */
    readonly notificationBadgeCleared: Stream.Stream<void>;
    readonly quitShortcutHints: Stream.Stream<QuitShortcutHintEvent>;
    /** Chromium brackets each trackpad scroll, momentum included, with these. */
    readonly trackpadScroll: Stream.Stream<"begin" | "end">;
    /** Web links the OS hands the app; the desktop holds them until this stream runs. */
    readonly webLinks: Stream.Stream<string>;
    /** `t3 <dir>` requests; the desktop holds them until this stream runs. */
    readonly activationRequests: Stream.Stream<DesktopAppActivationRequest>;
    readonly completeActivation: (response: DesktopAppActivationResponse) => Effect.Effect<void>;
    /** The chosen item's id, or null when dismissed or without the bridge. */
    readonly showContextMenu: <T extends string>(
      items: ReadonlyArray<ContextMenuItem<T>>,
      position: { readonly x: number; readonly y: number },
      source?: ContextMenuSource,
    ) => Effect.Effect<T | null>;
    readonly revealWindow: Effect.Effect<void>;
    /**
     * A thread pop-out is an empty window this page draws into. The desktop refuses
     * `window.open`, so this lets the next `window.open("about:blank", name)` through.
     */
    readonly allowThreadPopout: (name: string) => Effect.Effect<void>;
    /** Raises the pop-out window named `name`; a page cannot raise an Electron window itself. */
    readonly revealThreadPopout: (name: string) => Effect.Effect<void>;
    readonly setTheme: (theme: DesktopTheme) => Effect.Effect<void>;
    readonly pasteAsText: Effect.Effect<void>;
    /** Asks for a custom frontend, or with `restore` goes back to the bundled one; both reload. */
    readonly switchFrontend: (restore: boolean) => Effect.Effect<void>;
  }
>()("@t3tools/web-effect/services/desktop/DesktopShell") {}

const makeFor = (bridge: DesktopBridge | undefined) => {
  const call = <A>(operation: string, run: (bridge: DesktopBridge) => Promise<A>, fallback: A) =>
    bridge === undefined
      ? Effect.succeed(fallback)
      : Effect.tryPromise({
          try: () => run(bridge),
          catch: (cause) => new DesktopShellCallError({ operation, cause }),
        }).pipe(
          Effect.tapError((error) => Effect.logWarning(error.message, { error })),
          Effect.orElseSucceed(() => fallback),
        );

  /** A bridge `onX(listener) => unsubscribe` as a Stream that unsubscribes when it stops. */
  const listen = <A>(
    subscribe: (bridge: DesktopBridge, emit: (value: A) => void) => () => void,
  ): Stream.Stream<A> =>
    bridge === undefined
      ? Stream.empty
      : Stream.callback<A>((queue) =>
          Effect.acquireRelease(
            Effect.sync(() => subscribe(bridge, (value) => Queue.offerUnsafe(queue, value))),
            (unsubscribe) => Effect.sync(unsubscribe),
          ),
        );

  /**
   * A handler the desktop queues for until the renderer says it listens; it is told again when
   * the stream stops, so the desktop holds new items for the next listener.
   */
  const listenWhenReady = <A>(
    subscribe: (bridge: DesktopBridge, emit: (value: A) => void) => () => void,
    setReady: (bridge: DesktopBridge, ready: boolean) => Promise<void>,
  ): Stream.Stream<A> =>
    bridge === undefined
      ? Stream.empty
      : Stream.callback<A>((queue) =>
          Effect.gen(function* () {
            yield* Effect.acquireRelease(
              Effect.sync(() => subscribe(bridge, (value) => Queue.offerUnsafe(queue, value))),
              (unsubscribe) => Effect.sync(unsubscribe),
            );
            yield* Effect.acquireRelease(
              call("listener ready", (b) => setReady(b, true), undefined),
              () => call("listener stop", (b) => setReady(b, false), undefined),
            );
          }),
        );

  return DesktopShell.of({
    available: bridge !== undefined,
    menuActions: listen((b, emit) => b.onMenuAction(emit)),
    windowFullscreen: listen<boolean>((b, emit) => {
      const unsubscribe = b.onWindowFullscreenStateChange(emit);
      // The window may have changed state before this subscription.
      emit(b.getWindowFullscreenState());
      return unsubscribe;
    }),
    notificationBadgeCleared: listen<void>((b, emit) => b.onNotificationBadgeClear(() => emit())),
    quitShortcutHints: listen((b, emit) => b.onQuitShortcut(emit)),
    trackpadScroll: listen<"begin" | "end">((b, emit) => {
      const stopBegin = b.onTrackpadScrollBegin(() => emit("begin"));
      const stopEnd = b.onTrackpadScrollEnd(() => emit("end"));
      return () => {
        stopBegin();
        stopEnd();
      };
    }),
    webLinks: listenWhenReady(
      (b, emit) => b.webLinks.onOpen(emit),
      (b, ready) => b.webLinks.setReady(ready),
    ),
    activationRequests: listenWhenReady(
      (b, emit) => b.appActivation.onRequest(emit),
      (b, ready) => b.appActivation.setReady(ready),
    ),
    completeActivation: Effect.fn("DesktopShell.completeActivation")(function* (response) {
      yield* call("activation reply", (b) => b.appActivation.complete(response), undefined);
    }),
    showContextMenu: Effect.fn("DesktopShell.showContextMenu")(function* <T extends string>(
      items: ReadonlyArray<ContextMenuItem<T>>,
      position: { readonly x: number; readonly y: number },
      source?: ContextMenuSource,
    ) {
      return yield* call<T | null>(
        "context menu",
        (b) => b.showContextMenu<T>(items, { x: position.x, y: position.y }, source),
        null,
      );
    }),
    revealWindow: call("window reveal", (b) => b.revealWindow(), undefined),
    allowThreadPopout: Effect.fn("DesktopShell.allowThreadPopout")(function* (name) {
      yield* call("thread pop-out", (b) => b.allowThreadPopout(name), undefined);
    }),
    revealThreadPopout: Effect.fn("DesktopShell.revealThreadPopout")(function* (name) {
      yield* call("thread pop-out reveal", (b) => b.revealThreadPopout(name), undefined);
    }),
    setTheme: Effect.fn("DesktopShell.setTheme")(function* (theme) {
      yield* call("theme sync", (b) => b.setTheme(theme), undefined);
    }),
    pasteAsText: call("paste as text", (b) => b.pasteAsText(), undefined),
    switchFrontend: Effect.fn("DesktopShell.switchFrontend")(function* (restore) {
      yield* call(
        "frontend switch",
        (b) =>
          (restore ? b.restoreBundledFrontend?.() : b.chooseCustomFrontend?.()) ??
          Promise.resolve(),
        undefined,
      );
    }),
  });
};

export const layer = Layer.effect(
  DesktopShell,
  Effect.gen(function* () {
    return makeFor(yield* DesktopBridgeRef);
  }),
);

/** For tests: a fake bridge, or none for the browser build. */
export const layerFor = (bridge: DesktopBridge | undefined) =>
  Layer.sync(DesktopShell, () => makeFor(bridge));
