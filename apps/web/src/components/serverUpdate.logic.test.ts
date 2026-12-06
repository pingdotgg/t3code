import type { ServerUpdateStatus } from "@l3tools/contracts";
import { resolveServerUpdateOffer } from "@l3tools/client-runtime/state/server";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";
import { serverUpdateButtonState } from "./serverUpdate.logic";

const RELEASE: ServerUpdateStatus = {
  currentVersion: "0.0.30",
  latestVersion: "0.0.31",
  updateAvailable: true,
  updater: "boot-service",
};

describe("server update action", () => {
  it.each([
    ["available", {}, true, { kind: "button", version: "0.0.31", disabled: false }],
    ["up to date", { updateAvailable: false }, true, { kind: "hidden" }],
    [
      "unsupported",
      { updater: "unsupported", updaterReason: "Use the package installer." },
      true,
      { kind: "manual", version: "0.0.31", reason: "Use the package installer." },
    ],
    [
      "desktop-managed",
      { updater: "desktop-managed", updaterReason: "Update the desktop app." },
      true,
      { kind: "manual", version: "0.0.31", reason: "Update the desktop app." },
    ],
    [
      "updated by its desktop app",
      { updater: "desktop-managed" },
      true,
      { kind: "button", version: "0.0.31", disabled: false },
    ],
    ["check failed", { checkError: "GitHub unavailable" }, true, { kind: "hidden" }],
    ["no permission", {}, false, { kind: "button", version: "0.0.31", disabled: true }],
  ] satisfies ReadonlyArray<readonly [string, Partial<ServerUpdateStatus>, boolean, object]>)(
    "presents a host that is %s",
    (_name, status, allowed, expected) => {
      const offer = resolveServerUpdateOffer(
        AsyncResult.success({ ...RELEASE, ...status }),
        RELEASE.currentVersion,
        allowed,
      );
      expect(serverUpdateButtonState(offer, { status: "idle" }, true, false)).toEqual(expected);
    },
  );

  it("keeps restart progress visible while the environment disconnects", () => {
    const state = {
      status: "running",
      stage: "resuming",
      fromVersion: "0.0.30",
      targetVersion: "0.0.31",
    } as const;
    expect(serverUpdateButtonState({ kind: "checking" }, state, false, false)).toEqual({
      kind: "progress",
      state,
    });
  });
});
