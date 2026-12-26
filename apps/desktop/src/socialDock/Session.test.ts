import { describe, expect, it } from "vite-plus/test";

import { isAllowedSocialDockNavigationUrl } from "./Session.ts";

describe("isAllowedSocialDockNavigationUrl", () => {
  it.each([
    "https://tiktok.com/",
    "https://www.tiktok.com/@creator",
    "https://instagram.com/",
    "https://www.instagram.com/p/example/",
    "https://x.com/",
    "https://twitter.com/",
    "https://www.youtube.com/shorts/video-id",
    "https://youtube.com/",
    "https://facebook.com/",
    "https://www.facebook.com/profile.php",
    "https://accounts.google.com/",
    "https://appleid.apple.com/",
    "https://login.live.com/",
  ])("allows %s", (url) => {
    expect(isAllowedSocialDockNavigationUrl(url)).toBe(true);
  });

  it.each([
    "http://tiktok.com/",
    "file:///tmp/page.html",
    "javascript:alert(1)",
    "data:text/html,hello",
    "",
    "not a URL",
    "https://tiktok.com.evil.com/",
    "https://evil-tiktok.com/",
    "https://example.com/",
  ])("rejects %s", (url) => {
    expect(isAllowedSocialDockNavigationUrl(url)).toBe(false);
  });
});
