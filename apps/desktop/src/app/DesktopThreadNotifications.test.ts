import * as NodeEvents from "node:events";
import { assert, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { DesktopThreadNotification } from "@t3tools/contracts/ipc";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopWindow from "../window/DesktopWindow.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronNotification from "../electron/ElectronNotification.ts";

import * as DesktopThreadNotifications from "./DesktopThreadNotifications.ts";

const input: DesktopThreadNotification = {
  id: "c815595b-7739-4ff0-aef9-ec101a341639",
  tag: "1234567890abcdef",
  environmentId: EnvironmentId.make("remote-environment"),
  threadId: ThreadId.make("thread-1"),
  sideChatParentId: null,
  title: "Thread completed",
  visitedAtMs: null,
  completion: true,
  body: 'a & <b> "quoted"',
};

class NativeNotification extends NodeEvents.EventEmitter {
  closeCount = 0;
  /** Windows creates toasts off the main thread, so "show" can come after a close request. */
  showLater = false;
  readonly options: Electron.NotificationConstructorOptions;
  constructor(options: Electron.NotificationConstructorOptions) {
    super();
    this.options = options;
  }
  show() {
    if (!this.showLater) this.emit("show", {});
  }
  close() {
    this.closeCount++;
    this.emit("close", { reason: "applicationHidden" });
  }
}

/** `initial` is an activation Windows delivers as soon as the app starts listening. */
function setup(initial: Electron.ActivationArguments | null = null) {
  const notifications: NativeNotification[] = [];
  const native = {
    activate: null as null | ((details: Electron.ActivationArguments) => void),
    showLater: false,
    mainActivations: 0,
  };
  const sent: Array<unknown> = [];
  let rendererDestroyed = false;
  let destroyDuringSend = false;
  const app = new NodeEvents.EventEmitter();
  const webContents = Object.assign(new NodeEvents.EventEmitter(), {
    id: 1,
    isDestroyed: () => rendererDestroyed,
    send: (_channel: string, payload: unknown) => {
      if (destroyDuringSend) {
        destroyDuringSend = false;
        rendererDestroyed = true;
      }
      if (rendererDestroyed) throw new Error("Object has been destroyed");
      sent.push(payload);
    },
  });
  const window = { webContents } as unknown as Electron.BrowserWindow;
  const layer = DesktopThreadNotifications.layer.pipe(
    Layer.provide([
      Layer.succeed(ElectronNotification.ElectronNotification, {
        isSupported: Effect.succeed(true),
        create: (options) =>
          Effect.sync(() => {
            const notification = new NativeNotification(options);
            notification.showLater = native.showLater;
            notifications.push(notification);
            return notification as unknown as Electron.Notification;
          }),
        onActivation: (listener) =>
          Effect.sync(() => {
            native.activate = listener;
            if (initial) listener(initial);
          }),
      }),
      Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
        platform: "win32",
      } as DesktopEnvironment.DesktopEnvironment["Service"]),
      Layer.succeed(ElectronWindow.ElectronWindow, {
        main: Effect.succeedSome(window),
      } as ElectronWindow.ElectronWindow["Service"]),
      Layer.succeed(DesktopWindow.DesktopWindow, {
        activate: Effect.sync(() => {
          native.mainActivations++;
        }),
      } as unknown as DesktopWindow.DesktopWindow["Service"]),
      Layer.succeed(ElectronApp.ElectronApp, {
        on: (event: string, listener: () => void) =>
          Effect.acquireRelease(
            Effect.sync(() => {
              app.on(event, listener);
            }),
            () =>
              Effect.sync(() => {
                app.removeListener(event, listener);
              }),
          ).pipe(Effect.asVoid),
      } as ElectronApp.ElectronApp["Service"]),
    ]),
  );
  return {
    notifications,
    native,
    sent,
    app,
    webContents,
    setRendererDestroyed: (destroyed: boolean) => {
      rendererDestroyed = destroyed;
    },
    setDestroyDuringSend: () => {
      destroyDuringSend = true;
    },
    layer,
  };
}

const activationFor = (notification: NativeNotification) => {
  const xml = notification.options.toastXml!;
  const arguments_ = xml.match(/launch="([^"]+)"/)![1]!.replaceAll("&amp;", "&");
  return { type: "click", arguments: arguments_ };
};

it.effect(
  "times out normally, retains clickability, and delivers one navigation across both native callbacks",
  () => {
    const { notifications, native, sent, webContents, layer } = setup();
    return Effect.scoped(
      Effect.gen(function* () {
        const service = yield* DesktopThreadNotifications.DesktopThreadNotifications;
        yield* service.register;
        assert.strictEqual(yield* service.show(input), true);
        const notification = notifications[0]!;
        assert.strictEqual(notification.options.timeoutType, "default");
        assert.notInclude(notification.options.toastXml!, 'scenario="reminder"');
        assert.include(notification.options.toastXml!, "a &amp; &lt;b&gt; &quot;quoted&quot;");
        notification.emit("close", { reason: "timedOut" });
        assert.strictEqual(notification.closeCount, 0);
        notification.emit("click", {});
        native.activate!(activationFor(notification));
        assert.deepStrictEqual(sent, []);
        yield* service.setRendererReady(true);
        assert.deepStrictEqual(sent, [
          {
            type: "activated",
            target: {
              id: input.id,
              environmentId: input.environmentId,
              threadId: input.threadId,
              sideChatParentId: null,
            },
          },
        ]);
        assert.strictEqual(notification.closeCount, 1);
        webContents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
        const next = {
          ...input,
          id: "22f0be88-ea34-4cf3-b0da-b900710cd00a",
          sideChatParentId: ThreadId.make("parent"),
        };
        yield* service.show(next);
        native.activate!(activationFor(notifications[1]!));
        assert.strictEqual(sent.length, 1);
        yield* service.setRendererReady(true);
        assert.deepStrictEqual(sent[1], {
          type: "activated",
          target: {
            id: next.id,
            environmentId: next.environmentId,
            threadId: next.threadId,
            sideChatParentId: next.sideChatParentId,
          },
        });
        assert.strictEqual(native.mainActivations, 2);
        // The renderer may raise a pop-out instead, so the main window stays as it is.
        yield* service.show({ ...input, id: "5b0c9c0e-3f2a-4d0e-9a55-0f2f6f7f3c11" });
        notifications[2]!.emit("click", {});
        assert.strictEqual(sent.length, 3);
        assert.strictEqual(native.mainActivations, 2);
        yield* service.show(input);
        webContents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
        yield* service.setRendererReady(true);
        const { id, tag, environmentId, threadId, visitedAtMs } = input;
        assert.deepStrictEqual(sent.at(-1), {
          type: "restore",
          notifications: [{ id, tag, environmentId, threadId, visitedAtMs }],
        });
        notifications[3]!.emit("failed", {});
        assert.deepStrictEqual(sent.at(-1), { type: "failed", notification: input });
        notifications[2]!.emit("failed", {});
        assert.strictEqual(sent.length, 5);
      }),
    ).pipe(Effect.provide(layer));
  },
);

it.effect(
  "replays a cold activation after renderer readiness and rejects malformed destinations",
  () => {
    const cold = {
      type: "click",
      arguments:
        "t3-thread-v1:" +
        new URLSearchParams({
          id: input.id,
          environment: input.environmentId,
          thread: input.threadId,
        }),
    } as Electron.ActivationArguments;
    const { native, sent, layer } = setup(cold);
    return Effect.scoped(
      Effect.gen(function* () {
        const service = yield* DesktopThreadNotifications.DesktopThreadNotifications;
        yield* service.register;
        assert.deepStrictEqual(sent, []);
        yield* service.setRendererReady(true);
        assert.strictEqual(sent.length, 1);
        for (const arguments_ of [
          "https://example.com",
          "t3-thread-v1:id=bad&environment=e&thread=t",
          "x".repeat(17_000),
        ]) {
          native.activate!({ type: "click", arguments: arguments_ });
        }
        native.activate!({ ...cold, type: "reply" } as Electron.ActivationArguments);
        yield* service.setRendererReady(true);
        assert.strictEqual(sent.length, 1);
      }),
    ).pipe(Effect.provide(layer));
  },
);

it.effect("retains a toast activation when the renderer is destroyed during delivery", () => {
  const { notifications, native, sent, setRendererDestroyed, setDestroyDuringSend, layer } =
    setup();
  return Effect.scoped(
    Effect.gen(function* () {
      const service = yield* DesktopThreadNotifications.DesktopThreadNotifications;
      yield* service.register;
      yield* service.show(input);
      yield* service.setRendererReady(true);
      sent.length = 0;
      setDestroyDuringSend();
      assert.doesNotThrow(() => native.activate!(activationFor(notifications[0]!)));
      assert.deepStrictEqual(sent, []);
      setRendererDestroyed(false);
      yield* service.setRendererReady(true);
      assert.deepStrictEqual(sent, [
        {
          type: "activated",
          target: {
            id: input.id,
            environmentId: input.environmentId,
            threadId: input.threadId,
            sideChatParentId: null,
          },
        },
      ]);
    }),
  ).pipe(Effect.provide(layer));
});

it.effect(
  "replaces by thread without letting an old close erase its successor, withdraws a toast closed before it showed, and keeps restart notices",
  () => {
    const { notifications, native, app, layer } = setup();
    return Effect.scoped(
      Effect.gen(function* () {
        const service = yield* DesktopThreadNotifications.DesktopThreadNotifications;
        yield* service.register;
        yield* service.show(input);
        const next = { ...input, id: "22f0be88-ea34-4cf3-b0da-b900710cd00a" };
        yield* service.show(next);
        assert.strictEqual(notifications[0]!.closeCount, 1);
        yield* service.close(input.id);
        assert.strictEqual(notifications[1]!.closeCount, 0);
        notifications[1]!.emit("close", { reason: "timedOut" });
        yield* service.close(next.id);
        assert.strictEqual(notifications[1]!.closeCount, 1);
        native.showLater = true;
        const late = { ...input, id: "5b0c9c0e-3f2a-4d0e-9a55-0f2f6f7f3c11" };
        yield* service.show(late);
        yield* service.close(late.id);
        assert.strictEqual(notifications[2]!.closeCount, 0);
        notifications[2]!.emit("show", {});
        assert.strictEqual(notifications[2]!.closeCount, 1);
        native.showLater = false;
        yield* service.show(input);
        app.emit("before-quit");
        yield* service.close(input.id);
        assert.strictEqual(notifications[3]!.closeCount, 0);
      }),
    ).pipe(Effect.provide(layer));
  },
);
