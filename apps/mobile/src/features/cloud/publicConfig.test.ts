import { describe, expect, it, vi } from "vite-plus/test";

import { resolveCloudPublicConfig } from "./publicConfig";

vi.mock("expo-constants", () => ({
  default: {
    expoConfig: {
      extra: {},
    },
  },
}));

describe("resolveCloudPublicConfig", () => {
  it("normalizes an independent background relay without changing T3 Connect", () => {
    expect(
      resolveCloudPublicConfig({
        relay: {
          url: "https://relay.example.test",
          backgroundUrl: " https://background.example.test/// ",
        },
      }).relay,
    ).toEqual({
      url: "https://relay.example.test",
      backgroundUrl: "https://background.example.test",
    });
  });

  it.each([
    "http://background.example.test",
    "https://user:secret@background.example.test",
    "https://background.example.test/path",
    "not a URL",
  ])(
    "preserves an invalid background override for isolated rejection without disabling the primary relay: %s",
    (backgroundUrl) => {
      expect(
        resolveCloudPublicConfig({ relay: { url: "https://relay.example.test", backgroundUrl } })
          .relay,
      ).toEqual({ url: "https://relay.example.test", backgroundUrl });
    },
  );
});
