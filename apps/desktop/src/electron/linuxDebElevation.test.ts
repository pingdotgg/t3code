import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import {
  hasGraphicalSession,
  isGraphicalElevationHelper,
  isMissingElevationAgentFailure,
  NON_INTERACTIVE_SUDO,
} from "./linuxDebElevation.ts";

describe("linuxDebElevation", () => {
  it.effect("treats DISPLAY or WAYLAND_DISPLAY as a graphical session", () =>
    Effect.sync(() => {
      assert.isTrue(hasGraphicalSession({ DISPLAY: ":0" }));
      assert.isTrue(hasGraphicalSession({ WAYLAND_DISPLAY: "wayland-0" }));
      assert.isFalse(hasGraphicalSession({}));
      assert.isFalse(hasGraphicalSession({ DISPLAY: "", WAYLAND_DISPLAY: "   " }));
    }),
  );

  it.effect("selects non-interactive sudo for hosts without a display", () =>
    Effect.sync(() => {
      assert.deepStrictEqual([...NON_INTERACTIVE_SUDO], ["sudo", "-n"]);
    }),
  );

  it.effect("knows which elevation helpers need a graphical session", () =>
    Effect.sync(() => {
      for (const helper of ["gksudo", "kdesudo", "pkexec", "beesu"]) {
        assert.isTrue(isGraphicalElevationHelper(helper), helper);
      }
      assert.isFalse(isGraphicalElevationHelper("sudo"));
      assert.isFalse(isGraphicalElevationHelper("dpkg"));
    }),
  );

  it.effect("only falls back to sudo when a graphical helper exits 127", () =>
    Effect.sync(() => {
      assert.isTrue(isMissingElevationAgentFailure("pkexec", 127));
      assert.isTrue(isMissingElevationAgentFailure("gksudo", 127));
      // 126 means the user dismissed the dialog; 1 or 100 is the package manager failing.
      assert.isFalse(isMissingElevationAgentFailure("pkexec", 126));
      assert.isFalse(isMissingElevationAgentFailure("pkexec", 100));
      assert.isFalse(isMissingElevationAgentFailure("pkexec", null));
      // sudo and dpkg never get the graphical-helper fallback.
      assert.isFalse(isMissingElevationAgentFailure("sudo", 127));
      assert.isFalse(isMissingElevationAgentFailure("dpkg", 127));
    }),
  );
});
