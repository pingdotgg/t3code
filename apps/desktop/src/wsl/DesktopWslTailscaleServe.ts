import * as NetService from "@t3tools/shared/Net";
import {
  disableTailscaleServe,
  ensureTailscaleServe,
  readTailscaleServeRootHolder,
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

  if (holder === "ours") return;

  yield* Effect.acquireRelease(ensureTailscaleServe(input), () =>
    readHolder.pipe(
      Effect.flatMap((current) =>
        current === "ours" ? disableTailscaleServe(input) : Effect.void,
      ),
      Effect.catch((cause) =>
        Effect.logWarning("Could not remove WSL Tailscale HTTPS.", { cause }),
      ),
    ),
  );
});
