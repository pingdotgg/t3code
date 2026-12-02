// @effect-diagnostics nodeBuiltinImport:off -- In-memory duplex transport fixture.
import * as NodeStream from "node:stream";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  ComputerUseHostResponse,
  ComputerUseServerToDesktopMessage,
  type ComputerUseDesktopRequest,
} from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { connectServer } from "../../../desktop/src/computerUse/ServerControlClient.ts";
import { ComputerUseService } from "./ComputerUseService.ts";
import * as DesktopTransport from "./DesktopTransport.ts";
import { send } from "./localSocket.ts";
import { trackPeer, permissions, target } from "./transport.testkit.ts";

const decodeMessage = Schema.decodeUnknownSync(ComputerUseServerToDesktopMessage);
const decodeHostReply = Schema.decodeUnknownSync(ComputerUseHostResponse);

it.each(["", "2", "08", "-1", "8.5", "8e0", "2147483648"])(
  "rejects and strips invalid inherited descriptor %j",
  (value) => {
    const env = { T3_COMPUTER_USE_DESKTOP_FD: value };
    expect(DesktopTransport.takeLaunchConfig(env)).toBeUndefined();
    expect(env).toEqual({});
  },
);

it.live("exchanges NDJSON over the inherited duplex FD without passing it on to subprocesses", () =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const script = `
      import { spawnSync } from "node:child_process";
      import { fstatSync } from "node:fs";
      import * as Effect from "effect/Effect";
      import * as Layer from "effect/Layer";
      import * as HostProcess from "@t3tools/shared/HostProcess";
      import * as DesktopTransport from ${JSON.stringify(new URL("./DesktopTransport.ts", import.meta.url).href)};
      const fd = DesktopTransport.takeLaunchConfig(process.env);
      const { dev, ino } = fstatSync(fd, { bigint: true });
      await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
        const channel = yield* DesktopTransport.acquireInheritedChannel(fd);
        const child = spawnSync(process.execPath, ["-e", \`
          if (process.env.T3_COMPUTER_USE_DESKTOP_FD !== undefined) process.exit(2);
          try {
            const stat = require("node:fs").fstatSync(\${fd}, { bigint: true });
            if (stat.dev === \${dev}n && stat.ino === \${ino}n) process.exit(3);
          } catch (error) {
            if (error.code !== "EBADF") throw error;
          }
        \`]);
        if (child.status !== 0) throw new Error("Inherited control channel leaked: " + child.status);
        yield* Layer.build(DesktopTransport.layer(channel)).pipe(
          Effect.provideService(HostProcess.Platform, "darwin"),
        );
        yield* Effect.never;
      })));
    `;
    const processHandle = yield* spawner.spawn(
      ChildProcess.make(process.execPath, ["--input-type=module", "-e", script], {
        cwd: import.meta.dirname,
        env: { T3_COMPUTER_USE_DESKTOP_FD: "8" },
        stderr: "inherit",
        additionalFds: { fd8: { type: "duplex" } },
      }),
    );
    const request = JSON.stringify({
      type: "request",
      id: "inherited",
      method: "getState",
      params: null,
    });
    yield* Stream.make(new TextEncoder().encode(`${request}\n`)).pipe(
      Stream.concat(Stream.never),
      Stream.run(processHandle.getInputFd(8)),
      Effect.forkScoped,
    );
    const frames = yield* processHandle.getOutputFd(8).pipe(
      Stream.decodeText(),
      Stream.splitLines,
      Stream.map((line) => decodeMessage(JSON.parse(line))),
      Stream.take(2),
      Stream.runCollect,
    );
    expect(frames).toMatchObject([
      { type: "stateChanged", snapshot: { supported: true } },
      { type: "response", id: "inherited", outcome: { ok: true, result: { supported: true } } },
    ]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("represents missing desktop IPC as unsupported even on macOS", () =>
  Effect.gen(function* () {
    const service = yield* ComputerUseService;
    expect(yield* service.getState()).toMatchObject({
      supported: false,
      hostConnected: false,
      enabled: false,
    });
    expect(yield* service.isObservationAvailable).toBe(false);
    expect(yield* Effect.flip(service.setEnabled(true))).toMatchObject({
      code: "UNSUPPORTED_PLATFORM",
    });
  }).pipe(
    Effect.provide(DesktopTransport.layer(undefined)),
    Effect.provideService(HostProcess.Platform, "darwin"),
  ),
);

it.effect("keeps oversized window lists within the inherited PrivateChannel budget", () =>
  Effect.gen(function* () {
    const [main, backend] = yield* Effect.acquireRelease(
      Effect.sync(() => NodeStream.duplexPair()),
      ([main, backend]) =>
        Effect.sync(() => {
          main.destroy();
          backend.destroy();
        }),
    );
    yield* Layer.build(DesktopTransport.layer(backend)).pipe(
      Effect.provideService(HostProcess.Platform, "darwin"),
    );
    const windows = Array.from({ length: 400 }, (_, windowId) => ({
      ...target,
      windowId: windowId + 1,
      title: "🧪".repeat(500),
      appName: "界".repeat(1000),
    }));
    let compact = false;
    let disconnected = false;
    const server = yield* Effect.promise((signal) =>
      connectServer(main, signal, {
        stateChanged: () => {},
        disconnected: () => {
          disconnected = true;
        },
        hostRequest: async ({ id, method }) =>
          decodeHostReply({
            type: "response",
            id,
            method,
            outcome: {
              ok: true,
              result:
                method === "checkPermissions"
                  ? permissions
                  : method === "listWindows"
                    ? compact
                      ? windows.map(({ windowId }) => ({ ...target, windowId }))
                      : windows
                    : null,
            },
          }),
      }),
    );
    yield* Effect.promise(() =>
      server.request("hostConnected", { supportsObserve: true, supportsControl: true }),
    );
    yield* Effect.promise(() => server.request("setEnabled", { enabled: true }));
    const eligible = yield* Effect.promise(() => server.request("listEligibleWindows", null));
    expect(eligible.length).toBeGreaterThan(1);
    expect(eligible.length).toBeLessThan(64);
    expect(eligible[0]).toMatchObject({
      ...windows[0],
      title: "🧪".repeat(160),
      appName: "界".repeat(160),
    });
    expect(Buffer.byteLength(JSON.stringify(eligible))).toBeLessThanOrEqual(48 * 1024);
    compact = true;
    expect(yield* Effect.promise(() => server.request("listEligibleWindows", null))).toHaveLength(
      64,
    );
    expect(disconnected).toBe(false);
  }),
);

it.effect(
  "publishes initial state over the inherited channel, frames replies, and revokes pending access on EOF",
  () =>
    Effect.gen(function* () {
      const [main, backend] = yield* Effect.acquireRelease(
        Effect.sync(() => NodeStream.duplexPair()),
        ([main, backend]) =>
          Effect.sync(() => {
            main.destroy();
            backend.destroy();
          }),
      );
      const peer = trackPeer(main);
      const env = { T3_COMPUTER_USE_DESKTOP_FD: "8", PATH: "/bin" };
      const config = DesktopTransport.takeLaunchConfig(env);
      expect(config).toBe(8);
      expect(env).toEqual({ PATH: "/bin" });
      const service = Context.get(
        yield* Layer.build(DesktopTransport.layer(backend)).pipe(
          Effect.provideService(HostProcess.Platform, "darwin"),
        ),
        ComputerUseService,
      );
      const stops: number[] = [];
      const receiveUntil = async <A>(
        match: (frame: ComputerUseServerToDesktopMessage) => A | undefined,
      ) => {
        for (;;) {
          const frame = decodeMessage(await peer.next());
          if (frame.type === "request") {
            if (frame.method === "stopAndResetWorker") stops.push(frame.params.generation);
            const result =
              frame.method === "checkPermissions"
                ? permissions
                : frame.method === "listWindows"
                  ? [target]
                  : null;
            send(peer.socket, { ...frame, type: "response", outcome: { ok: true, result } });
          }
          const value = match(frame);
          if (value !== undefined) return value;
        }
      };
      const call = (request: typeof ComputerUseDesktopRequest.Encoded) =>
        Effect.promise(() => {
          const line = JSON.stringify(request);
          peer.socket.write(line.slice(0, 8));
          peer.socket.write(line.slice(8) + "\n");
          return receiveUntil((frame) =>
            frame.type === "response" && frame.id === request.id ? frame.outcome : undefined,
          );
        });
      expect(yield* Effect.promise(peer.next)).toMatchObject({
        type: "stateChanged",
        snapshot: { supported: true, enabled: false },
      });
      expect(
        yield* call({
          type: "request",
          id: "a",
          method: "hostConnected",
          params: { supportsControl: false },
        }),
      ).toMatchObject({ ok: true, result: { hostConnected: true, supportsObserve: false } });
      expect(
        yield* call({
          type: "request",
          id: "observe",
          method: "hostConnected",
          params: { supportsObserve: true, supportsControl: true },
        }),
      ).toMatchObject({
        ok: true,
        result: { hostConnected: true, supportsObserve: true, supportsControl: true },
      });
      expect(
        yield* call({ type: "request", id: "b", method: "setEnabled", params: { enabled: true } }),
      ).toMatchObject({ ok: true, result: { enabled: true } });
      expect(
        yield* call({ type: "request", id: "c", method: "listEligibleWindows", params: null }),
      ).toMatchObject({ ok: true, result: [target] });
      const pending = yield* service
        .requestAccess(
          { kind: "native-codey", sessionId: "native", label: "Codey" },
          {
            requestedAccessLevel: "view",
            reason: "Inspect the editor",
          },
        )
        .pipe(Effect.forkChild);
      const state = yield* Effect.promise(() =>
        receiveUntil((frame) =>
          frame.type === "stateChanged" && frame.snapshot.pendingRequest
            ? frame.snapshot
            : undefined,
        ),
      );
      expect(state.pendingRequest?.caller.sessionId).toBe("native");
      expect(stops).toEqual([0, 1]);
      yield* Effect.promise(async () => {
        peer.socket.end();
        await peer.closed;
      });
      expect(yield* Fiber.await(pending)).toMatchObject({ _tag: "Failure" });
      expect(yield* service.getState()).toMatchObject({
        hostConnected: false,
        pendingRequest: null,
        activeGrant: null,
      });
      expect(yield* service.isObservationAvailable).toBe(false);
    }),
);
