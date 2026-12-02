import type { SshLinkRoutesState } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import type * as Electron from "electron";

import * as ElectronWindow from "../electron/ElectronWindow.ts";
import { SSH_LINK_ROUTES_STATE_CHANNEL } from "./ipc.ts";
import * as SshLinkRoutes from "./SshLinkRoutes.ts";
import * as SshLinkRoutesPublisher from "./SshLinkRoutesPublisher.ts";

const ROUTE_FIELDS = {
  key: "julius@devbox.internal",
  target: { alias: "devbox", hostname: "devbox.internal", username: "julius", port: null },
  localPort: 31_001,
  remotePort: 32_002,
  previousLocalPorts: [],
  previousRemotePorts: [],
};

const STARTING_STATE: SshLinkRoutesState = {
  enabled: true,
  routes: [{ ...ROUTE_FIELDS, status: "starting" }],
};

const READY_STATE: SshLinkRoutesState = {
  enabled: true,
  routes: [{ ...ROUTE_FIELDS, status: "ready" }],
};

interface Sent {
  readonly channel: string;
  readonly payload: unknown;
}

const makeHarness = Effect.fn("makeHarness")(function* (options: {
  readonly hasMainWindow: boolean;
  readonly failFirstSend?: boolean;
}) {
  const changes = yield* Queue.unbounded<SshLinkRoutesState>();
  const sent: Array<Sent> = [];
  const sends = yield* Queue.unbounded<Sent>();
  const mainWindowQueries = yield* Queue.unbounded<void>();
  let hasMainWindow = options.hasMainWindow;
  let failNextSend = options.failFirstSend ?? false;

  const mainWindow = {
    webContents: {
      send: (channel: string, payload: unknown) => {
        if (failNextSend) {
          failNextSend = false;
          throw new Error("Object has been destroyed");
        }
        const entry = { channel, payload };
        sent.push(entry);
        Queue.offerUnsafe(sends, entry);
      },
    },
  } as unknown as Electron.BrowserWindow;

  const routes = Layer.mock(SshLinkRoutes.SshLinkRoutes, {
    changes: Stream.fromQueue(changes),
  });
  const windows = Layer.mock(ElectronWindow.ElectronWindow, {
    main: Effect.sync(() => {
      const main = hasMainWindow ? Option.some(mainWindow) : Option.none();
      Queue.offerUnsafe(mainWindowQueries, undefined);
      return main;
    }),
  });

  return {
    layer: SshLinkRoutesPublisher.layer.pipe(Layer.provide(Layer.mergeAll(routes, windows))),
    changes,
    sent,
    sends,
    mainWindowQueries,
    openWindow: () => {
      hasMainWindow = true;
    },
  };
});

describe("SshLinkRoutesPublisher", () => {
  it.effect("pushes each state to the main window in order with the full payload", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ hasMainWindow: true });
      const scope = yield* Scope.make();
      yield* Layer.buildWithScope(harness.layer, scope);

      yield* Queue.offer(harness.changes, STARTING_STATE);
      yield* Queue.offer(harness.changes, READY_STATE);
      yield* Queue.take(harness.sends);
      yield* Queue.take(harness.sends);

      assert.deepStrictEqual(harness.sent, [
        { channel: SSH_LINK_ROUTES_STATE_CHANNEL, payload: STARTING_STATE },
        { channel: SSH_LINK_ROUTES_STATE_CHANNEL, payload: READY_STATE },
      ]);
      yield* Scope.close(scope, Exit.void);
    }),
  );

  it.effect("skips a state while there is no main window and keeps publishing afterwards", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ hasMainWindow: false });
      const scope = yield* Scope.make();
      yield* Layer.buildWithScope(harness.layer, scope);

      yield* Queue.offer(harness.changes, STARTING_STATE);
      yield* Queue.take(harness.mainWindowQueries);
      assert.deepStrictEqual(harness.sent, []);

      harness.openWindow();
      yield* Queue.offer(harness.changes, READY_STATE);
      yield* Queue.take(harness.sends);

      assert.deepStrictEqual(harness.sent, [
        { channel: SSH_LINK_ROUTES_STATE_CHANNEL, payload: READY_STATE },
      ]);
      yield* Scope.close(scope, Exit.void);
    }),
  );

  it.effect("keeps publishing after a send throws on a window that is going away", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ hasMainWindow: true, failFirstSend: true });
      const scope = yield* Scope.make();
      yield* Layer.buildWithScope(harness.layer, scope);

      yield* Queue.offer(harness.changes, STARTING_STATE);
      yield* Queue.offer(harness.changes, READY_STATE);
      yield* Queue.take(harness.sends);

      assert.deepStrictEqual(harness.sent, [
        { channel: SSH_LINK_ROUTES_STATE_CHANNEL, payload: READY_STATE },
      ]);
      yield* Scope.close(scope, Exit.void);
    }),
  );

  it.effect("stops sending when its scope closes", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ hasMainWindow: true });
      const scope = yield* Scope.make();
      yield* Layer.buildWithScope(harness.layer, scope);
      yield* Queue.offer(harness.changes, STARTING_STATE);
      yield* Queue.take(harness.sends);

      yield* Scope.close(scope, Exit.void);
      yield* Queue.offer(harness.changes, READY_STATE);
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;

      assert.deepStrictEqual(harness.sent, [
        { channel: SSH_LINK_ROUTES_STATE_CHANNEL, payload: STARTING_STATE },
      ]);
    }),
  );
});
