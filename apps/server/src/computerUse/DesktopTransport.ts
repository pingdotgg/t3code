// @effect-diagnostics nodeBuiltinImport:off -- Inherited private control stream.
import * as NodeCrypto from "node:crypto";
import * as NodeNet from "node:net";
import type * as NodeStream from "node:stream";
import * as NodeTimers from "node:timers";
import {
  ComputerUseDesktopToServerMessage,
  type ComputerUseDesktopRequest,
  type ComputerUseHostRequest,
  type ComputerUseHostResponse,
  type ComputerUseServerToDesktopMessage,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ComputerUse from "./ComputerUseService.ts";
import {
  ComputerUseError,
  ComputerUseHostBridge,
  ComputerUseService,
} from "./ComputerUseService.ts";
import { receive, send } from "./localSocket.ts";

export function takeLaunchConfig(env: NodeJS.ProcessEnv) {
  const value = env.T3_COMPUTER_USE_DESKTOP_FD;
  delete env.T3_COMPUTER_USE_DESKTOP_FD;
  const fd = Number(value);
  return value === String(fd) && Number.isSafeInteger(fd) && fd >= 3 && fd <= 2_147_483_647
    ? fd
    : undefined;
}

export const acquireInheritedChannel = (fd: number) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      try {
        // libuv marks the adopted descriptor close-on-exec when opening the socket.
        const socket = new NodeNet.Socket({ fd, readable: true, writable: true });
        socket.on("error", () => socket.destroy());
        return socket;
      } catch {
        return undefined;
      }
    }),
    (socket) =>
      Effect.sync(() => {
        socket?.destroy();
      }),
  );

const decode = Schema.decodeUnknownResult(ComputerUseDesktopToServerMessage);
const unavailable = () => new ComputerUseError({ code: "UNAVAILABLE_HOST" });
type Control = ComputerUseService["Service"];
type HostMethod = ComputerUseHostRequest["method"];
type HostParams<M> = Extract<ComputerUseHostRequest, { method: M }>["params"];
type HostResponse<M> = Extract<ComputerUseHostResponse, { method: M }>;

function dispatch(
  service: Control,
  request: ComputerUseDesktopRequest,
): Effect.Effect<unknown, ComputerUseError> {
  switch (request.method) {
    case "getState":
      return service.getState();
    case "setEnabled":
      return service.setEnabled(request.params.enabled);
    case "refreshPermissions":
      return service.refreshPermissions();
    case "listEligibleWindows":
      return service.listEligibleWindows();
    case "approveRequest":
      return service.approveRequest(request.params);
    case "denyRequest":
      return service.denyRequest(request.params);
    case "stop":
      return service.stop();
    case "mintExternalPairing":
      return service.mintExternalPairing();
    case "revokeExternalSession":
      return service.disconnectExternalSession(request.params.sessionId);
    case "hostConnected":
      return service.onHostConnected(request.params ?? undefined);
    case "hostDisconnected":
      return service.onHostDisconnected();
  }
}

class DesktopTransport extends Context.Service<
  DesktopTransport,
  {
    readonly connectService: (service: Control) => void;
  }
>()("t3/computerUse/DesktopTransport") {}

const layerChannel = (socket: NodeStream.Duplex | undefined) =>
  Layer.effectContext(
    Effect.gen(function* () {
      const runExit = Effect.runPromiseExitWith(yield* Effect.context<never>());
      const run = <A, E>(effect: Effect.Effect<A, E>, signal?: AbortSignal) =>
        runExit(effect.pipe(Effect.withTracerEnabled(false)), signal ? { signal } : undefined);
      let peer: NodeStream.Duplex | undefined;
      const calls = new Map<
        string,
        {
          method: HostMethod;
          complete: (response?: ComputerUseHostResponse) => void;
        }
      >();
      const connectService = (control: Control) => {
        if (!socket || socket.destroyed) return;
        peer = socket;
        const lifetime = new AbortController();
        const requests = new Set<string>();
        const disconnect = () => {
          if (peer !== socket) return;
          peer = undefined;
          lifetime.abort();
          for (const call of calls.values()) call.complete();
          calls.clear();
          socket.destroy();
          void run(control.onHostDisconnected());
        };
        socket.once("end", disconnect);
        socket.on("error", disconnect);
        socket.once("close", disconnect);
        receive(socket, 24 * 1024 * 1024, (frame) => {
          const message = decode(frame);
          if (Result.isFailure(message)) return socket.destroy();
          if (message.success.type === "response") {
            const response = message.success;
            const call = calls.get(response.id);
            if (call && call.method !== response.method) return socket.destroy();
            call?.complete(response);
            return;
          }
          const request = message.success;
          if (requests.has(request.id) || requests.size >= 16) return socket.destroy();
          requests.add(request.id);
          void run(Effect.result(dispatch(control, request)), lifetime.signal).then((exit) => {
            requests.delete(request.id);
            const outcome = Exit.isSuccess(exit)
              ? Result.match(exit.value, {
                  onSuccess: (result) => ({ ok: true as const, result }),
                  onFailure: (error) => ({ ok: false as const, code: error.code }),
                })
              : { ok: false as const, code: "UNAVAILABLE_HOST" };
            send(socket, {
              type: "response",
              id: request.id,
              method: request.method,
              outcome,
            });
          });
        });
        const publish = Effect.flatMap(control.getState(), (snapshot) =>
          Effect.sync(() => {
            send(socket, {
              type: "stateChanged",
              snapshot,
            } satisfies ComputerUseServerToDesktopMessage);
          }),
        );
        void run(
          Effect.andThen(
            publish,
            Stream.runForEach(control.stateChanges, () => publish),
          ),
          lifetime.signal,
        );
      };

      const request = <M extends HostMethod>(method: M, params: HostParams<M>) =>
        Effect.callback<
          Extract<HostResponse<M>["outcome"], { ok: true }>["result"],
          ComputerUseError
        >((resume) => {
          const socket = peer;
          if (!socket || socket.destroyed) return resume(Effect.fail(unavailable()));
          const id = NodeCrypto.randomUUID();
          // @effect-diagnostics-next-line globalTimersInEffect:off -- Tear down the private socket when a host reply is overdue.
          const timeout = NodeTimers.setTimeout(() => socket.destroy(), 15_000);
          const clear = () => {
            NodeTimers.clearTimeout(timeout);
            calls.delete(id);
          };
          calls.set(id, {
            method,
            complete: (message) => {
              clear();
              // The decoder validates each method's result, and the dispatcher matches its method and id.
              const outcome = (message as HostResponse<M> | undefined)?.outcome;
              resume(
                outcome?.ok
                  ? Effect.succeed(
                      outcome.result as Extract<HostResponse<M>["outcome"], { ok: true }>["result"],
                    )
                  : Effect.fail(
                      outcome ? new ComputerUseError({ code: outcome.code }) : unavailable(),
                    ),
              );
            },
          });
          send(socket, { type: "request", id, method, params });
          return Effect.sync(clear);
        });

      return Context.make(ComputerUseHostBridge, {
        supported: socket !== undefined,
        checkPermissions: () => request("checkPermissions", null),
        listWindows: () => request("listWindows", null),
        getWindowState: (input) => request("getWindowState", input),
        clickControl: (input) => request("clickControl", input),
        enterText: (input) => request("enterText", input),
        stop: (generation) => request("stopAndResetWorker", { generation }).pipe(Effect.asVoid),
      }).pipe(Context.add(DesktopTransport, { connectService }));
    }),
  );

export const layer = (socket: NodeStream.Duplex | undefined) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const channel = yield* DesktopTransport;
      const service = yield* ComputerUseService;
      channel.connectService(service);
    }),
  ).pipe(Layer.provideMerge(ComputerUse.layer), Layer.provide(layerChannel(socket)));
