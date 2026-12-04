import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import {
  LinkedEnvironments,
  linkedEnvironmentsLayer,
  linkedMachineEndpointLabel,
  linkedMachineRemoteAccessNote,
  liveAgentsPanelNote,
  liveAgentsPanelRows,
  readLiveAgentsAuth,
} from "./liveAgents.ts";
import { ConnectionBlockedError } from "./connection/model.ts";
import type { ManagedRelaySession } from "./relay/managedRelayState.ts";

const identity = (hex: string) => ({ toHexString: () => hex });

// A table the SDK's client cache would hold: rows plus change callbacks.
function fakeTable<Row>() {
  const rows: Array<Row> = [];
  const callbacks: Array<() => void> = [];
  return {
    rows,
    iter: () => rows.values(),
    onInsert: (callback: () => void) => void callbacks.push(callback),
    onDelete: (callback: () => void) => void callbacks.push(callback),
    onUpdate: (callback: () => void) => void callbacks.push(callback),
    changed: () => callbacks.forEach((callback) => callback()),
  };
}

const fakeConnection = vi.hoisted(() => ({
  current: null as null | {
    readonly db: Record<string, ReturnType<typeof fakeTable>>;
    readonly reducers?: Record<string, (args: unknown) => Promise<void>>;
    readonly disconnect?: () => void;
    /** Fails the handshake with this instead of connecting. */
    readonly connectError?: Error;
    applied: () => void;
  },
  connected: null as null | (() => void),
}));

vi.mock("@t3tools/spacetime-relay/bindings", () => ({
  tables: {
    myEnvironments: "my_environments",
    myEnvironmentEndpoints: "my_environment_endpoints",
    myEnvironmentStatus: "my_environment_status",
    myConnectAnswers: "my_connect_answers",
  },
  DbConnection: {
    builder: () => {
      let onConnect: (conn: unknown) => void = () => {};
      let onConnectError: (ctx: unknown, error: Error) => void = () => {};
      const builder = {
        withUri: () => builder,
        withDatabaseName: () => builder,
        withToken: () => builder,
        withCompression: () => builder,
        onConnectError: (callback: typeof onConnectError) => {
          onConnectError = callback;
          return builder;
        },
        onDisconnect: () => builder,
        onConnect: (callback: (conn: unknown) => void) => {
          onConnect = callback;
          return builder;
        },
        build: () => {
          const conn = fakeConnection.current!;
          const subscriptions = {
            onApplied: (callback: () => void) => {
              conn.applied = callback;
              return subscriptions;
            },
            onError: () => subscriptions,
            subscribe: () => {},
          };
          const built = { disconnect: () => {}, ...conn, subscriptionBuilder: () => subscriptions };
          if (conn.connectError) onConnectError(null, conn.connectError);
          else onConnect(built);
          fakeConnection.connected?.();
          return built;
        },
      };
      return builder;
    },
  },
}));

const session: ManagedRelaySession = {
  accountId: "account-1",
  readClerkSessionToken: () => Effect.succeed("clerk-session-token"),
};

const layer = linkedEnvironmentsLayer({
  url: "ws://127.0.0.1:3000",
  database: null,
  readSession: () => session,
});

function installConnection(
  extra: {
    readonly db?: Record<string, ReturnType<typeof fakeTable>>;
    readonly reducers?: Record<string, (args: unknown) => Promise<void>>;
    readonly disconnect?: () => void;
    readonly connectError?: Error;
  } = {},
) {
  const db = {
    myEnvironments: fakeTable<object>(),
    myEnvironmentEndpoints: fakeTable<object>(),
    myEnvironmentStatus: fakeTable<object>(),
    myLinks: fakeTable<object>(),
    myConnectAnswers: fakeTable<object>(),
    ...extra.db,
  };
  const conn = { ...extra, db, applied: () => {} };
  fakeConnection.current = conn;
  const connected = new Promise<void>((resolve) => {
    fakeConnection.connected = resolve;
  });
  return {
    machines: db.myEnvironments,
    endpoints: db.myEnvironmentEndpoints,
    statuses: db.myEnvironmentStatus,
    links: db.myLinks,
    connected,
    applied: () => conn.applied(),
  };
}

describe("readLiveAgentsAuth", () => {
  it("opens as this device, with no refresh, while signed out", async () => {
    const auth = await readLiveAgentsAuth(null, () => "device-token");
    expect(auth.token).toBe("device-token");
    expect(auth.refresh).toBeUndefined();
  });

  it("opens as the signed-in account and refreshes its Clerk token", async () => {
    const auth = await readLiveAgentsAuth(session, () => "device-token");
    expect(auth.token).toBe("clerk-session-token");
    expect(await auth.refresh?.()).toBe("clerk-session-token");
  });
});

describe("LinkedEnvironments.watch", () => {
  it.effect("emits the joined list once subscribed, then only when it changes", () =>
    Effect.gen(function* () {
      const { machines, endpoints, statuses, links, connected, applied } = installConnection();
      const studio = {
        identity: identity("aa"),
        environmentId: "studio",
        label: "Studio",
        online: true,
      };
      const laptop = {
        identity: identity("bb"),
        environmentId: "laptop",
        label: "Laptop",
        online: true,
      };

      const emitted = yield* LinkedEnvironments.pipe(
        Effect.flatMap((linked) => linked.watch.pipe(Stream.take(3), Stream.runCollect)),
        Effect.provide(layer),
        Effect.forkChild,
      );
      yield* Effect.promise(() => connected);

      machines.rows.push(laptop);
      machines.changed();
      machines.rows.push(studio);
      machines.changed();
      endpoints.rows.push({
        environment: identity("aa"),
        httpBaseUrl: "https://studio.example.test",
        wsBaseUrl: "wss://studio.example.test",
        providerKind: "cloudflare_tunnel",
      });
      endpoints.changed();
      const descriptor = {
        environmentId: "studio",
        label: "Studio",
        platform: { os: "darwin", arch: "arm64" },
        serverVersion: "1.0.0",
        capabilities: { repositoryIdentity: true },
      };
      const reported = (environment: string, online: boolean, named = descriptor) => ({
        environment: identity(environment),
        online,
        descriptor: JSON.stringify(named),
        updatedAt: {
          toDate: () => DateTime.toDateUtc(DateTime.makeUnsafe("2026-09-25T00:00:00Z")),
        },
      });
      statuses.rows.push(reported("aa", true));
      statuses.rows.push(reported("bb", false));
      statuses.changed();
      links.rows.push({
        environment: identity("aa"),
        linkedAt: { toDate: () => DateTime.toDateUtc(DateTime.makeUnsafe("2026-08-12T12:00:00Z")) },
      });
      links.changed();
      applied();

      machines.rows[0] = { ...laptop, online: false };
      machines.changed();
      statuses.rows[0] = reported("aa", false);
      statuses.changed();
      machines.rows.splice(0, 1);
      machines.changed();

      const [snapshot, afterReport, afterUnlink] = yield* Fiber.join(emitted);
      expect(snapshot).toEqual([
        {
          identity: laptop.identity,
          environmentId: "laptop",
          label: "Laptop",
          endpoint: null,
          status: { online: false, descriptor: null, reportedAt: "2026-09-25T00:00:00.000Z" },
          linkedAt: null,
        },
        {
          identity: studio.identity,
          environmentId: "studio",
          label: "Studio",
          endpoint: {
            httpBaseUrl: "https://studio.example.test",
            wsBaseUrl: "wss://studio.example.test",
            providerKind: "cloudflare_tunnel",
          },
          status: { online: true, descriptor, reportedAt: "2026-09-25T00:00:00.000Z" },
          linkedAt: "2026-08-12T12:00:00.000Z",
        },
      ]);
      expect(afterReport?.[1]?.status?.online).toBe(false);
      expect(afterUnlink?.map((machine) => machine.environmentId)).toEqual(["studio"]);
    }),
  );
});

describe("LinkedEnvironments.watch handshake", () => {
  it.effect("gives up on a list whose subscription never arrives", () =>
    Effect.gen(function* () {
      const { connected } = installConnection();
      const failed = yield* LinkedEnvironments.pipe(
        Effect.flatMap((linked) => Stream.runDrain(linked.watch)),
        Effect.provide(layer),
        Effect.flip,
        Effect.forkChild,
      );
      yield* Effect.promise(() => connected);
      yield* TestClock.adjust("15 seconds");
      expect(yield* Fiber.join(failed)).toMatchObject({
        _tag: "ConnectionTransientError",
        detail: "Live agents did not respond. Try again.",
      });
    }),
  );

  it.effect("reports an unreachable server without the transport's own error", () =>
    Effect.gen(function* () {
      installConnection({
        connectError: new Error(
          "fetch failed: java.io.IOException: unexpected end of stream on http://127.0.0.1:3927/...",
        ),
      });
      const failed = yield* LinkedEnvironments.pipe(
        Effect.flatMap((linked) => Stream.runDrain(linked.watch)),
        Effect.provide(layer),
        Effect.flip,
      );
      expect(failed).toMatchObject({
        _tag: "ConnectionTransientError",
        detail: "Could not reach T3 Connect. Check your connection and try again.",
      });
    }),
  );
});

describe("LinkedEnvironments.connect", () => {
  const refusedConnect = (options: {
    readonly tunnelReady: boolean;
    readonly requestConnect: () => Promise<void>;
  }) =>
    Effect.gen(function* () {
      const disconnect = vi.fn();
      const { machines, endpoints, connected, applied } = installConnection({
        reducers: { requestConnect: options.requestConnect },
        disconnect,
      });
      machines.rows.push({ identity: identity("aa"), environmentId: "studio", online: true });
      if (options.tunnelReady) {
        endpoints.rows.push({
          environment: identity("aa"),
          httpBaseUrl: "https://studio.example.test",
          wsBaseUrl: "wss://studio.example.test",
          providerKind: "cloudflare_tunnel",
        });
      }

      const refused = yield* LinkedEnvironments.pipe(
        Effect.flatMap((linked) => linked.connect(EnvironmentId.make("studio"), "t".repeat(43))),
        Effect.provide(layer),
        Effect.flip,
        Effect.forkChild,
      );
      yield* Effect.promise(() => connected);
      applied();
      return { error: yield* Fiber.join(refused), disconnect };
    });

  it.effect("closes its connection when the machine refuses", () =>
    Effect.gen(function* () {
      const { error, disconnect } = yield* refusedConnect({
        tunnelReady: true,
        requestConnect: () => Promise.reject(new Error("machine is offline")),
      });
      expect(error).toMatchObject({
        _tag: "ConnectionTransientError",
        reason: "remote-unavailable",
        hop: "tunnel",
        failureCause: "tunnel_down",
      });
      expect(disconnect).toHaveBeenCalledOnce();
    }),
  );

  it.effect("passes on a refusal the module words for users", () =>
    Effect.gen(function* () {
      const detail = "Remote access is still starting on this machine. Try again shortly.";
      const { error } = yield* refusedConnect({
        tunnelReady: true,
        requestConnect: () => Promise.reject(new Error(detail)),
      });
      expect(error).toMatchObject({
        _tag: "ConnectionTransientError",
        detail,
        hop: "tunnel",
        failureCause: "tunnel_pending",
      });
    }),
  );

  it.effect("blames T3 Connect, not the machine, when the account isn't linked to it", () =>
    Effect.gen(function* () {
      const { error } = yield* refusedConnect({
        tunnelReady: true,
        requestConnect: () => Promise.reject(new Error("not linked for T3 Connect")),
      });
      expect(error).toMatchObject({
        _tag: "ConnectionBlockedError",
        reason: "permission",
        hop: "relay",
        failureCause: "not_linked",
      });
    }),
  );

  it.effect("refuses without retrying when the machine's remote access is off", () =>
    Effect.gen(function* () {
      const requestConnect = vi.fn(() => Promise.resolve());
      const { error } = yield* refusedConnect({ tunnelReady: false, requestConnect });
      expect(error).toMatchObject({
        _tag: "ConnectionBlockedError",
        reason: "permission",
        hop: "tunnel",
        failureCause: "tunnel_not_enabled",
      });
      expect(requestConnect).not.toHaveBeenCalled();
    }),
  );
});

describe("liveAgentsPanelRows", () => {
  it("offers unlink for machines this client lacks and pairs agents with their machine", () => {
    const studio = { identity: identity("aa"), environmentId: "studio", online: true };
    const laptop = { identity: identity("bb"), environmentId: "laptop", online: false };
    const at = (micros: bigint) => ({ microsSinceUnixEpoch: micros });
    const older = { key: "older", environment: identity("aa"), updatedAt: at(1n) };
    const newer = { key: "newer", environment: identity("bb"), updatedAt: at(2n) };
    const orphan = { key: "orphan", environment: identity("cc"), updatedAt: at(0n) };

    const rows = liveAgentsPanelRows({
      machines: [studio, laptop],
      activity: [older, orphan, newer],
      localEnvironmentIds: new Set(["studio"]),
    });

    expect(rows.linkedById.get("studio")).toBe(studio);
    expect(rows.unreachable).toEqual([laptop]);
    expect(rows.activity).toEqual([
      { item: newer, machine: laptop },
      { item: older, machine: studio },
      { item: orphan, machine: null },
    ]);
  });
});

describe("liveAgentsPanelNote", () => {
  it("gives up on a stalled connection with a way to retry", () => {
    const connecting = { ready: false, connectionError: undefined, stalled: false };
    expect(liveAgentsPanelNote(connecting)).toEqual({ text: "Connecting…", retry: false });
    expect(liveAgentsPanelNote({ ...connecting, stalled: true })).toEqual({
      text: "Live agents did not respond.",
      retry: true,
    });
    expect(liveAgentsPanelNote({ ...connecting, stalled: true, ready: true })).toBeNull();
  });

  it("shows why only for errors worded for users", () => {
    const failed = (connectionError: Error) =>
      liveAgentsPanelNote({ ready: false, connectionError, stalled: false });
    expect(
      failed(new Error("fetch failed: java.io.IOException: unexpected end of stream")),
    ).toEqual({
      text: "Could not reach Live agents. Check your connection and try again.",
      retry: true,
    });
    expect(
      failed(
        new ConnectionBlockedError({
          reason: "authentication",
          detail: "Sign in to T3 Connect first.",
        }),
      ),
    ).toEqual({ text: "Could not reach Live agents: Sign in to T3 Connect first.", retry: true });
  });
});

describe("linkedMachineRemoteAccessNote", () => {
  it("promises reach only while the machine is connected to T3 Connect", () => {
    expect(linkedMachineRemoteAccessNote({ online: true }, true, "Studio")).toBe(
      "Remote access is on: reach it through T3 Connect from anywhere.",
    );
    expect(linkedMachineRemoteAccessNote({ online: false }, true, "Studio")).toBe(
      "Remote access is on, but T3 Connect can't reach this machine until it reconnects.",
    );
    expect(linkedMachineRemoteAccessNote({ online: false }, false, "Studio")).toBe(
      "Remote access is off. Turn it on in Studio's Settings → Sharing & access.",
    );
  });
});

describe("linkedMachineEndpointLabel", () => {
  it("names the tunnel host without its scheme or path", () => {
    const endpoint = {
      httpBaseUrl: "https://studio.example.test:8443/base",
      wsBaseUrl: "wss://studio.example.test:8443/base",
      providerKind: "cloudflare_tunnel",
    } as const;
    expect(linkedMachineEndpointLabel({ endpoint })).toBe(
      "Managed tunnel · studio.example.test:8443",
    );
    expect(linkedMachineEndpointLabel({ endpoint: null })).toBe("Not reachable through T3 Connect");
  });
});
