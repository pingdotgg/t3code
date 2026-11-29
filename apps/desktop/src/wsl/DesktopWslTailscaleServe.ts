import * as NetService from "@t3tools/shared/Net";
import {
  disableTailscaleServe,
  ensureTailscaleServe,
  readTailscaleServeRootHolder,
  readTailscaleServeRoutesTo,
  readTailscaleStatus,
} from "@t3tools/tailscale";
import * as Effect from "effect/Effect";

export const publish = Effect.fn("desktop.wsl.publishTailscaleServe")(function* (input: {
  readonly localPort: number;
  readonly servePort: number;
}) {
  const target = { host: "127.0.0.1", port: input.localPort };
  const readHolder = readTailscaleServeRootHolder(input.servePort, target).pipe(
    Effect.provide(NetService.layer),
  );
  const holder = yield* readHolder;
  if (holder === "other") {
    yield* Effect.logWarning("WSL Tailscale HTTPS port already serves another app.");
    return;
  }

  const ownsCurrentRoot = Effect.all([readTailscaleServeRoutesTo(target), readTailscaleStatus], {
    concurrency: 2,
  }).pipe(
    Effect.map(
      ([routes, { magicDnsName }]) =>
        magicDnsName !== null &&
        routes.some(
          (route) =>
            route.servePort === input.servePort &&
            route.mount === "/" &&
            route.owner === undefined &&
            route.ambiguous === undefined &&
            route.host?.toLowerCase() === magicDnsName.toLowerCase(),
        ),
    ),
  );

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
