import type { ServerUpdateStatus } from "@l3tools/contracts";
import { resolveServerUpdateOffer } from "@l3tools/client-runtime/state/server";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";
import { mobileServerUpdateActions } from "./serverUpdate.logic";

const RELEASE: ServerUpdateStatus = {
  currentVersion: "0.0.30",
  latestVersion: "0.0.31",
  updateAvailable: true,
  updater: "boot-service",
};

describe("mobile server update actions", () => {
  it.each([
    ["available", {}, true, { version: "0.0.31", disabled: false }],
    ["up to date", { updateAvailable: false }, true, null],
    [
      "unsupported",
      { updater: "unsupported", updaterReason: "Use the package installer." },
      true,
      null,
    ],
    [
      "desktop-managed",
      { updater: "desktop-managed", updaterReason: "Update the desktop app." },
      true,
      null,
    ],
    ["check failed", { checkError: "GitHub unavailable" }, true, null],
    ["no permission", {}, false, { version: "0.0.31", disabled: true }],
  ] satisfies ReadonlyArray<
    readonly [string, Partial<ServerUpdateStatus>, boolean, object | null]
  >)("keeps the release check available when the host is %s", (_name, status, allowed, install) => {
    const release: ServerUpdateStatus = { ...RELEASE, ...status };
    const offer = resolveServerUpdateOffer(
      AsyncResult.success(release),
      RELEASE.currentVersion,
      allowed,
    );
    expect(mobileServerUpdateActions(offer, { status: "idle" }, true, false)).toEqual({
      check: true,
      install,
    });
    if (offer.kind === "manual") expect(offer.reason).toBe(release.updaterReason);
    if (offer.kind === "check-error") expect(offer.reason).toBe(release.checkError);
  });

  it("keeps install disabled while another maintenance operation is running", () => {
    expect(
      mobileServerUpdateActions(
        { kind: "available", version: "0.0.31" },
        { status: "idle" },
        true,
        true,
      ),
    ).toEqual({
      check: true,
      install: { version: "0.0.31", disabled: true },
    });
  });
});
