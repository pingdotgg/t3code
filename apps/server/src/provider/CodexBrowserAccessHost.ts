// oxlint-disable effecttsgo/node-builtin-import -- OpenAI's browser plugin asks over a private pipe/Unix socket.
import * as NodeCrypto from "node:crypto";
import * as NodeNet from "node:net";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";

const MAX_REQUEST_BYTES = 4096;
const SOCKET_IDLE_MS = 5_000;

const decodeRequest = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      id: Schema.Int,
      method: Schema.Literal("browser/access"),
      params: Schema.Struct({
        executorId: Schema.String,
        sessionId: Schema.String,
        turnId: Schema.String,
        nonce: Schema.String,
      }),
    }),
  ),
);

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

export const makeCodexBrowserAccessHost = Effect.fn("CodexBrowserAccessHost.make")(function* (
  isAllowed: (turnId: string) => Effect.Effect<boolean>,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const endpoint =
    (yield* HostProcess.Platform) === "win32"
      ? `\\\\.\\pipe\\t3-browser-${NodeCrypto.randomUUID()}`
      : `${yield* fileSystem.makeTempDirectoryScoped({ directory: "/tmp", prefix: "t3-browser-" })}/s`;
  const executorId = NodeCrypto.randomUUID();
  const { publicKey, privateKey } = NodeCrypto.generateKeyPairSync("ed25519");

  const answer = Effect.fn("CodexBrowserAccessHost.answer")(function* (json: string) {
    const { id, params } = yield* decodeRequest(json);
    const { sessionId, turnId, nonce } = params;
    const payload = encodeJson({
      domain: "codex.browserAccess.v1",
      request: { executorId: params.executorId, sessionId, turnId, nonce },
      allowed: params.executorId === executorId && (yield* isAllowed(turnId)),
    });
    const signature = NodeCrypto.sign(null, Buffer.from(payload), privateKey).toString("base64");
    const body = Buffer.from(encodeJson({ jsonrpc: "2.0", id, result: { payload, signature } }));
    const header = Buffer.alloc(4);
    header.writeUInt32LE(body.length);
    return Buffer.concat([header, body]);
  });

  const run = yield* FiberSet.makeRuntime();
  const sockets = new Set<NodeNet.Socket>();
  const server = NodeNet.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    let bytes = Buffer.alloc(0);
    socket.on("error", () => socket.destroy());
    socket.setTimeout(SOCKET_IDLE_MS, () => socket.destroy());
    socket.on("data", (chunk) => {
      bytes = Buffer.concat([bytes, chunk]);
      if (bytes.length > MAX_REQUEST_BYTES) return socket.destroy();
      if (bytes.length < 4 || bytes.length < 4 + bytes.readUInt32LE()) return;
      socket.pause();
      run(
        answer(bytes.toString("utf8", 4)).pipe(
          Effect.map((reply) => socket.end(reply)),
          Effect.catchCause(() => Effect.sync(() => socket.destroy())),
        ),
      );
    });
  });
  yield* Effect.acquireRelease(
    Effect.callback<void, Error>((resume) => {
      server.on("error", (cause) => resume(Effect.fail(cause)));
      server.listen(endpoint, () => resume(Effect.void));
    }),
    () =>
      Effect.callback<void>((resume) => {
        server.close(() => resume(Effect.void));
        for (const socket of sockets) socket.destroy();
      }),
  );
  return {
    BROWSER_USE_ACCESS_EXECUTOR_ID: executorId,
    BROWSER_USE_ACCESS_PIPE_PATH: endpoint,
    BROWSER_USE_ACCESS_VERIFYING_IDENTITY: publicKey
      .export({ type: "spki", format: "der" })
      .toString("base64"),
  };
});
