import { describe, expect, it } from "vite-plus/test";

import { normalizePublicUrl } from "./publicUrl.ts";

describe("normalizePublicUrl", () => {
  it("keeps the origin and drops trailing slashes", () => {
    expect(normalizePublicUrl(" https://Hooks.Example.com/// ")).toEqual({
      ok: true,
      url: "https://hooks.example.com",
      insecure: false,
    });
  });

  it("marks http as insecure", () => {
    expect(normalizePublicUrl("http://203.0.113.4:8080")).toEqual({
      ok: true,
      url: "http://203.0.113.4:8080",
      insecure: true,
    });
  });

  it.each([
    "",
    "hooks.example.com",
    "ftp://hooks.example.com",
    "https://hooks.example.com/t3",
    "https://hooks.example.com/?a=1",
    "https://hooks.example.com/#x",
    "https://user:pw@hooks.example.com",
  ])("rejects %j", (value) => {
    expect(normalizePublicUrl(value).ok).toBe(false);
  });
});
