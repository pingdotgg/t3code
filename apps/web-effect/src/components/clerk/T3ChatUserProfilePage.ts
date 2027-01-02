import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import { resolveMarkedText, MarkedText } from "@t3tools/client-runtime/errors";
import { T3CHAT_PLAN_TUNNEL_LIMITS, type RelayT3ChatLink } from "@t3tools/contracts/relay";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";
import { MessageSquare } from "lucide";

import { managedTunnelCap } from "@t3tools/client-runtime/t3-connect-state";
import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { Button, LucideIcon, Toast } from "../../ui/index.ts";
import {
  cloudAuthSubscription,
  GetRelayEnvironments,
  GetT3ChatLink,
  RefreshRelayDiscovery,
} from "../cloud/t3ConnectCommands.ts";
import { InlineLinks } from "../settings/CoreSettingsUi.ts";
import {
  CreateT3ChatLinkRequest,
  RelayWriteOutcome,
  traceToastId,
  UnlinkT3Chat,
} from "./accountCommands.ts";
import {
  ExternalLink,
  ProfilePage,
  ProfileRefreshButton,
  ProfileRow,
  T3CHAT_SUBSCRIPTION_URL,
  TunnelUsageMeter,
} from "./profilePage.ts";

// Port of apps/web/src/components/clerk/T3ChatUserProfilePage.tsx and useT3ChatLink.ts.

const T3ChatUserProfilePageMessage = UiSchema.TaggedEnum({
  ReceivedCloudAccount: { accountId: Schema.NullOr(Schema.String) },
  PressedRefresh: {},
  PressedLink: {},
  CompletedLink: {
    url: Schema.NullOr(Schema.String),
    error: Schema.NullOr(MarkedText),
    traceId: Schema.NullOr(Schema.String),
  },
  PressedUnlink: {},
  CompletedUnlink: { outcome: RelayWriteOutcome },
});
type Msg = typeof T3ChatUserProfilePageMessage.Type;
type H = Html.H<Msg>;

const T3ChatUserProfilePageModel = Schema.Struct({
  accountId: Schema.NullOr(Schema.String),
  pending: Schema.NullOr(Schema.Literals(["link", "unlink"])),
  /** Kept so a blocked popup still leaves the user a link to open. */
  linkUrl: Schema.NullOr(Schema.String),
});

function planLabel(h: H, link: RelayT3ChatLink, m: M) {
  const upgrade = ExternalLink(h, T3CHAT_SUBSCRIPTION_URL, m(msg("Upgrade on T3 Chat")));
  switch (link.plan) {
    case "premier":
      return m(msg`Premier · up to ${{ count: T3CHAT_PLAN_TUNNEL_LIMITS.premier }} tunnels`);
    case "pro":
      return InlineLinks<Msg>(
        m,
        (slot) =>
          msg`Pro · up to ${{ pro: T3CHAT_PLAN_TUNNEL_LIMITS.pro }} tunnels. ${{ upgrade: slot.upgrade }} to Premier for ${{ premier: T3CHAT_PLAN_TUNNEL_LIMITS.premier }}.`,
        { upgrade },
      );
    case "free":
      return InlineLinks<Msg>(m, (slot) => msg`${{ upgrade: slot.upgrade }} for more tunnels`, {
        upgrade,
      });
  }
}

export const T3ChatUserProfilePage = Html.component({
  name: "T3ChatUserProfilePage",
  props: Schema.Struct({}),
  model: T3ChatUserProfilePageModel,
  message: T3ChatUserProfilePageMessage,
  reads: { i18n: I18n },
  queries: {
    t3Chat: {
      query: GetT3ChatLink,
      args: ({ model }) => (model.accountId === null ? undefined : { accountId: model.accountId }),
    },
    environments: {
      query: GetRelayEnvironments,
      args: ({ model }) => (model.accountId === null ? undefined : { accountId: model.accountId }),
    },
  },
})
  .make({
    init: () => ({ accountId: null, pending: null, linkUrl: null }),
    subscriptions: () => [
      cloudAuthSubscription("t3-chat-page-account", (state) =>
        T3ChatUserProfilePageMessage.ReceivedCloudAccount({
          accountId: state.account?.accountId ?? null,
        }),
      ),
    ],
    update: {
      ReceivedCloudAccount: ($, { accountId }) =>
        accountId === $.model.accountId ? $.model : $.evolve({ accountId, linkUrl: null }),
      PressedRefresh: ($) => $.run(RefreshRelayDiscovery.make({})),
      PressedLink: ($) =>
        $.model.pending !== null || $.model.accountId === null
          ? $.model
          : $.evolve({ pending: "link" }).run(
              CreateT3ChatLinkRequest.make({}).pipe(
                Command.map((result) => T3ChatUserProfilePageMessage.CompletedLink(result)),
              ),
            ),
      CompletedLink: ($, { url, error, traceId }) => {
        if (error === null) return $.evolve({ pending: null, linkUrl: url });
        const m = messagesFor($.reads.i18n.locale);
        return $.evolve({ pending: null }).send(
          Toast.Owner,
          Toast.add({
            id: traceToastId("t3chat-link-failed", traceId),
            variant: "error",
            title: m(msg("Could not start linking")),
            description: resolveMarkedText(error, m),
          }),
        );
      },
      PressedUnlink: ($) =>
        $.model.pending !== null || $.model.accountId === null
          ? $.model
          : $.evolve({ pending: "unlink" }).run(
              UnlinkT3Chat.make({}).pipe(
                Command.map((outcome) => T3ChatUserProfilePageMessage.CompletedUnlink({ outcome })),
              ),
            ),
      CompletedUnlink: ($, { outcome }) => {
        if (outcome.error === null) return $.evolve({ pending: null, linkUrl: null });
        const m = messagesFor($.reads.i18n.locale);
        return $.evolve({ pending: null }).send(
          Toast.Owner,
          Toast.add({
            id: traceToastId("t3chat-unlink-failed", outcome.traceId),
            variant: "error",
            title: m(msg("Could not unlink T3 Chat")),
            description: resolveMarkedText(outcome.error, m),
          }),
        );
      },
    },
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n.locale);
      const result = h.queries.t3Chat;
      const failure = Option.getOrNull(AsyncResult.error(result));
      const data = AsyncResult.isSuccess(result) ? result.value : null;
      const link = data?.link ?? null;
      const environments = AsyncResult.isSuccess(h.queries.environments)
        ? h.queries.environments.value
        : null;
      const used =
        environments === null
          ? null
          : environments.filter((entry) => entry.endpoint.providerKind === "cloudflare_tunnel")
              .length;
      const cap = data === null ? null : managedTunnelCap(data);
      return ProfilePage(h, {
        title: "T3 Chat",
        description: m(
          msg`Link a paid T3 Chat account for more T3 Connect tunnels: up to ${{ pro: T3CHAT_PLAN_TUNNEL_LIMITS.pro }} with Pro, ${{ premier: T3CHAT_PLAN_TUNNEL_LIMITS.premier }} with Premier.`,
        ),
        action: ProfileRefreshButton(h, {
          pending: AsyncResult.isWaiting(result),
          disabled: model.pending !== null,
          onPress: T3ChatUserProfilePageMessage.PressedRefresh(),
          m,
        }),
        children: failure
          ? h.div
              .class("border-t py-3 text-xs")
              .attr("role", "alert")
              .children(
                h.p
                  .class("font-medium text-destructive-foreground")
                  .children(m(msg("Could not load T3 Chat link"))),
                h.p
                  .class("mt-0.5 text-muted-foreground")
                  .children(resolveMarkedText(failure.text, m)),
              )
          : data === null
            ? null
            : !data.available
              ? h.p
                  .class("border-t py-4 text-xs text-muted-foreground")
                  .children(m(msg("This T3 Connect server does not support T3 Chat linking.")))
              : h.ul.class("border-t").children(
                  ProfileRow(
                    h,
                    "t3-chat",
                    LucideIcon(h, MessageSquare, { size: 16 }),
                    h.div.class("flex items-start gap-4").children(
                      h.div
                        .class("min-w-0 flex-1")
                        .children(
                          h.h3
                            .class("truncate text-sm leading-4.5 font-medium text-foreground")
                            .children(link ? link.email : m(msg("Not linked"))),
                          h.p
                            .class("mt-1 text-xs leading-4.5 text-muted-foreground")
                            .children(
                              link
                                ? planLabel(h, link, m)
                                : model.linkUrl
                                  ? InlineLinks<Msg>(
                                      m,
                                      (slot) =>
                                        msg`Confirm on ${{ site: slot.site }}, then select Refresh.`,
                                      { site: ExternalLink(h, model.linkUrl, "t3.chat") },
                                    )
                                  : m(msg("You confirm the link on t3.chat.")),
                            ),
                        ),
                      link
                        ? Button(h, {
                            size: "sm",
                            variant: "destructive-outline",
                            disabled: model.pending !== null,
                            onPress: T3ChatUserProfilePageMessage.PressedUnlink(),
                          }).children(
                            model.pending === "unlink" ? m(msg("Unlinking…")) : m(msg("Unlink")),
                          )
                        : Button(h, {
                            size: "sm",
                            disabled: model.pending !== null,
                            onPress: T3ChatUserProfilePageMessage.PressedLink(),
                          }).children(
                            model.pending === "link" ? m(msg("Opening…")) : m(msg("Link T3 Chat")),
                          ),
                    ),
                  ),
                  used !== null && cap !== null
                    ? h.li
                        .key("usage")
                        .class("border-t py-4")
                        .children(TunnelUsageMeter(h, { used, limit: cap.limit, m }))
                    : null,
                ),
      });
    },
  })
  .pipe(
    Component.provide([
      GetT3ChatLink.layer,
      GetRelayEnvironments.layer,
      RefreshRelayDiscovery.layer,
      CreateT3ChatLinkRequest.layer,
      UnlinkT3Chat.layer,
    ]),
  );
