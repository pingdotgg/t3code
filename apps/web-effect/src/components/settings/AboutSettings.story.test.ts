import { EnvironmentId } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { Component } from "effect/ui";
import { Story } from "effect/ui/testing";

import { I18n } from "../../i18n/I18n.ts";
import { Toast } from "../../ui/index.ts";
import {
  AboutHostedRows,
  AboutHostedRowsMessage,
  SwitchHostedChannel,
  hostedChannelSelectionUrl,
} from "./AboutHostedRows.ts";
import { AboutVersionTitle, AboutVersionTitleMessage, CopyVersion } from "./AboutVersionTitle.ts";
import {
  DiagnosticsTelemetryExport,
  TelemetryExportEvents,
  TelemetryExportMessage,
} from "./DiagnosticsTelemetryExport.ts";

describe("About version", () => {
  it.effect("copies quietly, and a failed copy is apps/web's error toast", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(AboutVersionTitle, { version: "0.1.13" });
      s.shared(I18n, { locale: "en" })
        .send(AboutVersionTitleMessage.PressedCopy())
        .resolve(CopyVersion, null)
        .send(AboutVersionTitleMessage.PressedCopy())
        .resolve(CopyVersion, "unavailable")
        .sent(
          Toast.Owner,
          Toast.add({
            id: "copy-version",
            variant: "error",
            title: "Could not copy version",
            description: "Clipboard API is unavailable while copying version.",
          }),
        );
    }),
  );
});

describe("About on the hosted app", () => {
  it.effect(
    "picking the other track moves the browser to its build; the same track does nothing",
    () =>
      Effect.gen(function* () {
        const s = yield* Story.make(AboutHostedRows, { version: "0.1.13", channel: "latest" });
        s.send(AboutHostedRowsMessage.PickedChannel({ channel: "latest" })).expectNone();
        s.send(AboutHostedRowsMessage.PickedChannel({ channel: "nightly" })).expectExact(
          SwitchHostedChannel,
        );
        assert.deepStrictEqual(s.pending[0]?.command.args, {
          url: hostedChannelSelectionUrl("nightly"),
        });
        s.resolve(SwitchHostedChannel, Component.noop);
      }),
  );
});

describe("Diagnostics telemetry export scope notice", () => {
  it.effect("an environment picked in the notice scopes the page to it", () =>
    Effect.gen(function* () {
      const environmentId = EnvironmentId.make("env-2");
      const s = yield* Story.make(DiagnosticsTelemetryExport, {
        environmentId: null,
        environments: [
          { environmentId, label: "Build box", machine: "server", address: "build:3773" },
        ],
      });
      s.send(TelemetryExportMessage.PickedEnvironment({ environmentId })).emitted(
        TelemetryExportEvents.SelectedEnvironment({ environmentId }),
      );
    }),
  );
});
