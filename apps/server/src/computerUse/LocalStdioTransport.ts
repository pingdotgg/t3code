// @effect-diagnostics nodeBuiltinImport:off -- Node Unix socket boundary.
import type * as NodeNet from "node:net";
import * as NodePath from "node:path";
import * as NodeTimers from "node:timers";
import type { ComputerUseCaller } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";

import * as ComputerUseTools from "../mcp/toolkits/computerUse/handlers.ts";
import { toolsForHost } from "../mcp/toolkits/computerUse/tools.ts";
import { ComputerUseService } from "./ComputerUseService.ts";
import { isObject, listen, receive, send } from "./localSocket.ts";

const protocolVersion = "2025-06-18";
export const socketName = "computer-use-mcp.sock";

const runPrivate = <A, E>(effect: Effect.Effect<A, E>, signal?: AbortSignal) =>
  Effect.runPromiseExit(
    effect.pipe(Effect.withTracerEnabled(false)),
    signal ? { signal } : undefined,
  );

function serve(socket: NodeNet.Socket, service: ComputerUseService["Service"]) {
  // @effect-diagnostics-next-line globalTimers:off -- Initialization has a wall-clock deadline on the Node socket.
  const handshakeTimeout = NodeTimers.setTimeout(() => socket.destroy(), 5_000);
  let phase: "pair" | "initialize" | "redeeming" | "initialized" | "ready" = "pair";
  let code: string | undefined;
  let caller: ComputerUseCaller | undefined;
  const running = new Map<string | number, AbortController>();

  const disconnect = (sessionId: string) => {
    void runPrivate(service.disconnectExternalSession(sessionId));
  };
  const close = () => {
    NodeTimers.clearTimeout(handshakeTimeout);
    code = undefined;
    if (caller) disconnect(caller.sessionId);
    caller = undefined;
    for (const controller of running.values()) controller.abort();
    running.clear();
    socket.destroy();
  };
  socket.once("end", close);
  socket.once("error", close);
  socket.once("close", close);

  const respond = (id: string | number, result: unknown) =>
    send(socket, { jsonrpc: "2.0", id, result });
  const fail = (id: string | number | null, code: number, message: string) =>
    send(socket, { jsonrpc: "2.0", id, error: { code, message } });

  receive(
    socket,
    64 * 1024,
    (frame) => {
      if (phase === "pair") {
        if (
          !isObject(frame) ||
          frame.type !== "pair" ||
          typeof frame.code !== "string" ||
          !/^[A-Za-z0-9_-]{24}$/u.test(frame.code)
        )
          return socket.destroy();
        code = frame.code;
        phase = "initialize";
        return;
      }
      if (!isObject(frame) || frame.jsonrpc !== "2.0" || typeof frame.method !== "string") {
        return fail(null, -32600, "Invalid request");
      }
      const { id, method, params } = frame;
      if (id === undefined) {
        if (phase === "initialized" && method === "notifications/initialized") {
          NodeTimers.clearTimeout(handshakeTimeout);
          phase = "ready";
        }
        if (method === "notifications/cancelled" && isObject(params)) {
          const requestId = params.requestId;
          if (typeof requestId === "string" || typeof requestId === "number") {
            running.get(requestId)?.abort();
          }
        }
        return;
      }
      if (typeof id !== "string" && typeof id !== "number")
        return fail(null, -32600, "Invalid request");
      if (method === "initialize" && phase === "initialize") {
        if (
          !code ||
          !isObject(params) ||
          typeof params.protocolVersion !== "string" ||
          !isObject(params.clientInfo) ||
          typeof params.clientInfo.name !== "string"
        ) {
          fail(id, -32602, "Invalid initialization parameters");
          socket.end();
          return;
        }
        phase = "redeeming";
        const redemption = service.redeemExternalPairing(code, params.clientInfo.name);
        code = undefined;
        // Do not interrupt redemption: if EOF wins this race, revoke the session it just created.
        void runPrivate(redemption).then((exit) => {
          if (!Exit.isSuccess(exit)) {
            fail(id, -32000, "Local Computer Use pairing failed.");
            socket.end();
            return;
          }
          if (socket.destroyed) return disconnect(exit.value.sessionId);
          caller = exit.value;
          phase = "initialized";
          respond(id, {
            protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: "Y3 Code Computer Use", version: "1.0.0" },
          });
        });
        return;
      }
      if (method === "ping" && (phase === "ready" || phase === "initialized"))
        return respond(id, {});
      const principal = caller;
      if (phase !== "ready" || !principal) return fail(id, -32000, "Not initialized");
      if (running.has(id) || running.size >= 8) return socket.destroy();
      const controller = new AbortController();
      const run = (work: Effect.Effect<unknown>) => {
        running.set(id, controller);
        void runPrivate(work, controller.signal).then((exit) => {
          running.delete(id);
          if (controller.signal.aborted) return;
          if (Exit.isSuccess(exit)) respond(id, exit.value);
          else fail(id, -32603, "Computer Use operation failed.");
        });
      };
      switch (method) {
        case "tools/list":
          return run(
            Effect.gen(function* () {
              if (!(yield* service.isAvailableForCaller(principal))) return { tools: [] };
              const { supportsObserve, supportsControl } = yield* service.getState();
              return { tools: supportsObserve ? toolsForHost(supportsControl) : [] };
            }),
          );
        case "tools/call": {
          if (!isObject(params) || typeof params.name !== "string")
            return fail(id, -32602, "Invalid tool parameters");
          return run(
            ComputerUseTools.call(service, principal, params.name, params.arguments).pipe(
              Effect.flatMap((result) =>
                service.isAvailableForCaller(principal).pipe(
                  Effect.map((available) =>
                    result.isError || available
                      ? result
                      : {
                          isError: true,
                          content: [
                            {
                              type: "text",
                              text: "Computer Use is no longer available for this session.",
                            },
                          ],
                        },
                  ),
                ),
              ),
            ),
          );
        }
        default:
          return fail(id, -32601, "Method not found");
      }
    },
    () => {
      if (phase === "ready") fail(null, -32700, "Parse error");
      else socket.destroy();
    },
  );
}

export const layer = (stateDir: string) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const service = yield* ComputerUseService;
      if (!(yield* service.getState()).supported) return;
      yield* Effect.acquireRelease(
        Effect.promise(() =>
          listen(NodePath.join(stateDir, socketName), (socket) => serve(socket, service), true),
        ),
        (close) =>
          Effect.promise(async () => {
            await close?.();
          }),
      );
    }),
  );
