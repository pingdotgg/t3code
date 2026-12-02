// @effect-diagnostics nodeBuiltinImport:off -- Standalone Node host; no Effect runtime services.
import * as NodeModule from "node:module";
import type * as NodeStream from "node:stream";
import * as Schema from "effect/Schema";
import { ComputerUseHostRequest } from "../../../packages/contracts/src/computerUse.ts";
import { isAuthenticateFrame, verifiedPeer } from "./peerAuth.ts";
import { HostSession } from "./session.ts";
import { spawnPrivateWorker, type NativeHost, type Sdk } from "./workerAdapter.ts";

const maxRequest = 16_384;
const decodeRequest = Schema.decodeUnknownSync(ComputerUseHostRequest);

async function main() {
  const runtimeDir = process.argv[2];
  const metadata = process.env.Y3_HOST_VERIFIED_PEER;
  delete process.env.Y3_HOST_VERIFIED_PEER;
  const peer = verifiedPeer(metadata ? JSON.parse(metadata) : undefined);
  if (!runtimeDir || !peer) throw new Error();
  const load = NodeModule.createRequire(__filename);
  const native: NativeHost = load("./native.node");
  const driverPackage = "@trycua/cua-driver";
  const sdk: Sdk = await import(driverPackage);
  const hostPid = process.ppid;
  const session = new HostSession(
    () => spawnPrivateWorker(sdk, native, hostPid, __dirname, runtimeDir),
    peer.verifiedMode,
  );
  const end = serveHost(session, peer, hostPid, process.stdin, process.stdout, (status) => {
    if (status === 0) process.exit(0);
    process.stderr.write("WORKER_SHUTDOWN_UNCONFIRMED\n", () => process.exit(2));
  });
  process.on("SIGTERM", end);
  process.on("SIGINT", end);
  process.on("uncaughtException", end);
  process.on("unhandledRejection", end);
}

export function serveHost(
  session: HostSession,
  peer: NonNullable<ReturnType<typeof verifiedPeer>>,
  hostPid: number,
  stdin: NodeStream.Readable,
  stdout: NodeStream.Writable,
  exit: (status: number) => void,
) {
  let ready = false;
  let ended = false;
  let buffer = Buffer.alloc(0);
  let inflight = 0;
  const end = () => {
    if (ended) return;
    ended = true;
    stdin.pause();
    clearTimeout(deadline);
    void session.stop(Number.MAX_SAFE_INTEGER).then(
      () => exit(0),
      () => exit(2),
    );
  };
  // @effect-diagnostics-next-line globalTimers:off -- The deadline belongs to the private pipe protocol.
  const deadline = setTimeout(end, 15_000);
  stdin.on("end", end);
  stdin.on("error", end);
  stdout.on("error", end);
  stdin.on("data", (chunk: Buffer) => {
    if (ended) return;
    buffer = Buffer.concat([buffer, chunk]);
    let newline: number;
    while ((newline = buffer.indexOf(10)) !== -1) {
      if (newline > maxRequest) return end();
      const line = buffer.subarray(0, newline).toString("utf8");
      buffer = buffer.subarray(newline + 1);
      try {
        const frame: unknown = JSON.parse(line);
        if (!ready) {
          if (!isAuthenticateFrame(frame)) return end();
          ready = true;
          clearTimeout(deadline);
          const { verifiedPeerPid: _pid, ...capabilities } = peer;
          stdout.write(`${JSON.stringify({ type: "ready", hostPid, ...capabilities })}\n`);
          continue;
        }
        if (stdout.writableLength > 4_000_000) return end();
        const request = decodeRequest(frame);
        if (request.method === "ping") {
          stdout.write(`${JSON.stringify(session.ping(request.id))}\n`);
          continue;
        }
        if (inflight >= 8) return end();
        inflight += 1;
        void session
          .respond(request)
          .then((response) => {
            if (!ended) stdout.write(`${JSON.stringify(response)}\n`);
          })
          .catch(end)
          .finally(() => {
            inflight -= 1;
          });
      } catch {
        return end();
      }
    }
    if (buffer.length > maxRequest) end();
  });
  return end;
}

if (typeof require !== "undefined" && require.main === module) {
  void main().catch(() => {
    process.exitCode = 1;
  });
}
