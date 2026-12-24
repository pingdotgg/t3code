import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Router from "effect/ui/Router";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { AppRoute } from "../../routes.ts";
import {
  LegacyPermissionEnvironment,
  PermissionNoticeChoice,
  PermissionUpdateNotices as NoticesService,
} from "../../services/PermissionUpdateNotices.ts";
import { Toast } from "../../ui/index.ts";

// apps/web's PermissionUpdateNotice: once per environment, until dismissed, a toast asks to pair
// again a connection whose session predates scoped permissions. Every way of closing it
// (Dismiss, Open Sharing & access, the close button) records the dismissal; removing the
// environment withdraws it without one. App draws the toast's buttons from its id.

const TOAST_PREFIX = "permission-update:";

export const permissionNoticeToastId = (environmentId: EnvironmentId) =>
  `${TOAST_PREFIX}${environmentId}`;

/** The environment a permission notice's toast is for, or null for another toast. */
export const parsePermissionNoticeToastId = (id: string): EnvironmentId | null =>
  id.startsWith(TOAST_PREFIX) ? EnvironmentId.make(id.slice(TOAST_PREFIX.length)) : null;

/** The toast's buttons for App: Dismiss, then the primary Open Sharing & access. */
export const permissionNoticeActions = <Msg>(
  m: M,
  choose: (choice: PermissionNoticeChoice) => Msg,
): ReadonlyArray<Toast.ToastAction<Msg>> => [
  { label: m(msg("Dismiss")), onPress: choose("dismiss"), variant: "ghost" },
  { label: m(msg("Open Sharing & access")), onPress: choose("open") },
];

export const PermissionUpdateNoticesMessage = UiSchema.TaggedEnum({
  ReceivedEnvironments: {
    present: Schema.Array(EnvironmentId),
    legacy: Schema.Array(LegacyPermissionEnvironment),
  },
  ChoseAction: { environmentId: EnvironmentId, choice: PermissionNoticeChoice },
});
const Msg = PermissionUpdateNoticesMessage;

export class DismissPermissionNotice extends Command.Service<DismissPermissionNotice>()(
  "t3/PermissionUpdateNotices/Dismiss",
  { args: { environmentId: EnvironmentId }, success: Component.Noop },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      Effect.service(NoticesService),
      (service) =>
        ({ environmentId }) =>
          Effect.as(service.dismiss(environmentId), Component.noop),
    ),
  );
}

/** App's toast buttons post here; the notices hear them through the service. */
export class ChoosePermissionNoticeAction extends Command.Service<ChoosePermissionNoticeAction>()(
  "t3/PermissionUpdateNotices/Choose",
  {
    args: { environmentId: EnvironmentId, choice: PermissionNoticeChoice },
    success: Component.Noop,
  },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      Effect.service(NoticesService),
      (service) =>
        ({ environmentId, choice }) =>
          Effect.as(service.choose(environmentId, choice), Component.noop),
    ),
  );
}

export const PermissionUpdateNotices = Html.component({
  name: "PermissionUpdateNotices",
  model: Schema.Struct({
    /** Environments whose notice this session showed: none shows twice. */
    shown: Schema.Array(EnvironmentId),
  }),
  message: PermissionUpdateNoticesMessage,
  reads: { i18n: I18n },
  restore: false,
})
  .make({
    init: () => ({ shown: [] }),
    update: {
      ReceivedEnvironments: ($, { present, legacy }) => {
        const m = messagesFor($.reads.i18n.locale);
        // A removed environment's notice goes without a dismissal; added again, it can show.
        const withdrawn = $.model.shown.filter((id) => !present.includes(id));
        const kept = $.model.shown.filter((id) => present.includes(id));
        const added = legacy.filter((environment) => !kept.includes(environment.environmentId));
        if (withdrawn.length === 0 && added.length === 0) return $;
        const [head, ...rest] = [
          ...withdrawn.map((id) => Toast.close(permissionNoticeToastId(id))),
          ...added.map(({ environmentId, label }) =>
            Toast.add({
              id: permissionNoticeToastId(environmentId),
              title: m(msg`Permissions have changed for ${{ label }}`),
              description: m(
                msg(
                  "This connection still uses the old permissions, so some actions may no longer be available. Pair again using a new link with the permissions you need.",
                ),
              ),
              timeout: 0,
            }),
          ),
        ];
        const shown = [...kept, ...added.map((environment) => environment.environmentId)];
        if (head === undefined) return $.evolve({ shown });
        let step = $.evolve({ shown }).send(Toast.Owner, head);
        for (const request of rest) step = step.send(Toast.Owner, request);
        return step;
      },
      ChoseAction: ($, { environmentId, choice }) => {
        if (!$.model.shown.includes(environmentId)) return $;
        const closed = $.send(Toast.Owner, Toast.close(permissionNoticeToastId(environmentId))).run(
          DismissPermissionNotice.make({ environmentId }),
        );
        return choice === "open"
          ? closed.run(
              Router.push(
                AppRoute,
                AppRoute.SettingsSection({ params: { section: "access" } }),
              ).pipe(Command.asNoop),
            )
          : closed;
      },
    },
    subscriptions: () => [
      Subscription.make(
        "permission-update:environments",
        Stream.unwrap(
          Effect.map(Effect.service(NoticesService), (service) =>
            service.environments.pipe(
              Stream.map(({ present, legacy }) => Msg.ReceivedEnvironments({ present, legacy })),
            ),
          ),
        ),
      ),
      Subscription.make(
        "permission-update:choices",
        Stream.unwrap(
          Effect.map(Effect.service(NoticesService), (service) =>
            service.choices.pipe(
              Stream.map(({ environmentId, choice }) => Msg.ChoseAction({ environmentId, choice })),
            ),
          ),
        ),
      ),
    ],
    view: (h) => h.span.class("hidden"),
  })
  .pipe(Component.provide(DismissPermissionNotice.layer));
