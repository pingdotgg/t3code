import { ServerLifecycleLegacyThreadMigrationPayload } from "@t3tools/contracts/server";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { msg, part, plural } from "gt-i18n";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import * as T3Rpc from "../../services/T3Rpc.ts";
import { Toast } from "../../ui/index.ts";

// apps/web's LegacyThreadMigrationToast: a loading toast for as long as the primary server
// reports a legacy thread migration running.

const TOAST_ID = "legacy-thread-migration";

/** The primary server's legacy thread migration reports, as its lifecycle stream sends them. */
export class LegacyThreadMigration extends Context.Service<
  LegacyThreadMigration,
  { readonly reports: Stream.Stream<ServerLifecycleLegacyThreadMigrationPayload> }
>()("@t3tools/web-effect/components/app/LegacyThreadMigrationToast/LegacyThreadMigration") {
  static readonly layer = Layer.effect(
    LegacyThreadMigration,
    Effect.map(T3Rpc.T3Rpc, (rpc) => ({
      reports: rpc
        .follow((client) => client[WS_METHODS.subscribeServerLifecycle]({}))
        .pipe(
          Stream.filterMap((event) =>
            event.type === "legacyThreadMigration"
              ? Result.succeed(event.payload)
              : Result.failVoid,
          ),
          Stream.catchCause(() => Stream.empty),
        ),
    })),
  );
}

const Msg = UiSchema.TaggedEnum({
  ReceivedReport: { report: ServerLifecycleLegacyThreadMigrationPayload },
});

export const LegacyThreadMigrationToast = Html.component({
  name: "LegacyThreadMigrationToast",
  model: Schema.Struct({ shown: Schema.Boolean }),
  message: Msg,
  reads: { i18n: I18n },
  restore: false,
}).make({
  init: () => ({ shown: false }),
  update: {
    ReceivedReport: ($, { report }) => {
      if (report.status !== "running") {
        return $.model.shown
          ? $.evolve({ shown: false }).send(Toast.Owner, Toast.close(TOAST_ID))
          : $;
      }
      if ($.model.shown) return $;
      const locale = $.reads.i18n.locale;
      const m = messagesFor(locale);
      const count = report.totalThreadCount;
      const total = count.toLocaleString(locale || undefined);
      return $.evolve({ shown: true }).send(
        Toast.Owner,
        Toast.add({
          id: TOAST_ID,
          variant: "loading",
          title: m(msg("Restoring your threads…")),
          description: m(
            msg`${plural(
              { count },
              {
                one: part`Migrating ${{ total }} thread from the previous version. You can keep working while this finishes.`,
                other: part`Migrating ${{ total }} threads from the previous version. You can keep working while this finishes.`,
              },
            )}`,
          ),
          timeout: 0,
        }),
      );
    },
  },
  subscriptions: () => [
    Subscription.make(
      "legacy-thread-migration",
      Stream.unwrap(
        Effect.map(Effect.service(LegacyThreadMigration), (service) =>
          service.reports.pipe(Stream.map((report) => Msg.ReceivedReport({ report }))),
        ),
      ),
    ),
  ],
  view: (h) => h.span.class("hidden"),
});
