import { expect, it } from "@effect/vitest";

import { resolveCloudPublicConfig } from "./publicConfig.ts";

it("a custom frontend without a Connect deployment uses the desktop app's (#51214)", () => {
  const desktop = {
    clerkPublishableKey: "pk_test_desktop",
    clerkJwtTemplate: "desktop",
    relayUrl: "https://relay.example.com",
  };
  const none = { clerkPublishableKey: "", clerkJwtTemplate: "", relayUrl: "" };
  expect(resolveCloudPublicConfig(none, undefined)).toBeNull();
  expect(resolveCloudPublicConfig(none, desktop)).toEqual(desktop);
  // A partial override keeps its own deployment rather than mixing in the desktop's.
  expect(
    resolveCloudPublicConfig({ ...none, relayUrl: "https://self-hosted.example.test" }, desktop),
  ).toBeNull();
  const selfHosted = {
    clerkPublishableKey: "pk_test_self_hosted",
    clerkJwtTemplate: "self-hosted",
    relayUrl: "https://self-hosted.example.test",
  };
  expect(resolveCloudPublicConfig(selfHosted, desktop)).toEqual(selfHosted);
});
