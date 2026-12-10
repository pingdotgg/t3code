import { expect, it } from "@effect/vitest";

import { isGloballyRoutable } from "./publicAddress.ts";

it.each([
  ["127.0.0.1", false],
  ["192.168.1.1", false],
  ["169.254.169.254", false],
  ["100.64.0.1", false],
  ["::1", false],
  ["fd00::1", false],
  ["::ffff:127.0.0.1", false],
  ["8.8.8.8", true],
  ["2606:4700:4700::1111", true],
])("treats %s as globally routable: %s", (address, routable) => {
  expect(isGloballyRoutable(address)).toBe(routable);
});
