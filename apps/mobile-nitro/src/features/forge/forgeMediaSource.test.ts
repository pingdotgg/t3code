import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import { forgeMediaSource, forgeMediaUri } from "./forgeMediaSource.ts";

describe("forgeMediaSource", () => {
  it("falls back to direct URL when unproxied or when server signing fails", () => {
    const location = {
      environmentId: EnvironmentId.make("env-1"),
      cwd: "/repo",
      repository: "owner/repo",
    };
    expect(forgeMediaSource("https://example.com/pic.png", location)).toEqual({
      url: "https://example.com/pic.png",
    });

    expect(forgeMediaUri("https://example.com/pic.png", true, { _tag: "Failure" })).toEqual({
      uri: "https://example.com/pic.png",
      proxied: false,
      unavailable: false,
    });

    expect(
      forgeMediaUri("https://github.com/user-attachments/assets/abc", true, {
        _tag: "Success",
        url: "https://env/signed/abc",
        expiresAt: 1_700_000_000_000,
        imageDimensions: undefined,
      }),
    ).toEqual({
      uri: "https://env/signed/abc",
      proxied: true,
      unavailable: false,
    });
  });
});
