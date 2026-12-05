import { describe, expect, it, vi } from "vite-plus/test";

import { reconcileNativeClerkAuth } from "./reconcileNativeClerkAuth";

vi.mock("@clerk/expo", () => ({
  getClerkInstance: vi.fn(),
}));

vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
}));

describe("reconcileNativeClerkAuth", () => {
  it("delegates route recovery to the attached nativeClientSync engine", async () => {
    const reconcile = vi.fn(async () => "sync-failed" as const);
    expect(
      await reconcileNativeClerkAuth({
        clerk: { __internal_reconcileNativeAuth: reconcile },
      }),
    ).toBe("sync-failed");
    expect(reconcile).toHaveBeenCalledTimes(1);
  });

  it("returns signed-out when nativeClientSync is not attached", async () => {
    expect(await reconcileNativeClerkAuth({ clerk: {} })).toBe("signed-out");
    expect(await reconcileNativeClerkAuth({ clerk: null })).toBe("signed-out");
  });

  it("returns sync-failed if the sync engine throws", async () => {
    const reconcile = vi.fn(async () => {
      throw new Error("bridge failed");
    });
    expect(
      await reconcileNativeClerkAuth({
        clerk: { __internal_reconcileNativeAuth: reconcile },
      }),
    ).toBe("sync-failed");
  });
});
