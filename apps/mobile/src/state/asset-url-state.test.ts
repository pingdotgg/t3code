import { describe, expect, it } from "@effect/vitest";

import { deriveAssetUrlState, makeAssetUrlStateDeriver } from "./asset-url-state";

describe("deriveAssetUrlState", () => {
  // regression: #9123 show an error instead of an endless preview spinner
  it("reports disconnected when the query failed while the environment is down", () => {
    for (const connectionPhase of ["available", "offline", "reconnecting", "error"] as const) {
      expect(deriveAssetUrlState({ connectionPhase, shared: { _tag: "Failure" } })).toEqual({
        _tag: "Failure",
        reason: "disconnected",
      });
    }
  });
});

describe("deriveAssetUrlState during a transient outage", () => {
  const success = {
    _tag: "Success",
    url: "https://env.example/assets/image.png?token=signed",
    expiresAt: Number.MAX_SAFE_INTEGER,
  } as const;

  // regression: #54948 an already-loaded inline image turned into "Image unavailable" while reconnecting
  it("keeps an already-resolved URL while the environment reconnects", () => {
    expect(deriveAssetUrlState({ connectionPhase: "reconnecting", shared: success })).toEqual(
      success,
    );
  });

  // The supervisor clears the prepared connection in backoff and offline, so the hook sees
  // Loading (no HTTP base) or a failed query instead of the URL it showed.
  it("keeps the last loaded URL after the connection loses it", () => {
    const derive = makeAssetUrlStateDeriver();
    expect(derive("image", { connectionPhase: "connected", shared: success })).toEqual(success);
    expect(
      derive("image", { connectionPhase: "reconnecting", shared: { _tag: "Loading" } }),
    ).toEqual(success);
    expect(derive("image", { connectionPhase: "offline", shared: { _tag: "Failure" } })).toEqual(
      success,
    );
    // A failed foreground probe starts a fresh connection that presents as connecting.
    expect(derive("image", { connectionPhase: "connecting", shared: { _tag: "Loading" } })).toEqual(
      success,
    );
    expect(
      derive("other", { connectionPhase: "reconnecting", shared: { _tag: "Failure" } }),
    ).toEqual({ _tag: "Failure", reason: "disconnected" });
    expect(derive("other", { connectionPhase: "connecting", shared: { _tag: "Loading" } })).toEqual(
      { _tag: "Loading" },
    );
  });

  it("forgets the loaded URL once the connected server refuses it", () => {
    const derive = makeAssetUrlStateDeriver();
    derive("image", { connectionPhase: "connected", shared: success });
    expect(
      derive("image", {
        connectionPhase: "connected",
        shared: { _tag: "Failure", reason: "missing-file-access" },
      }),
    ).toEqual({ _tag: "Failure", reason: "missing-file-access" });
    expect(
      derive("image", { connectionPhase: "reconnecting", shared: { _tag: "Loading" } }),
    ).toEqual({ _tag: "Failure", reason: "disconnected" });
  });
});
