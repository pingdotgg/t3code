import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Router from "effect/ui/Router";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import {
  readHostedPairingRequest,
  resolveRemotePairingTarget,
  stripPairingTokenFromUrl,
} from "@t3tools/shared/remote";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { AppRoute } from "../../routes.ts";
import * as Environments from "../../services/Environments.ts";
import { Alert, Button } from "../../ui/index.ts";
import { StandalonePage, StandalonePageHeader } from "./standalonePage.ts";

/** A hosted pairing link (`/pair?host=…#token=…`): the backend to add and its one-time token. */
export const HostedPairingRequest = Schema.Struct({
  host: Schema.String,
  token: Schema.String,
  label: Schema.String,
});
export type HostedPairingRequest = typeof HostedPairingRequest.Type;

const Status = Schema.Literals(["reading", "confirm", "pairing", "paired", "error"]);

export const HostedPairingModel = Schema.Struct({
  status: Status,
  request: Schema.NullOr(HostedPairingRequest),
  /** The backend's origin as the link resolves it; null when its host isn't a valid address. */
  origin: Schema.NullOr(Schema.String),
  /** The host's refusal, or null for the status's own copy. */
  error: Schema.NullOr(Schema.String),
  canRetry: Schema.Boolean,
});
export type HostedPairingModel = typeof HostedPairingModel.Type;

export const HostedPairingMessage = UiSchema.TaggedEnum({
  ReadRequest: { request: Schema.NullOr(HostedPairingRequest) },
  PressedAdd: {},
  PressedCancel: {},
  PressedOpenApp: {},
  SucceededPairing: {},
  FailedPairing: { message: Schema.String },
});
export type HostedPairingMessage = typeof HostedPairingMessage.Type;

const originOf = (request: HostedPairingRequest) => {
  try {
    return new URL(
      resolveRemotePairingTarget({ host: request.host, pairingCode: request.token }).httpBaseUrl,
    ).origin;
  } catch {
    return null;
  }
};

/** The link is read once from the address; the token stays in it until the user confirms. */
export class ReadHostedPairing extends Command.Service<ReadHostedPairing>()(
  "auth/ReadHostedPairing",
  { args: {}, success: HostedPairingMessage },
) {
  static readonly layer = this.toLayer(
    Effect.succeed(() =>
      Effect.sync(() =>
        HostedPairingMessage.ReadRequest({
          request:
            globalThis.location === undefined
              ? null
              : readHostedPairingRequest(new URL(globalThis.location.href)),
        }),
      ),
    ),
  );
}

/** apps/web strips the one-time token from the address before it is sent anywhere. */
export class AddHostedBackend extends Command.Service<AddHostedBackend>()("auth/AddHostedBackend", {
  args: { host: Schema.String, token: Schema.String },
  success: HostedPairingMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      Environments.Environments,
      (environments) =>
        ({ host, token }) =>
          Effect.sync(() => {
            const location = globalThis.location;
            if (location === undefined) return;
            const stripped = stripPairingTokenFromUrl(new URL(location.href));
            globalThis.history?.replaceState(globalThis.history.state, "", stripped.toString());
          }).pipe(
            Effect.andThen(environments.add({ host, pairingCode: token })),
            Effect.match({
              onSuccess: () => HostedPairingMessage.SucceededPairing(),
              onFailure: (error) =>
                HostedPairingMessage.FailedPairing({
                  message: error instanceof Error ? error.message : String(error),
                }),
            }),
          ),
    ),
  );
}

/** Leaves for the app's home page with a full load, as apps/web's buttons do. */
const GoHome = Command.make("auth/HostedPairingGoHome", { args: {} }, () =>
  Effect.sync(() => {
    const location = globalThis.location;
    if (location !== undefined) {
      globalThis.history?.replaceState(
        globalThis.history.state,
        "",
        stripPairingTokenFromUrl(new URL(location.href)).toString(),
      );
      location.href = "/";
    }
    return Component.noop;
  }),
);

/** apps/web's HostedPairingRouteSurface: a link that adds a backend to this browser, once confirmed. */
export const HostedPairingView = Html.component({
  name: "HostedPairingView",
  model: HostedPairingModel,
  message: HostedPairingMessage,
  restore: false,
  reads: { i18n: I18n },
})
  .make({
    init: ($) =>
      $.set({ status: "reading", request: null, origin: null, error: null, canRetry: false }).run(
        ReadHostedPairing.make({}),
      ),
    update: {
      ReadRequest: ($, { request }) => {
        if ($.model.status !== "reading") return $;
        const origin = request === null ? null : originOf(request);
        return $.evolve({ request, origin, status: origin === null ? "error" : "confirm" });
      },
      PressedAdd: ($) => {
        const request = $.model.request;
        if (request === null || $.model.status === "pairing") return $;
        return $.evolve({ status: "pairing", error: null, canRetry: false }).run(
          AddHostedBackend.make({ host: request.host, token: request.token }),
        );
      },
      PressedCancel: ($) => $.run(GoHome.make({})),
      PressedOpenApp: ($) => $.run(GoHome.make({})),
      // apps/web leaves for the app once the backend is saved; its home opens a draft there.
      SucceededPairing: ($) =>
        $.evolve({ status: "paired" }).run(
          Router.replace(AppRoute, AppRoute.Home()).pipe(Command.asNoop),
        ),
      FailedPairing: ($, { message }) =>
        $.evolve({ status: "error", error: message, canRetry: true }),
    },
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n.locale);
      const { request, status } = model;
      const title =
        status === "paired"
          ? m(msg("Backend paired"))
          : status === "error"
            ? m(msg("Pairing failed"))
            : status === "pairing"
              ? m(msg("Pairing backend"))
              : m(msg("Add this backend?"));
      const description =
        status === "paired"
          ? request !== null && request.label !== ""
            ? m(msg`${{ environment: request.label }} is saved in this browser.`)
            : m(msg("The environment is saved in this browser."))
          : status === "pairing"
            ? m(msg("Connecting to this backend."))
            : status === "error"
              ? model.error !== null
                ? m(
                    msg`${{ error: model.error }} If the backend accepted this one-time token, request a new pairing link before retrying.`,
                  )
                : request !== null
                  ? m(msg("This pairing link has an invalid backend host."))
                  : m(msg("This pairing link is missing its backend host or token."))
              : m(msg("This link adds a backend to this browser. Continue only if you trust it."));
      if (status === "reading") return StandalonePage(h, []);
      return StandalonePage(h, [
        StandalonePageHeader(h, { title, description }),
        request === null
          ? null
          : h.div
              .class(
                "mt-5 rounded-lg border border-border/70 bg-background/55 px-3 py-3 text-xs leading-relaxed text-muted-foreground",
              )
              .children(
                m(msg("Host:")),
                " ",
                h.span.class("font-mono text-foreground/80").children(model.origin ?? request.host),
              ),
        status === "error"
          ? Alert(h, { variant: "error" })
              .class("mt-5")
              .children(
                m(
                  msg(
                    "Verify the backend is reachable from this browser, supports CORS for hosted clients, and is served over HTTPS when opening this page from HTTPS.",
                  ),
                ),
              )
          : null,
        h.div.class("mt-6 flex flex-wrap gap-2").children(
          status === "confirm"
            ? [
                Button(h, { size: "sm", onPress: HostedPairingMessage.PressedAdd() }).children(
                  m(msg("Add backend")),
                ),
                Button(h, {
                  size: "sm",
                  variant: "outline",
                  onPress: HostedPairingMessage.PressedCancel(),
                }).children(m(msg("Cancel"))),
              ]
            : status === "pairing"
              ? Button(h, { size: "sm", disabled: true }).children(m(msg("Pairing...")))
              : model.canRetry
                ? Button(h, { size: "sm", onPress: HostedPairingMessage.PressedAdd() }).children(
                    m(msg("Try again")),
                  )
                : null,
          status === "paired"
            ? Button(h, {
                size: "sm",
                variant: "outline",
                onPress: HostedPairingMessage.PressedOpenApp(),
              }).children(m(msg("Open app")))
            : null,
        ),
      ]);
    },
  })
  .pipe(Component.provide(ReadHostedPairing.layer), Component.provide(AddHostedBackend.layer));
