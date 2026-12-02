import { assert, describe, it } from "@effect/vitest";

import {
  ACCESSIBILITY_LAUNCH_FLAGS,
  enableRendererAccessibility,
  requestsRendererAccessibility,
} from "./DesktopAccessibility.ts";

describe("DesktopAccessibility", () => {
  it.each(ACCESSIBILITY_LAUNCH_FLAGS)("turns on renderer accessibility for %s", (flag) => {
    const environment: NodeJS.ProcessEnv = {};
    const switches: string[] = [];

    const enabled = enableRendererAccessibility({
      argv: ["electron", "dist-electron/main.cjs", flag],
      environment,
      appendSwitch: (switchName) => switches.push(switchName),
    });

    assert.isTrue(enabled);
    assert.equal(environment.ACCESSIBILITY_ENABLED, "1");
    assert.deepEqual(switches, ["force-renderer-accessibility"]);
  });

  it("leaves a launch without an accessibility flag alone", () => {
    const environment: NodeJS.ProcessEnv = { ACCESSIBILITY_ENABLED: "0" };
    const switches: string[] = [];

    const enabled = enableRendererAccessibility({
      argv: ["electron", "dist-electron/main.cjs", "--remote-debugging-port=9222"],
      environment,
      appendSwitch: (switchName) => switches.push(switchName),
    });

    assert.isFalse(enabled);
    assert.equal(environment.ACCESSIBILITY_ENABLED, "0");
    assert.deepEqual(switches, []);
    assert.isFalse(requestsRendererAccessibility(["--accessibility=false"]));
  });
});
