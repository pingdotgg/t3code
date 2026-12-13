import type { EnvironmentConnectionPhase } from "@t3tools/client-runtime/connection";
import {
  type AssetUrlState as SharedAssetUrlState,
  makeLoadedAssetUrlMemory,
} from "@t3tools/client-runtime/state/assets";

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
 * {@link deriveAssetUrlState} that keeps the last URL an asset loaded while the connection is not
 * up; nothing but a connected server can say the asset is gone.
 */
export function makeAssetUrlStateDeriver() {
  const retain = makeLoadedAssetUrlMemory();
  return (key: string | null, input: AssetUrlStateInput): AssetUrlState =>
    retain(
      key,
      deriveAssetUrlState(input),
      input.connectionPhase !== "connected" && input.connectionPhase !== "unsupported",
    );
}
