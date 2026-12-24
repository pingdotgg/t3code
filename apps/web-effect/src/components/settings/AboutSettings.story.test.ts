import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Component from "effect/ui/Component";
import * as Story from "effect/ui/testing/Story";

import {
  AboutHostedRows,
  AboutHostedRowsMessage,
  SwitchHostedChannel,
  hostedChannelSelectionUrl,
} from "./AboutHostedRows.ts";
import {
  DiagnosticsTelemetryExport,
  TelemetryExportEvents,
  TelemetryExportMessage,
} from "./DiagnosticsTelemetryExport.ts";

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
