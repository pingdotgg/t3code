import { Command, Component, Subscription, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  AdvertisedEndpoint,
  DesktopServerExposureModeSchema,
  DesktopServerExposureStateSchema,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import * as DesktopHost from "../../services/DesktopHost.ts";
import { ConfirmDialog, Settings, Switch } from "../../ui/index.ts";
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

function networkDescription(access: NetworkAccess | null, m: M): string {
  if (access === null) return m(msg("Loading…"));
  const { exposure, endpoints } = access;
  if (exposure.mode !== "network-accessible") return m(msg("Limited to this machine."));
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
  if (endpoint !== undefined) return m(msg`Reachable at ${{ url: endpoint.httpBaseUrl }}`);
  if (exposure.endpointUrl) return m(msg`Reachable at ${{ url: exposure.endpointUrl }}`);
  return exposure.advertisedHost
    ? m(msg`Exposed on all interfaces. Pairing links use ${{ host: exposure.advertisedHost }}.`)
    : m(msg("Exposed on all interfaces."));
}

export const DesktopNetworkAccessRows = Html.component({
  name: "DesktopNetworkAccessRows",
  model: Schema.Struct({
    access: Schema.NullOr(NetworkAccess),
    error: Schema.NullOr(Schema.String),
    busy: Schema.Boolean,
    /** A change waiting on the confirm dialog. */
    confirming: ConfirmDialog.State(Change),
  }),
  message: DesktopNetworkAccessRowsMessage,
  reads: { i18n: I18n },
  // A confirm open when the page left history doesn't come back with it.
  restore: (model) =>
    model.confirming?.open === true
      ? { ...model, confirming: null, busy: false }
      : { ...model, confirming: null },
})
  .make({
    init: () => ({ access: null, error: null, busy: false, confirming: null }),
    subscriptions: () => [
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
          : $.evolve(
              asking($.reads.i18n.locale, {
                kind: "tailscale",
                enabled,
                port: $.model.access.exposure.tailscaleServePort,
              }),
            ),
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
        $.evolve({ busy: false, access: (current) => access ?? current }),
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
    view: (h, { access, error, busy, confirming }) => {
      const m = messagesFor(h.reads.i18n.locale);
      const tailscale = access?.endpoints.find(isTailscaleHttps) ?? null;
      return h.div.class("contents").children(
        Settings.Row(h, {
          id: "network-access",
          title: m(msg("Network access")),
          description: networkDescription(access, m),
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
        access === null
          ? null
          : Settings.Row(h, {
              id: "tailscale-https",
              title: m(msg("Tailscale HTTPS")),
              description:
                tailscale === null
                  ? access.exposure.mode !== "network-accessible" &&
                    !access.exposure.tailscaleServeEnabled
                    ? m(msg("Turn on Network access to detect Tailscale."))
                    : m(msg("Start Tailscale to set up HTTPS access through MagicDNS."))
                  : tailscale.status === "available"
                    ? tailscale.httpBaseUrl
                    : m(
                        msg(
                          "Use Tailscale Serve to expose this backend through a MagicDNS HTTPS URL.",
                        ),
                      ),
              control:
                tailscale === null
                  ? undefined
                  : Switch(h, {
                      checked: tailscale.status === "available",
                      disabled: busy,
                      label: m(msg("Enable Tailscale HTTPS")),
                      onCheckedChange: (enabled) =>
                        DesktopNetworkAccessRowsMessage.ToggledTailscaleHttps({ enabled }),
                    }),
            }),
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
