import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { Story } from "effect/ui/testing";

import { loadLocale, messagesFor } from "../../i18n/messages.ts";
import { formatHistoryWindowLabel } from "./DataFormat.ts";

import {
  DiagnosticsSettings,
  DiagnosticsSettingsMessage,
  FetchDiagnostics,
  FetchResourceHistory,
  FetchTimeline,
  formatShortProcessName,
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

describe("DiagnosticsSettings process names", () => {
  it("keeps a flag whole when a long name is shortened", () => {
    const prefix = "n".repeat(37);
    assert.strictEqual(
      formatShortProcessName({ command: `/tmp/${prefix}🇨🇦-longer` }),
      `${prefix}...`,
    );
  });

  it("shows a reported name that contains spaces in full", () => {
    assert.strictEqual(
      formatShortProcessName({
        command: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --type=gpu",
        name: "Google Chrome Helper",
      }),
      "Google Chrome Helper",
    );
  });
});

describe("DiagnosticsSettings history periods", () => {
  it.effect("names each period in the interface language", () =>
    Effect.gen(function* () {
      assert.isTrue(yield* loadLocale("de"));
      const german = messagesFor("de");
      assert.strictEqual(formatHistoryWindowLabel(15 * 60_000, german), "15 Min.");
      assert.strictEqual(formatHistoryWindowLabel(60 * 60_000, german), "1 Std.");
    }).pipe(Effect.ensuring(loadLocale("en"))),
  );
});
