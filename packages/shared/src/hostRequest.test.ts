import { describe, expect, it } from "vite-plus/test";

import { hostKeyThumbprint, hostRequestCode, maskHostRequestAddress } from "./hostRequest.ts";

const PEM = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAGb9ECWmEzf6FQbrBZ9w7lshQhqowtrbLDFw4rXAxZuE=
-----END PUBLIC KEY-----`;

describe("hostRequest", () => {
  it("derives the same thumbprint from escaped and plain PEM", () => {
    const thumbprint = hostKeyThumbprint(PEM);
    expect(thumbprint).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    expect(hostKeyThumbprint(PEM.replace(/\n/gu, "\\n"))).toBe(thumbprint);
    expect(hostKeyThumbprint("not a key!")).toBeNull();
  });

  it("binds a stable code to both the request and the key", () => {
    const code = hostRequestCode({ requestId: "hr_aaaaaaaaaaaaaaaa", hostKeyThumbprint: "k1" });
    // Pinned: host and clients must agree across releases.
    expect(code).toBe("CYPP-M4EE");
    expect(hostRequestCode({ requestId: "hr_aaaaaaaaaaaaaaab", hostKeyThumbprint: "k1" })).not.toBe(
      code,
    );
    expect(hostRequestCode({ requestId: "hr_aaaaaaaaaaaaaaaa", hostKeyThumbprint: "k2" })).not.toBe(
      code,
    );
  });

  it("masks addresses", () => {
    expect(maskHostRequestAddress("theo@example.com")).toBe("t***@example.com");
  });
});
