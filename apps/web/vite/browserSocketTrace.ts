// @effect-diagnostics-next-line nodeBuiltinImport:off -- Vite exposes the raw Node upgrade request.
import type * as NodeHttp from "node:http";
import type { Plugin } from "vite-plus";

export function browserSocketTrace(): Plugin {
  return {
    name: "t3code:browser-socket-trace",
    configureServer(server) {
      let nextId = 0;
      type HmrTrace = {
        attached: boolean;
        closeRequest?: Error;
        report: (closeCode?: number, closeReason?: string) => void;
      };
      const hmrTraces = new WeakMap<NodeHttp.IncomingMessage["socket"], HmrTrace>();
      server.ws.on("connection", (webSocket, request: NodeHttp.IncomingMessage) => {
        const trace = hmrTraces.get(request.socket);
        if (!trace) return;
        trace.attached = true;
        const close = webSocket.close;
        webSocket.close = (code, reason) => {
          // The eventual socket.end can be the response to a Close frame from either side.
          trace.closeRequest ??= new Error("First WebSocket close() call");
          close.call(webSocket, code, reason);
        };
        webSocket.once("close", (code, reason) => trace.report(code, reason.toString()));
      });
      server.httpServer?.prependListener("upgrade", (request: NodeHttp.IncomingMessage) => {
        const isHmr = request.headers["sec-websocket-protocol"] === "vite-hmr";
        const apiPrefix = "/__vitest_browser_api__?";
        const query = request.url?.startsWith(apiPrefix)
          ? new URLSearchParams(request.url.slice(apiPrefix.length))
          : undefined;
        const kind = isHmr ? "vite-hmr" : query?.get("type");
        if (kind !== "vite-hmr" && kind !== "orchestrator" && kind !== "tester") return;

        const id = ++nextId;
        const opened = performance.now();
        const session = query?.get("sessionId");
        const socket = request.socket;
        const destroy = socket.destroy;
        const end = socket.end;
        let first: "peer-eof" | "local-end" | "local-destroy" | undefined;
        let peerEnded = false;
        let hadError = false;
        let localEnd: Error | undefined;
        let destruction: Error | undefined;
        socket.prependOnceListener("end", () => {
          peerEnded = true;
          first ??= "peer-eof";
        });
        socket.end = (...args: unknown[]): typeof socket => {
          if (!first) {
            first = "local-end";
            localEnd = new Error("Socket ended before peer EOF");
          }
          return Reflect.apply(end, socket, args);
        };
        socket.destroy = (error?: Error) => {
          if (!socket.destroyed && !peerEnded) {
            first ??= "local-destroy";
            destruction = error ?? new Error("Socket destroyed before peer EOF");
          }
          return destroy.call(socket, error);
        };
        const report: HmrTrace["report"] = (closeCode, closeReason) => {
          if (kind === "tester" && peerEnded && !hadError && !destruction) return;
          const ageSeconds = Math.round(performance.now() - opened) / 1_000;
          const resetAfterEnd =
            first === "local-end" &&
            destruction &&
            "code" in destruction &&
            destruction.code === "ECONNRESET";
          // Keep long-lived HMR closes even when clean; short, clean iframe closes are routine.
          if (
            kind === "vite-hmr" &&
            ageSeconds < 60 &&
            ((!hadError && !destruction) || resetAfterEnd) &&
            (closeCode === 1000 || closeCode === 1001 || closeCode === 1005)
          )
            return;
          console.error(
            `[web-test-ws] ${JSON.stringify({
              at: new Date().toISOString(),
              id,
              kind,
              session,
              ageSeconds,
              closeCode,
              closeReason,
              first,
              peerEnded,
              hadError,
              closeRequest: hmrTrace.closeRequest?.stack,
              localEnd: localEnd?.stack,
              destruction: destruction?.stack,
            })}`,
          );
        };
        const hmrTrace: HmrTrace = { attached: false, report };
        if (isHmr) hmrTraces.set(socket, hmrTrace);
        socket.once("close", (error: boolean) => {
          hadError = error;
          if (!hmrTrace.attached) report();
        });
      });
    },
  };
}
