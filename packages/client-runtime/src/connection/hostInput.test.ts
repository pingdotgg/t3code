import { expect, it } from "@effect/vitest";
import { abbreviatedIpv4, pairingHostForDisplay } from "./hostInput.ts";

it.each([
  ["ssh://u@1.2.3/", "1.2.0.3"],
  ["[1.2.3]:22", "1.2.0.3"],
  ["192.168.1\\x:3773", "192.168.0.1"],
  ["127.1.", "127.0.0.1"],
  ["1.2.3:", "1.2.0.3"],
  ["3232235777", "192.168.1.1"],
  ["0177.0.0.1", "127.0.0.1"],
  ["0x7f.1", "127.0.0.1"],
  ["999.1", null],
  ["https://192.168.0.1:3773", null],
  ["[::1]:22", null],
  ["devbox", null],
] as const)("checks IPv4 expansion for %s", (input, expected) => {
  expect(abbreviatedIpv4(input)?.address ?? null).toBe(expected);
});

it("retains the shorthand and port without exposing credentials or the token", () => {
  const input = "http://user:password@192.168.1:3773/#token=example";
  expect(pairingHostForDisplay(input, new URL(input))).toBe("http://192.168.1:3773");
});
