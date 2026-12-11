import { assert, it } from "@effect/vitest";
import type { DesktopUpdateState } from "@t3tools/contracts";

import { messagesFor } from "../../i18n/messages.ts";
import { updateCardTitle, updateTooltip } from "./updateLogic.ts";

const m = messagesFor("en");

const state: DesktopUpdateState = {
  enabled: true,
  status: "downloaded",
  channel: "nightly",
  currentVersion: "0.0.50-nightly.1",
  hostArch: "arm64",
  appArch: "arm64",
  runningUnderArm64Translation: false,
  availableVersion: "0.0.50-nightly.2",
  downloadedVersion: "0.0.50-nightly.2",
  releaseNotes: [],
  omittedReleaseCount: 0,
  downloadPercent: null,
  checkedAt: null,
  message: null,
  errorContext: null,
  canRetry: false,
};

it("names a downloaded update on the hover card, whose next line gives its version", () => {
  assert.strictEqual(updateCardTitle(state, m), "Update ready to install");
  assert.strictEqual(
    updateCardTitle({ ...state, status: "available", downloadedVersion: null }, m),
    "Update ready to download",
  );
});

it("keeps the button's own words for a failed or unapplied update", () => {
  assert.strictEqual(
    updateCardTitle({ ...state, notAppliedVersion: "0.0.50-nightly.2" }, m),
    "Update 0.0.50-nightly.2 did not apply. Click to retry.",
  );
  assert.strictEqual(
    updateCardTitle({ ...state, errorContext: "install" }, m),
    "Install failed for 0.0.50-nightly.2. Click to retry.",
  );
});

it("explains disabled updates before the track a stale build ignores, as apps/web (#52075)", () => {
  const disabled = {
    ...state,
    enabled: false,
    status: "disabled",
    channel: "nightly",
    message: "Updates are managed by your package manager.",
  } satisfies DesktopUpdateState;
  assert.strictEqual(updateTooltip(disabled, m), "Updates are managed by your package manager.");
});
