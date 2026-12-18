import { describe, expect, it } from "vite-plus/test";

import { describeWebDevice } from "./deviceLabel";

const chrome =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";
const safari =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15";

describe("describeWebDevice", () => {
  it("names the browser and the surface", () => {
    expect(describeWebDevice({ userAgent: chrome, isDesktopApp: false })).toBe("Chrome (web)");
    expect(describeWebDevice({ userAgent: safari, isDesktopApp: false })).toBe("Safari (web)");
    expect(describeWebDevice({ userAgent: `${chrome} Edg/126.0`, isDesktopApp: false })).toBe(
      "Edge (web)",
    );
  });

  it("names the desktop app by its operating system", () => {
    expect(describeWebDevice({ userAgent: chrome, isDesktopApp: true })).toBe("Mac (desktop)");
    expect(
      describeWebDevice({
        userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/126.0.0.0",
        isDesktopApp: true,
      }),
    ).toBe("Windows PC (desktop)");
  });
});
