import type { DesktopSshEnvironmentTarget, SshLinkRoutesState } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import { vi } from "vite-plus/test";

import * as DesktopIpc from "../ipc/DesktopIpc.ts";
import {
  getSshLinkRoutesState,
  installSshLinkRouteIpc,
  setSshLinkRoutesEnabled,
  SSH_LINK_ROUTES_GET_STATE_CHANNEL,
  SSH_LINK_ROUTES_SET_ENABLED_CHANNEL,
  SSH_LINK_ROUTES_STATE_CHANNEL,
} from "./ipc.ts";
import { makeSshLinkRoutesBridge } from "./preloadBridge.ts";
import * as SshLinkRoutes from "./SshLinkRoutes.ts";

const TARGET: DesktopSshEnvironmentTarget = {
  alias: "devbox",
  hostname: "devbox.internal",
  username: "julius",
  port: null,
};

const ENABLED_STATE: SshLinkRoutesState = {
  enabled: true,
  routes: [
    {
      key: "julius@devbox.internal",
      target: TARGET,
      status: "ready",
      localPort: 31_001,
      remotePort: 32_002,
      previousLocalPorts: [30_000],
      previousRemotePorts: [],
    },
  ],
};

const DISABLED_STATE: SshLinkRoutesState = {
  enabled: false,
  routes: [
    {
      key: "julius@devbox.internal",
      target: TARGET,
      status: "unavailable",
      reason: "disabled",
      localPort: 31_001,
      remotePort: 32_002,
      previousLocalPorts: [30_000],
      previousRemotePorts: [],
    },
  ],
};

type InvokeListener = (
  event: DesktopIpc.DesktopIpcInvokeEvent,
  raw: unknown,
) => unknown | Promise<unknown>;

const makeIpcHarness = () => {
  const handlers = new Map<string, InvokeListener>();
  const ipcMain: DesktopIpc.DesktopIpcMain = {
    removeHandler: (channel) => {
      handlers.delete(channel);
    },
    handle: (channel, listener) => {
      handlers.set(channel, listener);
    },
    removeAllListeners: () => undefined,
    on: () => undefined,
  };
  const invoke = (channel: string, raw?: unknown) => {
    const listener = handlers.get(channel);
    if (listener === undefined) throw new Error(`no handler registered for ${channel}`);
    return Effect.promise(async () => listener({ sender: { id: 1 } }, raw));
  };
  return { handlers, invoke, layer: DesktopIpc.layerTest(ipcMain) };
};

describe("SSH link route IPC", () => {
  it.effect("getState answers with the route service's current state", () =>
    Effect.gen(function* () {
      const result = yield* getSshLinkRoutesState.handler(undefined);
      assert.deepStrictEqual(result, ENABLED_STATE);
    }).pipe(
      Effect.provide(
        Layer.mock(SshLinkRoutes.SshLinkRoutes, { state: Effect.succeed(ENABLED_STATE) }),
      ),
    ),
  );

  it.effect(
    "setEnabled(false) forwards false and returns the state the service answers with",
    () => {
      const requested: Array<boolean> = [];
      return Effect.gen(function* () {
        const result = yield* setSshLinkRoutesEnabled.handler(false);
        assert.deepStrictEqual(requested, [false]);
        assert.deepStrictEqual(result, DISABLED_STATE);
      }).pipe(
        Effect.provide(
          Layer.mock(SshLinkRoutes.SshLinkRoutes, {
            setEnabled: (enabled) =>
              Effect.sync(() => {
                requested.push(enabled);
                return enabled ? ENABLED_STATE : DISABLED_STATE;
              }),
          }),
        ),
      );
    },
  );

  it.effect(
    "setEnabled rejects a payload that is not a boolean without calling the service",
    () => {
      const requested: Array<boolean> = [];
      return Effect.gen(function* () {
        const exit = yield* Effect.exit(setSshLinkRoutesEnabled.handler("false"));
        assert.isTrue(exit._tag === "Failure");
        assert.deepStrictEqual(requested, []);
      }).pipe(
        Effect.provide(
          Layer.mock(SshLinkRoutes.SshLinkRoutes, {
            setEnabled: (enabled) =>
              Effect.sync(() => {
                requested.push(enabled);
                return ENABLED_STATE;
              }),
          }),
        ),
      );
    },
  );

  it.effect("registers both invoke channels so the renderer can reach the service", () =>
    Effect.gen(function* () {
      const harness = makeIpcHarness();
      const scope = yield* Scope.make();
      const ipc = yield* Effect.service(DesktopIpc.DesktopIpc).pipe(Effect.provide(harness.layer));
      yield* installSshLinkRouteIpc(ipc).pipe(Scope.provide(scope));

      assert.deepStrictEqual([...harness.handlers.keys()].toSorted(), [
        SSH_LINK_ROUTES_GET_STATE_CHANNEL,
        SSH_LINK_ROUTES_SET_ENABLED_CHANNEL,
      ]);
      assert.deepStrictEqual(
        yield* harness.invoke(SSH_LINK_ROUTES_GET_STATE_CHANNEL),
        ENABLED_STATE,
      );
      assert.deepStrictEqual(
        yield* harness.invoke(SSH_LINK_ROUTES_SET_ENABLED_CHANNEL, false),
        DISABLED_STATE,
      );
    }).pipe(
      Effect.provide(
        Layer.mock(SshLinkRoutes.SshLinkRoutes, {
          state: Effect.succeed(ENABLED_STATE),
          setEnabled: (enabled) => Effect.succeed(enabled ? ENABLED_STATE : DISABLED_STATE),
        }),
      ),
    ),
  );
});

describe("SSH link routes preload bridge", () => {
  const makeRenderer = () => {
    const listeners = new Set<(event: never, payload: unknown) => void>();
    const invocations: Array<{ channel: string; args: ReadonlyArray<unknown> }> = [];
    const ipcRenderer = {
      invoke: async (channel: string, ...args: Array<unknown>) => {
        invocations.push({ channel, args });
        return ENABLED_STATE;
      },
      on: (channel: string, listener: (event: never, payload: unknown) => void) => {
        assert.strictEqual(channel, SSH_LINK_ROUTES_STATE_CHANNEL);
        listeners.add(listener);
        return ipcRenderer;
      },
      removeListener: (_channel: string, listener: (event: never, payload: unknown) => void) => {
        listeners.delete(listener);
        return ipcRenderer;
      },
    };
    const push = (payload: unknown) => {
      for (const listener of listeners) listener(undefined as never, payload);
    };
    return { ipcRenderer, listeners, invocations, push };
  };

  it("delivers a valid state and drops one that fails validation", () => {
    using _warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const renderer = makeRenderer();
    const received: Array<SshLinkRoutesState> = [];
    makeSshLinkRoutesBridge(renderer.ipcRenderer as never).onState((state) => {
      received.push(state);
    });

    renderer.push(DISABLED_STATE);
    renderer.push({ enabled: "yes", routes: [] });
    renderer.push({ enabled: true, routes: [{ key: "x", status: "ready" }] });
    renderer.push(null);
    renderer.push(ENABLED_STATE);

    assert.deepStrictEqual(received, [DISABLED_STATE, ENABLED_STATE]);
  });

  it("rejects a ready route that carries a reason", () => {
    using _warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const renderer = makeRenderer();
    const received: Array<SshLinkRoutesState> = [];
    makeSshLinkRoutesBridge(renderer.ipcRenderer as never).onState((state) => {
      received.push(state);
    });
    const [route] = ENABLED_STATE.routes;
    assert.isDefined(route);

    renderer.push({ enabled: true, routes: [{ ...route, reason: "auth" }] });

    assert.deepStrictEqual(received, []);
  });

  it("warns once per bridge with the channel name and never the payload", () => {
    using warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const renderer = makeRenderer();
    makeSshLinkRoutesBridge(renderer.ipcRenderer as never).onState(() => undefined);

    renderer.push({ secret: "payload-marker" });
    renderer.push({ secret: "payload-marker" });

    assert.strictEqual(warn.mock.calls.length, 1);
    const logged = warn.mock.calls[0]?.join(" ") ?? "";
    assert.include(logged, SSH_LINK_ROUTES_STATE_CHANNEL);
    assert.notInclude(logged, "payload-marker");
  });

  it("stops delivering after the returned unsubscribe runs", () => {
    const renderer = makeRenderer();
    const received: Array<SshLinkRoutesState> = [];
    const unsubscribe = makeSshLinkRoutesBridge(renderer.ipcRenderer as never).onState((state) => {
      received.push(state);
    });

    unsubscribe();
    renderer.push(ENABLED_STATE);

    assert.strictEqual(renderer.listeners.size, 0);
    assert.deepStrictEqual(received, []);
  });

  it("invokes the get-state and set-enabled channels", async () => {
    const renderer = makeRenderer();
    const bridge = makeSshLinkRoutesBridge(renderer.ipcRenderer as never);

    await bridge.getState();
    await bridge.setEnabled(false);

    assert.deepStrictEqual(renderer.invocations, [
      { channel: SSH_LINK_ROUTES_GET_STATE_CHANNEL, args: [] },
      { channel: SSH_LINK_ROUTES_SET_ENABLED_CHANNEL, args: [false] },
    ]);
  });
});
