import { assert, describe, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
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
    readonly sendError?: unknown;
  } = {},
) {
  const listeners = new Map<string, Set<() => void>>();
  const sentMessages: SentMessage[] = [];
  let destroyed = false;

  const close = () => {
    destroyed = true;
    const closedListeners = [...(listeners.get("closed") ?? [])];
    listeners.delete("closed");
    for (const listener of closedListeners) {
      listener();
    }
  };

  const window = {
    isDestroyed: () => {
      if (options.isDestroyedError !== undefined) {
        throw options.isDestroyedError;
      }
      return destroyed;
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
    closedListenerCount: () => listeners.get("closed")?.size ?? 0,
    close,
  };
}

function layerElectronWindow(
  window: ReturnType<typeof makeTestWindow>["window"],
  options: {
    readonly reveal?: (target: Electron.BrowserWindow) => Effect.Effect<void>;
  } = {},
) {
  const revealedWindows: Electron.BrowserWindow[] = [];
  return {
    revealedWindows,
    layer: Layer.succeed(
      ElectronWindow.ElectronWindow,
      ElectronWindow.ElectronWindow.of({
        create: () => Effect.die("unexpected BrowserWindow creation"),
        main: Effect.succeedSome(window as unknown as Electron.BrowserWindow),
        currentMainOrFirst: Effect.succeedSome(window as unknown as Electron.BrowserWindow),
        focusedMainOrFirst: Effect.succeedSome(window as unknown as Electron.BrowserWindow),
        setMain: () => Effect.void,
        clearMain: () => Effect.void,
        prepareReveal: () => Effect.succeed(false),
        reveal: (target) =>
          Effect.sync(() => {
            revealedWindows.push(target);
          }).pipe(Effect.andThen(options.reveal?.(target) ?? Effect.void)),
        sendAll: () => Effect.void,
        destroyAll: Effect.void,
        syncAllAppearance: () => Effect.void,
      }),
    ),
  };
}

function layer(electronWindowLayer: Layer.Layer<ElectronWindow.ElectronWindow>) {
  return DesktopSshPasswordPrompts.layer({ passwordPromptTimeoutMs: 1_000 }).pipe(
    Layer.provide(electronWindowLayer),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    Layer.provideMerge(TestClock.layer()),
  );
}

describe("DesktopSshPasswordPrompts", () => {
  it.effect("sends renderer prompts, reveals the main window, and resolves by request id", () => {
    const testWindow = makeTestWindow();
    const electronWindow = layerElectronWindow(testWindow.window);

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
      assert.deepEqual(electronWindow.revealedWindows, [
        testWindow.window as unknown as Electron.BrowserWindow,
      ]);

      yield* prompts.resolve({ requestId: request.requestId, password: "secret" });
      assert.equal(yield* Fiber.join(fiber), "secret");
    }).pipe(Effect.provide(layer(electronWindow.layer)));
  });

  it.effect("fails cleanly when the main window closes while being revealed", () => {
    const testWindow = makeTestWindow();
    const electronWindow = layerElectronWindow(testWindow.window, {
      reveal: () => Effect.sync(() => testWindow.close()),
    });

    return Effect.gen(function* () {
      const prompts = yield* DesktopSshPasswordPrompts.DesktopSshPasswordPrompts;
      const exit = yield* prompts
        .request({
          destination: "devbox",
          username: "julius",
          prompt: "Enter the SSH password.",
          attempt: 1,
        })
        .pipe(Effect.exit);

      assert(Exit.isFailure(exit));
      const error = Cause.findErrorOption(exit.cause);
      assert(Option.isSome(error));
      assert.isTrue(
        error.value._tag === "DesktopSshPromptWindowUnavailableError" ||
          error.value._tag === "DesktopSshPromptWindowClosedError",
      );
      assert.equal(testWindow.closedListenerCount(), 0);
    }).pipe(Effect.provide(layer(electronWindow.layer)));
  });

  it.effect("maps reveal defects to presentation errors instead of crashing the prompt", () => {
    const testWindow = makeTestWindow();
    const electronWindow = layerElectronWindow(testWindow.window, {
      reveal: () => Effect.die(new Error("window show failed")),
    });

    return Effect.gen(function* () {
      const prompts = yield* DesktopSshPasswordPrompts.DesktopSshPasswordPrompts;
      const exit = yield* prompts
        .request({
          destination: "devbox",
          username: "julius",
          prompt: "Enter the SSH password.",
          attempt: 1,
        })
        .pipe(Effect.exit);

      assert(Exit.isFailure(exit));
      const error = Cause.findErrorOption(exit.cause);
      assert(Option.isSome(error));
      assert.equal(error.value._tag, "DesktopSshPromptPresentationError");
      if (error.value._tag === "DesktopSshPromptPresentationError") {
        assert.equal(error.value.operation, "reveal-window");
      }
      assert.equal(testWindow.closedListenerCount(), 0);
    }).pipe(Effect.provide(layer(electronWindow.layer)));
  });

  it.effect("prefers a password submitted before a reveal failure", () => {
    const testWindow = makeTestWindow();

    return Effect.gen(function* () {
      const releaseReveal = yield* Deferred.make<void>();
      const electronWindow = layerElectronWindow(testWindow.window, {
        reveal: () =>
          Deferred.await(releaseReveal).pipe(
            Effect.andThen(Effect.die(new Error("window show failed"))),
          ),
      });

      return yield* Effect.gen(function* () {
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
        const request = testWindow.sentMessages[0]?.args[0] as { readonly requestId: string };
        assert.ok(request);

        yield* prompts.resolve({ requestId: request.requestId, password: "submitted-first" });
        yield* Deferred.succeed(releaseReveal, undefined);

        assert.equal(yield* Fiber.join(fiber), "submitted-first");
        assert.equal(testWindow.closedListenerCount(), 0);
      }).pipe(Effect.provide(layer(electronWindow.layer)));
    });
  });

  it.effect.each(["answered", "cancelled", "timed out", "interrupted"] as const)(
    "tells the window a prompt ended when it is %s",
    (outcome) => {
      const testWindow = makeTestWindow();
      const electronWindow = layerElectronWindow(testWindow.window);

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
      }).pipe(Effect.provide(layer(electronWindow.layer)));
    },
  );
});
