import type { EnvironmentConnectionPhase } from "@t3tools/client-runtime/connection";
import type { AssetUrlState as SharedAssetUrlState } from "@t3tools/client-runtime/state/assets";

export type AssetUrlFailureReason = "disconnected" | "failed" | "missing-file-access";

export type AssetUrlState =
  | { readonly _tag: "Loading" }
  | { readonly _tag: "Failure"; readonly reason: AssetUrlFailureReason }
  | Extract<SharedAssetUrlState, { readonly _tag: "Success" }>;

export function deriveAssetUrlState(input: {
  readonly connectionPhase: EnvironmentConnectionPhase;
  readonly shared: SharedAssetUrlState;
  /**
   * Readers that fetch from the URL when asked (playback, web views, file text) cannot use one
   * while the environment is down. A rendered image does not fetch again: it is in the image cache.
   */
  readonly requiresConnection?: boolean;
}): AssetUrlState {
  if (input.shared._tag === "Success" && input.requiresConnection !== true) {
    return input.shared;
  }
  if (
    input.connectionPhase === "offline" ||
    input.connectionPhase === "reconnecting" ||
    input.connectionPhase === "error" ||
    input.connectionPhase === "unsupported"
  ) {
    return { _tag: "Failure", reason: "disconnected" };
  }
  if (input.shared._tag === "Success") {
    return input.shared;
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

export interface ShownAssetUrl {
  readonly key: string;
  readonly state: Extract<AssetUrlState, { readonly _tag: "Success" }>;
}

/**
 * The URL an image keeps showing. A dropped connection clears the route and fails the query, and
 * neither says anything about the file, so only an answer from the host replaces or removes it.
 */
export function retainShownAssetUrl(
  shown: ShownAssetUrl | null,
  key: string,
  state: AssetUrlState,
): ShownAssetUrl | null {
  const kept = shown?.key === key ? shown : null;
  if (state._tag === "Success") {
    return kept !== null &&
      kept.state.url === state.url &&
      kept.state.expiresAt === state.expiresAt &&
      kept.state.fileRevision === state.fileRevision &&
      kept.state.imageDimensions === state.imageDimensions
      ? kept
      : { key, state };
  }
  return state._tag === "Failure" && state.reason !== "disconnected" ? null : kept;
}
