import { assert, it } from "@effect/vitest";
import type { DesktopUpdateState } from "@t3tools/contracts/ipc";

import { messagesFor } from "../../i18n/messages.ts";
import { updateTooltip } from "./updateLogic.ts";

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
