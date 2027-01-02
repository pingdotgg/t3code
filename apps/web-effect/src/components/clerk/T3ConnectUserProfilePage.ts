import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import { resolveMarkedText, MarkedText } from "@t3tools/client-runtime/errors";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { RelayClientEnvironmentRecord } from "@t3tools/contracts/relay";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";
import { Server } from "lucide";

import { managedTunnelCap } from "@t3tools/client-runtime/t3-connect-state";
import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { Button, Empty, InlineButton, LucideIcon, Toast } from "../../ui/index.ts";
import {
  cloudAuthSubscription,
  GetRelayEnvironments,
  GetT3ChatLink,
  RefreshRelayDiscovery,
} from "../cloud/t3ConnectCommands.ts";
import { HostRequests } from "../cloud/HostRequests.ts";
import { InlineLinks } from "../settings/CoreSettingsUi.ts";
import {
  CreateT3ChatLinkRequest,
  DeregisterRelayEnvironment,
  RelayWriteOutcome,
  traceToastId,
} from "./accountCommands.ts";
import {
  ExternalLink,
  ProfilePage,
  ProfileRefreshButton,
  ProfileRow,
  T3CHAT_SUBSCRIPTION_URL,
  TunnelUsageMeter,
  tunnelUpgradeCopy,
} from "./profilePage.ts";

// Port of apps/web/src/components/clerk/T3ConnectUserProfilePage.tsx.

const linkedAtFormatter = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });

function linkedAtLabel(value: string, m: M): string {
  const linkedAt = new Date(value);
  return Number.isNaN(linkedAt.getTime())
    ? m(msg("Link date unavailable"))
    : m(msg`Linked ${{ date: linkedAtFormatter.format(linkedAt) }}`);
}

const endpointLabel = (environment: RelayClientEnvironmentRecord, m: M) =>
  environment.endpoint.providerKind === "cloudflare_tunnel"
    ? m(msg("Managed tunnel"))
    : m(msg("Activity publishing only"));

const T3ConnectUserProfilePageMessage = UiSchema.TaggedEnum({
  ReceivedCloudAccount: { accountId: Schema.NullOr(Schema.String) },
  PressedRefresh: {},
  PressedOpenDeregister: { environmentId: EnvironmentId, linkedAt: Schema.String },
  PressedCancelDeregister: {},
  PressedDeregister: { environmentId: EnvironmentId, linkedAt: Schema.String },
  CompletedDeregister: {
    environmentId: EnvironmentId,
    linkedAt: Schema.String,
    outcome: RelayWriteOutcome,
  },
  PressedLinkT3Chat: {},
  CompletedLinkT3Chat: {
    url: Schema.NullOr(Schema.String),
    error: Schema.NullOr(MarkedText),
    traceId: Schema.NullOr(Schema.String),
  },
});
type Msg = typeof T3ConnectUserProfilePageMessage.Type;
type H = Html.H<Msg>;

const T3ConnectUserProfilePageModel = Schema.Struct({
  accountId: Schema.NullOr(Schema.String),
  /** The link the user saw. A machine linked again meanwhile closes its confirmation. */
  confirming: Schema.NullOr(
    Schema.Struct({ environmentId: EnvironmentId, linkedAt: Schema.String }),
  ),
  deregistering: Schema.NullOr(EnvironmentId),
  /** Deregistered here, by id, with the link they had, until the relay stops listing them. */
  removed: Schema.Record(Schema.String, Schema.String),
  linkPending: Schema.Boolean,
  /** Kept so a blocked popup still leaves the user a link to open. */
  linkUrl: Schema.NullOr(Schema.String),
});
type Model = typeof T3ConnectUserProfilePageModel.Type;

const EnvironmentRow = (h: H, environment: RelayClientEnvironmentRecord, model: Model, m: M) => {
  const busy = model.deregistering !== null;
  const confirming =
    model.confirming?.environmentId === environment.environmentId &&
    model.confirming.linkedAt === environment.linkedAt;
  return ProfileRow(
    h,
    environment.environmentId,
    LucideIcon(h, Server, { size: 16 }),
    h.div.children(
      h.div.class("flex items-start gap-4").children(
        h.div
          .class("min-w-0 flex-1")
          .children(
            h.h3
              .attr("dir", "auto")
              .class("truncate text-sm leading-4.5 font-medium text-foreground")
              .children(environment.label),
            h.p
              .class("mt-1 text-xs leading-4.5 text-muted-foreground")
              .children(
                `${linkedAtLabel(environment.linkedAt, m)} · ${endpointLabel(environment, m)}`,
              ),
          ),
        Button(h, {
          size: "sm",
          variant: "destructive-outline",
          disabled: busy,
          onPress: confirming
            ? T3ConnectUserProfilePageMessage.PressedCancelDeregister()
            : T3ConnectUserProfilePageMessage.PressedOpenDeregister({
                environmentId: environment.environmentId,
                linkedAt: environment.linkedAt,
              }),
        })
          .attr("aria-expanded", confirming ? "true" : "false")
          .children(m(msg("Deregister"))),
      ),
      confirming
        ? h.div.class("pt-3").children(
            h.div
              .class("rounded-lg border border-input bg-muted/32 px-5 py-4 shadow-xs/5")
              .attr("role", "group")
              .attr(
                "aria-label",
                m(msg`Confirm deregistration of ${{ environment: environment.label }}`),
              )
              .children(
                h.h4
                  .class("text-sm leading-4.5 font-semibold text-foreground")
                  .children(m(msg("Deregister server"))),
                h.p
                  .class("mt-1 text-xs leading-4.5 text-muted-foreground")
                  .children(
                    m(
                      msg`“${{ environment: environment.label }}” will be removed from this account.`,
                    ),
                  ),
                h.p
                  .class("mt-4 max-w-xl text-xs leading-4.5 text-muted-foreground")
                  .children(
                    m(
                      msg(
                        "T3 Connect access will be revoked, any managed tunnel will be removed, and a host space will become available. Local connections on your devices are not changed.",
                      ),
                    ),
                  ),
                h.div.class("mt-4 flex justify-end gap-2").children(
                  Button(h, {
                    size: "sm",
                    variant: "ghost",
                    disabled: busy,
                    onPress: T3ConnectUserProfilePageMessage.PressedCancelDeregister(),
                  }).children(m(msg("Cancel"))),
                  Button(h, {
                    size: "sm",
                    variant: "destructive",
                    disabled: busy,
                    onPress: T3ConnectUserProfilePageMessage.PressedDeregister({
                      environmentId: environment.environmentId,
                      linkedAt: environment.linkedAt,
                    }),
                  }).children(busy ? m(msg("Deregistering…")) : m(msg("Deregister"))),
                ),
              ),
          )
        : null,
    ),
  );
};

export const T3ConnectUserProfilePage = Html.component({
  name: "T3ConnectUserProfilePage",
  props: Schema.Struct({}),
  model: T3ConnectUserProfilePageModel,
  message: T3ConnectUserProfilePageMessage,
  reads: { i18n: I18n },
  queries: {
    environments: {
      query: GetRelayEnvironments,
      args: ({ model }) => (model.accountId === null ? undefined : { accountId: model.accountId }),
    },
    t3Chat: {
      query: GetT3ChatLink,
      args: ({ model }) => (model.accountId === null ? undefined : { accountId: model.accountId }),
    },
  },
})
  .make({
    init: () => ({
      accountId: null,
      confirming: null,
      deregistering: null,
      removed: {},
      linkPending: false,
      linkUrl: null,
    }),
    subscriptions: () => [
      cloudAuthSubscription("t3-connect-page-account", (state) =>
        T3ConnectUserProfilePageMessage.ReceivedCloudAccount({
          accountId: state.account?.accountId ?? null,
        }),
      ),
    ],
    update: {
      ReceivedCloudAccount: ($, { accountId }) =>
        accountId === $.model.accountId
          ? $.model
          : $.evolve({ accountId, removed: {}, confirming: null, linkUrl: null }),
      PressedRefresh: ($) => $.run(RefreshRelayDiscovery.make({})),
      PressedOpenDeregister: ($, { environmentId, linkedAt }) =>
        $.evolve({ confirming: { environmentId, linkedAt } }),
      PressedCancelDeregister: ($) =>
        $.model.deregistering === null ? $.evolve({ confirming: null }) : $.model,
      PressedDeregister: ($, { environmentId, linkedAt }) =>
        $.model.deregistering !== null || $.model.accountId === null
          ? $.model
          : $.evolve({ deregistering: environmentId }).run(
              DeregisterRelayEnvironment.make({ environmentId, linkedAt }).pipe(
                Command.map((outcome) =>
                  T3ConnectUserProfilePageMessage.CompletedDeregister({
                    environmentId,
                    linkedAt,
                    outcome,
                  }),
                ),
              ),
            ),
      CompletedDeregister: ($, { environmentId, linkedAt, outcome }) => {
        const m = messagesFor($.reads.i18n.locale);
        const settled = $.evolve({ deregistering: null, confirming: null });
        if (outcome.error === null) {
          return settled
            .evolve({ removed: (removed) => ({ ...removed, [environmentId]: linkedAt }) })
            .send(
              Toast.Owner,
              Toast.add({
                id: `deregistered:${environmentId}`,
                variant: "success",
                title: m(msg("Server deregistered")),
                description: m(
                  msg("T3 Connect access was revoked and a host space is now available."),
                ),
              }),
            );
        }
        return settled.send(
          Toast.Owner,
          Toast.add({
            id: traceToastId(`deregister-failed:${environmentId}`, outcome.traceId),
            variant: "error",
            title: m(msg("Could not deregister server")),
            description: resolveMarkedText(outcome.error, m),
          }),
        );
      },
      PressedLinkT3Chat: ($) =>
        $.model.linkPending || $.model.accountId === null
          ? $.model
          : $.evolve({ linkPending: true }).run(
              CreateT3ChatLinkRequest.make({}).pipe(
                Command.map((result) =>
                  T3ConnectUserProfilePageMessage.CompletedLinkT3Chat(result),
                ),
              ),
            ),
      CompletedLinkT3Chat: ($, { url, error, traceId }) => {
        const m = messagesFor($.reads.i18n.locale);
        if (error === null) return $.evolve({ linkPending: false, linkUrl: url });
        return $.evolve({ linkPending: false }).send(
          Toast.Owner,
          Toast.add({
            id: traceToastId("t3chat-link-failed", traceId),
            variant: "error",
            title: m(msg("Could not start linking")),
            description: resolveMarkedText(error, m),
          }),
        );
      },
    },
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n.locale);
      const environmentsResult = h.queries.environments;
      const t3ChatResult = h.queries.t3Chat;
      const loadedEnvironments = AsyncResult.isSuccess(environmentsResult)
        ? environmentsResult.value
        : null;
      const failure = Option.getOrNull(AsyncResult.error(environmentsResult));
      const environments = (loadedEnvironments ?? []).filter(
        (environment) => model.removed[environment.environmentId] !== environment.linkedAt,
      );
      const t3Chat = AsyncResult.isSuccess(t3ChatResult) ? t3ChatResult.value : null;
      const used =
        loadedEnvironments === null
          ? null
          : loadedEnvironments.filter(
              (environment) => environment.endpoint.providerKind === "cloudflare_tunnel",
            ).length;
      const cap = t3Chat === null ? null : managedTunnelCap(t3Chat);
      const isInitialLoad =
        model.accountId === null || (loadedEnvironments === null && failure === null);
      const pending = AsyncResult.isWaiting(environmentsResult);

      const usage =
        used === null || cap === null
          ? null
          : h.div.class("border-t py-4").children(
              TunnelUsageMeter(h, { used, limit: cap.limit, m }),
              cap.upgrade
                ? h.p.class("mt-2 text-xs leading-4.5 text-muted-foreground").children(
                    cap.upgrade === "link" && model.linkUrl
                      ? InlineLinks<Msg>(
                          m,
                          (slot) => msg`Confirm on ${{ site: slot.site }}, then select Refresh.`,
                          {
                            site: ExternalLink(h, model.linkUrl, "t3.chat"),
                          },
                        )
                      : [
                          `${tunnelUpgradeCopy(cap.upgrade, m)} `,
                          cap.upgrade === "link"
                            ? InlineButton(h, {
                                disabled: model.linkPending,
                                onPress: T3ConnectUserProfilePageMessage.PressedLinkT3Chat(),
                              }).children(
                                model.linkPending ? m(msg("Opening…")) : m(msg("Link T3 Chat")),
                              )
                            : ExternalLink(
                                h,
                                T3CHAT_SUBSCRIPTION_URL,
                                m(msg("Upgrade on T3 Chat")),
                              ),
                        ],
                  )
                : null,
            );

      return ProfilePage(h, {
        title: "T3 Connect",
        description: m(
          msg(
            "Environments registered to your account. Connections on this device are managed in Settings.",
          ),
        ),
        action: ProfileRefreshButton(h, {
          pending,
          disabled: model.deregistering !== null,
          onPress: T3ConnectUserProfilePageMessage.PressedRefresh(),
          m,
        }),
        children: h.div.children(
          HostRequests(h, { props: { accountId: model.accountId } }),
          usage,
          failure
            ? h.div
                .class("mb-4 border-t border-destructive/35 py-3 text-xs")
                .attr("role", "alert")
                .children(
                  h.p
                    .class("font-medium text-destructive-foreground")
                    .children(m(msg("Could not load T3 Connect environments"))),
                  h.p
                    .class("mt-1 text-xs text-muted-foreground")
                    .children(resolveMarkedText(failure.text, m)),
                )
            : null,
          isInitialLoad
            ? h.p
                .class("border-t py-4 text-xs text-muted-foreground")
                .attr("role", "status")
                .children(m(msg("Loading environments…")))
            : environments.length > 0
              ? h.ul
                  .class("border-t")
                  .children(
                    environments.map((environment) => EnvironmentRow(h, environment, model, m)),
                  )
              : failure
                ? null
                : // apps/web puts the tile beside the header, where Empty's gap-4 spaces them.
                  h.div.class("border-t [&_[data-slot=empty-media]]:mb-4!").children(
                    Empty(h, {
                      size: "compact",
                      icon: LucideIcon(h, Server, { size: 18 }),
                      title: m(msg("No T3 Connect environments")),
                      description: m(
                        msg(
                          "Link an environment from its local Settings to make it available through T3 Connect.",
                        ),
                      ),
                    }),
                  ),
        ),
      });
    },
  })
  .pipe(
    Component.provide([
      GetRelayEnvironments.layer,
      GetT3ChatLink.layer,
      RefreshRelayDiscovery.layer,
      DeregisterRelayEnvironment.layer,
      CreateT3ChatLinkRequest.layer,
    ]),
  );
