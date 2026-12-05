import { describe, expect, it, vi } from "vite-plus/test";

import { localPreviewUrlForDevice, loopbackUrlForDevice } from "./browserTabs";

describe("loopbackUrlForDevice", () => {
  it("opens only the environment's loopback pages on this device", () => {
    expect(loopbackUrlForDevice("http://localhost:5173/app?x=1")).toBe(
      "http://localhost:5173/app?x=1",
    );
    expect(loopbackUrlForDevice("HTTPS://LOCALHOST:5173/app")).toBe("https://localhost:5173/app");
    expect(loopbackUrlForDevice("http://localhost")).toBe("http://localhost/");
    expect(loopbackUrlForDevice("  http://localhost:3000/path  ")).toBe(
      "http://localhost:3000/path",
    );
    expect(loopbackUrlForDevice("http://user:pass@localhost:3000/")).toBe(
      "http://user:pass@localhost:3000/",
    );
    expect(loopbackUrlForDevice("http://127.0.0.1:3000/")).toBe("http://127.0.0.1:3000/");
    expect(loopbackUrlForDevice("http://127.1:3000/")).toBe("http://127.0.0.1:3000/");
    expect(loopbackUrlForDevice("http://2130706433:3000/")).toBe("http://127.0.0.1:3000/");
    expect(loopbackUrlForDevice("http://0x7f000001:3000/")).toBe("http://127.0.0.1:3000/");
    expect(loopbackUrlForDevice("http://0177.0.0.1:3000/")).toBe("http://127.0.0.1:3000/");
    expect(loopbackUrlForDevice("http://[::1]:3000/")).toBe("http://[::1]:3000/");
    expect(loopbackUrlForDevice("http://[0:0:0:0:0:0:0:1]:3000/")).toBe("http://[::1]:3000/");
    // The unspecified address would name the phone's own interfaces.
    expect(loopbackUrlForDevice("http://0.0.0.0:3000/")).toBe("http://localhost:3000/");
    expect(loopbackUrlForDevice("http://[::]:3000/")).toBe("http://localhost:3000/");
    expect(loopbackUrlForDevice("https://example.com/")).toBeNull();
    expect(loopbackUrlForDevice("https://example.com/http://localhost:3000")).toBeNull();
    expect(loopbackUrlForDevice("http://localhost.example.com/")).toBeNull();
    expect(loopbackUrlForDevice("http://localhost@example.com/")).toBeNull();
    expect(loopbackUrlForDevice("http://127.0.0.2:3000/")).toBeNull();
    expect(loopbackUrlForDevice("http://192.168.1.5:3000/")).toBeNull();
    expect(loopbackUrlForDevice("http://[2001:db8::1]:3000/")).toBeNull();
    expect(loopbackUrlForDevice("http://[::2]:3000/")).toBeNull();
    expect(loopbackUrlForDevice("file:///tmp/a.html")).toBeNull();
    expect(loopbackUrlForDevice("src/features/threads/ThreadFeed.tsx")).toBeNull();
    expect(loopbackUrlForDevice("./images/screenshot.png")).toBeNull();
    expect(loopbackUrlForDevice("/Users/dev/project/README.md")).toBeNull();
    expect(loopbackUrlForDevice("http://::1/")).toBeNull();
    expect(loopbackUrlForDevice("http://[::1")).toBeNull();
    expect(loopbackUrlForDevice("http://localhost:999999/")).toBeNull();
    expect(loopbackUrlForDevice("http://")).toBeNull();
    expect(loopbackUrlForDevice("")).toBeNull();
  });

  it("fast-rejects non-http paths and non-loopback hosts without invoking URL parsing", () => {
    const urlSpy = vi.spyOn(globalThis, "URL");
    try {
      const fastRejected = [
        "",
        "src/app.ts",
        "./relative/file.png",
        "/abs/path/file.md",
        "file:///tmp/a.html",
        "mailto:user@example.com",
        "https://github.com/t3code/t3code/pull/123",
        "https://example.com/http://localhost:3000",
        "http://localhost.example.com/",
        "http://localhost@example.com/",
        "http://[2001:db8::1]:3000/",
        "http://::1/",
        "http://[::1",
      ];
      for (const input of fastRejected) {
        expect(loopbackUrlForDevice(input)).toBeNull();
      }
      expect(urlSpy).not.toHaveBeenCalled();
    } finally {
      urlSpy.mockRestore();
    }
  });
});

describe("localPreviewUrlForDevice", () => {
  it("loads http and https addresses and nothing else", () => {
    expect(localPreviewUrlForDevice("http://0.0.0.0:3000/")).toBe("http://localhost:3000/");
    expect(localPreviewUrlForDevice("https://example.com/docs")).toBe("https://example.com/docs");
    expect(localPreviewUrlForDevice(" JavaScript:void(0)")).toBeNull();
    expect(localPreviewUrlForDevice("file:///tmp/a.html")).toBeNull();
    expect(localPreviewUrlForDevice("data:text/html,hello")).toBeNull();
    expect(localPreviewUrlForDevice("src/index.ts")).toBeNull();
    expect(localPreviewUrlForDevice("")).toBeNull();
  });
});
