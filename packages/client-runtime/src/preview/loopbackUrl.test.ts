import { describe, expect, it } from "vite-plus/test";

import { loopbackUrlForDevice } from "./loopbackUrl.ts";

describe("loopbackUrlForDevice", () => {
  it("opens only the environment's loopback pages on this device", () => {
    expect(loopbackUrlForDevice("http://localhost:5173/app?x=1", false)).toBe(
      "http://localhost:5173/app?x=1",
    );
    expect(loopbackUrlForDevice("http://127.0.0.1:3000/", false)).toBe("http://127.0.0.1:3000/");
    expect(loopbackUrlForDevice("http://[::1]:3000/", false)).toBe("http://[::1]:3000/");
    // The unspecified address would name the phone's own interfaces.
    expect(loopbackUrlForDevice("http://0.0.0.0:3000/", false)).toBe("http://localhost:3000/");
    expect(loopbackUrlForDevice("http://[::]:3000/", false)).toBe("http://localhost:3000/");
    expect(loopbackUrlForDevice("https://example.com/", false)).toBeNull();
    expect(loopbackUrlForDevice("http://192.168.1.5:3000/", false)).toBeNull();
    expect(loopbackUrlForDevice("file:///tmp/a.html", false)).toBeNull();
    expect(loopbackUrlForDevice("", false)).toBeNull();
    expect(loopbackUrlForDevice("http://localhost:5173/", true)).toBeNull();
  });
});
