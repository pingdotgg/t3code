import {
  isLocalLoopbackHost,
  isPrivateNetworkHost,
  normalizeHostname,
} from "@t3tools/shared/hostClassification";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Electron from "electron";

import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import * as IpcChannels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";

// macOS Local Network privacy drops the app's connections in the kernel (NECP), sometimes while
// System Settings shows the app as allowed; Chromium reports ERR_ADDRESS_UNREACHABLE within a few
// ms. A host the system recently failed to reach fails the same way, and child processes inherit
// the app's decision, so nothing the app can run tells the two apart.
const FAST_FAILURE_MAX_MS = 250;
const PROBE_TIMEOUT_MS = 1_000;

const isLocalNetworkProbeTarget = (rawUrl: string): boolean => {
  const url = URL.parse(rawUrl);
  return (
    url !== null &&
    (url.protocol === "http:" || url.protocol === "https:") &&
    (isPrivateNetworkHost(url.hostname) || normalizeHostname(url.hostname).endsWith(".lan")) &&
    !isLocalLoopbackHost(url.hostname)
  );
};

const looksLikeLocalNetworkBlock = (failure: string, elapsedMs: number): boolean =>
  failure.includes("ERR_ADDRESS_UNREACHABLE") && elapsedMs <= FAST_FAILURE_MAX_MS;

export const checkLocalNetworkBlock = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.CHECK_LOCAL_NETWORK_BLOCK_CHANNEL,
  payload: Schema.String,
  result: Schema.Boolean,
  handler: Effect.fn("desktop.ipc.localNetwork.checkBlock")(function* (url) {
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    if (environment.platform !== "darwin" || !isLocalNetworkProbeTarget(url)) return false;
    const startedAt = yield* Clock.currentTimeMillis;
    const failure = yield* Effect.promise(() =>
      Electron.net
        .fetch(url, { method: "HEAD", signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) })
        .then(
          () => undefined,
          (error: unknown) => String(error),
        ),
    );
    if (failure === undefined) return false;
    const elapsedMs = (yield* Clock.currentTimeMillis) - startedAt;
    return looksLikeLocalNetworkBlock(failure, elapsedMs);
  }),
});
