import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import * as HtmlSubscription from "effect/ui/html/HtmlSubscription";
import { msg } from "gt-i18n";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import * as DesktopHost from "../../services/DesktopHost.ts";
import { ReadAloud } from "../../services/ReadAloud.ts";
import { Button, Input, Label } from "../../ui/index.ts";
import { openRouterIcon } from "@t3tools/client-runtime/provider-clients";
import { packageIcon } from "./DataSelect.ts";

const Phase = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("idle") }),
  Schema.Struct({ kind: Schema.Literal("starting") }),
  Schema.Struct({ kind: Schema.Literal("waiting"), state: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("code"), state: Schema.String }),
]);

const SignInStatus = Schema.Literals([
  "pending",
  "signed-in",
  "rejected",
  "unavailable",
  "expired",
]);

const OpenRouterSignInMessage = UiSchema.TaggedEnum({
  PressedSignIn: {},
  StartedSignIn: { state: Schema.String, pasteCode: Schema.Boolean },
  FailedStartSignIn: {},
  ReturnedToWindow: {},
  CheckedSignIn: { status: Schema.NullOr(SignInStatus) },
  UpdatedCode: { value: Schema.String },
  SubmittedCode: {},
  FinishedCode: { error: Schema.NullOr(Schema.String) },
});

const OpenRouterSignInEvents = UiSchema.TaggedEnum({ SignedIn: {} });

/** Starts signing in and opens OpenRouter: in the browser from the desktop app, else a new tab. */
class StartSignIn extends Command.Service<StartSignIn>()("t3/settings/StartOpenRouterSignIn", {
  args: { environmentId: EnvironmentId },
  success: OpenRouterSignInMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const readAloud = yield* ReadAloud;
      const host = yield* DesktopHost.DesktopHost;
      return ({ environmentId }) =>
        readAloud.startOpenRouterSignIn(environmentId).pipe(
          Effect.tap(({ authorizationUrl }) =>
            host.openExternal(authorizationUrl).pipe(
              Effect.orElseSucceed(() => false),
              Effect.tap((opened) =>
                // On the web there is no desktop bridge: the link opens in a new tab.
                opened
                  ? Effect.void
                  : Effect.sync(() => {
                      globalThis.open?.(authorizationUrl, "_blank", "noopener,noreferrer");
                    }),
              ),
            ),
          ),
          Effect.match({
            onSuccess: ({ state, pasteCode }) =>
              OpenRouterSignInMessage.StartedSignIn({ state, pasteCode }),
            onFailure: () => OpenRouterSignInMessage.FailedStartSignIn(),
          }),
        );
    }),
  );
}

/** Asks about this sign-in, not whether a key exists, so replacing a saved key works too. */
class CheckSignIn extends Command.Service<CheckSignIn>()("t3/settings/CheckOpenRouterSignIn", {
  args: { environmentId: EnvironmentId, state: Schema.String },
  success: OpenRouterSignInMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const readAloud = yield* ReadAloud;
      return ({ environmentId, state }) =>
        typeof document !== "undefined" && document.visibilityState !== "visible"
          ? Effect.succeed(OpenRouterSignInMessage.CheckedSignIn({ status: "pending" }))
          : readAloud.openRouterSignInStatus(environmentId, state).pipe(
              Effect.match({
                onSuccess: (status) => OpenRouterSignInMessage.CheckedSignIn({ status }),
                // Checked again the next time this window comes back.
                onFailure: () => OpenRouterSignInMessage.CheckedSignIn({ status: null }),
              }),
            );
    }),
  );
}

class FinishSignIn extends Command.Service<FinishSignIn>()("t3/settings/FinishOpenRouterSignIn", {
  args: { environmentId: EnvironmentId, state: Schema.String, code: Schema.String },
  success: OpenRouterSignInMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const readAloud = yield* ReadAloud;
      return ({ environmentId, state, code }) =>
        readAloud.finishOpenRouterSignIn(environmentId, state, code).pipe(
          Effect.match({
            onSuccess: () => OpenRouterSignInMessage.FinishedCode({ error: null }),
            onFailure: (error) => OpenRouterSignInMessage.FinishedCode({ error: error.message }),
          }),
        );
    }),
  );
}

/**
 * apps/web's OpenRouterSignIn: signs in with OpenRouter, which creates a key for the environment.
 * OpenRouter returns to the environment when it can; otherwise it shows a code to paste here.
 */
export const OpenRouterSignIn = Html.component({
  name: "OpenRouterSignIn",
  props: Schema.Struct({ environmentId: EnvironmentId, disabled: Schema.Boolean }),
  model: Schema.Struct({
    phase: Phase,
    code: Schema.String,
    error: Schema.String,
    checking: Schema.Boolean,
  }),
  message: OpenRouterSignInMessage,
  events: OpenRouterSignInEvents,
  reads: { i18n: I18n },
  restore: false,
})
  .make({
    init: () => ({ phase: { kind: "idle" as const }, code: "", error: "", checking: false }),
    update: {
      PressedSignIn: ($) =>
        $.evolve({ error: "", phase: { kind: "starting" as const } }).run(
          StartSignIn.make({ environmentId: $.props.environmentId }),
        ),
      StartedSignIn: ($, { state, pasteCode }) =>
        $.evolve({ phase: pasteCode ? { kind: "code", state } : { kind: "waiting", state } }),
      FailedStartSignIn: ($) =>
        $.evolve({
          phase: { kind: "idle" as const },
          error: messagesFor($.reads.i18n.locale)(
            msg("Couldn’t start signing in with OpenRouter. Try again."),
          ),
        }),
      ReturnedToWindow: ($) => {
        const { phase } = $.model;
        if (phase.kind !== "waiting" || $.model.checking) return $;
        return $.evolve({ checking: true }).run(
          CheckSignIn.make({ environmentId: $.props.environmentId, state: phase.state }),
        );
      },
      CheckedSignIn: ($, { status }) => {
        const step = $.evolve({ checking: false });
        if (status === null || status === "pending") return step;
        if (status === "signed-in") return step.emit(OpenRouterSignInEvents.SignedIn());
        const m = messagesFor($.reads.i18n.locale);
        return step.evolve({
          phase: { kind: "idle" as const },
          error:
            status === "rejected"
              ? m(msg("OpenRouter didn’t accept this sign-in. Sign in again."))
              : status === "unavailable"
                ? m(msg("Couldn’t reach OpenRouter. Try again."))
                : m(msg("This OpenRouter sign-in expired. Sign in again.")),
        });
      },
      UpdatedCode: ($, { value }) => $.evolve({ code: value }),
      SubmittedCode: ($) => {
        const { phase } = $.model;
        const code = $.model.code.trim();
        if (phase.kind !== "code" || code === "") return $;
        return $.evolve({ error: "" }).run(
          FinishSignIn.make({ environmentId: $.props.environmentId, state: phase.state, code }),
        );
      },
      FinishedCode: ($, { error }) =>
        error === null
          ? $.emit(OpenRouterSignInEvents.SignedIn())
          : $.evolve({
              error:
                error ||
                messagesFor($.reads.i18n.locale)(
                  msg("OpenRouter didn’t accept this code. Sign in again."),
                ),
            }),
    },
    // OpenRouter finishes in another tab or the system browser; coming back is when it may have.
    subscriptions: ({ model }) =>
      model.phase.kind === "waiting"
        ? [
            HtmlSubscription.onWindow("focus", () => OpenRouterSignInMessage.ReturnedToWindow()),
            HtmlSubscription.onCustomEvent("visibilitychange", () =>
              OpenRouterSignInMessage.ReturnedToWindow(),
            ),
          ]
        : [],
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n.locale);
      const { phase } = model;
      const { disabled } = h.props;
      const error =
        model.error === ""
          ? null
          : h.p.attr("role", "alert").class("text-sm text-destructive").children(model.error);
      // Separates signing in from the key field below it, the other way to set up OpenRouter.
      const orPasteKey = h.p
        .class(
          "flex items-center gap-3 text-xs text-muted-foreground before:h-px before:flex-1 before:bg-border after:h-px after:flex-1 after:bg-border",
        )
        .children(m(msg("or paste an API key")));
      if (phase.kind === "code") {
        return h.form
          .class("grid gap-2")
          .on("submit", () => OpenRouterSignInMessage.SubmittedCode(), { preventDefault: true })
          .children(
            Label(h)
              .attr("for", "openrouter-sign-in-code")
              .children(m(msg("Code from OpenRouter"))),
            h.div.class("flex gap-2").children(
              Input(h, {
                value: model.code,
                disabled,
                onUpdate: (value) => OpenRouterSignInMessage.UpdatedCode({ value }),
              })
                .attr("id", "openrouter-sign-in-code")
                .attr("autocomplete", "off")
                .attr("spellcheck", "false"),
              Button(h, {
                variant: "outline",
                type: "submit",
                disabled: disabled || model.code.trim() === "",
              }).children(m(msg("Finish"))),
            ),
            error,
            orPasteKey,
          );
      }
      return h.div.class("grid gap-3").children(
        h.div.class("flex flex-wrap items-center gap-x-3 gap-y-1.5").children(
          Button(h, {
            variant: "outline",
            disabled: disabled || phase.kind === "starting",
            onPress: OpenRouterSignInMessage.PressedSignIn(),
          }).children(
            packageIcon(h, openRouterIcon),
            phase.kind === "waiting" ? m(msg("Sign in again")) : m(msg("Sign in with OpenRouter")),
          ),
          phase.kind === "waiting" &&
            h.p
              .attr("role", "status")
              .class("text-sm text-muted-foreground")
              .children(m(msg("Finish signing in on OpenRouter, then come back here."))),
        ),
        error,
        orPasteKey,
      );
    },
  })
  .pipe(Component.provide([StartSignIn.layer, CheckSignIn.layer, FinishSignIn.layer]));
