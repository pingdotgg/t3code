// @effect-diagnostics-next-line nodeBuiltinImport:off -- Exercise real Unix sockets.
import * as NodePath from "node:path";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import { ComputerUseService } from "./ComputerUseService.ts";
import * as LocalStdioTransport from "./LocalStdioTransport.ts";
import { send } from "./localSocket.ts";
import { connect, layerFakeHost, png, privateDirectory, target } from "./transport.testkit.ts";

const rpc = (id: number, method: string, params?: unknown) => ({
  jsonrpc: "2.0",
  id,
  method,
  params,
});

it.effect(
  "pairs once, requires window approval, and revokes both sessions and pending requests on EOF",
  () =>
    Effect.gen(function* () {
      const dir = yield* privateDirectory;
      const service = yield* ComputerUseService;
      yield* service.onHostConnected({ supportsObserve: true, supportsControl: false });
      yield* service.setEnabled(true);
      yield* Layer.build(LocalStdioTransport.layer(dir));
      const path = NodePath.join(dir, LocalStdioTransport.socketName);
      const open = Effect.acquireRelease(
        Effect.sync(() => connect(path)),
        (peer) =>
          Effect.sync(() => {
            peer.socket.destroy();
          }),
      );
      const pair = (peer: ReturnType<typeof connect>, code: string) =>
        Effect.promise(() => {
          send(peer.socket, { type: "pair", code });
          send(
            peer.socket,
            rpc(1, "initialize", {
              protocolVersion: "2025-06-18",
              capabilities: {},
              clientInfo: { name: "Local App", version: "1" },
            }),
          );
          return peer.next();
        });
      const ask = (
        peer: ReturnType<typeof connect>,
        id: number,
        method: string,
        params?: unknown,
      ) =>
        Effect.promise(() => {
          send(peer.socket, rpc(id, method, params));
          return peer.next();
        });
      const pairing = yield* service.mintExternalPairing();
      const client = yield* open;
      expect(yield* pair(client, pairing.code)).toMatchObject({
        id: 1,
        result: { protocolVersion: "2025-06-18", capabilities: { tools: {} } },
      });
      const replay = yield* open;
      const rejected = yield* pair(replay, pairing.code);
      expect(rejected).toMatchObject({
        id: 1,
        error: { message: "Local Computer Use pairing failed." },
      });
      expect(JSON.stringify(rejected)).not.toContain(pairing.code);
      expect(yield* ask(client, 2, "tools/list")).toMatchObject({ error: { code: -32000 } });
      send(client.socket, { jsonrpc: "2.0", method: "notifications/initialized" });
      expect(yield* ask(client, 3, "tools/list")).toMatchObject({
        result: {
          tools: [
            { name: "computer_use_request_access" },
            { name: "computer_use_get_window_state" },
          ],
        },
      });
      expect(
        yield* ask(client, 4, "tools/call", {
          name: "computer_use_get_window_state",
          arguments: {},
        }),
      ).toMatchObject({ result: { isError: true, content: [{ text: "UNAPPROVED_TARGET" }] } });
      const waitRequest = service.stateChanges.pipe(
        Stream.filter((state) => !!state.pendingRequest),
        Stream.take(1),
        Stream.runCollect,
      );
      const request = yield* waitRequest.pipe(Effect.forkChild({ startImmediately: true }));
      send(
        client.socket,
        rpc(5, "tools/call", {
          name: "computer_use_request_access",
          arguments: { requestedAccessLevel: "view", reason: "Check the document." },
        }),
      );
      const [waiting] = yield* Fiber.join(request);
      expect(waiting?.pendingRequest?.caller.kind).toBe("external-stdio");
      expect(waiting?.pendingRequest?.caller.label).toBe("Local App");
      yield* service.approveRequest({
        requestId: waiting!.pendingRequest!.requestId,
        accessLevel: "view",
        target,
        disclosureAcknowledged: true,
      });
      expect(yield* Effect.promise(client.next)).toMatchObject({
        id: 5,
        result: { isError: false },
      });
      expect(
        yield* ask(client, 6, "tools/call", {
          name: "computer_use_get_window_state",
          arguments: {},
        }),
      ).toMatchObject({
        result: {
          isError: false,
          content: [{ type: "text" }, { type: "image", data: png, mimeType: "image/png" }],
        },
      });
      yield* service.stop();
      const another = yield* waitRequest.pipe(Effect.forkChild({ startImmediately: true }));
      send(
        client.socket,
        rpc(7, "tools/call", {
          name: "computer_use_request_access",
          arguments: { requestedAccessLevel: "view", reason: "Check again." },
        }),
      );
      yield* Fiber.join(another);
      const revoked = yield* service.stateChanges.pipe(
        Stream.filter((state) => state.externalPairing.activeConnections.length === 0),
        Stream.take(1),
        Stream.runCollect,
        Effect.forkChild({ startImmediately: true }),
      );
      yield* Effect.promise(async () => {
        client.socket.end();
        await client.closed;
      });
      const [state] = yield* Fiber.join(revoked);
      expect(state).toMatchObject({
        pendingRequest: null,
        activeGrant: null,
        externalPairing: { activeConnections: [] },
      });
    }).pipe(Effect.provide(layerFakeHost())),
);

it.effect.each(["disabled", "probe-only"])(
  "hides tools and refuses direct calls when Computer Use is %s",
  (mode) =>
    Effect.gen(function* () {
      const dir = yield* privateDirectory;
      const service = yield* ComputerUseService;
      yield* service.onHostConnected({ supportsObserve: true, supportsControl: false });
      yield* service.setEnabled(true);
      yield* Layer.build(LocalStdioTransport.layer(dir));
      const pairing = yield* service.mintExternalPairing();
      const client = connect(NodePath.join(dir, LocalStdioTransport.socketName));
      send(client.socket, { type: "pair", code: pairing.code });
      send(
        client.socket,
        rpc(1, "initialize", { protocolVersion: "2024-11-05", clientInfo: { name: "Local App" } }),
      );
      expect(yield* Effect.promise(client.next)).toMatchObject({
        result: { protocolVersion: "2025-06-18" },
      });
      send(client.socket, { jsonrpc: "2.0", method: "notifications/initialized" });
      if (mode === "disabled") yield* service.setEnabled(false);
      else yield* service.onHostConnected();
      client.socket.write("{private-malformed-line}\n");
      expect(yield* Effect.promise(client.next)).toEqual({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error" },
      });
      send(client.socket, rpc(2, "tools/list"));
      expect(yield* Effect.promise(client.next)).toMatchObject({ result: { tools: [] } });
      send(
        client.socket,
        rpc(3, "tools/call", {
          name: "computer_use_request_access",
          arguments: { requestedAccessLevel: "view", reason: "not approved" },
        }),
      );
      expect(yield* Effect.promise(client.next)).toMatchObject({
        result: {
          isError: true,
          content: [{ text: "Computer Use is unavailable for this session." }],
        },
      });
    }).pipe(Effect.provide(layerFakeHost())),
);
