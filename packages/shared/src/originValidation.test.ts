import { describe, expect, it } from "@effect/vitest";

import { isAllowedOrigin, isSameOrigin, isSameSite } from "./originValidation.ts";

describe("originValidation", () => {
  it("validates exact tuple origins and rejects prefix spoofing and opaque null", () => {
    expect(isSameOrigin("https://app.example.com", "https://app.example.com")).toBe(true);
    expect(isSameOrigin("https://app.example.com:443/path?x=1", "https://app.example.com")).toBe(
      true,
    );
    expect(isSameOrigin("https://app.example.com.evil.test", "https://app.example.com")).toBe(
      false,
    );
    expect(isSameOrigin("http://app.example.com", "https://app.example.com")).toBe(false);
    expect(isSameOrigin("null", "https://app.example.com")).toBe(false);
    expect(isSameOrigin("data:text/html,hi", "https://app.example.com")).toBe(false);
    expect(isSameOrigin("", "https://app.example.com")).toBe(false);
  });

  it("matches allowlists and schemeful same-site subdomains", () => {
    expect(
      isAllowedOrigin("https://relay.example.com", [
        "https://app.example.com",
        "https://relay.example.com",
      ]),
    ).toBe(true);
    expect(isSameSite("https://sub.example.com", "https://app.example.com", "example.com")).toBe(
      true,
    );
    expect(isSameSite("http://sub.example.com", "https://app.example.com", "example.com")).toBe(
      false,
    );
    expect(isSameSite("https://evil-example.com", "https://app.example.com", "example.com")).toBe(
      false,
    );
  });
});
