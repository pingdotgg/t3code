import { describe, expect, it } from "vite-plus/test";

import { iosUses24HourClock } from "./iosClockDefaults";

describe("iosUses24HourClock", () => {
  it.each([
    [{ AppleLocale: "en_US" }, false],
    [{ AppleLocale: "en_US@rg=czzzzz" }, true],
    [{ AppleLocale: "en_FI" }, true],
    [{ AppleLocale: "en_GB@calendar=gregorian;rg=uszzzz" }, false],
    [{ AppleLocale: "en_US", AppleICUForce24HourTime: true }, true],
    [{ AppleLocale: "en_US@rg=czzzzz", AppleICUForce12HourTime: true }, false],
    [{}, undefined],
  ])("%j", (defaults, expected) => {
    expect(iosUses24HourClock(defaults)).toBe(expected);
  });
});
