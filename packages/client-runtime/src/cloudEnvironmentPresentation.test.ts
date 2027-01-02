import { describe, expect, it } from "@effect/vitest";

import { cloudEnvironmentDiscoveryState } from "./cloudEnvironmentPresentation.ts";

describe("cloudEnvironmentDiscoveryState", () => {
  it("shows offline instead of the empty state when discovery is offline with no rows", () => {
    expect(
      cloudEnvironmentDiscoveryState({
        hasRows: false,
        refreshing: false,
        offline: true,
        hasError: false,
      }),
    ).toBe("offline");
  });

  it("keeps the empty state when online with no rows", () => {
    expect(
      cloudEnvironmentDiscoveryState({
        hasRows: false,
        refreshing: false,
        offline: false,
        hasError: false,
      }),
    ).toBe("empty");
  });

  it("keeps a real error visible over offline", () => {
    expect(
      cloudEnvironmentDiscoveryState({
        hasRows: false,
        refreshing: false,
        offline: true,
        hasError: true,
      }),
    ).toBe("error");
  });

  it("does not cover existing rows or a refresh with the offline state", () => {
    expect(
      cloudEnvironmentDiscoveryState({
        hasRows: true,
        refreshing: false,
        offline: true,
        hasError: false,
      }),
    ).toBe("rows");
    expect(
      cloudEnvironmentDiscoveryState({
        hasRows: false,
        refreshing: true,
        offline: true,
        hasError: false,
      }),
    ).toBe("loading");
  });
});
