import { describe, expect, it } from "vite-plus/test";

import { formatLanGroupInviteUrl, parseLanGroupInviteUrl } from "./lanGroup.ts";

const fingerprint = "ab".repeat(32);

describe("LAN group invite links", () => {
  it("round-trips the host, code and certificate fingerprint", () => {
    const url = formatLanGroupInviteUrl({
      hostUrl: "https://192.168.1.24:3774/",
      code: "c0de",
      certFingerprint: fingerprint,
    });
    expect(url).toBe(`https://192.168.1.24:3774/lan-group/join#code=c0de&fp=${fingerprint}`);
    expect(parseLanGroupInviteUrl(url)).toEqual({
      hostUrl: "https://192.168.1.24:3774",
      code: "c0de",
      certFingerprint: fingerprint,
    });
  });

  it("rejects plain http, other paths and a malformed fingerprint", () => {
    expect(parseLanGroupInviteUrl(`http://h:1/lan-group/join#code=c&fp=${fingerprint}`)).toBeNull();
    expect(parseLanGroupInviteUrl(`https://h:1/other#code=c&fp=${fingerprint}`)).toBeNull();
    expect(parseLanGroupInviteUrl("https://h:1/lan-group/join#code=c&fp=abc")).toBeNull();
    expect(parseLanGroupInviteUrl("not a url")).toBeNull();
  });
});
