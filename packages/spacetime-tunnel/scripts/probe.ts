// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console, effecttsgo/global-timers -- A standalone check, run by hand.
// Talks to a host through its tunnel database the way a client will, to check the host side alone:
//   node scripts/probe.ts <path to the host's spacetime-tunnel.json>
import * as NodeFS from "node:fs";

import { DbConnection } from "../src/bindings/index.ts";
import { type Frame, FrameKind, tunnelOrigin } from "../src/protocol.ts";

const statePath = process.argv[2];
if (statePath === undefined) throw new Error("Pass the host's spacetime-tunnel.json.");
const state = JSON.parse(NodeFS.readFileSync(statePath, "utf8")) as {
  server: string;
  database: string;
  client: { token: string };
};

const conn = await new Promise<DbConnection>((resolve, reject) => {
  DbConnection.builder()
    .withUri(state.server.replace(/^http/, "ws"))
    .withDatabaseName(state.database)
    .withToken(state.client.token)
    .onConnect((conn, identity) => {
      conn.db.frame.onInsert((_ctx, row) => onFrame(row));
      conn
        .subscriptionBuilder()
        .onApplied(() => resolve(conn))
        .onError((ctx) => reject(new Error(String(ctx.event))))
        .subscribe(`SELECT * FROM frame WHERE sender != 0x${identity.toHexString()}`);
    })
    .onConnectError((_ctx, error) => reject(error))
    .build();
});

const listeners = new Map<bigint, (frame: Frame) => void>();
const onFrame = (frame: Frame) => listeners.get(frame.stream)?.(frame);
let nextStream = 1n;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** Sends one request through the tunnel and resolves with what came back. */
const request = (method: string, path: string, body?: string) =>
  new Promise<string>((resolve) => {
    const stream = nextStream++;
    let seq = 0;
    const send = (kind: number, meta = "", data = new Uint8Array()) =>
      conn.reducers.send({ stream, seq: seq++, kind, meta, data });
    let head = "";
    const chunks: Array<string> = [];
    listeners.set(stream, (frame) => {
      if (frame.kind === FrameKind.responseHead) head = frame.meta;
      if (frame.kind === FrameKind.responseBody) chunks.push(decoder.decode(frame.data));
      if (frame.kind === FrameKind.responseEnd || frame.kind === FrameKind.reset) {
        listeners.delete(stream);
        const reset = frame.kind === FrameKind.reset ? ` reset: ${frame.meta}` : "";
        resolve(`${head}${reset}\n  body: ${chunks.join("").slice(0, 300)}`);
      }
    });
    const headers: Record<string, string> = body ? { "content-type": "application/json" } : {};
    void send(FrameKind.requestHead, JSON.stringify({ method, path, headers }));
    if (body) void send(FrameKind.requestBody, "", encoder.encode(body));
    void send(FrameKind.requestEnd);
  });

/** Opens a WebSocket through the tunnel and resolves with how the host answered. */
const openSocket = (path: string) =>
  new Promise<string>((resolve) => {
    const stream = nextStream++;
    listeners.set(stream, (frame) => {
      listeners.delete(stream);
      const names = Object.entries(FrameKind).find(([, kind]) => kind === frame.kind)?.[0];
      resolve(`${names} ${frame.meta}`);
    });
    void conn.reducers.send({
      stream,
      seq: 0,
      kind: FrameKind.socketOpen,
      meta: JSON.stringify({ path, headers: {}, protocols: [] }),
      data: new Uint8Array(),
    });
  });

console.log(`tunnel origin: ${tunnelOrigin(state.database)}`);
console.log(
  `GET /.well-known/t3/environment\n  ${await request("GET", "/.well-known/t3/environment")}`,
);
console.log(
  `POST /api/auth/browser-session (wrong credential)\n  ${await request("POST", "/api/auth/browser-session", JSON.stringify({ credential: "wrong" }))}`,
);
console.log(`WebSocket /ws without signing in\n  ${await openSocket("/ws")}`);
conn.disconnect();
setTimeout(() => process.exit(0), 100);
