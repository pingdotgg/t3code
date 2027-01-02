import * as Base64Url from "effect/encoding/Base64Url";
import { describe, expect, it } from "vite-plus/test";

import { connectApprovalCode, connectApprovalCommitment } from "./e2eeTunnel.ts";

const nonce = (byte: number) => Base64Url.encode(new Uint8Array(32).fill(byte));

describe("connectApprovalCode", () => {
  const thumbprint = "Jx1bKq2X7Lr0f3yVt9Qw8uE5sA6dG4hZ";
  const pin = "sfI3kJ2bwgTPp6UjG-Xoi3VtefjekcQjN--ehAp8hGM";
  const deviceNonce = nonce(1);
  const hostNonce = nonce(2);

  it("differs when a relay answers with its own host key or nonce", () => {
    const real = connectApprovalCode(thumbprint, pin, deviceNonce, hostNonce);
    expect(real).toMatch(/^[2-9A-HJ-NP-Z]{3}(?:-[2-9A-HJ-NP-Z]{3}){3}$/);
    expect(connectApprovalCode(thumbprint, pin, deviceNonce, hostNonce)).toBe(real);
    expect(connectApprovalCode(thumbprint, `AAAA${pin.slice(4)}`, deviceNonce, hostNonce)).not.toBe(
      real,
    );
    expect(connectApprovalCode(thumbprint, pin, deviceNonce, nonce(3))).not.toBe(real);
  });

  it("commits only to a 32-byte nonce", () => {
    expect(connectApprovalCommitment(deviceNonce)).toMatch(/^[\w-]{43}$/);
    expect(connectApprovalCommitment("too-short")).toBeUndefined();
  });
});
