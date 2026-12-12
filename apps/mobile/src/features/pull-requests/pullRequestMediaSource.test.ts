import { describe, expect, it } from "vite-plus/test";
import { pullRequestMediaUri } from "./pullRequestMediaSource";

describe("PR media previews", () => {
  it("loads media directly when the connected server will not proxy its host", () => {
    const source = "https://source.tanstack.com/acme/app/assets/shot.png";
    expect(pullRequestMediaUri(source, true, { _tag: "Failure", reason: "failed" })).toEqual({
      uri: source,
      proxied: false,
      unavailable: false,
    });
    expect(pullRequestMediaUri(source, true, { _tag: "Failure", reason: "disconnected" })).toEqual({
      uri: null,
      proxied: true,
      unavailable: true,
    });
    expect(pullRequestMediaUri(source, true, { _tag: "Loading" })).toEqual({
      uri: null,
      proxied: true,
      unavailable: false,
    });
  });
});
