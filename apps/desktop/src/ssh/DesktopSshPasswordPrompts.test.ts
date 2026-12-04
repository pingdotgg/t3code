import { assert, describe, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import type * as Electron from "electron";

import * as ElectronWindow from "../electron/ElectronWindow.ts";
import {
  SSH_PASSWORD_PROMPT_CHANNEL,
  SSH_PASSWORD_PROMPT_SETTLED_CHANNEL,
} from "../ipc/channels.ts";
import * as DesktopSshPasswordPrompts from "./DesktopSshPasswordPrompts.ts";

interface SentMessage {
  readonly channel: string;
  readonly args: readonly unknown[];
}

function makeTestWindow(
  options: {
    readonly isDestroyedError?: unknown;
    readonly isMinimizedError?: unknown;
    readonly sendError?: unknown;
  } = {},
) {
  const listeners = new Map<string, Set<() => void>>();
  const rendererListeners = new Map<string, Set<() => void>>();
  const sentMessages: SentMessage[] = [];
  let destroyed = false;
  let minimized = true;
  let restored = false;
  let focused = false;

  const window = {
    isDestroyed: () => {
      if (options.isDestroyedError !== undefined) {
        throw options.isDestroyedError;
      }
      return destroyed;
    },
    isMinimized: () => {
      if (options.isMinimizedError !== undefined) {
        throw options.isMinimizedError;
      }
      return minimized;
    },
    restore: () => {
      restored = true;
      minimized = false;
    },
    focus: () => {
      focused = true;
    },
    once: (eventName: string, listener: () => void) => {
      const eventListeners = listeners.get(eventName) ?? new Set<() => void>();
      eventListeners.add(listener);
      listeners.set(eventName, eventListeners);
    },
    removeListener: (eventName: string, listener: () => void) => {
      listeners.get(eventName)?.delete(listener);
    },
    webContents: {
      on: (eventName: string, listener: () => void) => {
        const eventListeners = rendererListeners.get(eventName) ?? new Set<() => void>();
        eventListeners.add(listener);
        rendererListeners.set(eventName, eventListeners);
      },
      once: (eventName: string, listener: () => void) => {
        const eventListeners = rendererListeners.get(eventName) ?? new Set<() => void>();
        eventListeners.add(listener);
        rendererListeners.set(eventName, eventListeners);
      },
      removeListener: (eventName: string, listener: () => void) => {
        rendererListeners.get(eventName)?.delete(listener);
      },
      send: (channel: string, ...args: readonly unknown[]) => {
        const message = { channel, args };
        sentMessages.push(message);
        if (options.sendError !== undefined) {
          throw options.sendError;
        }
      },
    },
  };

  return {
    window,
    sentMessages,
    isRestored: () => restored,
    isFocused: () => focused,
    closedListenerCount: () => listeners.get("closed")?.size ?? 0,
    emitRenderer: (eventName: string) => {
      for (const listener of rendererListeners.get(eventName) ?? []) {
        listener();
      }
    },
    close: () => {
      destroyed = true;
      const closedListeners = [...(listeners.get("closed") ?? [])];
      listeners.delete("closed");
      for (const listener of closedListeners) {
        listener();
      }
    },
  };
}

function layerElectronWindow(window: ReturnType<typeof makeTestWindow>["window"]) {
  return Layer.succeed(
    ElectronWindow.ElectronWindow,
    ElectronWindow.ElectronWindow.of({
      create: () => Effect.die("unexpected BrowserWindow creation"),
      main: Effect.succeedSome(window as Electron.BrowserWindow),
      currentMainOrFirst: Effect.succeedSome(window as Electron.BrowserWindow),
      focusedMainOrFirst: Effect.succeedSome(window as Electron.BrowserWindow),
      setMain: () => Effect.void,
      clearMain: () => Effect.void,
      prepareReveal: () => Effect.succeed(false),
      reveal: () => Effect.void,
      sendAll: () => Effect.void,
      destroyAll: Effect.void,
      syncAllAppearance: () => Effect.void,
    }),
  );
}

function layer(window: ReturnType<typeof makeTestWindow>["window"]) {
  return DesktopSshPasswordPrompts.layer({ passwordPromptTimeoutMs: 1_000 }).pipe(
    Layer.provide(layerElectronWindow(window)),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    Layer.provideMerge(TestClock.layer()),
  );
}

describe("DesktopSshPasswordPrompts", () => {
  it.effect("sends renderer prompts and resolves them by request id", () => {
    const testWindow = makeTestWindow();

    return Effect.gen(function* () {
      const prompts = yield* DesktopSshPasswordPrompts.DesktopSshPasswordPrompts;
      const fiber = yield* prompts
        .request({
          destination: "devbox",
          username: "julius",
          prompt: "Enter the SSH password.",
          attempt: 1,
        })
        .pipe(Effect.forkScoped);

      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      assert.equal(testWindow.sentMessages.length, 1);
      const sent = testWindow.sentMessages[0];
      assert.ok(sent);
      assert.equal(sent.channel, SSH_PASSWORD_PROMPT_CHANNEL);
      const request = sent.args[0] as { readonly requestId: string; readonly destination: string };
      assert.equal(request.destination, "devbox");
      assert.equal(testWindow.isRestored(), true);
      assert.equal(testWindow.isFocused(), true);

      yield* prompts.resolve({ requestId: request.requestId, password: "secret" });
      assert.equal(yield* Fiber.join(fiber), "secret");
    }).pipe(Effect.provide(layer(testWindow.window)));
  });

  it.effect.each(["did-navigate", "render-process-gone"] as const)(
    "cancels a shown prompt when the renderer that showed it is replaced (%s)",
    (rendererEvent) => {
      const testWindow = makeTestWindow();

      return Effect.gen(function* () {
        const prompts = yield* DesktopSshPasswordPrompts.DesktopSshPasswordPrompts;
        const fiber = yield* prompts
          .request({
            destination: "devbox",
            username: "julius",
            prompt: "Enter the SSH password.",
            attempt: 1,
          })
          .pipe(Effect.forkScoped);

        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        assert.equal(testWindow.sentMessages.length, 1);

        // A reload or renderer crash drops the page's prompt queue; nothing re-sends the prompt.
        testWindow.emitRenderer(rendererEvent);
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;

        assert.isDefined(
          fiber.pollUnsafe(),
          "the prompt is still pending after its page was replaced, so it waits for the full timeout",
        );
        assert.equal(testWindow.sentMessages.at(-1)?.channel, SSH_PASSWORD_PROMPT_SETTLED_CHANNEL);
      }).pipe(Effect.provide(layer(testWindow.window)));
    },
  );

  it.effect.each(["answered", "cancelled", "timed out", "interrupted"] as const)(
    "tells the window a prompt ended when it is %s",
    (outcome) => {
      const testWindow = makeTestWindow();

      return Effect.gen(function* () {
        const prompts = yield* DesktopSshPasswordPrompts.DesktopSshPasswordPrompts;
        const fiber = yield* prompts
          .request({
            destination: "devbox",
            username: "julius",
            prompt: "Enter the SSH password.",
            attempt: 1,
          })
          .pipe(Effect.exit, Effect.forkScoped);

        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        const request = testWindow.sentMessages[0]?.args[0] as { readonly requestId: string };
        assert.ok(request);
        switch (outcome) {
          case "answered":
            yield* prompts.resolve({ requestId: request.requestId, password: "secret" });
            break;
          case "cancelled":
            yield* prompts.resolve({ requestId: request.requestId, password: null });
            break;
          case "timed out":
            yield* TestClock.adjust("1 second");
            break;
          case "interrupted":
            yield* Fiber.interrupt(fiber);
            break;
        }
        yield* Fiber.await(fiber);

        assert.deepEqual(
          testWindow.sentMessages
            .filter((message) => message.channel === SSH_PASSWORD_PROMPT_SETTLED_CHANNEL)
            .map((message) => message.args),
          [[request.requestId]],
        );
      }).pipe(Effect.provide(layer(testWindow.window)));
    },
  );

  it.effect("keeps a submitted password when a later presentation step fails", () => {
    const testWindow = makeTestWindow({
      isMinimizedError: new Error("failed to read minimized state"),
    });

    return Effect.gen(function* () {
      const prompts = yield* DesktopSshPasswordPrompts.DesktopSshPasswordPrompts;
      const requestFiber = yield* prompts
        .request({
          destination: "devbox",
          username: "julius",
          prompt: "Enter the SSH password.",
          attempt: 1,
        })
        .pipe(Effect.forkScoped);

      yield* Effect.yieldNow;
      const sent = testWindow.sentMessages[0];
      assert.ok(sent);
      const request = sent.args[0] as { readonly requestId: string };
      yield* prompts.resolve({ requestId: request.requestId, password: "secret" });
      const password = yield* Fiber.join(requestFiber);

      assert.equal(password, "secret");
      assert.equal(testWindow.isFocused(), false);
      assert.equal(testWindow.closedListenerCount(), 0);
    }).pipe(Effect.provide(layer(testWindow.window)));
  });
});
