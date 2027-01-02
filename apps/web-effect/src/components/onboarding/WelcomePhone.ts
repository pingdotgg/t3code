import type * as View from "effect/ui/View";
import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Router from "effect/ui/Router";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { msg } from "gt-i18n";
import { Check, ChevronDown, Smartphone } from "lucide";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { AppRoute } from "../../routes.ts";
import * as CloudAuth from "../../services/CloudAuth.ts";
import { Button, LucideIcon, QrCode } from "../../ui/index.ts";
import {
  GetConnectAccess,
  WatchCloudLinkState,
  primaryEnvironmentSubscription,
} from "../auth/connectGate.ts";
import { OpenCloudSignIn, cloudAuthSubscription } from "../cloud/t3ConnectCommands.ts";
import { welcomeOffersPhone } from "./welcomeLogic.ts";

// apps/web's welcome PhoneSection: the phone joins by signing in to T3 Connect, which shares the
// primary computer. A build without T3 Connect, no relay access, or a policy that turns T3
// Connect or remote clients off gets no Phone section (apps/web's welcomeOffersPhone).

// apps/web/src/branding.ts MOBILE_APP_URL: one link that opens the store matching the phone.
const MOBILE_APP_URL = "https://t3.codes/mobile";

const WelcomePhoneModel = Schema.Struct({
  environmentId: Schema.NullOr(EnvironmentId),
  auth: Schema.NullOr(CloudAuth.CloudAuthState),
  open: Schema.Boolean,
});

const WelcomePhoneMessage = UiSchema.TaggedEnum({
  ReceivedPrimaryEnvironment: { environmentId: EnvironmentId },
  ReceivedCloudAuth: { auth: CloudAuth.CloudAuthState },
  ToggledPhone: {},
  PressedSignIn: {},
  PressedOpenSharingSettings: {},
});
type WelcomePhoneMessage = typeof WelcomePhoneMessage.Type;

export const WelcomePhone = Html.component({
  name: "WelcomePhone",
  /** Whether the page sets up the primary, the computer the phone would join. */
  props: Schema.Struct({ isPrimary: Schema.Boolean }),
  model: WelcomePhoneModel,
  message: WelcomePhoneMessage,
  reads: { i18n: I18n },
  queries: {
    access: {
      query: GetConnectAccess,
      args: ({ model }) =>
        model.environmentId === null || model.auth?.status === "disabled"
          ? undefined
          : { environmentId: model.environmentId },
    },
    link: {
      query: WatchCloudLinkState,
      // The server rechecks the tunnel every 30 s; read its latest result while this shows.
      args: ({ model, queries }) =>
        model.environmentId === null ||
        !AsyncResult.isSuccess(queries.access) ||
        !queries.access.value.canReadRelay
          ? undefined
          : { environmentId: model.environmentId, pollSeconds: 30 },
    },
  },
})
  .make({
    init: () => ({ environmentId: null, auth: null, open: false }),
    subscriptions: () => [
      cloudAuthSubscription("welcome-phone-auth", (auth) =>
        WelcomePhoneMessage.ReceivedCloudAuth({ auth }),
      ),
      primaryEnvironmentSubscription("welcome-phone-primary", (environmentId) =>
        WelcomePhoneMessage.ReceivedPrimaryEnvironment({ environmentId }),
      ),
    ],
    update: {
      ReceivedPrimaryEnvironment: ($, { environmentId }) => $.evolve({ environmentId }),
      ReceivedCloudAuth: ($, { auth }) => $.evolve({ auth }),
      ToggledPhone: ($) => $.evolve({ open: (open) => !open }),
      PressedSignIn: ($) => $.run(OpenCloudSignIn.make({})),
      PressedOpenSharingSettings: ($) =>
        $.run(
          Router.push(AppRoute, AppRoute.SettingsSection({ params: { section: "access" } })).pipe(
            Command.asNoop,
          ),
        ),
    },
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n.locale);
      const access = h.queries.access;
      const auth = model.auth;
      // Nothing to offer renders an empty node; a view always returns one.
      const none = h.div.class("contents");
      if (auth === null || auth.status === "disabled" || !AsyncResult.isSuccess(access)) {
        return none;
      }
      const offered = welcomeOffersPhone({
        isPrimary: h.props.isPrimary,
        canShare: access.value.canReadRelay && access.value.canWriteRelay,
        policy: access.value.managedPolicy ?? undefined,
      });
      if (!offered) return none;
      const settingsLink = (label: string) =>
        Button(h, {
          variant: "outline",
          size: "xs",
          onPress: WelcomePhoneMessage.PressedOpenSharingSettings(),
        }).children(label);
      const text = (copy: string) => h.p.class("text-sm text-foreground").children(copy);
      const link = h.queries.link;
      const signedIn = auth.status === "signed-in";
      const linkState = AsyncResult.isSuccess(link) ? link.value : null;
      // The phone reaches this computer through its tunnel; older servers leave that flag out.
      const shared =
        linkState !== null &&
        linkState.linked &&
        linkState.linkRevoked !== true &&
        linkState.cloudUserId === auth.account?.accountId &&
        linkState.managedTunnelActive !== false;
      const reachability = shared ? linkState.reachability?.status : undefined;
      const connectStep = !signedIn
        ? [
            text(m(msg("Sign in to T3 Connect here, then in the app with the same account."))),
            Button(h, {
              variant: "outline",
              size: "xs",
              disabled: auth.status === "loading",
              onPress: WelcomePhoneMessage.PressedSignIn(),
            }).children(
              auth.status === "failed" ? m(msg("Retry sign-in")) : m(msg("Sign in to T3 Connect")),
            ),
          ]
        : linkState === null && link.waiting
          ? [h.p.class("text-sm text-muted-foreground").children(m(msg("Checking T3 Connect…")))]
          : AsyncResult.isFailure(link)
            ? [
                text(m(msg("Could not check T3 Connect."))),
                settingsLink(m(msg("Check T3 Connect"))),
              ]
            : reachability === "reachable"
              ? [
                  h.p
                    .class("flex gap-1.5 text-sm text-foreground")
                    .children(
                      LucideIcon(h, Check, { size: 16 }).attr(
                        "class",
                        "mt-0.5 shrink-0 text-success-foreground",
                      ),
                      m(
                        msg(
                          "Your phone can reach this computer. Sign in to the app with the same account.",
                        ),
                      ),
                    ),
                ]
              : shared && reachability === undefined
                ? [
                    text(
                      m(
                        msg(
                          "T3 Connect is on for this computer. Sign in to the app with the same account.",
                        ),
                      ),
                    ),
                  ]
                : [
                    // Signing in alone does not share this computer, for example after "Not now".
                    text(
                      shared
                        ? m(msg("T3 Connect is on, but the app cannot reach this computer."))
                        : m(msg("Signed in. Share this computer so the app can reach it.")),
                    ),
                    settingsLink(shared ? m(msg("Check T3 Connect")) : m(msg("Set up T3 Connect"))),
                  ];
      const step = <C extends View.Children<WelcomePhoneMessage>>(number: number, children: C) =>
        h.li
          .class("flex gap-3")
          .children(
            h.span
              .class("w-3 shrink-0 text-sm text-muted-foreground tabular-nums")
              .children(String(number)),
            h.div.class("flex min-w-0 flex-col items-start gap-2").children(children),
          );
      const title = m(msg("Phone"));
      return h.section
        .attr("aria-label", title)
        .class("grid gap-x-10 border-b border-border/60 py-4 sm:grid-cols-[6rem_minmax(0,1fr)]")
        .children(
          h.h2.class("text-sm leading-10 text-muted-foreground").children(title),
          h.div.class("min-w-0").children(
            h.div.class("flex min-h-10 items-center gap-3 py-1").children(
              h.span
                .class("flex size-5 shrink-0 items-center justify-center text-muted-foreground")
                .children(LucideIcon(h, Smartphone, { size: 16 })),
              h.span
                .class("min-w-0 flex-1 text-sm font-medium text-foreground")
                .children(m(msg("Use T3 Code on your phone"))),
              Button(h, {
                variant: "ghost-muted",
                size: "xs",
                onPress: WelcomePhoneMessage.ToggledPhone(),
              })
                .attr("aria-expanded", model.open ? "true" : "false")
                .children(
                  model.open ? m(msg("Hide")) : m(msg("Set up")),
                  LucideIcon(h, ChevronDown, { size: 14 }).attr(
                    "class",
                    model.open ? "rotate-180" : "",
                  ),
                ),
            ),
            model.open
              ? h.div.class("flex items-center gap-8 pt-2 pb-3 pl-8").children(
                  h.ol
                    .class("min-w-0 flex-1 space-y-5")
                    .children(
                      step(1, [text(m(msg("Scan with your phone to get the app.")))]),
                      step(2, connectStep),
                    ),
                  h.div.class("shrink-0 rounded-lg bg-white p-1.5").children(
                    QrCode(h, {
                      value: MOBILE_APP_URL,
                      size: 124,
                      level: "M",
                      marginSize: 2,
                      title: m(msg("T3 Code app for iPhone and Android")),
                    }),
                  ),
                )
              : null,
          ),
        );
    },
  })
  .pipe(
    Component.provide([GetConnectAccess.layer, WatchCloudLinkState.layer, OpenCloudSignIn.layer]),
  );
