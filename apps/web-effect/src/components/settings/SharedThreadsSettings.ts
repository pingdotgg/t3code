import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { EnvironmentId, GuestShareId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { textDirection } from "@t3tools/shared/textDirection";
import { guestLinkEnd, guestLinkStatus } from "@t3tools/client-runtime/shared-threads";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import { msg } from "gt-i18n";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { environmentRouter } from "../../queries/environment.ts";
import { GetGuestShares } from "../../queries/settings/GetGuestShares.ts";
import { GetSessionGrants, grantsScope } from "../../queries/settings/GetSessionGrants.ts";
import { AppRoute, threadRoute } from "../../routes.ts";
import { SidebarApi, sidebarErrorText } from "../../services/SidebarApi.ts";
import { Button, Settings } from "../../ui/index.ts";
import * as Toast from "../../ui/Toast.ts";

const SharedThreadsMessage = UiSchema.TaggedEnum({
  PressedStopSharing: { threadId: ThreadId, shareId: GuestShareId },
  SettledStopSharing: { threadId: ThreadId, failed: Schema.Boolean },
  Ticked: { nowMs: Schema.Number },
});

/** Ends the link the owner saw, then reads the list again. */
class StopSharing extends Command.Service<StopSharing>()("settings/StopSharing", {
  args: { environmentId: EnvironmentId, threadId: ThreadId, shareId: GuestShareId },
  success: SharedThreadsMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const route = yield* environmentRouter<SidebarApi>();
      return ({ environmentId, threadId, shareId }) =>
        route
          .effect(
            environmentId,
            Effect.flatMap(SidebarApi, (api) => api.closeGuestShare(threadId, shareId)),
          )
          .pipe(
            Effect.andThen(GetGuestShares.invalidate({ environmentId })),
            Effect.match({
              onSuccess: () => SharedThreadsMessage.SettledStopSharing({ threadId, failed: false }),
              onFailure: () => SharedThreadsMessage.SettledStopSharing({ threadId, failed: true }),
            }),
          );
    }),
  );
}

/**
 * apps/web SharedThreadsSettings: the environment's threads with a guest link that still works,
 * each with the way to end it. Shown only where the host can list them.
 */
export const SharedThreadsSettings = Html.component({
  name: "SharedThreadsSettings",
  props: Schema.Struct({ environmentId: EnvironmentId }),
  model: Schema.Struct({
    stopping: Schema.Array(ThreadId),
    /** The minute each link's end counts from, as apps/web's useNowMinute. */
    nowMs: Schema.Number,
  }),
  message: SharedThreadsMessage,
  reads: { i18n: I18n },
  queries: {
    shares: {
      query: GetGuestShares,
      args: ({ props }) => ({ environmentId: props.environmentId }),
      restore: false,
    },
    grants: {
      query: GetSessionGrants,
      args: ({ props }) => ({ environmentId: props.environmentId }),
    },
  },
  restore: () => ({ stopping: [], nowMs: 0 }),
})
  .make({
    init: () => ({ stopping: [], nowMs: 0 }),
    update: {
      Ticked: ($, { nowMs }) => $.evolve({ nowMs: nowMs - (nowMs % 60_000) }),
      PressedStopSharing: ($, { threadId, shareId }) =>
        $.model.stopping.includes(threadId)
          ? $.model
          : $.evolve({ stopping: (ids) => [...ids, threadId] }).run(
              StopSharing.make({ environmentId: $.props.environmentId, threadId, shareId }),
            ),
      SettledStopSharing: ($, { threadId, failed }) => {
        const step = $.evolve({ stopping: (ids) => ids.filter((id) => id !== threadId) });
        return failed
          ? step.send(
              Toast.Owner,
              Toast.add({
                id: `stop-sharing:${threadId}`,
                variant: "error",
                title: messagesFor($.reads.i18n.locale)(msg("Could not stop sharing")),
              }),
            )
          : step;
      },
    },
    subscriptions: () => [
      Subscription.make(
        "now-minute",
        Stream.concat(
          Stream.succeed(undefined),
          Stream.fromSchedule(Schedule.spaced("1 minute")),
        ).pipe(
          Stream.mapEffect(() => Clock.currentTimeMillis),
          Stream.map((nowMs) => SharedThreadsMessage.Ticked({ nowMs })),
        ),
      ),
    ],
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n.locale);
      const shares = h.queries.shares;
      const error = AsyncResult.isFailure(shares)
        ? Option.match(AsyncResult.error(shares), {
            onNone: () => m(msg("Could not load shared threads")),
            onSome: (cause) => m(sidebarErrorText(cause)),
          })
        : null;
      const list = Option.getOrElse(AsyncResult.value(shares), () => []);
      if (error === null && list.length === 0) return h.div.class("contents");
      const canOperate = grantsScope(
        Option.getOrNull(AsyncResult.value(h.queries.grants)),
        AuthOrchestrationOperateScope,
      );
      const environmentId = h.props.environmentId;
      return Settings.Section(h, {
        id: "shared-threads",
        title: m(msg("Shared threads")),
        hideTitle: true,
        children: [
          error === null
            ? null
            : Settings.Row(h, {
                title: h.span.class("text-destructive").children(error),
              }),
          ...(error === null ? list : []).map(
            ({ threadId, shareId, title, guestName, expiresAt }) =>
              Settings.Row(h, {
                id: `shared-thread:${threadId}`,
                title: h.a
                  .attr("href", AppRoute.print(threadRoute({ environmentId, threadId })))
                  .attr("dir", textDirection(title))
                  .class("underline-offset-2 hover:underline")
                  .children(title),
                // apps/web: who the link is with, then when it ends where the host says.
                description: [
                  guestLinkStatus(guestName, m),
                  model.nowMs === 0 ? null : guestLinkEnd(environmentId, expiresAt, model.nowMs, m),
                ]
                  .filter((part) => part !== null)
                  .join(" · "),
                control: Button(h, {
                  variant: "ghost-muted",
                  size: "xs",
                  disabled: !canOperate || model.stopping.includes(threadId),
                  onPress: SharedThreadsMessage.PressedStopSharing({ threadId, shareId }),
                }).children(m(msg("Stop sharing"))),
              }),
          ),
        ],
      });
    },
  })
  .pipe(Component.provide([GetGuestShares.layer, GetSessionGrants.layer, StopSharing.layer]));
