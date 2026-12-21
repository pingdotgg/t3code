import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { mSource } from "gt-i18n";

import { loadLocale } from "../../i18n/messages.ts";
import {
  formatBytes,
  formatCount,
  formatCpuPercent,
  formatCpuTime,
  formatDiagnosticsDuration,
  formatDurationMicros,
  formatDurationSeconds,
  formatGiB,
  formatSamplingStatus,
} from "./DataFormat.ts";

it.effect("byte sizes use the app language's decimal separator", () =>
  Effect.gen(function* () {
    assert.strictEqual(formatBytes(1_536), "1.50 KB");
    assert.isTrue(yield* loadLocale("de"));
    assert.strictEqual(formatBytes(1_536), "1,50 KB");
    assert.strictEqual(formatBytes(1_572_864), "1,50 MB");
    assert.isTrue(yield* loadLocale("en"));
  }),
);

it.effect(
  "Diagnostics and database sizes use the app language's separators (#51516, #52032, #52033, #52066, #52115, #52251)",
  () =>
    Effect.gen(function* () {
      assert.strictEqual(formatCpuPercent(0.15), (0.15).toFixed(1));
      assert.strictEqual(formatCpuPercent(1234.56), "1234.6");
      assert.strictEqual(formatCpuTime(12, mSource), "12s");
      assert.strictEqual(formatCpuTime(59.97, mSource), "1m");
      assert.strictEqual(formatCpuTime(5_400, mSource), "1.50h");
      assert.strictEqual(formatDiagnosticsDuration(1_999.6), "2 s");
      assert.strictEqual(formatDurationMicros(1_999_999), "2 s");
      // A unit is picked after rounding, so a collection near one second reads 1 s.
      assert.strictEqual(formatDurationMicros(999_995), "1 s");
      assert.strictEqual(formatDurationMicros(999.6), "1 ms");
      assert.isTrue(yield* loadLocale("de"));
      assert.strictEqual(formatCpuPercent(12.34), "12,3");
      assert.strictEqual(formatCount(12_345), "12.345");
      assert.strictEqual(formatCpuTime(1.5, mSource), "1,50s");
      assert.strictEqual(formatCpuTime(150, mSource), "2,50m");
      assert.strictEqual(formatDiagnosticsDuration(1_500), "1,50 s");
      assert.strictEqual(formatDiagnosticsDuration(12_340), "12,3 s");
      assert.strictEqual(formatDurationMicros(1_500), "1,50 ms");
      assert.strictEqual(formatDurationSeconds(2.25), "2,25");
      assert.strictEqual(formatGiB(1.5 * 1024 ** 3), "1,5 GiB");
      assert.isTrue(yield* loadLocale("en"));
    }),
);

it.effect("the diagnostics sampling interval uses the app language, as apps/web (#60925)", () =>
  Effect.gen(function* () {
    assert.isTrue(yield* loadLocale("de"));
    assert.strictEqual(formatSamplingStatus(1_500, mSource), "Sampling every 1,5 seconds");
    assert.isTrue(yield* loadLocale("en"));
  }),
);
