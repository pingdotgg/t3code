import type { ServerLifecycleLegacyThreadMigrationPayload } from "@t3tools/contracts";
import { Component } from "effect/ui";
import { HtmlPlay, TestHtmlHost } from "effect/ui/html/testing";
import { Locator, TestHost } from "effect/ui/testing";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SubscriptionRef from "effect/SubscriptionRef";

import { underI18n } from "../../i18n/I18n.test-fixtures.ts";
import { loadLocale } from "../../i18n/messages.ts";
import { LegacyThreadMigration, LegacyThreadMigrationToast } from "./LegacyThreadMigrationToast.ts";

it.effect(
  "shows the legacy thread migration while it runs, counted in the app language, as apps/web",
  () =>
    Effect.gen(function* () {
      yield* loadLocale("de");
      const reports = yield* SubscriptionRef.make<ServerLifecycleLegacyThreadMigrationPayload>({
        status: "running",
        totalThreadCount: 1_234,
      });
      const play = yield* HtmlPlay.make(
        underI18n(LegacyThreadMigrationToast, "de").pipe(
          Component.provide(
            Layer.succeed(LegacyThreadMigration, {
              reports: SubscriptionRef.changes(reports),
            }),
          ),
        ),
        {},
      );
      yield* play
        .expect(
          Locator.text(
            "1.234 Threads werden aus der vorherigen Version migriert. Du kannst weiterarbeiten, während das läuft.",
          ),
        )
        .toExist();

      yield* SubscriptionRef.set(reports, { status: "complete" as const, totalThreadCount: 1_234 });
      // TestHost runs no transitions, so a closed toast stays in its exit.
      yield* play.expect(Locator.attr("data-ending-style", "")).toExist();
    }).pipe(Effect.provide(Layer.merge(TestHost.layer(), TestHtmlHost.layer()))),
);
