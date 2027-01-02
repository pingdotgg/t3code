import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Story from "effect/ui/testing/Story";

import {
  DiagnosticsSettings,
  DiagnosticsSettingsMessage,
  FetchDiagnostics,
  FetchResourceHistory,
  FetchTimeline,
} from "./DiagnosticsSettings.ts";

const props = { serverSummary: null, projects: [], environmentId: null };

describe("DiagnosticsSettings resource history", () => {
  it.effect("keeps reading history while open, as apps/web's 5 s refetch does", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(DiagnosticsSettings, props);
      s.resolve(
        FetchDiagnostics,
        DiagnosticsSettingsMessage.FailedFetchDiagnostics({ kind: "processes", message: "x" }),
      )
        .resolve(
          FetchDiagnostics,
          DiagnosticsSettingsMessage.FailedFetchDiagnostics({ kind: "trace", message: "x" }),
        )
        .resolve(
          FetchResourceHistory,
          DiagnosticsSettingsMessage.FailedFetchResourceHistory({ message: "x" }),
        )
        .resolve(FetchTimeline, DiagnosticsSettingsMessage.FailedFetchTimeline({ message: "x" }));
      assert.include(s.subscriptions, "resource-history-poll");
      assert.isFalse(s.model.loadingHistory);

      s.send(DiagnosticsSettingsMessage.TickedHistory());
      // A background read of the same window: the chart shows no loading state meanwhile.
      assert.deepStrictEqual(s.pending[0]?.command.args, {
        windowMs: 15 * 60_000,
        bucketMs: 60_000,
      });
      assert.isFalse(s.model.loadingHistory);
      s.resolve(
        FetchResourceHistory,
        DiagnosticsSettingsMessage.FailedFetchResourceHistory({ message: "x" }),
      );
    }),
  );
});
