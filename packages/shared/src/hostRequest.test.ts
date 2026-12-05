import { describe, expect, it } from "vite-plus/test";

import {
  HOST_REQUEST_WORDS,
  hostInviteDigest,
  hostKeyThumbprint,
  hostRequestWords,
  maskHostRequestAddress,
} from "./hostRequest.ts";

const PEM = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAGb9ECWmEzf6FQbrBZ9w7lshQhqowtrbLDFw4rXAxZuE=
-----END PUBLIC KEY-----`;

describe("hostRequest", () => {
  it("has 256 distinct words", () => {
    expect(new Set(HOST_REQUEST_WORDS).size).toBe(256);
  });

  it("derives the same thumbprint from escaped and plain PEM", () => {
    const thumbprint = hostKeyThumbprint(PEM);
    expect(thumbprint).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    expect(hostKeyThumbprint(PEM.replace(/\n/gu, "\\n"))).toBe(thumbprint);
    expect(hostKeyThumbprint("not a key!")).toBeNull();
  });

  it("binds words to both the request and the key", () => {
    const words = hostRequestWords({ requestId: "hr_aaaaaaaaaaaaaaaa", hostKeyThumbprint: "k1" });
    expect(words).toHaveLength(4);
    expect(hostRequestWords({ requestId: "hr_aaaaaaaaaaaaaaaa", hostKeyThumbprint: "k1" })).toEqual(
      words,
    );
    expect(
      hostRequestWords({ requestId: "hr_aaaaaaaaaaaaaaab", hostKeyThumbprint: "k1" }),
    ).not.toEqual(words);
    expect(
      hostRequestWords({ requestId: "hr_aaaaaaaaaaaaaaaa", hostKeyThumbprint: "k2" }),
    ).not.toEqual(words);
  });

  it("hashes invites and masks addresses", () => {
    expect(hostInviteDigest("t3inv_x")).not.toContain("t3inv_x");
    expect(maskHostRequestAddress("theo@example.com")).toBe("t***@example.com");
  });
});
