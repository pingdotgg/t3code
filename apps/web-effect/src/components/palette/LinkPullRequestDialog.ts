import { resolvePullRequestPreviewTarget } from "@t3tools/client-runtime/change-request-links";
import { textDirection } from "@t3tools/shared/textDirection";
import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import {
  pullRequestLinkProject,
  resolveLinkPullRequestInput,
} from "@t3tools/client-runtime/pull-request-link-input";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { planThreadPullRequestMutation } from "@t3tools/client-runtime/thread-pull-request-compatibility";
import { CommandId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { ORCHESTRATION_V2_WS_METHODS } from "@t3tools/contracts/orchestrationV2";
import { RepositoryIdentity, ScopedThreadRef } from "@t3tools/contracts/environment";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import * as ServerConfig from "../../services/ServerConfig.ts";
import * as T3Rpc from "../../services/T3Rpc.ts";
import { LiveShells } from "../../queries/LiveShells.ts";
import { Button, Dialog, InputGroup, LucideIcon } from "../../ui/index.ts";
import { PullRequestStateGlyph, pullRequestStateLabel } from "../pullRequest/presentation.ts";
import { GetPullRequestDetail } from "../pullRequest/pullRequestWrites.ts";
import { Link } from "lucide";
import { makeInEnvironment } from "./paletteEnvironment.ts";

/** The field's validation message, which a screen reader reads again when the field regains focus. */
const LINK_PULL_REQUEST_VALIDATION_ID = "link-pull-request-validation";

export const LinkPullRequestDialogProps = Schema.Struct({
  thread: ScopedThreadRef,
  repositoryIdentity: Schema.NullOr(RepositoryIdentity),
  /** The thread's project, which previews a pull request its repository can't name. */
  projectId: Schema.optional(Schema.NullOr(ProjectId)),
});

const LinkPullRequestDialogModel = Schema.Struct({
  reference: Schema.String,
  dirty: Schema.Boolean,
  pending: Schema.Boolean,
  submitError: Schema.NullOr(Schema.String),
  /** The resolved URL once typing has paused on it, which the preview reads. */
  settledUrl: Schema.NullOr(Schema.String),
});

export const LinkPullRequestDialogMessage = UiSchema.TaggedEnum({
  UpdatedReference: { value: Schema.String },
  SettledReference: { url: Schema.String },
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

export class LinkThreadPullRequest extends Command.Service<LinkThreadPullRequest>()(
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

function resolveReference(reference: string, identity: RepositoryIdentity | null, m: M) {
  return resolveLinkPullRequestInput(
    {
      reference,
      project: pullRequestLinkProject(identity),
      hasProject: (resolved) => sourceControlClients.parseChangeRequestUrl(resolved.url) !== null,
    },
    m,
  );
}

const resolvedUrl = (props: typeof LinkPullRequestDialogProps.Type, reference: string) => {
  const resolved = resolveReference(reference, props.repositoryIdentity, messagesFor(undefined));
  return resolved !== null && "link" in resolved ? resolved.link.url : null;
};

const LinkPullRequestDialogDef = Html.component({
  name: "LinkPullRequestDialog",
  props: LinkPullRequestDialogProps,
  model: LinkPullRequestDialogModel,
  message: LinkPullRequestDialogMessage,
  events: LinkPullRequestDialogEvents,
  reads: { i18n: I18n },
  queries: {
    shell: {
      query: LiveShells,
      args: ({ props }) => ({ environmentId: props.thread.environmentId }),
      restore: false,
    },
    // apps/web's LinkPullRequestPreview: the host's title, author and state, once typing settles.
    preview: {
      query: GetPullRequestDetail,
      args: ({ props, model, queries }) => {
        const url = resolvedUrl(props, model.reference);
        const shell = Option.getOrNull(AsyncResult.value(queries.shell));
        if (url === null || url !== model.settledUrl || shell === null) return undefined;
        const target = resolvePullRequestPreviewTarget({
          environmentId: props.thread.environmentId,
          projects: shell.projects,
          pullRequestsEnabled: true,
          url,
          projectId: props.projectId ?? undefined,
        });
        return target === null
          ? undefined
          : {
              reference: {
                environmentId: target.environmentId,
                projectId: target.input.projectId,
                host: target.input.host ?? "",
                repository: target.input.repository,
                number: target.input.number,
              },
            };
      },
      restore: false,
    },
  },
});

/** apps/web's LinkPullRequestDialog: a URL, or a number in the thread's repository. */
export const LinkPullRequestDialogNoDeps = LinkPullRequestDialogDef.make({
  init: () => ({
    reference: "",
    dirty: false,
    pending: false,
    submitError: null,
    settledUrl: null,
  }),
  update: {
    UpdatedReference: ($, { value }) =>
      $.evolve({ reference: value, dirty: true, submitError: null }),
    SettledReference: ($, { url }) => $.evolve({ settledUrl: url }),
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
  // Typing a URL resolves a new number per keystroke; the host is asked once it settles.
  subscriptions: ({ props, model }) => {
    const url = resolvedUrl(props, model.reference);
    return [
      url !== null &&
        url !== model.settledUrl &&
        Subscription.make("settle-reference", url, (settled) =>
          Stream.fromEffect(
            Effect.sleep("300 millis").pipe(
              Effect.as(LinkPullRequestDialogMessage.SettledReference({ url: settled })),
            ),
          ),
        ),
    ];
  },
  view: (h, model) => {
    const m = messagesFor(h.reads.i18n.locale);
    const resolved = resolveReference(model.reference, h.props.repositoryIdentity, m);
    const preview =
      resolved !== null && "link" in resolved && model.settledUrl === resolved.link.url
        ? Option.getOrNull(AsyncResult.value(h.queries.preview))
        : null;
    const validation = !model.dirty
      ? null
      : model.reference.trim().length === 0
        ? m(msg("Paste a pull request URL or enter 123 / #123."))
        : resolved === null
          ? m(msg("Use a pull request URL, 123, or #123."))
          : "error" in resolved
            ? resolved.error
            : null;
    // Validation is read out from its live region, so only a failed link is an alert.
    const problem = validation === null ? model.submitError : null;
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
                m(msg("Paste a pull request URL or enter 123 / #123.")),
              ),
            ),
            Dialog.Panel(h).children(
              h.div.children(
                InputGroup.Root(h).children(
                  InputGroup.Addon(h).children(LucideIcon(h, Link, { size: 16 })),
                  dialog
                    .initialFocus(h.input)
                    .attr("data-slot", "input-group-control")
                    .attr("type", "text")
                    .attr("placeholder", m(msg("Pull request URL or #42")))
                    .attr("aria-invalid", validation === null ? undefined : "true")
                    .attr(
                      "aria-describedby",
                      validation === null ? undefined : LINK_PULL_REQUEST_VALIDATION_ID,
                    )
                    .attr("readonly", model.pending ? "" : undefined)
                    .class(InputGroup.CONTROL, "font-mono")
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
                ),
                h.p
                  .attr("id", LINK_PULL_REQUEST_VALIDATION_ID)
                  .attr("aria-live", "polite")
                  .attr("aria-atomic", "true")
                  .class(validation === null ? "sr-only" : "mt-4 text-xs text-destructive")
                  .children(validation),
              ),
              resolved !== null && "link" in resolved && linkPreview(h, m, resolved.link, preview),
              problem !== null &&
                h.p.attr("role", "alert").class("text-xs text-destructive").children(problem),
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
                model.pending ? m(msg("Linking...")) : m(msg({ context: "verb, button" })`Link`),
              ),
            ),
          ],
        }),
    });
  },
});

/**
 * apps/web's LinkPullRequestPreview: the pull request an input resolves to, its title, author
 * and state once the host answers, else the bare host/repo #N line.
 */
function linkPreview<Msg>(
  h: Html.H<Msg>,
  m: M,
  link: typeof ResolvedLink.Type,
  preview: {
    readonly title: string;
    readonly state: "open" | "closed" | "merged";
    readonly isDraft: boolean;
    readonly author: { readonly login: string } | null;
    readonly baseBranch: string;
  } | null,
) {
  const identity = h.p
    .class("flex min-w-0 items-baseline gap-1 text-xs text-muted-foreground")
    .children(
      h.span.class("min-w-0 truncate").children(`${link.host}/${link.repository}`),
      h.span.class("shrink-0 tabular-nums").children(`#${link.number}`),
    );
  if (preview === null) return identity;
  return h.div
    .attr("data-link-pull-request-preview", "")
    .class("flex min-w-0 items-center gap-2.5 rounded-lg border px-3 py-2.5")
    .children(
      PullRequestStateGlyph(h, preview, m),
      h.div
        .class("flex min-w-0 flex-1 flex-col gap-0.5")
        .children(
          h.p
            .attr("dir", textDirection(preview.title))
            .class("truncate text-sm text-foreground")
            .children(preview.title),
          identity,
          h.p
            .class("truncate text-xs text-muted-foreground")
            .children(
              m(
                msg`${{ author: preview.author?.login ?? "ghost" }} wants to merge into ${{ baseBranch: preview.baseBranch }}`,
              ),
            ),
        ),
      h.span
        .class("shrink-0 text-xs text-muted-foreground")
        .children(pullRequestStateLabel(preview.state, preview.isDraft, m)),
    );
}

export const LinkPullRequestDialog = LinkPullRequestDialogNoDeps.pipe(
  Component.provide(
    Layer.mergeAll(LinkThreadPullRequest.layer, LiveShells.layer, GetPullRequestDetail.layer),
  ),
);
