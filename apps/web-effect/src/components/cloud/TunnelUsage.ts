import { Component, UiSchema } from "@effect/ui";
import type { View } from "@effect/ui";
import { Html } from "@effect/ui/html";
import { T3CHAT_PLAN_TUNNEL_LIMITS } from "@t3tools/contracts/relay";
import * as Schema from "effect/Schema";
import { AsyncResult } from "effect/reactivity";
import { msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";
import { TriangleAlert } from "lucide";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { managedTunnelCap, type ManagedTunnelUpgrade } from "../../cloud/t3ConnectState.ts";
import {
  Alert,
  AlertDescription,
  AlertLayout,
  AlertTitle,
  Button,
  InlineButton,
  LinkButton,
  LucideIcon,
  Skeleton,
} from "../../ui/index.ts";
import { OpenT3ConnectAccountPage } from "../clerk/accountPages.ts";
import { GetRelayEnvironments, GetT3ChatLink } from "./t3ConnectCommands.ts";

// Port of apps/web/src/components/cloud/TunnelUsage.tsx and SavedEnvironmentRows'
// T3ConnectTunnelUsage.

// Above this, one slot per tunnel is too thin to read, so the bar fills instead.
const MAX_SEGMENTS = 10;

export const T3CHAT_SUBSCRIPTION_URL = "https://t3.chat/settings/subscription";

export function tunnelUpgradeCopy(
  upgrade: Exclude<ManagedTunnelUpgrade, null>,
  m: MFunctionType,
): string {
  const { pro, premier } = T3CHAT_PLAN_TUNNEL_LIMITS;
  switch (upgrade) {
    case "link":
      return m(
        msg("Link T3 Chat Pro for up to {pro} tunnels, or Premier for up to {premier}.", {
          pro,
          premier,
        }),
      );
    case "pro":
      return m(
        msg("Upgrade to T3 Chat Pro for up to {pro} tunnels, or Premier for up to {premier}.", {
          pro,
          premier,
        }),
      );
    case "premier":
      return m(msg("Upgrade to T3 Chat Premier for up to {premier} tunnels.", { premier }));
  }
}

/** Holds the meter's height while usage loads, so the rows below it stay put. */
export const TunnelUsageMeterSkeleton = <M>(h: Html.H<M>) =>
  h.div
    .attr("aria-hidden", "true")
    .class("flex max-w-sm flex-col gap-1.5")
    .children(
      h.div
        .class("flex h-4 items-center")
        .children(Skeleton(h, { shape: "pill" }).class("h-3 w-32")),
      Skeleton(h, { shape: "pill" }).class("h-1.5 w-full"),
    );

/** "2 of 3 tunnels in use" with one bar slot per tunnel. */
export const TunnelUsageMeter = <M>(
  h: Html.H<M>,
  input: {
    readonly used: number;
    readonly limit: number;
    readonly action?: View.Content<M> | null;
    readonly m: MFunctionType;
  },
) => {
  const { used, limit, m } = input;
  const full = used >= limit;
  const fill = full ? "bg-warning" : "bg-foreground/72";
  return h.div.class("flex max-w-sm flex-col gap-1.5").children(
    h.div
      .class("flex items-baseline justify-between gap-3 text-xs")
      .children(
        h.span
          .class("tabular-nums", full ? "text-warning-foreground" : "text-foreground")
          .children(m(msg("{used} of {limit} tunnels in use", { used, limit }))),
        input.action ?? null,
      ),
    h.div
      .attr("role", "meter")
      .attr("aria-label", m(msg("T3 Connect tunnels in use")))
      .attr("aria-valuemin", "0")
      .attr("aria-valuemax", String(limit))
      .attr("aria-valuenow", String(used))
      .class("flex h-1.5 gap-1")
      .children(
        limit <= MAX_SEGMENTS
          ? Array.from({ length: limit }, (_, index) =>
              h.span
                .key(String(index))
                .class("flex-1 rounded-full", index < used ? fill : "bg-muted"),
            )
          : [
              h.span
                .class("flex-1 overflow-hidden rounded-full bg-muted")
                .children(
                  h.span
                    .class("block h-full rounded-full", fill)
                    .attr("style", `width:${Math.min(100, (used / limit) * 100)}%`),
                ),
            ],
      ),
  );
};

/** Shown when the relay refuses a new tunnel because the account is at its cap. */
export const TunnelLimitAlert = <M>(
  h: Html.H<M>,
  input: {
    readonly upgrade: ManagedTunnelUpgrade;
    readonly onLinkT3Chat: M | null;
    readonly onManageTunnels: M | null;
    readonly m: MFunctionType;
  },
) => {
  const { m, upgrade } = input;
  const action =
    upgrade === "link" && input.onLinkT3Chat !== null
      ? Button(h, { size: "sm", onPress: input.onLinkT3Chat }).children(m(msg("Link T3 Chat")))
      : upgrade === "pro" || upgrade === "premier"
        ? LinkButton(h, { size: "sm", href: T3CHAT_SUBSCRIPTION_URL }).children(
            m(msg("Upgrade on T3 Chat")),
          )
        : input.onManageTunnels !== null
          ? Button(h, { size: "sm", variant: "outline", onPress: input.onManageTunnels }).children(
              m(msg("Manage tunnels")),
            )
          : null;
  return Alert(h, { variant: "warning", size: "lg" }).children(
    AlertLayout(h, {
      icon: LucideIcon(h, TriangleAlert, { size: 16 }),
      content: [
        AlertTitle(h).children(m(msg("You're out of tunnels (they cost us money)."))),
        AlertDescription(h).children(
          upgrade === "link"
            ? m(msg("Switch to Tailscale or get more tunnels by linking your T3 Chat sub (sorry!)"))
            : upgrade
              ? m(
                  msg(
                    "Switch to Tailscale or get more tunnels by upgrading your T3 Chat sub (sorry!)",
                  ),
                )
              : m(
                  msg(
                    "Switch to Tailscale or deregister an environment you no longer use (sorry!)",
                  ),
                ),
        ),
      ],
      ...(action === null ? {} : { action }),
    }),
  );
};

const T3ConnectTunnelUsageMessage = UiSchema.TaggedEnum({
  PressedOpenAccountPage: { page: Schema.Literals(["t3-chat", "t3-connect"]) },
});

/**
 * apps/web's T3ConnectTunnelUsage: the account's managed tunnels against its cap, and the limit
 * alert after the relay refused a tunnel (`tunnelLimit`).
 */
export const T3ConnectTunnelUsage = Html.component({
  name: "T3ConnectTunnelUsage",
  props: Schema.Struct({
    accountId: Schema.String,
    tunnelLimit: Schema.NullOr(Schema.Number),
  }),
  model: Schema.Null,
  message: T3ConnectTunnelUsageMessage,
  reads: { i18n: I18n },
  queries: {
    environments: {
      query: GetRelayEnvironments,
      args: ({ props }) => ({ accountId: props.accountId }),
    },
    t3Chat: { query: GetT3ChatLink, args: ({ props }) => ({ accountId: props.accountId }) },
  },
})
  .make({
    init: () => null,
    update: {
      PressedOpenAccountPage: ($, { page }) =>
        $.run(OpenT3ConnectAccountPage.make({ page, locale: $.reads.i18n.locale })),
    },
    view: (h) => {
      const props = h.props;
      const m = messagesFor(h.reads.i18n.locale);
      const environments = h.queries.environments;
      const t3Chat = h.queries.t3Chat;
      const used = AsyncResult.isSuccess(environments)
        ? environments.value.filter(
            (environment) => environment.endpoint.providerKind === "cloudflare_tunnel",
          ).length
        : null;
      const cap = AsyncResult.isSuccess(t3Chat) ? managedTunnelCap(t3Chat.value) : null;
      const loading = AsyncResult.isInitial(environments) || AsyncResult.isInitial(t3Chat);
      const tunnelLimit = props.tunnelLimit;
      // The relay also counts tunnels still being set up, so only a higher cap clears the alert.
      const showLimitAlert = tunnelLimit !== null && !(cap !== null && cap.limit > tunnelLimit);
      const openPage = (page: "t3-chat" | "t3-connect") =>
        T3ConnectTunnelUsageMessage.PressedOpenAccountPage({ page });
      const meter =
        used !== null && cap !== null
          ? TunnelUsageMeter(h, {
              used,
              limit: cap.limit,
              // At the cap the alert below carries the same actions.
              action: showLimitAlert
                ? null
                : cap.upgrade
                  ? InlineButton(h, { onPress: openPage("t3-chat") }).children(
                      m(msg("Get more tunnels")),
                    )
                  : used >= cap.limit
                    ? InlineButton(h, { onPress: openPage("t3-connect") }).children(
                        m(msg("Manage tunnels")),
                      )
                    : null,
              m,
            })
          : loading
            ? TunnelUsageMeterSkeleton(h)
            : null;
      return meter || showLimitAlert
        ? h.div.class("flex flex-col gap-3 pb-3").children(
            meter,
            showLimitAlert
              ? TunnelLimitAlert(h, {
                  upgrade: cap?.upgrade ?? null,
                  onLinkT3Chat: openPage("t3-chat"),
                  onManageTunnels: openPage("t3-connect"),
                  m,
                })
              : null,
          )
        : h.div.class("hidden");
    },
  })
  .pipe(
    Component.provide([
      GetRelayEnvironments.layer,
      GetT3ChatLink.layer,
      OpenT3ConnectAccountPage.layer,
    ]),
  );
