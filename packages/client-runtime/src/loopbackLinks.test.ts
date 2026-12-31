import { describe, expect, it } from "vite-plus/test";

import { tunnelledLoopbackUrl } from "./loopbackLinks.ts";

describe("tunnelledLoopbackUrl", () => {
  it("opens only the environment's loopback pages on this device", () => {
    expect(tunnelledLoopbackUrl("http://localhost:5173/app?x=1", false)).toBe(
      "http://localhost:5173/app?x=1",
    );
    expect(tunnelledLoopbackUrl("http://127.0.0.1:3000/", false)).toBe("http://127.0.0.1:3000/");
    expect(tunnelledLoopbackUrl("http://[::1]:3000/", false)).toBe("http://[::1]:3000/");
    // The unspecified address would name the phone's own interfaces.
    expect(tunnelledLoopbackUrl("http://0.0.0.0:3000/", false)).toBe("http://localhost:3000/");
    expect(tunnelledLoopbackUrl("http://[::]:3000/", false)).toBe("http://localhost:3000/");
    expect(tunnelledLoopbackUrl("https://example.com/", false)).toBeNull();
    expect(tunnelledLoopbackUrl("http://192.168.1.5:3000/", false)).toBeNull();
    expect(tunnelledLoopbackUrl("file:///tmp/a.html", false)).toBeNull();
    expect(tunnelledLoopbackUrl("", false)).toBeNull();
    expect(tunnelledLoopbackUrl("http://localhost:5173/", true)).toBeNull();
  });
});
