import * as NetService from "@t3tools/shared/Net";
import {
  disableTailscaleServe,
  ensureTailscaleServe,
  ownsTailscaleServeRoot,
  readTailscaleServeRootHolder,
} from "@t3tools/tailscale";
import * as Effect from "effect/Effect";

export const publish = Effect.fn("desktop.wsl.publishTailscaleServe")(function* (input: {
  readonly localPort: number;
  readonly servePort: number;
}) {
  const target = { host: "127.0.0.1", port: input.localPort };
  const holder = yield* readTailscaleServeRootHolder(input.servePort, target).pipe(
    Effect.provide(NetService.layer),
  );
  if (holder === "other") {
    yield* Effect.logWarning("WSL Tailscale HTTPS port already serves another app.");
    return;
  }

  const ownsCurrentRoot = ownsTailscaleServeRoot(input.servePort, target);

  // A matching root on a former MagicDNS name says nothing about the current root.
  if (holder === "ours" && !(yield* ownsCurrentRoot)) return;

  yield* Effect.acquireRelease(ensureTailscaleServe(input), () =>
    ownsCurrentRoot.pipe(
      Effect.flatMap((ours) => (ours ? disableTailscaleServe(input) : Effect.void)),
      Effect.catch((cause) =>
        Effect.logWarning("Could not remove WSL Tailscale HTTPS.", { cause }),
      ),
    ),
  );
});
