import { expect, it } from "vite-plus/test";

import {
  base32Decode,
  base32Encode,
  generateBackupCodes,
  hashBackupCode,
  matchTotp,
  otpauthUri,
  totpCode,
  totpStepAt,
} from "./totp.ts";

const SECRET = base32Encode(new TextEncoder().encode("12345678901234567890"));

it("gives the codes of RFC 6238, appendix B", () => {
  expect(SECRET).toBe("GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ");
  expect(base32Decode(SECRET.toLowerCase()).toString()).toBe("12345678901234567890");
  // Its codes have eight digits; six are the last six of those.
  for (const [seconds, code] of [
    [59, "287082"],
    [1111111109, "081804"],
    [1111111111, "050471"],
    [1234567890, "005924"],
    [2000000000, "279037"],
    [20000000000, "353130"],
  ] as const) {
    expect(totpCode(SECRET, totpStepAt(seconds * 1_000))).toBe(code);
  }
});

it("takes a code one step early or late, and none that was used or is older than that", () => {
  const now = 1_111_111_111_000;
  const step = totpStepAt(now);
  const match = (at: number, lastUsedStep: number | null = null) =>
    matchTotp({ secret: SECRET, code: totpCode(SECRET, at), now, lastUsedStep });
  expect([-2, -1, 0, 1, 2].map((offset) => match(step + offset))).toEqual([
    null,
    step - 1,
    step,
    step + 1,
    null,
  ]);
  expect([match(step - 1, step), match(step, step), match(step + 1, step)]).toEqual([
    null,
    null,
    step + 1,
  ]);
  for (const code of ["", "12345", "1234567", "abcdef", "é12345"]) {
    expect(matchTotp({ secret: SECRET, code, now, lastUsedStep: null })).toBeNull();
  }
});

it("names the account for authenticator apps, and reads backup codes as people type them", () => {
  expect(otpauthUri("ada+x@example.com", SECRET)).toMatch(
    new RegExp(
      `^otpauth://totp/CabriCode:ada%2Bx%40example\\.com\\?secret=${SECRET}&issuer=CabriCode`,
    ),
  );
  const codes = generateBackupCodes();
  expect(new Set(codes).size).toBe(10);
  for (const code of codes) expect(code).toMatch(/^[0-9A-Z]{4}-[0-9A-Z]{4}$/);
  expect(hashBackupCode(codes[0]!.toLowerCase().replace("-", " "))).toBe(hashBackupCode(codes[0]!));
});
