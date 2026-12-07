import { describe, expect, it } from "vite-plus/test";
import { shouldHandleAppLink, withoutReviewRepositoryTarget } from "./appLinking";

describe("shouldHandleAppLink", () => {
  it.each([
    "halo://",
    "halo:///",
    "halo-dev://",
    "halo-preview://",
    "halo://?source=notification",
    "t3code://",
    "t3code:///",
    "t3code-dev://",
    "t3code-preview://",
  ])("ignores URLs with no route %s", (url) => {
    expect(shouldHandleAppLink(url, true)).toBe(false);
  });

  it.each([
    "halo://threads/env-1/thread-1",
    "halo-dev://pair?pairingUrl=x",
    "halo-preview://settings/usage?tab=limits",
    "t3code://threads/env-1/thread-1",
    "t3code-dev://threads/env-1/thread-1/files/packages/expo-development-client.ts",
    "t3code://pair?pairingUrl=x",
    "t3code-dev://settings/usage?tab=limits",
    "https://app.t3.codes/threads/env/thread?prompt=Fix%20expo-development-client%20and%20t3code://expo-sharing",
  ])("handles path-bearing URL %s", (url) => {
    expect(shouldHandleAppLink(url, true)).toBe(true);
  });

  it.each([
    "halo-dev://expo-development-client/?url=x",
    "halo-preview://expo-sharing/anything",
    "t3code://expo-development-client/?url=x",
    "t3code://expo-sharing/anything",
  ])("ignores lifecycle URL %s", (url) => {
    expect(shouldHandleAppLink(url, true)).toBe(false);
  });
});

describe("cloud-only deep links", () => {
  it.each([
    "halo://connect-onboarding",
    "halo-dev://settings/auth",
    "halo-preview://settings/waitlist",
    "t3code://connect-onboarding",
    "t3code-dev://connect-onboarding/?source=x",
    "t3code://settings/waitlist",
    "t3code://settings/auth",
    "exp://192.168.1.2:8081/--/settings/auth",
  ])("ignores %s without cloud config", (url) => {
    expect(shouldHandleAppLink(url, false)).toBe(false);
    expect(shouldHandleAppLink(url, true)).toBe(true);
  });
});

describe("review deep links", () => {
  it.each([
    { repositoryCwd: "/workspace/other" },
    { repositoryCwd: ["/workspace/one", "/workspace/two"] },
  ])("ignores external repository targets $repositoryCwd", ({ repositoryCwd }) => {
    const params = { environmentId: "env-1", threadId: "thread-1" };
    const previous = { name: "Home" };
    const state = {
      routes: [previous, { name: "ThreadReview", params: { ...params, repositoryCwd } }],
    };
    const next = withoutReviewRepositoryTarget(state);
    expect(next?.routes).toEqual([previous, { name: "ThreadReview", params }]);
    expect(next?.routes[0]).toBe(previous);
  });
});
