import { describe, expect, it } from "vite-plus/test";

import { markdownImageLoad } from "./markdownImageLoad";

describe("markdownImageLoad", () => {
  it.each([
    ["https://example.com/a.png", "example.com"],
    ["http://example.com/a.png", "example.com"],
    ["HTTPS://Example.COM/a.png", "example.com"],
    ["//cdn.example.com/a.png", "cdn.example.com"],
    ["https://user@img.example.com:8443/a.png?x=1#y", "img.example.com"],
  ])("makes %s wait for a tap and names its host", (uri, hostname) => {
    expect(markdownImageLoad(uri)).toEqual({ kind: "tap", hostname });
  });

  it.each([
    "data:image/png;base64,iVBORw0KGgo=",
    "data:image/svg+xml,%3Csvg%2F%3E",
    "DATA:image/png;base64,AAAA",
    "blob:https://example.com/0b1c",
    "file:///var/mobile/a.png",
    "https-not-a-scheme.png",
  ])("loads %s without a tap", (uri) => {
    expect(markdownImageLoad(uri)).toEqual({ kind: "immediate" });
  });

  it.each(["", "   ", "https://", "http://:80/a.png", "//", "https://exa mple.com/a.png"])(
    "reports %j as unavailable",
    (uri) => {
      expect(markdownImageLoad(uri)).toEqual({ kind: "unavailable" });
    },
  );
});
