import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import type * as View from "effect/ui/View";
import { pausedTailscaleHttpsTailnet } from "@t3tools/client-runtime/environment-access";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { AdvertisedEndpoint } from "@t3tools/contracts/remoteAccess";
import {
  DesktopServerExposureModeSchema,
  DesktopServerExposureStateSchema,
} from "@t3tools/contracts/ipc";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";

import { I18n } from "../../i18n/I18n.ts";
import { defaultEndpointKey, endpointKey } from "./connections/pairingShare.ts";
import { messagesFor } from "../../i18n/messages.ts";
import * as DesktopHost from "../../services/DesktopHost.ts";
import { Button, ConfirmDialog, Dialog, Input, Settings, Spinner, Switch } from "../../ui/index.ts";
import * as Toast from "../../ui/Toast.ts";

// apps/web's desktop rows on the Access page: the local backend's network exposure and its
// Tailscale Serve HTTPS endpoint. Both restart the backend, so each change asks first. Render
// it only in the desktop app, for the environment it hosts.

const NetworkAccess = Schema.Struct({
  exposure: DesktopServerExposureStateSchema,
  endpoints: Schema.Array(AdvertisedEndpoint),
});
type NetworkAccess = typeof NetworkAccess.Type;

const Failure = Schema.Struct({ title: Schema.String, description: Schema.String });

const Change = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("exposure"), mode: DesktopServerExposureModeSchema }),
  Schema.Struct({
    kind: Schema.Literal("tailscale"),
    enabled: Schema.Boolean,
    port: Schema.Number,
  }),
]);
type Change = typeof Change.Type;

const DesktopNetworkAccessRowsMessage = UiSchema.TaggedEnum({
  ReceivedNetworkAccess: { access: NetworkAccess },
  FailedLoadNetworkAccess: { error: Schema.String },
  ToggledNetworkAccess: { enabled: Schema.Boolean },
  ToggledTailscaleHttps: { enabled: Schema.Boolean },
  ChangedTailscalePort: { value: Schema.String },
  ToggledEndpointList: {},
  PressedSetDefaultEndpoint: { key: Schema.String },
  PressedEnableTailscale: {},
  ClosedTailscaleSetup: {},
  PressedConfirmChange: {},
  CancelledChange: {},
  SucceededChangeNetworkAccess: { access: Schema.NullOr(NetworkAccess) },
  FailedChangeNetworkAccess: { failure: Failure },
});
type Msg = typeof DesktopNetworkAccessRowsMessage.Type;

const isTailscaleHttps = (endpoint: AdvertisedEndpoint) =>
  endpoint.id.startsWith("tailscale-magicdns:");

const errorText = (error: DesktopHost.DesktopHostError, m: M, fallback: string) =>
  (error._tag === "DesktopHostCallError" ? thrownErrorMessage(error.cause, m) : null) ?? fallback;

const TAILSCALE_REFRESH_MS = 30_000;

const loadAccess = Effect.gen(function* () {
  const host = yield* DesktopHost.DesktopHost;
  return yield* host.networkAccess;
});

/** What a change asks first: both restart the backend. */
function questionFor(change: Change, m: M): ConfirmDialog.Question {
  if (change.kind === "exposure") {
    const enabling = change.mode === "network-accessible";
    return {
      title: enabling ? m(msg("Enable network access?")) : m(msg("Disable network access?")),
      description: enabling
        ? m(
            msg(
              "Let your other devices connect to T3 Code over the network. Pair devices to give them access. T3 Code will restart.",
            ),
          )
        : m(
            msg(
              "Devices connected over your local network will disconnect. Existing tunnels, such as T3 Connect or Tailscale HTTPS, keep working. T3 Code will restart.",
            ),
          ),
      confirmLabel: enabling ? m(msg("Restart and enable")) : m(msg("Restart and disable")),
      destructive: !enabling,
    };
  }
  return change.enabled
    ? {
        title: m(msg("Set up Tailscale HTTPS?")),
        description: m(
          msg(
            "T3 Code will restart the local backend with Tailscale Serve enabled and ask Tailscale to proxy HTTPS traffic to this backend.",
          ),
        ),
      }
    : {
        title: m(msg("Disable Tailscale HTTPS?")),
        description: m(msg("T3 Code will restart the local backend without Tailscale Serve.")),
        confirmLabel: m(msg("Restart and disable")),
        destructive: true,
      };
}

/** Applies a confirmed change, then rereads. */
class ChangeNetworkAccess extends Command.Service<ChangeNetworkAccess>()(
  "desktop-network/ChangeNetworkAccess",
  {
    args: { change: Change, locale: Schema.String },
    success: DesktopNetworkAccessRowsMessage,
    mode: "queue",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const host = yield* DesktopHost.DesktopHost;
      return ({ change, locale }) =>
        Effect.gen(function* () {
          const m = messagesFor(locale);
          if (change.kind === "exposure") {
            const failed = yield* host.setServerExposureMode(change.mode).pipe(
              Effect.as(null),
              Effect.catch((error) =>
                Effect.succeed({
                  title: m(msg("Could not update network access")),
                  description: errorText(error, m, m(msg("Failed to update network exposure."))),
                }),
              ),
            );
            if (failed !== null) {
              return DesktopNetworkAccessRowsMessage.FailedChangeNetworkAccess({ failure: failed });
            }
          } else {
            const failed = yield* host
              .setTailscaleServe({ enabled: change.enabled, port: change.port })
              .pipe(
                Effect.as(null),
                Effect.catch((error) =>
                  Effect.succeed(
                    change.enabled
                      ? {
                          title: m(msg("Could not set up Tailscale HTTPS")),
                          description: errorText(
                            error,
                            m,
                            m(msg("Failed to configure Tailscale HTTPS.")),
                          ),
                        }
                      : {
                          title: m(msg("Could not disable Tailscale HTTPS")),
                          description: errorText(
                            error,
                            m,
                            m(msg("Failed to disable Tailscale HTTPS.")),
                          ),
                        },
                  ),
                ),
              );
            if (failed !== null) {
              return DesktopNetworkAccessRowsMessage.FailedChangeNetworkAccess({ failure: failed });
            }
          }
          const access = yield* host.networkAccess.pipe(Effect.orElseSucceed(() => null));
          return DesktopNetworkAccessRowsMessage.SucceededChangeNetworkAccess({ access });
        });
    }),
  );
}

const asking = (locale: string, change: Change) => ({
  busy: true,
  error: null,
  confirming: ConfirmDialog.opened(questionFor(change, messagesFor(locale)), change),
});

function networkDescription(
  access: NetworkAccess | null,
  m: M,
  reachableAt: (url: string) => View.Input<Msg> = (url) => m(msg`Reachable at ${{ url }}`),
): View.Input<Msg> {
  if (access === null) return m(msg("Loading…"));
  const { exposure, endpoints } = access;
  if (exposure.mode !== "network-accessible")
    return m(msg("Only this machine can connect, plus your own devices when T3 Connect is on."));
  const endpoint =
    endpoints.find(
      (entry) =>
        !isTailscaleHttps(entry) && entry.status !== "unavailable" && entry.isDefault === true,
    ) ??
    endpoints.find(
      (entry) =>
        !isTailscaleHttps(entry) &&
        entry.status !== "unavailable" &&
        entry.reachability !== "loopback",
    );
  if (endpoint !== undefined) return reachableAt(endpoint.httpBaseUrl);
  if (exposure.endpointUrl) return m(msg`Reachable at ${{ url: exposure.endpointUrl }}`);
  return exposure.advertisedHost
    ? m(msg`Exposed on all interfaces. Pairing links use ${{ host: exposure.advertisedHost }}.`)
    : m(msg("Exposed on all interfaces."));
}

/** The endpoints Network access lists: none while it is off, and never the Tailscale HTTPS one. */
const visibleEndpoints = (access: NetworkAccess | null) =>
  access === null || access.exposure.mode !== "network-accessible"
    ? []
    : access.endpoints.filter((endpoint) => !isTailscaleHttps(endpoint));

/** apps/web's selectPairingEndpoint: the picked one, else the advertised default, else a LAN one. */
const defaultKeyOf = (access: NetworkAccess | null, picked: string | null) => {
  const available = visibleEndpoints(access).filter(
    (endpoint) => endpoint.status !== "unavailable",
  );
  const endpoint =
    (picked === null ? undefined : available.find((entry) => endpointKey(entry) === picked)) ??
    available.find((entry) => entry.isDefault) ??
    available.find((entry) => entry.reachability !== "loopback") ??
    available.find((entry) => entry.compatibility.hostedHttpsApp === "compatible");
  return endpoint === undefined ? null : endpointKey(endpoint);
};

/** apps/web's AdvertisedEndpointListRow for a network endpoint. */
const EndpointRow = (h: Html.H<Msg>, endpoint: AdvertisedEndpoint, isDefault: boolean, m: M) => {
  const available = endpoint.status === "available";
  return h.div
    .key(`endpoint:${endpoint.id}`)
    .class("relative px-3 py-3 sm:px-4", available ? "" : "bg-muted/15")
    .children(
      isDefault
        ? h.span
            .attr("aria-hidden", "true")
            .class("absolute inset-y-2 left-0 w-1 rounded-r-full bg-primary")
        : null,
      h.div
        .class("flex min-h-7 min-w-0 flex-col gap-2 sm:flex-row sm:items-center sm:gap-3")
        .children(
          h.div
            .class("flex min-h-7 min-w-0 flex-1 items-center gap-3")
            .children(
              h.h3
                .class("shrink-0 text-sm leading-5 font-medium text-foreground")
                .children(endpoint.label),
              h.p
                .attr("title", endpoint.httpBaseUrl)
                .class("min-w-0 truncate text-xs leading-5 text-muted-foreground")
                .children(endpoint.httpBaseUrl),
              available
                ? null
                : h.span
                    .class(
                      "inline-flex h-6 shrink-0 items-center rounded-md border border-border/70 px-1.5 text-3xs text-muted-foreground",
                    )
                    .children(m(msg("Setup required"))),
            ),
          h.div.class("ml-auto flex min-h-7 shrink-0 items-center justify-end gap-2").children(
            isDefault
              ? h.span
                  .class(
                    "inline-flex h-6 items-center rounded-md border border-primary/30 bg-primary/10 px-1.5 text-3xs text-primary",
                  )
                  .children(m(msg({ context: "default endpoint badge" })`Default`))
              : Button(h, {
                  size: "xs",
                  variant: "outline",
                  onPress: DesktopNetworkAccessRowsMessage.PressedSetDefaultEndpoint({
                    key: endpointKey(endpoint),
                  }),
                }).children(m(msg("Set as default"))),
          ),
        ),
    );
};

/** The typed HTTPS port, or null unless it is a whole number from 1 to 65535. */
const tailscalePort = (value: string) => {
  const trimmed = value.trim();
  const port = Number(trimmed);
  return /^\d+$/u.test(trimmed) && port >= 1 && port <= 65_535 ? port : null;
};

/** apps/web's resolveTailscaleServeBaseUrl: the MagicDNS URL on the typed port. */
const tailscaleBaseUrl = (httpBaseUrl: string, port: number | null) => {
  const url = URL.parse(httpBaseUrl);
  if (port === null || url === null) return httpBaseUrl;
  url.port = String(port);
  return url.toString().replace(/\/$/u, "");
};

const TailscaleSetupDialog = (
  h: Html.H<Msg>,
  portText: string,
  /** Null until Tailscale is detected, which enabling Serve starts. */
  httpBaseUrl: string | null,
  busy: boolean,
  m: M,
) => {
  const port = tailscalePort(portText);
  const endpoint =
    httpBaseUrl === null
      ? m(msg("Pending MagicDNS endpoint"))
      : tailscaleBaseUrl(httpBaseUrl, port);
  return Dialog.Root(h, {
    key: "tailscale-setup",
    props: { open: true },
    onEmit: Dialog.events(h, {
      onClose: () => DesktopNetworkAccessRowsMessage.ClosedTailscaleSetup(),
    }),
    view: (dialog) =>
      Dialog.Content(h, dialog, {
        size: "md",
        resolve: m,
        children: [
          Dialog.Header(h).children(
            Dialog.Title(h, dialog).children(m(msg("Set up Tailscale HTTPS?"))),
            Dialog.Description(h, dialog).children(
              m(
                msg(
                  "T3 Code will restart the local backend with Tailscale Serve enabled and ask Tailscale to proxy HTTPS traffic to this backend.",
                ),
              ),
            ),
          ),
          Dialog.Panel(h).children(
            h.label.class("block").children(
              h.span.class("text-sm font-medium text-foreground").children(m(msg("HTTPS port"))),
              Input(h, {
                value: portText,
                disabled: busy,
                invalid: port === null,
                onUpdate: (value) =>
                  DesktopNetworkAccessRowsMessage.ChangedTailscalePort({ value }),
              })
                .class("mt-2")
                .attr("type", "number")
                .attr("inputmode", "numeric")
                .attr("min", "1")
                .attr("max", "65535")
                .attr("step", "1"),
            ),
            port === null
              ? h.p
                  .class("mt-2 text-xs text-destructive")
                  .children(m(msg("Enter a port from 1 to 65535.")))
              : null,
            h.div
              .class("rounded-md border border-border/70 bg-muted/20 px-3 py-2")
              .children(
                h.p
                  .class("text-xs font-medium text-muted-foreground")
                  .children(m(msg("HTTPS endpoint"))),
                h.p
                  .class("mt-1 truncate text-sm text-foreground")
                  .attr("title", endpoint)
                  .children(endpoint),
              ),
          ),
          Dialog.Footer(h).children(
            Button(h, {
              variant: "outline",
              disabled: busy,
              onPress: DesktopNetworkAccessRowsMessage.ClosedTailscaleSetup(),
            }).children(m(msg("Cancel"))),
            Button(h, {
              disabled: busy || port === null,
              onPress: DesktopNetworkAccessRowsMessage.PressedEnableTailscale(),
            }).children(
              busy ? [Spinner(h, { resolve: m }), m(msg("Restarting…"))] : m(msg("Enable")),
            ),
          ),
        ],
      }),
  });
};

export const DesktopNetworkAccessRows = Html.component({
  name: "DesktopNetworkAccessRows",
  model: Schema.Struct({
    access: Schema.NullOr(NetworkAccess),
    error: Schema.NullOr(Schema.String),
    busy: Schema.Boolean,
    /** A change waiting on the confirm dialog. */
    confirming: ConfirmDialog.State(Change),
    /** apps/web's Tailscale HTTPS setup dialog, with the port being typed. */
    tailscaleSetup: Schema.NullOr(Schema.Struct({ port: Schema.String })),
    /** apps/web's "+N" endpoint list under Network access. */
    expanded: Schema.Boolean,
    /** The endpoint picked as default here; null takes the advertised one. */
    defaultKey: Schema.NullOr(Schema.String),
  }),
  message: DesktopNetworkAccessRowsMessage,
  reads: { i18n: I18n },
  // A confirm open when the page left history doesn't come back with it.
  restore: (model) =>
    model.confirming?.open === true
      ? { ...model, confirming: null, tailscaleSetup: null, busy: false }
      : { ...model, confirming: null, tailscaleSetup: null },
})
  .make({
    init: () => ({
      access: null,
      error: null,
      busy: false,
      confirming: null,
      tailscaleSetup: null,
      expanded: false,
      // apps/web keeps the picked default in its UI state on this device.
      defaultKey: defaultEndpointKey.read(),
    }),
    subscriptions: ({ model }) => [
      // apps/web's useLiveRefresh: Tailscale can switch to another tailnet at any time, and nothing
      // reports it. Reading it can prompt on macOS, so only while Tailscale HTTPS is on.
      model.access?.exposure.tailscaleServeEnabled === true
        ? Subscription.make(
            "desktop-network-access-live",
            Stream.fromSchedule(Schedule.spaced(TAILSCALE_REFRESH_MS)).pipe(
              Stream.filter(
                () => typeof document === "undefined" || document.visibilityState !== "hidden",
              ),
              Stream.mapEffect(() => Effect.option(loadAccess)),
              Stream.filter(Option.isSome),
              Stream.map((access): Msg =>
                DesktopNetworkAccessRowsMessage.ReceivedNetworkAccess({ access: access.value }),
              ),
            ),
          )
        : null,
      Subscription.make(
        "desktop-network-access",
        Stream.fromEffect(
          loadAccess.pipe(
            Effect.match({
              onSuccess: (access): Msg =>
                DesktopNetworkAccessRowsMessage.ReceivedNetworkAccess({ access }),
              onFailure: (error): Msg =>
                DesktopNetworkAccessRowsMessage.FailedLoadNetworkAccess({ error: error.message }),
            }),
          ),
        ),
      ),
    ],
    update: {
      ReceivedNetworkAccess: ($, { access }) => $.evolve({ access, error: null }),
      FailedLoadNetworkAccess: ($, { error }) => $.evolve({ error }),
      ToggledNetworkAccess: ($, { enabled }) =>
        $.model.busy || $.model.access === null
          ? $.model
          : $.evolve(
              asking($.reads.i18n.locale, {
                kind: "exposure",
                mode: enabled ? "network-accessible" : "local-only",
              }),
            ),
      ToggledTailscaleHttps: ($, { enabled }) =>
        $.model.busy || $.model.access === null
          ? $.model
          : enabled
            ? $.evolve({
                tailscaleSetup: { port: String($.model.access.exposure.tailscaleServePort) },
              })
            : $.evolve(
                asking($.reads.i18n.locale, {
                  kind: "tailscale",
                  enabled,
                  port: $.model.access.exposure.tailscaleServePort,
                }),
              ),
      ToggledEndpointList: ($) => $.evolve({ expanded: (expanded) => !expanded }),
      PressedSetDefaultEndpoint: ($, { key }) =>
        $.evolve({ defaultKey: key }).run(defaultEndpointKey.save(key)),
      ChangedTailscalePort: ($, { value }) =>
        $.evolve({ tailscaleSetup: (setup) => (setup === null ? null : { port: value }) }),
      ClosedTailscaleSetup: ($) => ($.model.busy ? $.model : $.evolve({ tailscaleSetup: null })),
      PressedEnableTailscale: ($) => {
        const port = tailscalePort($.model.tailscaleSetup?.port ?? "");
        if (port === null || $.model.busy) return $.model;
        return $.evolve({ busy: true, error: null }).run(
          ChangeNetworkAccess.make({
            change: { kind: "tailscale", enabled: true, port },
            locale: $.reads.i18n.locale,
          }),
        );
      },
      PressedConfirmChange: ($) => {
        const confirming = $.model.confirming;
        if (confirming === null || !confirming.open) return $.model;
        return $.evolve({ confirming: ConfirmDialog.closed }).run(
          ChangeNetworkAccess.make({ change: confirming.subject, locale: $.reads.i18n.locale }),
        );
      },
      CancelledChange: ($) =>
        $.model.confirming?.open === true
          ? $.evolve({ confirming: ConfirmDialog.closed, busy: false })
          : $.model,
      SucceededChangeNetworkAccess: ($, { access }) =>
        $.evolve({ busy: false, tailscaleSetup: null, access: (current) => access ?? current }),
      FailedChangeNetworkAccess: ($, { failure }) =>
        $.evolve({ busy: false, error: failure.description }).send(
          Toast.Owner,
          Toast.add({
            id: "desktop-network-access",
            variant: "error",
            title: failure.title,
            description: failure.description,
          }),
        ),
    },
    view: (h, { access, error, busy, confirming, tailscaleSetup, expanded, defaultKey }) => {
      const m = messagesFor(h.reads.i18n.locale);
      const tailscale = access?.endpoints.find(isTailscaleHttps) ?? null;
      const pausedFor = pausedTailscaleHttpsTailnet(tailscale);
      // Desktop skips Tailscale probing until Network access or Serve is on, to avoid macOS
      // prompts, so a missing endpoint then means unchecked, not unavailable.
      const canSetUpTailscale =
        tailscale !== null ||
        (access !== null &&
          access.exposure.mode !== "network-accessible" &&
          !access.exposure.tailscaleServeEnabled);
      return h.div.class("contents").children(
        Settings.Row(h, {
          id: "network-access",
          title: m(msg("Network access")),
          description: networkDescription(access, m, (url) => {
            const hidden = Math.max(visibleEndpoints(access).length - 1, 0);
            const summary = [
              h.span.class("min-w-0 truncate").children(url),
              hidden > 0
                ? h.span
                    .class("shrink-0 text-xs font-medium")
                    .children(expanded ? m(msg("Hide")) : `+${hidden}`)
                : null,
            ];
            return h.span.class("inline-flex min-w-0 max-w-full items-baseline gap-1").children(
              h.span.class("shrink-0").children(m(msg("Reachable at"))),
              hidden > 0
                ? h.button
                    .attr("type", "button")
                    .attr("aria-expanded", expanded ? "true" : "false")
                    .class(
                      "inline-flex min-w-0 max-w-full items-baseline gap-2 border-b border-dotted border-muted-foreground/60 text-left text-muted-foreground underline-offset-4 hover:border-foreground hover:text-foreground",
                    )
                    .on("click", DesktopNetworkAccessRowsMessage.ToggledEndpointList())
                    .children(...summary)
                : h.span
                    .class("inline-flex min-w-0 max-w-full items-baseline gap-2")
                    .children(...summary),
            );
          }),
          status:
            error === null ? undefined : h.span.class("block text-destructive").children(error),
          control: Switch(h, {
            checked: access?.exposure.mode === "network-accessible",
            disabled: access === null || busy,
            label: m(msg("Enable network access")),
            onCheckedChange: (enabled) =>
              DesktopNetworkAccessRowsMessage.ToggledNetworkAccess({ enabled }),
          }),
        }),
        ...(expanded
          ? visibleEndpoints(access).map((endpoint) =>
              EndpointRow(
                h,
                endpoint,
                endpointKey(endpoint) === defaultKeyOf(access, defaultKey),
                m,
              ),
            )
          : []),
        access === null
          ? null
          : Settings.Row(h, {
              id: "tailscale-https",
              title: m(msg("Tailscale HTTPS")),
              // Serve stays on while Tailscale is offline, so the switch can still turn it off.
              description:
                tailscale?.status === "available"
                  ? tailscale.httpBaseUrl
                  : access.exposure.tailscaleServeEnabled
                    ? pausedFor !== null
                      ? m(
                          msg`Paused. Turns back on when Tailscale is on ${{ tailnet: pausedFor }}.`,
                        )
                      : m(msg("Not connected"))
                    : canSetUpTailscale
                      ? m(
                          msg(
                            "Use Tailscale Serve to expose this backend through a MagicDNS HTTPS URL.",
                          ),
                        )
                      : m(msg("Start Tailscale to set up HTTPS access through MagicDNS.")),
              control: Switch(h, {
                checked: access.exposure.tailscaleServeEnabled,
                disabled: busy || (!access.exposure.tailscaleServeEnabled && !canSetUpTailscale),
                label: m(msg("Enable Tailscale HTTPS")),
                onCheckedChange: (enabled) =>
                  DesktopNetworkAccessRowsMessage.ToggledTailscaleHttps({ enabled }),
              }),
            }),
        tailscaleSetup === null
          ? null
          : TailscaleSetupDialog(h, tailscaleSetup.port, tailscale?.httpBaseUrl ?? null, busy, m),
        ConfirmDialog.Root(h, {
          m,
          state: confirming,
          onConfirm: DesktopNetworkAccessRowsMessage.PressedConfirmChange(),
          onCancel: DesktopNetworkAccessRowsMessage.CancelledChange(),
        }),
      );
    },
  })
  .pipe(Component.provide([ChangeNetworkAccess.layer]));
