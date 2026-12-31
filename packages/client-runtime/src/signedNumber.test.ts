import { expect, it } from "vite-plus/test";

import { isSignedNumberDisplay, isSignedNumberText } from "./signedNumber.ts";

it("copies signed numbers as numbers unless their text could run as a formula", () => {
  const numbers = [
    "-12.50",
    "-€.50",
    "-1 234,50 €",
    "-50 %",
    "-1.2E5",
    "+1.5e+3",
    "-1.E5",
    "-5 kg",
    "-1'234.50",
    "-1٬234٫50",
  ];
  const formulas = [
    "=1+1",
    "+1+1",
    "-A1",
    "-$E1",
    "+Budget",
    "- Budget",
    "-1-SUM(1)",
    "-1!A1",
    "-1'2'!A1",
    "-1'A",
  ];
  expect([...numbers, ...formulas].filter(isSignedNumberDisplay)).toEqual(numbers);
  // Text of unknown type may not carry a unit, but may be a time.
  expect(["-1:30", "-1 item", ...numbers, ...formulas].filter(isSignedNumberText)).toEqual([
    "-1:30",
    ...numbers.filter((text) => text !== "-5 kg"),
  ]);
});
