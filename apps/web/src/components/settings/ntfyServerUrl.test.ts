import { describe, expect, it } from "vite-plus/test";

import { isAllowedNtfyServerUrl } from "./ntfyServerUrl";

describe("isAllowedNtfyServerUrl", () => {
  it("allows https anywhere and http to loopback", () => {
    expect(isAllowedNtfyServerUrl("https://ntfy.sh")).toBe(true);
    expect(isAllowedNtfyServerUrl("http://localhost:8080")).toBe(true);
    expect(isAllowedNtfyServerUrl("http://127.0.0.1:2586")).toBe(true);
  });

  it("rejects no scheme, other schemes, plain http elsewhere and userinfo", () => {
    for (const text of [
      "ntfy.sh",
      "localhost:8080",
      "ftp://ntfy.sh",
      "http://169.254.169.254",
      "http://ntfy.example.com",
      "https://user:pass@ntfy.sh",
    ]) {
      expect(isAllowedNtfyServerUrl(text), text).toBe(false);
    }
  });
});
