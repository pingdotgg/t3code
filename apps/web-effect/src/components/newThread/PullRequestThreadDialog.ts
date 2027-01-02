import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Query from "effect/ui/Query";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import * as HtmlCommand from "effect/ui/html/HtmlCommand";
import { parsePullRequestReference } from "@t3tools/client-runtime/pull-request-link-input";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { GitResolvePullRequestResult } from "@t3tools/contracts/git";
import { SourceControlProviderInfo } from "@t3tools/contracts/sourceControl";
import { textDirection } from "@t3tools/shared/textDirection";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Schema from "effect/Schema";
import { msg, part, select, type M } from "gt-i18n";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { failureReason } from "../../lib/failureReason.ts";
import { GetSourceControlWriteAccess } from "../../queries/GetSourceControlWriteAccess.ts";
import * as SourceControlApi from "../../services/SourceControlApi.ts";
import { Button, Dialog, inputClass, Spinner, Toast } from "../../ui/index.ts";
import { changeRequestTerm, type ChangeRequestTerm } from "../pullRequest/presentation.ts";
import { SourceControlIconImage } from "../settings/AgentsSourceControlIcons.ts";

/** What a pasted reference names in the checkout, read while the dialog shows it. */
class ResolvePullRequest extends Query.Service<ResolvePullRequest>()(
  "newThread/ResolvePullRequest",
  {
    args: { environmentId: EnvironmentId, cwd: Schema.String, reference: Schema.String },
    success: GitResolvePullRequestResult,
    error: SourceControlApi.SourceControlError,
    staleTime: "1 minute",
  },
) {
  static readonly layer = this.toLayer(
    Effect.map(SourceControlApi.SourceControlApi, (api) => (args) => api.resolvePullRequest(args)),
  );
}

/** The field's validation message, which a screen reader reads again when the field regains focus. */
const PULL_REQUEST_REFERENCE_VALIDATION_ID = "pull-request-reference-validation";

export const PullRequestThreadDialogProps = Schema.Struct({
  environmentId: EnvironmentId,
  /** The draft's thread, which a worktree checkout is made for. */
  threadId: Schema.NullOr(ThreadId),
  cwd: Schema.NullOr(Schema.String),
  initialReference: Schema.NullOr(Schema.String),
  /** The checkout's host from its git status; null until it answers. */
  sourceControlProvider: Schema.NullOr(SourceControlProviderInfo),
  canOperate: Schema.Boolean,
});
type PullRequestThreadDialogProps = typeof PullRequestThreadDialogProps.Type;

const CheckoutMode = Schema.Literals(["local", "worktree"]);

const PullRequestThreadDialogModel = Schema.Struct({
  reference: Schema.String,
  /** The reference once typing paused, which is resolved. */
  settledReference: Schema.String,
  dirty: Schema.Boolean,
  preparing: Schema.NullOr(CheckoutMode),
  /** A failed checkout, shown while the reference and checkout are still the ones it was for. */
  checkoutError: Schema.NullOr(Schema.Struct({ target: Schema.String, message: Schema.String })),
});
type PullRequestThreadDialogModel = typeof PullRequestThreadDialogModel.Type;

export const PullRequestThreadDialogMessage = UiSchema.TaggedEnum({
  UpdatedReference: { value: Schema.String },
  SettledReference: { value: Schema.String },
  PressedCheckout: { mode: CheckoutMode },
  RequestedCloseDialog: {},
  SucceededPrepare: {
    branch: Schema.String,
    worktreePath: Schema.NullOr(Schema.String),
    pullRequestUrl: Schema.String,
    onHead: Schema.Boolean,
  },
  FailedPrepare: { target: Schema.String, message: Schema.String },
});
type PullRequestThreadDialogMessage = typeof PullRequestThreadDialogMessage.Type;
const Msg = PullRequestThreadDialogMessage;

export const PullRequestThreadDialogEvents = UiSchema.TaggedEnum({
  Prepared: {
    branch: Schema.String,
    worktreePath: Schema.NullOr(Schema.String),
    pullRequestUrl: Schema.String,
  },
  RequestedClose: {},
});

/**
 * Settles a typed reference once typing pauses, or at once when an earlier read already resolved
 * it, so the dialog keeps showing that result as apps/web's cached resolution does.
 */
class WaitBeforeResolve extends Command.Service<WaitBeforeResolve>()(
  "newThread/WaitBeforeResolvePullRequest",
  {
    args: { environmentId: EnvironmentId, cwd: Schema.NullOr(Schema.String), value: Schema.String },
    success: PullRequestThreadDialogMessage,
    mode: "switch",
  },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      Effect.context<Query.Cache>(),
      (context) =>
        ({ environmentId, cwd, value }) =>
          Effect.gen(function* () {
            const reference = parsePullRequestReference(value);
            const cached =
              cwd !== null &&
              reference !== null &&
              AsyncResult.isSuccess(
                yield* ResolvePullRequest.peek({ environmentId, cwd, reference }),
              );
            if (!cached) yield* Effect.sleep("450 millis");
            return Msg.SettledReference({ value });
          }).pipe(Effect.provideContext(context)),
    ),
  );
}

class PreparePullRequestThread extends Command.Service<PreparePullRequestThread>()(
  "newThread/PreparePullRequestThread",
  {
    args: {
      environmentId: EnvironmentId,
      cwd: Schema.String,
      reference: Schema.String,
      mode: CheckoutMode,
      threadId: Schema.optional(ThreadId),
      target: Schema.String,
    },
    success: PullRequestThreadDialogMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      SourceControlApi.SourceControlApi,
      (api) =>
        ({ environmentId, cwd, reference, mode, threadId, target }) =>
          api
            .preparePullRequestCheckout({
              environmentId,
              cwd,
              reference,
              mode,
              ...(threadId === undefined ? {} : { threadId }),
            })
            .pipe(
              Effect.match({
                onSuccess: (result) =>
                  Msg.SucceededPrepare({
                    branch: result.branch,
                    worktreePath: result.worktreePath,
                    pullRequestUrl: result.pullRequest.url,
                    onHead: result.isOnPullRequestHead,
                  }),
                onFailure: (error) =>
                  Msg.FailedPrepare({ target, message: failureReason(error.cause) }),
              }),
            ),
    ),
  );
}

const ReferenceInput = Html.ref("PullRequestThreadReference", "input");

/**
 * apps/web's presentation for the dialog: a pasted URL on another forge's public host (a TanStack
 * Source PR in a GitHub checkout) is resolved by that forge, as the server does.
 */
const presentationOf = (props: PullRequestThreadDialogProps, reference: string) => {
  const forge = sourceControlClients.parseChangeRequestUrl(
    parsePullRequestReference(reference) ?? "",
  );
  const foreign =
    forge !== null &&
    forge.definition.publicHost === forge.link.host &&
    forge.definition.kind !== props.sourceControlProvider?.kind;
  const definition = foreign
    ? forge.definition
    : sourceControlClients.get(props.sourceControlProvider?.kind);
  return {
    kind: definition.kind,
    providerName: foreign
      ? definition.label
      : props.sourceControlProvider?.name || definition.label,
    term: changeRequestTerm(definition.kind),
  };
};

const fieldLabel = (m: M, term: ChangeRequestTerm) =>
  m(
    msg({ context: "field label, capitalized by CSS" })`${select(
      { term },
      { mr: "merge request", cr: "change request", other: "pull request" },
    )}`,
  );

const checkoutTarget = (props: PullRequestThreadDialogProps, reference: string | null) =>
  JSON.stringify([props.environmentId, props.cwd, props.threadId, reference]);

type Results = {
  readonly resolution?:
    | AsyncResult.AsyncResult<GitResolvePullRequestResult, SourceControlApi.SourceControlError>
    | undefined;
  readonly sourceControlWrite?:
    | AsyncResult.AsyncResult<ReadonlyArray<EnvironmentId>, never>
    | undefined;
};

/** What the dialog shows and allows, from the typed and settled references and the reads. */
function derive(
  props: PullRequestThreadDialogProps,
  model: PullRequestThreadDialogModel,
  queries: Results,
) {
  const parsed = parsePullRequestReference(model.reference);
  const settled = parsePullRequestReference(model.settledReference);
  const resolution = queries.resolution;
  const resolved =
    parsed !== null && parsed === settled && resolution !== undefined
      ? (Option.getOrNull(AsyncResult.value(resolution))?.pullRequest ?? null)
      : null;
  const resolving =
    parsed !== null &&
    resolved === null &&
    (parsed !== settled ||
      resolution === undefined ||
      AsyncResult.isInitial(resolution) ||
      resolution.waiting);
  const resolutionError =
    resolving || resolved !== null || resolution === undefined
      ? null
      : Option.match(AsyncResult.error(resolution), {
          onNone: () => null,
          onSome: (error) => failureReason(error.cause),
        });
  const writeAccess = queries.sourceControlWrite;
  const canPrepare =
    writeAccess !== undefined &&
    (Option.getOrNull(AsyncResult.value(writeAccess))?.includes(props.environmentId) ?? false);
  const pending = model.preparing !== null;
  const ready = canPrepare && props.cwd !== null && resolved !== null && !resolving && !pending;
  return {
    parsed,
    resolved,
    resolving,
    resolutionError,
    canPrepare,
    pending,
    canLocal: ready,
    canWorktree: ready && props.canOperate,
  };
}

/**
 * apps/web's PullRequestThreadDialog: resolves a pull request reference, then checks it out in
 * the main repo or a dedicated worktree for the draft thread to start in.
 */
export const PullRequestThreadDialogNoDeps = Html.component({
  name: "PullRequestThreadDialog",
  props: PullRequestThreadDialogProps,
  model: PullRequestThreadDialogModel,
  message: PullRequestThreadDialogMessage,
  events: PullRequestThreadDialogEvents,
  reads: { i18n: I18n },
  queries: {
    resolution: {
      query: ResolvePullRequest,
      args: ({ props, model }) => {
        const reference = parsePullRequestReference(model.settledReference);
        return props.cwd === null || reference === null
          ? undefined
          : { environmentId: props.environmentId, cwd: props.cwd, reference };
      },
    },
    sourceControlWrite: {
      query: GetSourceControlWriteAccess,
      args: ({ props }) => ({ environmentIds: [props.environmentId] }),
    },
  },
}).make({
  init: ($) =>
    $.set({
      reference: $.props.initialReference ?? "",
      settledReference: $.props.initialReference ?? "",
      dirty: false,
      preparing: null,
      checkoutError: null,
    }).run(HtmlCommand.select(ReferenceInput, () => Component.noop)),
  update: {
    UpdatedReference: ($, { value }) =>
      $.evolve({ reference: value, dirty: true }).run(
        WaitBeforeResolve.make({
          environmentId: $.props.environmentId,
          cwd: $.props.cwd,
          value,
        }),
      ),
    SettledReference: ($, { value }) => $.evolve({ settledReference: value }),
    PressedCheckout: ($, { mode }) => {
      const shown = derive($.props, $.model, $.queries);
      if (!shown.canPrepare || (mode === "worktree" && !$.props.canOperate)) return $;
      if (shown.parsed === null) return $.evolve({ dirty: true });
      if (shown.resolved === null || $.props.cwd === null || shown.pending) return $;
      return $.evolve({ checkoutError: null, preparing: mode }).run(
        PreparePullRequestThread.make({
          environmentId: $.props.environmentId,
          cwd: $.props.cwd,
          reference: shown.parsed,
          mode,
          ...(mode === "worktree" && $.props.threadId !== null
            ? { threadId: $.props.threadId }
            : {}),
          target: checkoutTarget($.props, shown.parsed),
        }),
      );
    },
    RequestedCloseDialog: ($) =>
      $.model.preparing !== null ? $ : $.emit(PullRequestThreadDialogEvents.RequestedClose()),
    SucceededPrepare: ($, { branch, worktreePath, pullRequestUrl, onHead }) => {
      const prepared = $.evolve({ preparing: null }).emit(
        PullRequestThreadDialogEvents.Prepared({ branch, worktreePath, pullRequestUrl }),
      );
      if (onHead) return prepared;
      const m = messagesFor($.reads.i18n.locale);
      const { term } = presentationOf($.props, $.model.reference);
      return prepared.send(
        Toast.Owner,
        Toast.add({
          id: "pull-request-checkout-off-head",
          variant: "warning",
          title: m(msg("Checked out, but not confirmed on the latest commit")),
          description: m(
            msg`This checkout could not be confirmed at the ${select(
              { term },
              { mr: "merge request", cr: "change request", other: "pull request" },
            )}'s latest commit, so its code may differ. Local commits or uncommitted work keep a checkout where it is.`,
          ),
        }),
      );
    },
    FailedPrepare: ($, { target, message }) => {
      const m = messagesFor($.reads.i18n.locale);
      const { term } = presentationOf($.props, $.model.reference);
      return $.evolve({
        preparing: null,
        checkoutError: {
          target,
          message:
            message.trim() !== ""
              ? message
              : m(
                  msg`Failed to prepare ${select(
                    { term },
                    { mr: "merge request", cr: "change request", other: "pull request" },
                  )} thread.`,
                ),
        },
      });
    },
  },
  view: (h, model) => {
    const m = messagesFor(h.reads.i18n.locale);
    const props = h.props;
    const presentation = presentationOf(props, model.reference);
    const { term } = presentation;
    const shown = derive(props, model, h.queries);
    const validation = !model.dirty
      ? null
      : model.reference.trim().length === 0
        ? m(
            msg`Paste a ${select(
              { term },
              { mr: "merge request", cr: "change request", other: "pull request" },
            )} URL, checkout command, or enter 123 / #123.`,
          )
        : shown.parsed === null
          ? m(
              msg`Use a ${select(
                { term },
                { mr: "merge request", cr: "change request", other: "pull request" },
              )} URL, checkout command, 123, or #123.`,
            )
          : null;
    // Validation is read out from its live region, so only a request's failure is an alert.
    const error =
      validation !== null
        ? null
        : ((model.checkoutError?.target === checkoutTarget(props, shown.parsed)
            ? model.checkoutError.message
            : null) ?? shown.resolutionError);
    const pr = shown.resolved;
    const stateTone =
      pr?.state === "merged"
        ? "text-violet-600 dark:text-violet-300/90"
        : pr?.state === "closed"
          ? "text-zinc-500 dark:text-zinc-400/80"
          : pr?.state === "open"
            ? "text-emerald-600 dark:text-emerald-300/90"
            : "text-muted-foreground";
    return Dialog.Root(h, {
      props: { open: true },
      onEmit: Dialog.events(h, { onClose: () => Msg.RequestedCloseDialog() }),
      view: (dialog) =>
        Dialog.Content(h, dialog, {
          size: "xl",
          resolve: m,
          children: [
            Dialog.Header(h).children(
              Dialog.Title(h, dialog)
                .class("flex items-center gap-2")
                .children(
                  SourceControlIconImage(h, { kind: presentation.kind, isProvider: true }),
                  m(
                    msg`Checkout ${select(
                      { term },
                      { mr: "merge request", cr: "change request", other: "pull request" },
                    )}`,
                  ),
                ),
              Dialog.Description(h, dialog).children(
                m(
                  msg`Resolve a ${{ provider: presentation.providerName }} ${select(
                    { term },
                    { mr: "merge request", cr: "change request", other: "pull request" },
                  )}, then create the draft thread in the main repo or in a dedicated worktree.`,
                ),
              ),
            ),
            Dialog.Panel(h).children(
              h.div.children(
                h.label.class("grid gap-1.5").children(
                  h.span
                    .class("text-xs font-medium text-foreground capitalize")
                    .children(fieldLabel(m, term)),
                  dialog
                    .initialFocus(h.input)
                    .ref(ReferenceInput)
                    .attr("data-slot", "input")
                    .attr("type", "text")
                    .attr(
                      "placeholder",
                      m(
                        msg`${select({ term }, { mr: "MR", cr: "change request", other: "PR" })} URL, checkout command, or #42`,
                      ),
                    )
                    .attr("aria-invalid", validation === null ? undefined : "true")
                    .attr(
                      "aria-describedby",
                      validation === null ? undefined : PULL_REQUEST_REFERENCE_VALIDATION_ID,
                    )
                    .class(inputClass())
                    .value(model.reference)
                    .on("input", ({ value }) => Msg.UpdatedReference({ value }))
                    .on(
                      "keydown",
                      ({ key, repeat, composing }): PullRequestThreadDialogMessage | undefined =>
                        key === "Enter" &&
                        !repeat &&
                        !composing &&
                        !shown.resolving &&
                        !shown.pending
                          ? Msg.PressedCheckout({ mode: "worktree" })
                          : undefined,
                      { preventDefault: true },
                    ),
                ),
                h.p
                  .attr("id", PULL_REQUEST_REFERENCE_VALIDATION_ID)
                  .attr("aria-live", "polite")
                  .attr("aria-atomic", "true")
                  .class(validation === null ? "sr-only" : "mt-4 text-xs text-destructive")
                  .children(validation),
              ),
              pr !== null &&
                h.div.class("rounded-xl border border-border/70 bg-muted/24 p-3").children(
                  h.div.class("flex items-start justify-between gap-3").children(
                    h.div
                      .class("min-w-0")
                      .children(
                        h.p
                          .class("truncate text-sm font-medium")
                          .attr("dir", textDirection(pr.title))
                          .children(pr.title),
                        h.p
                          .class("truncate text-xs text-muted-foreground")
                          .children(
                            m(
                              msg`#${{ number: pr.number }} · ${{ head: pr.headBranch }} to ${{ base: pr.baseBranch }}`,
                            ),
                          ),
                      ),
                    h.span.class("shrink-0 text-xs capitalize", stateTone).children(
                      m(
                        msg({ context: "pull request state, capitalized by CSS" })`${select(
                          { state: pr.state },
                          {
                            open: "open",
                            closed: "closed",
                            merged: "merged",
                            other: part`${{ state: pr.state }}`,
                          },
                        )}`,
                      ),
                    ),
                  ),
                ),
              shown.resolving &&
                h.div
                  .class("flex items-center gap-2 text-xs text-muted-foreground")
                  .children(
                    Spinner(h, { size: 12, resolve: m }),
                    m(
                      msg`Resolving ${select(
                        { term },
                        { mr: "merge request", cr: "change request", other: "pull request" },
                      )}...`,
                    ),
                  ),
              error !== null &&
                h.p.attr("role", "alert").class("text-xs text-destructive").children(error),
            ),
            Dialog.Footer(h).children(
              Button(h, {
                variant: "outline",
                size: "sm",
                disabled: shown.pending,
                onPress: Msg.RequestedCloseDialog(),
              }).children(m(msg("Cancel"))),
              Button(h, {
                variant: "outline",
                size: "sm",
                disabled: !shown.canLocal,
                onPress: Msg.PressedCheckout({ mode: "local" }),
              }).children(
                model.preparing === "local"
                  ? m(msg("Preparing local..."))
                  : m(msg({ context: "checkout in the main repo" })`Local`),
              ),
              Button(h, {
                size: "sm",
                disabled: !shown.canWorktree,
                onPress: Msg.PressedCheckout({ mode: "worktree" }),
              }).children(
                model.preparing === "worktree"
                  ? m(msg("Preparing worktree..."))
                  : m(msg({ context: "checkout in a new git worktree" })`Worktree`),
              ),
            ),
          ],
        }),
    });
  },
});

export const PullRequestThreadDialog = PullRequestThreadDialogNoDeps.pipe(
  Component.provide(WaitBeforeResolve.layer),
  Component.provide(PreparePullRequestThread.layer),
  Component.provide(ResolvePullRequest.layer),
  Component.provide(GetSourceControlWriteAccess.layer),
);
