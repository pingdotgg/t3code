import { describe, expect, it } from "@effect/vitest";

import { deriveAssetUrlState, retainShownAssetUrl } from "./asset-url-state";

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

  // regression: #54948 an image that already loaded stays visible while the connection drops
  it("keeps an already-resolved asset URL while the environment is reconnecting or offline", () => {
    const shared = {
      _tag: "Success",
      url: "https://host.example/api/assets/image.png",
      expiresAt: 4_102_444_800_000,
    } as const;
    for (const connectionPhase of ["offline", "reconnecting"] as const) {
      expect(deriveAssetUrlState({ connectionPhase, shared })).toEqual(shared);
    }
  });

  it("reports disconnected to readers that fetch from the URL on demand", () => {
    const shared = { _tag: "Success", url: "https://host.example/clip.mp4", expiresAt: 1 } as const;
    for (const connectionPhase of ["offline", "reconnecting", "error"] as const) {
      expect(deriveAssetUrlState({ connectionPhase, shared, requiresConnection: true })).toEqual({
        _tag: "Failure",
        reason: "disconnected",
      });
    }
  });
});

describe("retainShownAssetUrl", () => {
  const state = { _tag: "Success", url: "https://host.example/image.png", expiresAt: 1 } as const;
  const shown = { key: "image", state };

  // regression: #54948 a dropped connection clears the route and fails the query
  it("keeps the shown URL while the connection is down or the URL is minted again", () => {
    expect(retainShownAssetUrl(null, "image", state)).toEqual(shown);
    expect(retainShownAssetUrl(shown, "image", { ...state })).toBe(shown);
    expect(retainShownAssetUrl(shown, "image", { _tag: "Loading" })).toBe(shown);
    expect(retainShownAssetUrl(shown, "image", { _tag: "Failure", reason: "disconnected" })).toBe(
      shown,
    );
  });

  it("drops the shown URL when the host refuses it or the image changes", () => {
    for (const reason of ["failed", "missing-file-access"] as const) {
      expect(retainShownAssetUrl(shown, "image", { _tag: "Failure", reason })).toBeNull();
    }
    expect(retainShownAssetUrl(shown, "other", { _tag: "Loading" })).toBeNull();
    expect(
      retainShownAssetUrl(shown, "other", { _tag: "Failure", reason: "disconnected" }),
    ).toBeNull();
  });
});
