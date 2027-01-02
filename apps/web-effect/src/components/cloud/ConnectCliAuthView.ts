import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Router from "effect/ui/Router";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import { readConnectAuthorizeRequest } from "@t3tools/shared/connectAuth";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";

import { buildConnectCliClerkAuthorizeUrl } from "../../cloud/hostedApp.ts";
import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import * as CloudAuth from "../../services/CloudAuth.ts";
import { Button } from "../../ui/index.ts";
import { StandalonePage, StandalonePageHeader } from "../auth/standalonePage.ts";
import { cloudAuthSubscription } from "./t3ConnectCommands.ts";

// Port of apps/web/src/components/cloud/ConnectCliAuthSurface.tsx (/connect): `t3 connect` opens
// this page; once signed in it sends the window on to Clerk's authorize URL for the CLI.

const AuthorizeRequest = Schema.Struct({
  state: Schema.String,
  challenge: Schema.String,
  loopbackPort: Schema.Number,
});

const ConnectCliAuthModel = Schema.Struct({
  /** The CLI's request from the link's `#hash`; null once read and missing. */
  request: Schema.NullOr(AuthorizeRequest),
  requestRead: Schema.Boolean,
  auth: Schema.NullOr(CloudAuth.CloudAuthState),
  signInOpened: Schema.Boolean,
  redirecting: Schema.Boolean,
});

export const ConnectCliAuthMessage = UiSchema.TaggedEnum({
  ReceivedCloudAuth: { auth: CloudAuth.CloudAuthState },
  ReadAuthorizeRequest: { request: Schema.NullOr(AuthorizeRequest) },
  PressedSignIn: {},
});
type ConnectCliAuthMessage = typeof ConnectCliAuthMessage.Type;

/** The request `t3 connect` put in the link's hash, which no route field carries. */
export class ReadCliAuthorizeRequest extends Command.Service<ReadCliAuthorizeRequest>()(
  "t3-connect/ReadCliAuthorizeRequest",
  { args: {}, success: ConnectCliAuthMessage },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const router = yield* Router.Router;
      return () =>
        Effect.sync(() =>
          ConnectCliAuthMessage.ReadAuthorizeRequest({
            request: readConnectAuthorizeRequest(new URL(router.location().url, "http://local")),
          }),
        );
    }),
  );
}

/** Sends the window to Clerk's authorize URL for the CLI's loopback login. */
class RedirectToCliAuthorize extends Command.Service<RedirectToCliAuthorize>()(
  "t3-connect/RedirectToCliAuthorize",
  { args: { url: Schema.String } },
) {
  static readonly layer = this.toLayer(
    Effect.succeed(({ url }) => Effect.sync(() => window.location.assign(url))),
  );
}

/**
 * Opens sign-in that lands straight on the CLI's authorize URL (apps/web's
 * connectCliSignInRedirectUrl): a new document, since hash revisits do not reload and Clerk
 * suppresses post-sign-in session updates.
 */
export class OpenCliSignIn extends Command.Service<OpenCliSignIn>()("t3-connect/OpenCliSignIn", {
  args: { request: AuthorizeRequest },
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const auth = yield* CloudAuth.CloudAuth;
      return ({ request }) =>
        auth.openSignInTo(buildConnectCliClerkAuthorizeUrl(request) ?? window.location.href);
    }),
  );
}

type ConnectCliStep = Component.Update<
  typeof ConnectCliAuthModel.Type,
  ConnectCliAuthMessage,
  never,
  {}
>;

/** Signs in, or once signed in sends the window to the CLI's authorize URL. */
const proceed = (
  step: ReturnType<ConnectCliStep["evolve"]>,
  request: typeof AuthorizeRequest.Type | null,
  auth: CloudAuth.CloudAuthState,
) => {
  if (request === null || step.model.redirecting) return step;
  if (auth.status === "signed-out") {
    return step.model.signInOpened
      ? step
      : step.evolve({ signInOpened: true }).run(OpenCliSignIn.make({ request }));
  }
  if (auth.status !== "signed-in") return step;
  const url = buildConnectCliClerkAuthorizeUrl(request);
  return url === null
    ? step
    : step.evolve({ redirecting: true }).run(RedirectToCliAuthorize.make({ url }));
};

export const ConnectCliAuthView = Html.component({
  name: "ConnectCliAuthView",
  model: ConnectCliAuthModel,
  message: ConnectCliAuthMessage,
  reads: { i18n: I18n },
})
  .make({
    init: ($) =>
      $.set({
        request: null,
        requestRead: false,
        auth: null,
        signInOpened: false,
        redirecting: false,
      }).run(ReadCliAuthorizeRequest.make({})),
    subscriptions: () => [
      cloudAuthSubscription("connect-cli-auth", (auth) =>
        ConnectCliAuthMessage.ReceivedCloudAuth({ auth }),
      ),
    ],
    update: {
      ReceivedCloudAuth: ($, { auth }) => proceed($.evolve({ auth }), $.model.request, auth),
      ReadAuthorizeRequest: ($, { request }) =>
        $.model.auth === null
          ? $.evolve({ request, requestRead: true })
          : proceed($.evolve({ request, requestRead: true }), request, $.model.auth),
      PressedSignIn: ($) =>
        $.model.request === null
          ? $.model
          : $.run(OpenCliSignIn.make({ request: $.model.request })),
    },
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n.locale);
      if (model.request === null && model.requestRead) {
        return StandalonePage(h, [
          StandalonePageHeader(h, {
            context: m(msg("Authorization request")),
            title: m(msg("This connect link is incomplete")),
            description: m(
              msg(
                "The link is missing its authorization request. Re-run `t3 connect` in your terminal and open the freshly printed URL.",
              ),
            ),
          }),
        ]);
      }
      const status = model.auth?.status;
      return StandalonePage(h, [
        StandalonePageHeader(h, {
          context: m(msg("Browser authorization")),
          title: m(msg("Connecting your terminal")),
          description:
            status === "signed-in"
              ? m(msg("Redirecting to authorize T3 Connect for your CLI…"))
              : m(msg("Sign in to continue authorizing T3 Connect for your CLI.")),
        }),
        status === "failed" || status === "signed-out"
          ? h.div.class("mt-6").children(
              Button(h, {
                type: "button",
                onPress: ConnectCliAuthMessage.PressedSignIn(),
              }).children(
                // A failed Clerk load retries by reloading the page, as apps/web's retry does.
                status === "failed" ? m(msg("Retry sign-in")) : m(msg("Sign in")),
              ),
            )
          : null,
      ]);
    },
  })
  .pipe(
    Component.provide([
      OpenCliSignIn.layer,
      RedirectToCliAuthorize.layer,
      ReadCliAuthorizeRequest.layer,
    ]),
  );
