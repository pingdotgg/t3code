import * as NodeNet from "node:net";

import { isWildcardHost } from "@t3tools/shared/hostClassification";
import * as Effect from "effect/Effect";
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
 * Windows lets another process bind 127.0.0.1 on a port this server holds on every interface,
 * and that process then receives all loopback traffic. WSL localhost forwarding does this.
 */
export const needsLoopbackClaim = (platform: NodeJS.Platform, bindHost: string): boolean =>
  platform === "win32" && (bindHost === "" || isWildcardHost(bindHost));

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
      const onError = (cause: Error) =>
        resume(Effect.fail(new LoopbackClaimError({ port, cause })));
      claim.once("error", onError);
      claim.listen(port, "127.0.0.1", () => {
        claim.off("error", onError);
        resume(Effect.succeed(claim));
      });
      return Effect.sync(() => {
        claim.off("error", onError);
        claim.close();
      });
    }),
    // Handed-off sockets belong to `server`; waiting for them here would stall its own shutdown.
    (claim) => Effect.sync(() => claim.close()),
  );
});
