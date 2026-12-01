import { Command, Component, UiSchema } from "@effect/ui";
import { Html } from "@effect/ui/html";
import { ProviderThreadId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import * as ThreadApi from "../../services/ThreadApi.ts";
import { Button, Dialog, InlineButton, Input } from "../../ui/index.ts";

const Phase = Schema.Literals(["idle", "starting", "ready", "finishing", "failed", "signedIn"]);

const McpSignInMessage = UiSchema.TaggedEnum({
  PressedSignIn: {},
  Started: { url: Schema.NullOr(Schema.String) },
  Failed: { message: Schema.String },
  Finished: {},
  UpdatedCallbackUrl: { value: Schema.String },
  SubmittedCallbackUrl: {},
  PressedOpenPage: {},
  PressedCopyLink: {},
  Closed: {},
});

const props = Schema.Struct({
  server: Schema.String,
  threadId: ThreadId,
  providerThreadId: ProviderThreadId,
});

class StartSignIn extends Command.Service<StartSignIn>()("t3/thread/McpSignInStart", {
  args: props.fields,
  success: McpSignInMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ThreadApi.ThreadApi;
      return (input) =>
        api.mcpSignInStart(input).pipe(
          Effect.match({
            onSuccess: (result) => McpSignInMessage.Started({ url: result.authorizationUrl }),
            onFailure: (error) =>
              McpSignInMessage.Failed({ message: ThreadApi.threadApiErrorText(error) }),
          }),
        );
    }),
  );
}

class CompleteSignIn extends Command.Service<CompleteSignIn>()("t3/thread/McpSignInComplete", {
  args: { ...props.fields, callbackUrl: Schema.String },
  success: McpSignInMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ThreadApi.ThreadApi;
      return (input) =>
        api.mcpSignInComplete(input).pipe(
          Effect.match({
            onSuccess: () => McpSignInMessage.Finished(),
            onFailure: (error) =>
              McpSignInMessage.Failed({ message: ThreadApi.threadApiErrorText(error) }),
          }),
        );
    }),
  );
}

const OpenPage = Command.make(
  "t3/thread/McpSignInOpenPage",
  { args: { url: Schema.String } },
  ({ url }) =>
    Effect.sync(() => {
      window.open(url, "_blank", "noopener,noreferrer");
      return Component.noop;
    }),
);

const CopyLink = Command.make(
  "t3/thread/McpSignInCopyLink",
  { args: { url: Schema.String } },
  ({ url }) =>
    Effect.promise(() => navigator.clipboard.writeText(url).catch(() => undefined)).pipe(
      Effect.as(Component.noop),
    ),
);

/**
 * apps/web McpSignInAction: signs an MCP server in from the notice that says it needs one. The
 * user approves in a browser, then pastes back the address it lands on, which is often a
 * localhost page on another machine.
 */
export const McpSignIn = Html.component({
  name: "McpSignIn",
  props,
  model: Schema.Struct({
    phase: Phase,
    url: Schema.NullOr(Schema.String),
    message: Schema.String,
    callbackUrl: Schema.String,
  }),
  message: McpSignInMessage,
  reads: { i18n: { owner: I18n, optional: true } },
})
  .make({
    init: () => ({ phase: "idle" as const, url: null, message: "", callbackUrl: "" }),
    update: {
      PressedSignIn: ($) =>
        $.evolve({ phase: () => "starting" as const, url: () => null, callbackUrl: () => "" }).run(
          StartSignIn.make({ ...$.props }),
        ),
      Started: ($, { url }) =>
        $.model.phase !== "starting"
          ? $
          : url === null
            ? $.evolve({ phase: () => "signedIn" as const })
            : $.evolve({ phase: () => "ready" as const, url: () => url }),
      Failed: ($, { message }) =>
        $.model.phase === "starting" || $.model.phase === "finishing"
          ? $.evolve({ phase: () => "failed" as const, message: () => message })
          : $,
      Finished: ($) =>
        $.model.phase === "finishing" ? $.evolve({ phase: () => "signedIn" as const }) : $,
      UpdatedCallbackUrl: ($, { value }) => $.evolve({ callbackUrl: () => value }),
      SubmittedCallbackUrl: ($) => {
        const callbackUrl = $.model.callbackUrl.trim();
        if (callbackUrl.length === 0 || $.model.url === null) return $;
        return $.evolve({ phase: () => "finishing" as const }).run(
          CompleteSignIn.make({ ...$.props, callbackUrl }),
        );
      },
      PressedOpenPage: ($) => ($.model.url ? $.run(OpenPage.make({ url: $.model.url })) : $),
      PressedCopyLink: ($) => ($.model.url ? $.run(CopyLink.make({ url: $.model.url })) : $),
      Closed: ($) => $.evolve({ phase: () => "idle" as const }),
    },
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n?.locale);
      const { server } = h.props;
      if (model.phase === "signedIn") {
        return h.span
          .class("shrink-0 text-sm text-success-foreground")
          .children(m(msg("Signed in")));
      }
      const open = model.phase !== "idle";
      return h.span.class("contents").children(
        InlineButton(h, { onPress: McpSignInMessage.PressedSignIn() })
          .attr("aria-label", m(msg("Sign in to {server}", { server })))
          .class("shrink-0")
          .children(m(msg("Sign in"))),
        open &&
          Dialog.Root(h, {
            key: "mcp-sign-in",
            props: { open: true },
            onEmit: Dialog.events(h, { onClose: () => McpSignInMessage.Closed() }),
            view: (dialog) =>
              Dialog.Content(h, dialog, {
                size: "default",
                children: [
                  h.form
                    .on("submit", () => McpSignInMessage.SubmittedCallbackUrl(), {
                      preventDefault: true,
                    })
                    .children(
                      Dialog.Header(h).children(
                        Dialog.Title(h, dialog).children(m(msg("Sign in to {server}", { server }))),
                        Dialog.Description(h, dialog).children(
                          m(
                            msg(
                              "Approve access in your browser. It then opens a page that may not load: copy that page's address and paste it here.",
                            ),
                          ),
                        ),
                      ),
                      Dialog.Panel(h).children(
                        model.phase === "starting" &&
                          h.p
                            .class("text-sm text-muted-foreground")
                            .children(m(msg("Starting the sign-in…"))),
                        model.url !== null &&
                          h.div.class("grid gap-4").children(
                            h.div.class("flex flex-wrap gap-2").children(
                              Button(h, {
                                variant: "outline",
                                size: "sm",
                                onPress: McpSignInMessage.PressedOpenPage(),
                              }).children(m(msg("Open sign-in page"))),
                              Button(h, {
                                variant: "ghost",
                                size: "sm",
                                onPress: McpSignInMessage.PressedCopyLink(),
                              }).children(m(msg("Copy link"))),
                            ),
                            h.label.class("grid gap-1.5 text-sm").children(
                              m(msg("Address of the page your browser opened")),
                              Input(h, {
                                value: model.callbackUrl,
                                disabled: model.phase === "finishing",
                                onUpdate: (value) => McpSignInMessage.UpdatedCallbackUrl({ value }),
                              })
                                .attr("inputmode", "url")
                                .attr("autocomplete", "off")
                                .attr("spellcheck", "false")
                                .attr("maxlength", "16384"),
                            ),
                          ),
                        model.phase === "failed" &&
                          h.p
                            .attr("role", "alert")
                            .class("mt-3 text-sm text-destructive-foreground")
                            .children(model.message),
                      ),
                      Dialog.Footer(h).children(
                        Button(h, {
                          variant: "outline",
                          size: "sm",
                          onPress: McpSignInMessage.Closed(),
                        }).children(m(msg("Cancel"))),
                        model.url === null && model.phase === "failed"
                          ? Button(h, {
                              size: "sm",
                              onPress: McpSignInMessage.PressedSignIn(),
                            }).children(m(msg("Try again")))
                          : Button(h, {
                              size: "sm",
                              type: "submit",
                              disabled:
                                model.url === null ||
                                model.phase === "finishing" ||
                                model.callbackUrl.trim().length === 0,
                            }).children(m(msg("Finish sign-in"))),
                      ),
                    ),
                ],
              }),
          }),
      );
    },
  })
  .pipe(Component.provide(StartSignIn.layer), Component.provide(CompleteSignIn.layer));
