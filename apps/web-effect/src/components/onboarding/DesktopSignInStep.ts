import { managedCapabilityDenial } from "@t3tools/client-runtime/contract-labels";
import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { FingerprintPattern, Mail } from "lucide";
import { msg } from "gt-i18n";

import { hasCloudPublicConfig } from "../../cloud/publicConfig.ts";
import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { isElectron } from "../../lib/desktop.ts";
import { storedJson } from "../../lib/storage.ts";
import * as CloudAuth from "../../services/CloudAuth.ts";
import * as OnboardingApi from "../../services/OnboardingApi.ts";
import * as ServerConfig from "../../services/ServerConfig.ts";
import { Button, InlineButton, LucideIcon, Toast } from "../../ui/index.ts";
import { cloudAuthSubscription } from "../cloud/t3ConnectCommands.ts";
import { Icons } from "../Icons.ts";

// apps/web's DesktopSignInStep: the first step of desktop setup, an optional T3 Connect sign-in
// before agent setup. It shows only while a fresh desktop install is signed out of a configured,
// allowed Connect; in every other case, and after Skip or a sign-in, it passes to agent setup.

export const desktopSignInSkipped = storedJson(
  "t3code:desktop-welcome-sign-in-skipped:v1",
  Schema.Boolean,
);

export const DesktopSignInModel = Schema.Struct({
  auth: Schema.NullOr(CloudAuth.CloudAuthState),
  /** Whether onboarding finished and Connect is allowed, once read. */
  checked: Schema.NullOr(Schema.Struct({ done: Schema.Boolean, denied: Schema.Boolean })),
  skipped: Schema.Boolean,
  /** What Clerk turns on, once it loaded; the likely rows show disabled until then. */
  methods: Schema.NullOr(Schema.Array(CloudAuth.SignInMethod)),
  likely: Schema.Array(CloudAuth.SignInMethod),
  /** One sign-in at a time: the desktop OAuth transport keeps one attempt per window. */
  busy: Schema.Boolean,
  /** Skip and each new attempt retire older attempts, which then show no error. */
  attempt: Schema.Number,
  passed: Schema.Boolean,
});
type Model = typeof DesktopSignInModel.Type;

export const DesktopSignInStepMessage = UiSchema.TaggedEnum({
  ReceivedAuth: { auth: CloudAuth.CloudAuthState },
  Checked: { done: Schema.Boolean, denied: Schema.Boolean },
  LoadedLikely: { methods: Schema.Array(CloudAuth.SignInMethod) },
  LoadedMethods: { methods: Schema.Array(CloudAuth.SignInMethod) },
  PressedMethod: { method: CloudAuth.SignInMethod },
  FinishedSignIn: { attempt: Schema.Number, failed: Schema.Boolean },
  PressedSkip: {},
});
const Msg = DesktopSignInStepMessage;

export const DesktopSignInStepEvents = UiSchema.TaggedEnum({ Passed: {} });

class CheckSignInStep extends Command.Service<CheckSignInStep>()("onboarding/CheckSignInStep", {
  args: {},
  success: DesktopSignInStepMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const onboarding = yield* Effect.serviceOption(OnboardingApi.OnboardingApi);
      const config = yield* Effect.serviceOption(ServerConfig.ServerConfig);
      return () =>
        Effect.gen(function* () {
          const done = Option.isSome(onboarding)
            ? yield* onboarding.value.onboardingCompleted
            : true;
          const policy = Option.isSome(config)
            ? Option.getOrUndefined(yield* Stream.runHead(config.value.config))?.managedPolicy
            : undefined;
          return Msg.Checked({
            done,
            denied: managedCapabilityDenial(policy ?? undefined, "connect") !== undefined,
          });
        }).pipe(Effect.orElseSucceed(() => Msg.Checked({ done: true, denied: false })));
    }),
  );
}

class LoadSignInMethods extends Command.Service<LoadSignInMethods>()(
  "onboarding/LoadSignInMethods",
  { args: { likely: Schema.Boolean }, success: DesktopSignInStepMessage },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      Effect.service(CloudAuth.CloudAuth),
      (auth) =>
        ({ likely }) =>
          likely
            ? Effect.map(auth.likelySignInMethods, (methods) => Msg.LoadedLikely({ methods }))
            : Effect.map(auth.signInMethods, (methods) => Msg.LoadedMethods({ methods })),
    ),
  );
}

class SignIn extends Command.Service<SignIn>()("onboarding/DesktopSignIn", {
  args: { method: CloudAuth.SignInMethod, attempt: Schema.Number },
  success: DesktopSignInStepMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      Effect.service(CloudAuth.CloudAuth),
      (auth) =>
        ({ method, attempt }) =>
          auth.signInWith(method).pipe(
            Effect.as(Msg.FinishedSignIn({ attempt, failed: false })),
            Effect.catch((error) =>
              Effect.succeed(Msg.FinishedSignIn({ attempt, failed: !error.cancelled })),
            ),
          ),
    ),
  );
}

class RememberSkip extends Command.Service<RememberSkip>()("onboarding/RememberSignInSkip", {
  args: {},
  success: Component.Noop,
}) {
  // Skip works even when storage refuses the write; storing it only spares the next launch.
  static readonly layer = this.toLayer(
    Effect.succeed(() => Effect.as(desktopSignInSkipped.set(true), Component.noop)),
  );
}

const passes = (model: Model, enabled: boolean) =>
  !model.passed && gateOf(model, enabled) === "pass";

/**
 * Whether the step passes to agent setup, shows, or waits on what it reads. `offered`: this is
 * the desktop app with T3 Connect configured.
 */
export const gateOf = (
  model: Model,
  enabled: boolean,
  offered = isElectron && hasCloudPublicConfig(),
): "pass" | "show" | "wait" => {
  if (!enabled || !offered || model.skipped) return "pass";
  if (model.checked === null) return "wait";
  if (model.checked.done || model.checked.denied) return "pass";
  const status = model.auth?.status ?? "loading";
  // Pending sessions count as signed in, as in Connect setup; a failed Clerk leaves nothing.
  if (status === "signed-in" || status === "failed" || status === "disabled") return "pass";
  return status === "signed-out" && model.methods?.length === 0 ? "pass" : "show";
};

export const DesktopSignInStep = Html.component({
  name: "DesktopSignInStep",
  props: Schema.Struct({
    /** False for a shortcut into one part of setup, such as importing projects. */
    enabled: Schema.Boolean,
  }),
  model: DesktopSignInModel,
  message: DesktopSignInStepMessage,
  events: DesktopSignInStepEvents,
  reads: { i18n: I18n },
  restore: false,
})
  .make({
    init: ($) => {
      const model: Model = {
        auth: null,
        checked: null,
        skipped: desktopSignInSkipped.readOr(false),
        methods: null,
        likely: [],
        busy: false,
        attempt: 0,
        passed: false,
      };
      return gateOf(model, $.props.enabled) === "pass"
        ? $.set({ ...model, passed: true }).emit(DesktopSignInStepEvents.Passed())
        : $.set(model).run(CheckSignInStep.make({}), LoadSignInMethods.make({ likely: true }));
    },
    update: {
      ReceivedAuth: ($, { auth }) => {
        const step = $.evolve({ auth });
        const loading =
          auth.status === "signed-out" && $.model.methods === null
            ? step.run(LoadSignInMethods.make({ likely: false }))
            : step;
        return passes({ ...$.model, auth }, $.props.enabled)
          ? loading.evolve({ passed: true }).emit(DesktopSignInStepEvents.Passed())
          : loading;
      },
      Checked: ($, { done, denied }) => {
        const checked = { done, denied };
        const step = $.evolve({ checked });
        return passes({ ...$.model, checked }, $.props.enabled)
          ? step.evolve({ passed: true }).emit(DesktopSignInStepEvents.Passed())
          : step;
      },
      LoadedLikely: ($, { methods }) => $.evolve({ likely: methods }),
      LoadedMethods: ($, { methods }) => {
        const step = $.evolve({ methods });
        return passes({ ...$.model, methods }, $.props.enabled)
          ? step.evolve({ passed: true }).emit(DesktopSignInStepEvents.Passed())
          : step;
      },
      PressedMethod: ($, { method }) => {
        if ($.model.busy || $.model.methods === null) return $;
        const attempt = $.model.attempt + 1;
        // Clerk's email modal is its own flow, so the rows stay free.
        return $.evolve({ attempt, busy: method !== "email" }).run(
          SignIn.make({ method, attempt }),
        );
      },
      FinishedSignIn: ($, { attempt, failed }) => {
        if (attempt !== $.model.attempt) return $;
        const step = $.evolve({ busy: false });
        if (!failed) return step;
        const m = messagesFor($.reads.i18n.locale);
        return step.send(
          Toast.Owner,
          Toast.add({
            id: "desktop-sign-in",
            variant: "error",
            title: m(msg("Could not sign in")),
            description: m(msg("Try again, or skip for now.")),
          }),
        );
      },
      PressedSkip: ($) =>
        $.evolve({ skipped: true, attempt: (attempt) => attempt + 1, busy: false, passed: true })
          .run(RememberSkip.make({}))
          .emit(DesktopSignInStepEvents.Passed()),
    },
    subscriptions: ({ props, model }) => [
      props.enabled &&
        !model.passed &&
        hasCloudPublicConfig() &&
        cloudAuthSubscription("desktop-sign-in-auth", (auth) => Msg.ReceivedAuth({ auth })),
    ],
    view: (h, model) => {
      if (model.passed || gateOf(model, h.props.enabled) !== "show") return h.div.class("contents");
      const m = messagesFor(h.reads.i18n.locale);
      const loading = model.methods === null;
      const rows = model.methods ?? model.likely;
      const label = {
        github: m(msg("Sign in with GitHub")),
        google: m(msg("Sign in with Google")),
        email: m(msg("Sign in with email")),
        passkey: m(msg("Sign in with a passkey")),
      } satisfies Record<CloudAuth.SignInMethod, string>;
      const icon = (method: CloudAuth.SignInMethod) =>
        method === "github"
          ? Icons.github(h)
          : method === "google"
            ? Icons.google(h)
            : LucideIcon(h, method === "email" ? Mail : FingerprintPattern, { size: 16 }).attr(
                "aria-hidden",
                "true",
              );
      return h.main
        .attr("aria-label", m(msg("Welcome")))
        .class("flex h-dvh min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background")
        .children(
          // The desktop window only moves where CSS opts in, so keep a titlebar strip.
          h.div.class("drag-region h-[52px] shrink-0"),
          // Short windows tighten spacing so Skip stays in view at the minimum window size.
          h.div
            .class(
              "scrollbar-gutter-both flex min-h-0 flex-1 overflow-y-auto px-5 pt-3 pb-10 [@media(max-height:30rem)]:pt-1 [@media(max-height:30rem)]:pb-3",
            )
            .children(
              h.div.class("m-auto w-full max-w-98").children(
                h.h1
                  .class("text-3xl font-semibold tracking-tight text-foreground")
                  .children(m(msg("Welcome to T3 Code"))),
                h.p
                  .class("mt-2.5 text-sm text-muted-foreground [@media(max-height:30rem)]:mt-1.5")
                  .children(m(msg("Sign in below for the best experience"))),
                h.div
                  .attr("aria-busy", loading || model.busy ? "true" : "false")
                  .class(
                    "mt-6 grid gap-2 [@media(max-height:30rem)]:mt-3 [@media(max-height:30rem)]:gap-1.5",
                  )
                  .children(
                    rows.map((method) =>
                      Button(h, {
                        variant: "outline",
                        size: "lg",
                        disabled: loading || model.busy,
                        onPress: Msg.PressedMethod({ method }),
                      })
                        .key(method)
                        .children(
                          h.span.class("mr-1 flex").children(icon(method)),
                          h.span.class("flex-1 text-start").children(label[method]),
                        ),
                    ),
                  ),
                h.div
                  .class("mt-2 flex justify-center text-sm [@media(max-height:30rem)]:mt-0.5")
                  .children(
                    InlineButton(h, { tone: "muted", onPress: Msg.PressedSkip() }).children(
                      // Always underlined; the span also gives Skip its 44px target.
                      h.span
                        .class(
                          "flex min-h-11 items-center px-3 underline decoration-current/50 underline-offset-2 [@media(max-height:30rem)]:min-h-9",
                        )
                        .children(m(msg("Skip for now"))),
                    ),
                  ),
              ),
            ),
        );
    },
  })
  .pipe(
    Component.provide([
      CheckSignInStep.layer,
      LoadSignInMethods.layer,
      SignIn.layer,
      RememberSkip.layer,
    ]),
  );
