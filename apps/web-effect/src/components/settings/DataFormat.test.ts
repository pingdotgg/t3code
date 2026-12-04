import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { loadLocale } from "../../i18n/messages.ts";
import { formatBytes } from "./DataFormat.ts";

it.effect("byte sizes use the app language's decimal separator", () =>
  Effect.gen(function* () {
    assert.strictEqual(formatBytes(1_536), "1.50 KB");
    assert.isTrue(yield* loadLocale("de"));
    assert.strictEqual(formatBytes(1_536), "1,50 KB");
    assert.strictEqual(formatBytes(1_572_864), "1,50 MB");
    assert.isTrue(yield* loadLocale("en"));
  }),
);
