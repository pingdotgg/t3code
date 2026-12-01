import type { Plugin } from "vite-plus";

export function browserSocketTrace(): Plugin {
  return {
    name: "t3code:browser-socket-trace",
    configureServer(server) {
      let nextId = 0;
      server.httpServer?.prependListener("upgrade", (request, socket) => {
        const isHmr = request.headers["sec-websocket-protocol"] === "vite-hmr";
        const apiPrefix = "/__vitest_browser_api__?";
        const query = request.url?.startsWith(apiPrefix)
          ? new URLSearchParams(request.url.slice(apiPrefix.length))
          : undefined;
        const kind = isHmr ? "vite-hmr" : query?.get("type");
        if (kind !== "vite-hmr" && kind !== "orchestrator" && kind !== "tester") return;

        const id = ++nextId;
        const session = query?.get("sessionId");
        const destroy = socket.destroy;
        let peerEnded = false;
        let destruction: string | undefined;
        socket.prependOnceListener("end", () => {
          peerEnded = true;
        });
        socket.destroy = (error?: Error) => {
          // A close callback alone cannot distinguish a local destroy from peer EOF.
          if (!socket.destroyed && !peerEnded) {
            destruction = error?.stack ?? new Error("Socket destroyed before peer EOF").stack;
          }
          return destroy.call(socket, error);
        };
        socket.once("close", (hadError: boolean) => {
          if (kind === "tester" && peerEnded && !hadError && !destruction) return;
          console.error(
            `[web-test-ws] ${JSON.stringify({ at: new Date().toISOString(), id, kind, session, peerEnded, hadError, destruction })}`,
          );
        });
      });
    },
  };
}
