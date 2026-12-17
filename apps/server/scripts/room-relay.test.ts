import { expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import { startRoomRelay } from "./room-relay.ts";

it.effect("isolates channels and replaces stale sockets without routing binary messages", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const address = yield* startRoomRelay("127.0.0.1", 0);
      if (!("port" in address)) throw new Error("Missing port");
      const port = address.port;
      yield* Effect.promise(async () => {
        const peers: WebSocket[] = [];
        async function connect(channel: string, role: string) {
          const socket = new WebSocket(
            `ws://127.0.0.1:${port}/rooms/${channel.repeat(64)}/${role}`,
          );
          peers.push(socket);
          const texts: string[] = [];
          const closed = new Promise<number>(
            (resolve) => (socket.onclose = (e) => resolve(e.code)),
          );
          socket.onmessage = (e) => texts.push(String(e.data));
          await new Promise<void>((resolve, reject) => {
            socket.onopen = () => resolve();
            socket.onerror = (e) => reject(new Error("Handshake rejected " + e.message));
          });
          return { socket, texts, closed };
        }
        function next(socket: WebSocket) {
          return new Promise<string>((resolve, reject) => {
            socket.addEventListener("message", (e) => resolve(String(e.data)), { once: true });
            socket.addEventListener("close", () => reject(new Error("Socket closed")), {
              once: true,
            });
          });
        }
        try {
          const host = await connect("a", "host");
          const guest = await connect("a", "guest");
          const other = await connect("b", "guest");
          const first = next(guest.socket);
          host.socket.send("offer");
          expect(await first).toBe("offer");
          const replacement = await connect("a", "guest");
          expect(await guest.closed).toBe(4001);
          const reply = next(host.socket);
          replacement.socket.send("reply");
          expect(await reply).toBe("reply");
          const second = next(replacement.socket);
          host.socket.send("second");
          expect(await second).toBe("second");
          expect(other.texts).toEqual([]);
          replacement.socket.send(new Uint8Array([1, 2, 3]));
          expect(await replacement.closed).toBe(1008);
          expect(host.texts).toEqual(["reply"]);
          const flooded = await connect("c", "host");
          for (let i = 0; i < 61; i++) flooded.socket.send("frame");
          expect(await flooded.closed).toBe(1008);
          const oversized = await connect("d", "host");
          oversized.socket.send("x".repeat(65537));
          expect(await oversized.closed).toBe(1009);
          await expect(connect("z", "guest")).rejects.toThrow("Handshake rejected");
        } finally {
          for (const peer of peers) peer.close();
        }
      });
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);
