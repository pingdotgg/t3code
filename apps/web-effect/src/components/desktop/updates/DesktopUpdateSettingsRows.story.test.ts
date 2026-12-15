import type { DesktopUpdateState } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { Story } from "effect/ui/testing";

import { I18n } from "../../../i18n/I18n.ts";
import {
  DesktopUpdateSettingsRows,
  DesktopUpdateSettingsRowsMessage,
} from "./DesktopUpdateSettingsRows.ts";
import { PlanTrackSwitch } from "./everythingCommands.ts";
import { InstallDesktopUpdate } from "./updateCommands.ts";

const idle: DesktopUpdateState = {
  enabled: true,
  status: "idle",
  channel: "latest",
  currentVersion: "1.0.0",
  hostArch: "arm64",
  appArch: "arm64",
  runningUnderArm64Translation: false,
  availableVersion: null,
  downloadedVersion: null,
  releaseNotes: [],
  omittedReleaseCount: 0,
  downloadPercent: null,
  checkedAt: null,
  message: null,
  errorContext: null,
  canRetry: false,
};

describe("DesktopUpdateSettingsRows track switch", () => {
  it.effect("checks releases in a dialog and says there why the check failed, as apps/web", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(DesktopUpdateSettingsRows, { fallbackVersion: null });
      s.shared(I18n, { locale: "en" })
        .send(DesktopUpdateSettingsRowsMessage.ReceivedUpdateState({ state: idle }))
        .send(DesktopUpdateSettingsRowsMessage.PickedUpdateTrack({ channel: "nightly" }));
      assert.deepStrictEqual(s.model.checkingTrack, { channel: "nightly", failure: null });

      s.resolve(PlanTrackSwitch, {
        _tag: "Failed",
        title: "Could not switch to Nightly",
        reason: "The registry is unreachable.",
      });
      assert.deepStrictEqual(s.model.checkingTrack, {
        channel: "nightly",
        failure: "The registry is unreachable.",
      });
      assert.isFalse(s.model.pending);

      s.send(DesktopUpdateSettingsRowsMessage.PressedCancelCheckTrack());
      assert.isNull(s.model.checkingTrack);
    }),
  );
});

describe("DesktopUpdateSettingsRows install", () => {
  it.effect("installs the downloaded version the question named, as apps/web (#55829)", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(DesktopUpdateSettingsRows, { fallbackVersion: null });
      s.shared(I18n, { locale: "en" })
        .send(
          DesktopUpdateSettingsRowsMessage.ReceivedUpdateState({
            state: { ...idle, status: "downloaded", downloadedVersion: "1.1.0" },
          }),
        )
        .send(DesktopUpdateSettingsRowsMessage.PressedUpdateButton())
        .send(DesktopUpdateSettingsRowsMessage.ConfirmedInstall())
        .expectExact(InstallDesktopUpdate);
      assert.deepStrictEqual(s.pending[0]?.command.args, {
        locale: "en",
        expectedVersion: "1.1.0",
      });
      s.resolve(InstallDesktopUpdate, { failure: null, downloaded: false });
    }),
  );
});
