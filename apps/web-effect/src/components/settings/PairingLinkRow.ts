import type * as Html from "effect/ui/html/Html";
import type { AdvertisedEndpoint } from "@t3tools/contracts/remoteAccess";
import { msg, plural, part as gtPart } from "gt-i18n";
import type { M as Messages } from "gt-i18n";
import { Check, QrCode as QrCodeIcon } from "lucide";

import { formatExpiresInLabel } from "../../lib/time.ts";
import { Button, LucideIcon, QrCode, Tooltip } from "../../ui/index.ts";
import { formatAccessTimestamp, StatusDot } from "./AgentsSettingsUi.ts";
import { pairingShare, selectedShareOption } from "./connections/pairingShare.ts";

// apps/web/src/components/settings/itemRows.ts.
export const ITEM_ROW = "first:rounded-t-xl last:rounded-b-xl px-3 py-3 sm:px-4";
export const ITEM_ROW_INNER = "flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between";

/** apps/web's AccessScopeSummary: the scope count, listing the scopes on hover. */
export const ScopeSummary = <M>(
  h: Html.H<M>,
  key: string,
  scopes: ReadonlyArray<string>,
  label: string,
  m: Messages,
) => {
  const count = m(
    msg`${plural({ count: scopes.length }, { one: gtPart`${{ count: scopes.length }} scope`, other: gtPart`${{ count: scopes.length }} scopes` })}`,
  );
  return Tooltip.Trigger(h, {
    key,
    side: "top",
    align: "start",
    popupClass: "w-max max-w-80 whitespace-normal",
    label: h.div.children(
      h.p.class("mb-1 font-medium").children(m(msg("Granted scopes"))),
      h.div
        .class("flex flex-col gap-0.5")
        .children(
          scopes.map((scope) =>
            h.code.key(scope).class("font-mono text-foreground/85").children(scope),
          ),
        ),
    ),
    render: (trigger) =>
      trigger(h.button)
        .attr("type", "button")
        .attr("aria-label", m(msg`${{ label }}: show ${{ scopes: count }}`))
        .class(
          "cursor-help underline decoration-border underline-offset-2 focus-visible:outline-hidden hover:text-foreground focus-visible:text-foreground",
        )
        .children(count),
  });
};

/** What a pairing link row needs besides the link, shared by every row on the page. */
export interface PairingRowContext {
  readonly endpoints: ReadonlyArray<AdvertisedEndpoint>;
  readonly endpointUrl: string | null;
  readonly servedByEnvironment: boolean;
  readonly defaultKey: string | null;
  readonly pickedEndpoint: string | null;
  readonly revoking: string | null;
  readonly nowMs: number;
  readonly canWrite: boolean;
  readonly canCopy: boolean;
  /** The value last copied, whose button says Copied for a moment. */
  readonly copied: string | null;
  /** The environment isn't answering, so the link may have ended since it was listed. */
  readonly mayBeUsed?: boolean;
  /** The desktop's Network access is off and may be turned on, which gives the link a QR code. */
  readonly canEnableNetworkAccess?: boolean;
}

/** The code of a link this page created, which the server never shows again, and its controls. */
export interface PairingRowSharing<M> {
  readonly credential: string;
  /** Whether its QR code and links show. */
  readonly open: boolean;
  readonly toggledShare: (id: string) => M;
  readonly pickedEndpoint: (endpointId: string) => M;
  readonly pressedCopy: (text: string, label: "link" | "code") => M;
  readonly pressedReveal: (value: string) => M;
}

/** What a row shows of a link, as this environment's page and the clients view both list it. */
export interface PairingRowLink {
  readonly id: string;
  readonly label?: string | null | undefined;
  readonly scopes: ReadonlyArray<string>;
  readonly createdAt: string;
  readonly expiresAt: string;
}

/** apps/web's copy button label: a check and "Copied" for a moment after a copy. */
export const copyLabel = <M>(h: Html.H<M>, copied: boolean, label: string, m: Messages) =>
  copied ? [LucideIcon(h, Check, { size: 14 }), m(msg("Copied"))] : [label];

/** apps/web's PairingLinkListRow: a link, shared with its code when this page was given it. */
export const PairingLinkRow = <M>(
  h: Html.H<M>,
  context: PairingRowContext,
  link: PairingRowLink,
  sharing: PairingRowSharing<M> | null,
  onRevoke: (id: string) => M,
  m: Messages,
) => {
  const { revoking } = context;
  const share =
    sharing === null
      ? null
      : pairingShare({
          credential: sharing.credential,
          endpoints: context.endpoints,
          endpointUrl: context.endpointUrl,
          servedByEnvironment: context.servedByEnvironment,
          defaultKey: context.defaultKey,
          href: typeof window === "undefined" ? "http://localhost/" : window.location.href,
          m,
        });
  const url = share?.url ?? null;
  const option = share === null ? null : selectedShareOption(share.options, context.pickedEndpoint);
  const qrUrl = option?.url ?? url;
  const qrShareable = option?.qrShareable ?? true;
  const name = link.label ?? m(msg("Pairing link"));
  return h.div
    .key(`link:${link.id}`)
    .class(ITEM_ROW)
    .children(
      h.div.class(ITEM_ROW_INNER).children(
        h.div
          .class("min-w-0 flex-1 space-y-1")
          .children(
            h.div
              .class("flex min-h-5 items-center gap-1.5")
              .children(
                StatusDot(
                  h,
                  `status:${link.id}`,
                  "bg-warning",
                  m(msg`Link created at ${{ time: formatAccessTimestamp(link.createdAt) }}`),
                ),
                h.h3
                  .attr("data-broadcast-private", "")
                  .class("text-sm font-medium text-foreground")
                  .children(name),
              ),
            h.p
              .class("text-xs text-muted-foreground")
              .children(
                h.span
                  .attr("title", formatAccessTimestamp(link.expiresAt))
                  .children(formatExpiresInLabel(link.expiresAt, context.nowMs, m)),
                h.span.attr("aria-hidden", "true").children(" · "),
                ScopeSummary(h, `scopes:${link.id}`, link.scopes, m(msg("Pairing link scopes")), m),
              ),
            context.mayBeUsed === true
              ? h.p
                  .class("text-xs text-muted-foreground")
                  .children(m(msg("It may have been used already. This connection can't tell.")))
              : null,
            sharing === null
              ? h.p
                  .class("text-2xs text-muted-foreground/70")
                  .children(m(msg("Create a new link to share from this client.")))
              : url === null
                ? h.p
                    .class("text-2xs text-muted-foreground/70")
                    .children(
                      context.canEnableNetworkAccess === true
                        ? m(
                            msg`Network access is off, so this link has no QR code. To pair over your local network, turn on Network access in Sharing & access. After ${{ app: "T3 Code" }} restarts, create a new link.`,
                          )
                        : m(
                            msg(
                              "Copy the token and pair from another client using this backend's reachable host.",
                            ),
                          ),
                    )
                : null,
          ),
        h.div.class("flex w-full shrink-0 items-center gap-2 sm:w-auto sm:justify-end").children(
          url !== null && sharing !== null && context.canCopy
            ? Button(h, {
                size: "xs",
                variant: "outline",
                onPress: sharing.toggledShare(link.id),
              })
                .attr("aria-expanded", sharing.open ? "true" : "false")
                .children(LucideIcon(h, QrCodeIcon, { size: 14 }), m(msg("Share")))
            : null,
          sharing === null
            ? null
            : context.canCopy
              ? url === null
                ? Button(h, {
                    size: "xs",
                    variant: "outline",
                    onPress: sharing.pressedCopy(sharing.credential, "code"),
                  }).children(
                    ...copyLabel(h, context.copied === sharing.credential, m(msg("Copy code")), m),
                  )
                : null
              : Button(h, {
                  size: "xs",
                  variant: "outline",
                  onPress: sharing.pressedReveal(url ?? sharing.credential),
                }).children(url === null ? m(msg("Show code")) : m(msg("Show link"))),
          Button(h, {
            size: "xs",
            variant: "destructive-outline",
            disabled: revoking === link.id || !context.canWrite,
            onPress: onRevoke(link.id),
          })
            .attr("aria-label", m(msg`Revoke ${{ name }}`))
            .children(revoking === link.id ? m(msg("Revoking…")) : m(msg("Revoke"))),
        ),
      ),
      sharing !== null && sharing.open && qrUrl !== null && share !== null
        ? h.div
            .class(
              "mt-3 flex flex-col gap-4 border-t border-border/50 pt-3 sm:flex-row sm:items-start sm:justify-between",
            )
            .children(
              h.div.class("min-w-0 flex-1 space-y-3").children(
                share.options.length > 1
                  ? h.div
                      .class("space-y-1.5")
                      .attr("role", "radiogroup")
                      .attr("aria-label", m(msg("Endpoint the pairing QR code and URL use")))
                      .children(
                        h.p
                          .class("text-2xs text-muted-foreground/70")
                          .children(m(msg("Reach this machine via"))),
                        share.options.map((entry) => {
                          const selected = entry.id === option?.id;
                          return h.button
                            .key(entry.id)
                            .attr("type", "button")
                            .attr("role", "radio")
                            .attr("aria-checked", selected ? "true" : "false")
                            .class(
                              "flex w-full flex-wrap items-baseline gap-x-2 rounded-lg border px-2.5 py-1.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring forced-colors:focus-visible:outline-2 forced-colors:focus-visible:outline-dashed forced-colors:focus-visible:-outline-offset-2 forced-colors:aria-checked:focus-visible:outline-4 forced-colors:aria-checked:focus-visible:outline-double forced-colors:aria-checked:focus-visible:-outline-offset-4",
                              selected
                                ? "border-foreground/60 bg-muted/30 forced-colors:outline-2 forced-colors:outline-solid forced-colors:-outline-offset-2"
                                : "border-border/50 hover:bg-muted/20",
                            )
                            .on("click", sharing.pickedEndpoint(entry.id))
                            .children(
                              h.span
                                .class(
                                  "text-xs font-medium",
                                  selected ? "text-foreground" : "text-muted-foreground",
                                )
                                .children(entry.label),
                              h.span
                                .class("min-w-0 text-2xs text-muted-foreground/70")
                                .children(entry.detail),
                            );
                        }),
                      )
                  : null,
                h.div
                  .class(
                    "flex items-center gap-2 rounded-lg border border-border/60 bg-muted/30 px-2.5 py-1.5",
                  )
                  .children(
                    h.code
                      .attr("data-broadcast-private", "")
                      .attr("title", qrUrl)
                      .class("min-w-0 flex-1 truncate font-mono text-2xs text-muted-foreground")
                      .children(qrUrl),
                    Button(h, {
                      size: "xs",
                      variant: "ghost",
                      onPress: sharing.pressedCopy(qrUrl, "link"),
                    })
                      .class("shrink-0")
                      .children(...copyLabel(h, context.copied === qrUrl, m(msg("Copy link")), m)),
                  ),
                Button(h, {
                  size: "xs",
                  variant: "ghost",
                  onPress: sharing.pressedCopy(sharing.credential, "code"),
                }).children(
                  ...copyLabel(
                    h,
                    context.copied === sharing.credential,
                    m(msg("Copy code only")),
                    m,
                  ),
                ),
              ),
              qrShareable
                ? h.div
                    .class("w-fit shrink-0 self-center rounded-xl bg-white p-3 sm:self-start")
                    .children(
                      QrCode(h, {
                        value: qrUrl,
                        size: 168,
                        level: "M",
                        marginSize: 1,
                        title: m(msg("Pairing link. Scan to open on another device")),
                      }),
                    )
                : h.div
                    .class(
                      "flex size-[192px] shrink-0 items-center justify-center self-center rounded-xl border border-border/50 p-4 sm:self-start",
                    )
                    .children(
                      h.p
                        .class("text-center text-2xs text-muted-foreground/70")
                        .children(
                          m(
                            msg(
                              "No QR for this endpoint. Another device scanning a loopback link would dial itself; copy the URL for use on this machine instead.",
                            ),
                          ),
                        ),
                    ),
            )
        : null,
    );
};
