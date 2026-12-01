import { Command, Component, UiSchema } from "@effect/ui";
import { Html } from "@effect/ui/html";
import {
  pullRequestLinkProject,
  resolveLinkPullRequestInput,
} from "@t3tools/client-runtime/pull-request-link-input";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { planThreadPullRequestMutation } from "@t3tools/client-runtime/thread-pull-request-compatibility";
import {
  CommandId,
  ORCHESTRATION_V2_WS_METHODS,
  RepositoryIdentity,
  ScopedThreadRef,
} from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import * as ServerConfig from "../../services/ServerConfig.ts";
import * as T3Rpc from "../../services/T3Rpc.ts";
import { Button, Dialog, inputClass } from "../../ui/index.ts";
import { makeInEnvironment } from "./paletteEnvironment.ts";

export const LinkPullRequestDialogProps = Schema.Struct({
  thread: ScopedThreadRef,
  repositoryIdentity: Schema.NullOr(RepositoryIdentity),
});

const LinkPullRequestDialogModel = Schema.Struct({
  reference: Schema.String,
  dirty: Schema.Boolean,
  pending: Schema.Boolean,
  submitError: Schema.NullOr(Schema.String),
});

const LinkPullRequestDialogMessage = UiSchema.TaggedEnum({
  UpdatedReference: { value: Schema.String },
  PressedLink: {},
  PressedCancel: {},
  RequestedCloseDialog: {},
  SucceededLink: {},
  FailedLink: { message: Schema.String },
});
type LinkPullRequestDialogMessage = typeof LinkPullRequestDialogMessage.Type;

export const LinkPullRequestDialogEvents = UiSchema.TaggedEnum({ RequestedClose: {} });

const ResolvedLink = Schema.Struct({
  host: Schema.String,
  repository: Schema.String,
  number: Schema.Number,
  url: Schema.String,
});

const errorText = (error: unknown) =>
  typeof error === "object" && error !== null && "message" in error
    ? String(error.message)
    : String(error);

class LinkThreadPullRequest extends Command.Service<LinkThreadPullRequest>()(
  "palette/LinkThreadPullRequest",
  {
    args: { thread: ScopedThreadRef, link: ResolvedLink },
    success: LinkPullRequestDialogMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.map(makeInEnvironment, (inEnvironment) => ({ thread, link }) => {
      const { environmentId, threadId } = thread;
      const linkThread = Effect.gen(function* () {
        const config = yield* Effect.flatMap(Effect.service(ServerConfig.ServerConfig), (service) =>
          Stream.runHead(service.config),
        );
        const mutation = planThreadPullRequestMutation({
          capabilities: Option.getOrUndefined(config)?.environment.capabilities,
          threadId,
          reference: link,
          linked: true,
        });
        if (mutation?.type !== "thread.pull-request.link") {
          return yield* Effect.fail(
            msg("This environment does not support linking this pull request."),
          );
        }
        const client = yield* Effect.flatMap(Effect.service(T3Rpc.T3Rpc), (rpc) => rpc.client);
        yield* client[ORCHESTRATION_V2_WS_METHODS.dispatchCommand]({
          ...mutation.input,
          type: mutation.type,
          // A client-generated command id.
          commandId: CommandId.make(SecureRandom.uuidV4Unsafe()),
        }).pipe(Effect.mapError(errorText));
      });
      return inEnvironment(environmentId, linkThread).pipe(
        Effect.match({
          onSuccess: () => LinkPullRequestDialogMessage.SucceededLink(),
          onFailure: (error) =>
            LinkPullRequestDialogMessage.FailedLink({
              message:
                typeof error === "string"
                  ? error || msg("Could not link the pull request.")
                  : error.message,
            }),
        }),
      );
    }),
  );
}

function resolveReference(
  reference: string,
  identity: RepositoryIdentity | null,
  m: MFunctionType,
) {
  return resolveLinkPullRequestInput(
    {
      reference,
      project: pullRequestLinkProject(identity),
      hasProject: (resolved) => sourceControlClients.parseChangeRequestUrl(resolved.url) !== null,
    },
    m,
  );
}

const LinkPullRequestDialogDef = Html.component({
  name: "LinkPullRequestDialog",
  props: LinkPullRequestDialogProps,
  model: LinkPullRequestDialogModel,
  message: LinkPullRequestDialogMessage,
  events: LinkPullRequestDialogEvents,
  reads: { i18n: I18n },
});

/** apps/web's LinkPullRequestDialog: a URL, or a number in the thread's repository. */
export const LinkPullRequestDialogNoDeps = LinkPullRequestDialogDef.make({
  init: () => ({ reference: "", dirty: false, pending: false, submitError: null }),
  update: {
    UpdatedReference: ($, { value }) => $.evolve({ reference: value, dirty: true }),
    PressedLink: ($) => {
      if ($.model.pending) return $.model;
      const resolved = resolveReference(
        $.model.reference,
        $.props.repositoryIdentity,
        messagesFor($.reads.i18n.locale),
      );
      const step = $.evolve({ dirty: true });
      return resolved === null || "error" in resolved
        ? step
        : step
            .evolve({ pending: true, submitError: null })
            .run(LinkThreadPullRequest.make({ thread: $.props.thread, link: resolved.link }));
    },
    PressedCancel: ($) =>
      $.model.pending ? $.model : $.emit(LinkPullRequestDialogEvents.RequestedClose()),
    RequestedCloseDialog: ($) =>
      $.model.pending ? $.model : $.emit(LinkPullRequestDialogEvents.RequestedClose()),
    SucceededLink: ($) =>
      $.evolve({ pending: false }).emit(LinkPullRequestDialogEvents.RequestedClose()),
    FailedLink: ($, { message }) =>
      $.evolve({ pending: false, submitError: messagesFor($.reads.i18n.locale)(message) }),
  },
  view: (h, model) => {
    const m = messagesFor(h.reads.i18n.locale);
    const resolved = resolveReference(model.reference, h.props.repositoryIdentity, m);
    const validation = !model.dirty
      ? null
      : model.reference.trim().length === 0
        ? m(msg("Paste a pull request URL or enter 123 / #123."))
        : resolved === null
          ? m(msg("Use a pull request URL, 123, or #123."))
          : "error" in resolved
            ? resolved.error
            : null;
    const problem = validation ?? model.submitError;
    return Dialog.Root(h, {
      props: { open: true },
      onEmit: Dialog.events(h, {
        onClose: () => LinkPullRequestDialogMessage.RequestedCloseDialog(),
      }),
      view: (dialog) =>
        Dialog.Content(h, dialog, {
          size: "xl",
          resolve: m,
          children: [
            Dialog.Header(h).children(
              Dialog.Title(h, dialog).children(m(msg("Link pull request"))),
              Dialog.Description(h, dialog).children(
                m(
                  msg(
                    "Attach a pull request to this thread by its URL, or by its number for this thread's repository.",
                  ),
                ),
              ),
            ),
            Dialog.Panel(h).children(
              dialog
                .initialFocus(h.input)
                .attr("data-slot", "input")
                .attr("type", "text")
                .attr("placeholder", m(msg("Pull request URL or #42")))
                .attr("readonly", model.pending ? "" : undefined)
                .class(inputClass())
                .value(model.reference)
                .on("input", ({ value }) =>
                  LinkPullRequestDialogMessage.UpdatedReference({ value }),
                )
                .on(
                  "keydown",
                  ({ key, repeat, composing }): LinkPullRequestDialogMessage | undefined =>
                    key === "Enter" && !repeat && !composing
                      ? LinkPullRequestDialogMessage.PressedLink()
                      : undefined,
                  { preventDefault: true },
                ),
              resolved !== null &&
                "link" in resolved &&
                h.p
                  .class("truncate text-xs text-muted-foreground")
                  .children(
                    `${resolved.link.host}/${resolved.link.repository} #${resolved.link.number}`,
                  ),
              problem !== null && h.p.class("text-xs text-destructive").children(problem),
            ),
            Dialog.Footer(h).children(
              Button(h, {
                variant: "outline",
                size: "sm",
                disabled: model.pending,
                onPress: LinkPullRequestDialogMessage.PressedCancel(),
              }).children(m(msg("Cancel"))),
              Button(h, {
                size: "sm",
                disabled: model.pending || resolved === null || "error" in resolved,
                onPress: LinkPullRequestDialogMessage.PressedLink(),
              }).children(
                model.pending ? m(msg("Linking...")) : m(msg("Link", { $context: "verb, button" })),
              ),
            ),
          ],
        }),
    });
  },
});

export const LinkPullRequestDialog = LinkPullRequestDialogNoDeps.pipe(
  Component.provide(LinkThreadPullRequest.layer),
);
