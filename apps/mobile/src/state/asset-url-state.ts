import type { EnvironmentConnectionPhase } from "@t3tools/client-runtime/connection";
import type { AssetUrlState as SharedAssetUrlState } from "@t3tools/client-runtime/state/assets";

export type AssetUrlFailureReason = "disconnected" | "failed" | "missing-file-access";

export type AssetUrlState =
  | { readonly _tag: "Loading" }
  | { readonly _tag: "Failure"; readonly reason: AssetUrlFailureReason }
  | LoadedAssetUrl;

type LoadedAssetUrl = Extract<SharedAssetUrlState, { readonly _tag: "Success" }>;

interface AssetUrlStateInput {
  readonly connectionPhase: EnvironmentConnectionPhase;
  readonly shared: SharedAssetUrlState;
}

const isTransientOutage = (phase: EnvironmentConnectionPhase) =>
  phase === "offline" || phase === "reconnecting" || phase === "error";

export function deriveAssetUrlState(input: AssetUrlStateInput): AssetUrlState {
  if (input.connectionPhase === "unsupported") {
    return { _tag: "Failure", reason: "disconnected" };
  }
  // A resolved URL stays usable through a transient outage; the image is already cached.
  if (input.shared._tag === "Success") {
    return input.shared;
  }
  if (isTransientOutage(input.connectionPhase)) {
    return { _tag: "Failure", reason: "disconnected" };
  }
  switch (input.connectionPhase) {
    // available means idle before dialing. A query failure there means disconnected, not missing file.
    case "available":
      return input.shared._tag === "Failure"
        ? { _tag: "Failure", reason: "disconnected" }
        : { _tag: "Loading" };
    case "connecting":
      return { _tag: "Loading" };
    case "connected":
      return input.shared._tag === "Failure"
        ? { _tag: "Failure", reason: input.shared.reason ?? "failed" }
        : { _tag: "Loading" };
  }
}

/**
 * {@link deriveAssetUrlState} that keeps showing the last URL an asset loaded through a transient
 * outage: the supervisor drops the prepared connection in backoff and offline, which loses the URL.
 * Holds one small entry per asset shown, for the life of the app.
 */
export function makeAssetUrlStateDeriver() {
  const lastLoaded = new Map<string, LoadedAssetUrl>();
  return (key: string | null, input: AssetUrlStateInput): AssetUrlState => {
    const state = deriveAssetUrlState(input);
    if (key === null) return state;
    if (state._tag === "Success") {
      lastLoaded.set(key, state);
      return state;
    }
    if (isTransientOutage(input.connectionPhase)) return lastLoaded.get(key) ?? state;
    if (state._tag === "Failure") lastLoaded.delete(key);
    return state;
  };
}
