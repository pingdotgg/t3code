import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import { I18n } from "../i18n/I18n.ts";
import { messagesFor } from "../i18n/messages.ts";
import * as OnboardingApi from "../services/OnboardingApi.ts";
import { StandalonePage, StandalonePageHeader } from "./auth/standalonePage.ts";
import { Alert, Button, Input } from "../ui/index.ts";

export const PairingScreenProps = Schema.Struct({
  reason: Schema.String,
  /** A failure from pairing with the token the page was opened with. */
  initialError: Schema.optional(Schema.String),
});
export type PairingScreenProps = typeof PairingScreenProps.Type;

const Secret = Schema.Redacted(Schema.String);
const emptyToken = Redacted.make("");

/** The token is `Redacted`, so the Router never writes this screen's state into history. */
export const PairingScreenModel = Schema.Struct({
  token: Secret,
  error: Schema.NullOr(Schema.String),
  bootstrapMethods: Schema.Array(Schema.String),
});
export type PairingScreenModel = typeof PairingScreenModel.Type;

export const PairingScreenMessage = UiSchema.TaggedEnum({
  UpdatedToken: { value: Secret },
  SubmittedForm: {},
  PressedReload: {},
  SucceededPair: {},
  FailedPair: { message: Schema.String },
  SucceededFetchAuthInfo: { bootstrapMethods: Schema.Array(Schema.String) },
});
export type PairingScreenMessage = typeof PairingScreenMessage.Type;

export const PairingScreenEvents = UiSchema.TaggedEnum({
  Paired: {},
});
export type PairingScreenEvents = typeof PairingScreenEvents.Type;

export class PairServer extends Command.Service<PairServer>()("t3/PairServer", {
  args: { token: Secret },
  success: PairingScreenMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      OnboardingApi.OnboardingApi,
      (api) =>
        ({ token }) =>
          api.pair(Redacted.value(token)).pipe(
            Effect.match({
              onSuccess: () => PairingScreenMessage.SucceededPair(),
              onFailure: (error) =>
                PairingScreenMessage.FailedPair({
                  message: OnboardingApi.onboardingErrorText(error),
                }),
            }),
          ),
    ),
  );
}

class FetchPairingAuthInfo extends Command.Service<FetchPairingAuthInfo>()(
  "auth/FetchPairingAuthInfo",
  { args: {}, success: Schema.Union([PairingScreenMessage, Component.Noop]) },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      OnboardingApi.OnboardingApi,
      (api) => () =>
        api.authInfo.pipe(
          Effect.match({
            onSuccess: ({ bootstrapMethods }) =>
              PairingScreenMessage.SucceededFetchAuthInfo({
                bootstrapMethods: [...bootstrapMethods],
              }),
            onFailure: () => Component.noop,
          }),
        ),
    ),
  );
}

class ReloadApp extends Command.Service<ReloadApp>()("auth/ReloadApp", {
  args: {},
  success: Component.Noop,
}) {
  static readonly layer = this.toLayer(
    Effect.succeed(() =>
      Effect.sync(() => {
        globalThis.location?.reload();
        return Component.noop;
      }),
    ),
  );
}

function describeAuthGate(bootstrapMethods: ReadonlyArray<string>, resolve: M = mSource): string {
  return bootstrapMethods.includes("desktop-bootstrap")
    ? resolve(
        msg("This environment expects a trusted pairing credential before the app can connect."),
      )
    : resolve(msg("Enter a pairing token to start a session with this environment."));
}

function describeSupportedMethods(
  bootstrapMethods: ReadonlyArray<string>,
  resolve: M = mSource,
): string {
  if (
    bootstrapMethods.includes("desktop-bootstrap") &&
    bootstrapMethods.includes("one-time-token")
  ) {
    return resolve(
      msg(
        "Desktop-managed pairing and one-time pairing tokens are both accepted for this environment.",
      ),
    );
  }
  if (bootstrapMethods.includes("desktop-bootstrap")) {
    return resolve(
      msg(
        "This environment is desktop-managed. Open it from the desktop app or paste a bootstrap credential if one was issued explicitly.",
      ),
    );
  }
  return resolve(
    msg(
      "This environment accepts one-time pairing tokens. Pairing links can open this page directly, or you can paste the token here.",
    ),
  );
}

export const PairingScreen = Html.component({
  name: "PairingScreen",
  props: PairingScreenProps,
  model: PairingScreenModel,
  message: PairingScreenMessage,
  events: PairingScreenEvents,
  reads: { i18n: I18n },
})
  .make({
    init: ($) =>
      $.set({
        token: emptyToken,
        error: $.props.initialError ?? null,
        bootstrapMethods: [],
      }).run(FetchPairingAuthInfo.make({})),
    update: {
      UpdatedToken: ($, { value }) => $.evolve({ token: value, error: null }),
      SubmittedForm: ($) =>
        Redacted.value($.model.token).trim().length === 0
          ? $.evolve({ error: msg("Enter a pairing token to continue.") })
          : $.evolve({ error: null }).run(PairServer.make({ token: $.model.token })),
      PressedReload: ($) => $.run(ReloadApp.make({})),
      SucceededPair: ($) =>
        $.evolve({ token: emptyToken, error: null }).emit(PairingScreenEvents.Paired()),
      FailedPair: ($, { message }) => $.evolve({ error: message }),
      SucceededFetchAuthInfo: ($, { bootstrapMethods }) => $.evolve({ bootstrapMethods }),
    },
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n.locale);
      const pairing = h.isRunning(PairServer);
      return StandalonePage(h, [
        StandalonePageHeader(h, {
          title: m(msg("Pair with this environment")),
          description: describeAuthGate(model.bootstrapMethods, m),
        }),
        h.form
          .class("mt-6 space-y-4")
          .on("submit", PairingScreenMessage.SubmittedForm())
          .children(
            h.div.class("space-y-2").children(
              h.label
                .attr("for", "pairing-token")
                .class("text-sm font-medium")
                .children(m(msg("Pairing token"))),
              Input(h, {
                value: Redacted.value(model.token),
                disabled: pairing,
                onUpdate: (value) =>
                  PairingScreenMessage.UpdatedToken({ value: Redacted.make(value) }),
              })
                .attr("id", "pairing-token")
                .attr("autocomplete", "off")
                .attr("autocapitalize", "none")
                .attr("autocorrect", "off")
                .attr("spellcheck", "false")
                .attr("placeholder", m(msg("Paste a one-time token or pairing secret")))
                .attr("data-broadcast-field", ""),
            ),
            model.error !== null ? Alert(h, { variant: "error" }).children(m(model.error)) : null,
            h.div.class("flex flex-wrap gap-2").children(
              Button(h, {
                variant: "default",
                size: "sm",
                type: "submit",
                disabled: pairing,
                focusableWhenDisabled: true,
              }).children(pairing ? m(msg("Pairing...")) : m(msg("Continue"))),
              Button(h, {
                variant: "outline",
                size: "sm",
                onPress: PairingScreenMessage.PressedReload(),
                disabled: pairing,
              }).children(m(msg("Reload app"))),
            ),
          ),
        h.div
          .class(
            "mt-6 rounded-lg border border-border/70 bg-background/55 px-3 py-3 text-xs leading-relaxed text-muted-foreground",
          )
          .children(describeSupportedMethods(model.bootstrapMethods, m)),
      ]);
    },
  })
  .pipe(
    Component.provide(PairServer.layer),
    Component.provide(FetchPairingAuthInfo.layer),
    Component.provide(ReloadApp.layer),
  );

/** While a pairing link from the address is checked. */
export const PairingPendingScreen = Html.component({
  name: "PairingPendingScreen",
  model: Schema.Struct({}),
  message: Schema.Never,
  reads: { i18n: I18n },
}).make({
  init: () => ({}),
  update: {},
  view: (h) => {
    const m = messagesFor(h.reads.i18n.locale);
    return StandalonePage(h, [
      StandalonePageHeader(h, {
        title: m(msg("Pairing with this environment")),
        description: m(msg("Validating the pairing link and preparing your session.")),
      }),
    ]);
  },
});
