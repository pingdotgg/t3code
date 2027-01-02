import { expect, it } from "vite-plus/test";

import { captainMarkSvg } from "./captainIcon.ts";

it("draws a mark from a newer client as a known one", () => {
  expect(captainMarkSvg("not-drawn-yet")).toBe(captainMarkSvg("chevrons"));
});
