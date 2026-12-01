import type { View } from "@effect/ui";
import type { Html } from "@effect/ui/html";
import { T3CHAT_PLAN_TUNNEL_LIMITS } from "@t3tools/contracts/relay";
import { msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";
import { RotateCw } from "lucide";

import type { ManagedTunnelUpgrade } from "../../cloud/t3ConnectState.ts";
import { Button, LucideIcon } from "../../ui/index.ts";

// apps/web/src/components/clerk/ClerkUserProfilePage.tsx and the tunnel meter from
// components/cloud/TunnelUsage.tsx, as the account pages draw them inside Clerk's modal.

export const T3CHAT_SUBSCRIPTION_URL = "https://t3.chat/settings/subscription";

/** A custom page's header (title, description, action) above its content. */
export const ProfilePage = <M>(
  h: Html.H<M>,
  options: {
    readonly title: string;
    readonly description: View.Input<M>;
    readonly action: View.Input<M>;
    readonly children: View.Input<M>;
  },
) =>
  h.div
    .class("w-full min-w-0 text-foreground")
    .children(
      h.header
        .class(
          "flex flex-col gap-3 pb-4 sm:flex-row sm:items-center sm:justify-between sm:gap-4 sm:pr-8",
        )
        .children(
          h.div
            .class("min-w-0")
            .children(
              h.h2.class("text-base leading-6 font-semibold").children(options.title),
              h.p
                .class("mt-1 max-w-[34rem] text-xs leading-4.5 text-muted-foreground sm:min-h-9")
                .children(options.description),
            ),
          h.div.class("shrink-0").children(options.action),
        ),
      options.children,
    );

export const ProfileRefreshButton = <M>(
  h: Html.H<M>,
  options: {
    readonly pending: boolean;
    readonly disabled?: boolean | undefined;
    readonly onPress: M;
    readonly m: MFunctionType;
  },
) =>
  Button(h, {
    size: "sm",
    variant: "outline",
    disabled: options.disabled === true || options.pending,
    onPress: options.onPress,
  }).children(
    h.span
      .class(options.pending ? "inline-flex motion-safe:animate-spin" : "inline-flex")
      .attr("aria-hidden", "true")
      .children(LucideIcon(h, RotateCw, { size: 14 })),
    options.m(msg("Refresh")),
  );

export const ProfileRow = <M>(
  h: Html.H<M>,
  key: string,
  icon: View.Input<M>,
  children: View.Input<M>,
) =>
  h.li
    .key(key)
    .class("border-t py-4 first:border-t-0")
    .children(
      h.div
        .class("flex items-start gap-3")
        .children(
          h.div
            .attr("aria-hidden", "true")
            .class(
              "flex size-8 shrink-0 items-center justify-center rounded-lg border bg-muted/32 text-muted-foreground",
            )
            .children(icon),
          h.div.class("min-w-0 flex-1").children(children),
        ),
    );

/** apps/web's tunnelUpgradeCopy. */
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

// Above this, one slot per tunnel is too thin to read, so the bar fills instead.
const MAX_SEGMENTS = 10;

/** apps/web's TunnelUsageMeter: "2 of 3 tunnels in use" with one bar slot per tunnel. */
export const TunnelUsageMeter = <M>(
  h: Html.H<M>,
  options: { readonly used: number; readonly limit: number; readonly m: MFunctionType },
) => {
  const { used, limit, m } = options;
  const full = used >= limit;
  const fill = full ? "bg-warning" : "bg-foreground/72";
  return h.div.class("flex max-w-sm flex-col gap-1.5").children(
    h.div
      .class("flex items-baseline justify-between gap-3 text-xs")
      .children(
        h.span
          .class("tabular-nums", full ? "text-warning-foreground" : "text-foreground")
          .children(m(msg("{used} of {limit} tunnels in use", { used, limit }))),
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
          : h.span
              .class("flex-1 overflow-hidden rounded-full bg-muted")
              .children(
                h.span
                  .class("block h-full rounded-full", fill)
                  .attr("style", `width: ${Math.min(100, (used / limit) * 100)}%`),
              ),
      ),
  );
};

export const ExternalLink = <M>(h: Html.H<M>, href: string, label: string) =>
  h.a
    .class("underline")
    .attr("href", href)
    .attr("target", "_blank")
    .attr("rel", "noopener noreferrer")
    .children(label);
