import * as NodeNet from "node:net";

import { isWildcardHost } from "@t3tools/shared/hostClassification";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

export class LoopbackClaimError extends Schema.TaggedError<LoopbackClaimError>()(
  "LoopbackClaimError",
  { port: Schema.Number, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Another process is listening on 127.0.0.1:${this.port}, so this machine's own clients would reach it instead of this server. Stop that process or use a different port.`;
  }
}

/**
 * Windows and macOS let another process bind 127.0.0.1 on a port this server holds on every
 * interface, and that process then receives all loopback traffic. WSL localhost forwarding and
 * editors' SSH port forwarding do this. macOS reserves 127.0.0.1 below port 1024 for root.
 */
export const needsLoopbackClaim = (
  platform: NodeJS.Platform,
  bindHost: string,
  port: number,
): boolean => {
  if (bindHost !== "" && !isWildcardHost(bindHost)) return false;
  if (platform === "darwin") return port === 0 || port >= 1024;
  return platform === "win32";
};

/** Holds 127.0.0.1 on the server's port and hands its connections to `server`. */
export const claimLoopback = Effect.fn("loopbackClaim.claimLoopback")(function* (
  server: NodeNet.Server,
) {
  return yield* Effect.acquireRelease(
    Effect.callback<NodeNet.Server, LoopbackClaimError>((resume) => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      const claim = NodeNet.createServer({ noDelay: true }, (socket) =>
        server.emit("connection", socket),
      );
      // Stays attached: a later accept error without a listener would crash the server.
      claim.on("error", (cause) => resume(Effect.fail(new LoopbackClaimError({ port, cause }))));
      claim.listen(port, "127.0.0.1", () => resume(Effect.succeed(claim)));
    }).pipe(
      // macOS briefly reports the port as taken while a client is connecting to `server`.
      Effect.retry({ times: 5, schedule: Schedule.spaced("50 millis") }),
    ),
    // Handed-off sockets belong to `server`; waiting for them here would stall its own shutdown.
    (claim) => Effect.sync(() => claim.close()),
  );
});
