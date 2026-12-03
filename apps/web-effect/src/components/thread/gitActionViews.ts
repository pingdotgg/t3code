import { Subscription, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import * as Clock from "effect/Clock";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";
import { Check } from "lucide";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { Button, Dialog, LucideIcon, Spinner } from "../../ui/index.ts";
import { LABEL } from "./detailsStyles.ts";
import { formatGitActionElapsed } from "./vcs.ts";

/** A running git action as its progress events left it, for apps/web's inline progress row. */
export const GitProgress = Schema.Struct({
  /** The server's phase label; null until the first phase starts. */
  label: Schema.NullOr(Schema.String),
  hookName: Schema.NullOr(Schema.String),
  /** The hook's last output line. */
  output: Schema.NullOr(Schema.String),
  /** When the current phase or hook started. */
  startedAt: Schema.NullOr(Schema.Number),
  pull: Schema.Boolean,
});
export type GitProgress = typeof GitProgress.Type;

/** What the git row shows for a while after an action succeeds, as apps/web's inline success. */
export const GitSuccess = Schema.Union([
  Schema.TaggedStruct("Action", {
    /** The server's title, unless a change request was created (the view names it by host). */
    title: Schema.String,
    description: Schema.NullOr(Schema.String),
    createdChangeRequest: Schema.Boolean,
  }),
  Schema.TaggedStruct("Pull", {
    pulled: Schema.Boolean,
    refName: Schema.String,
    upstreamRef: Schema.NullOr(Schema.String),
  }),
]);
export type GitSuccess = typeof GitSuccess.Type;

/** apps/web GIT_ACTION_SUCCESS_VISIBLE_MS. */
export const GIT_ACTION_SUCCESS_VISIBLE_MS = 10_000;

const ElapsedMessage = UiSchema.TaggedEnum({ Ticked: { now: Schema.Number } });

/** apps/web GitActionElapsedTime: its own component, so the tick repaints only the label. */
const GitActionElapsed = Html.component({
  name: "GitActionElapsed",
  props: Schema.Struct({ startedAt: Schema.Number }),
  model: Schema.Struct({ now: Schema.NullOr(Schema.Number) }),
  message: ElapsedMessage,
  reads: { i18n: I18n },
}).make({
  init: () => ({ now: null }),
  update: { Ticked: ($, { now }) => $.evolve({ now }) },
  subscriptions: ({ props }) => [
    Subscription.make("tick", props.startedAt, () =>
      Stream.tick("1 second").pipe(
        Stream.mapEffect(() => Clock.currentTimeMillis),
        Stream.map((now) => ElapsedMessage.Ticked({ now })),
      ),
    ),
  ],
  view: (h, model) =>
    model.now === null
      ? h.span.class("hidden")
      : h.p
          .attr("aria-live", "off")
          .class("col-start-3 row-start-1 text-2xs font-normal tabular-nums text-muted-foreground")
          .children(
            formatGitActionElapsed(h.props.startedAt, model.now, messagesFor(h.reads.i18n.locale)),
          ),
});

const ROW_CONTENT_CLASS = "grid min-w-0 flex-1 items-center grid-rows-[1.125rem] gap-x-3";

const detailLine = <Msg>(h: Html.H<Msg>, text: string | null) =>
  h.div
    .class(
      "col-start-2 grid min-w-0 transition-[grid-template-rows,opacity] duration-200 ease-out motion-reduce:transition-none",
      text === null ? "grid-rows-[0fr] opacity-0" : "grid-rows-[1fr] opacity-100",
    )
    .children(
      h.div.class("min-h-0 overflow-hidden").children(
        h.p
          .attr("title", text ?? undefined)
          .class("truncate pt-0.5 text-left text-2xs font-normal text-muted-foreground")
          .children(text ?? ""),
      ),
    );

/** apps/web GitActionProgressButtonContent. */
export const gitProgressContent = <Msg>(h: Html.H<Msg>, m: M, progress: GitProgress) => {
  const status =
    progress.hookName !== null
      ? m(msg`Running ${{ hook: progress.hookName }}...`)
      : progress.label !== null && progress.label !== "Running source control action"
        ? progress.label
        : progress.pull
          ? m(msg("Pulling latest changes..."))
          : m(msg("Starting source control action..."));
  return h.div
    .attr("role", "status")
    .attr("aria-live", "polite")
    .attr("aria-atomic", "false")
    .class(ROW_CONTENT_CLASS, "grid-cols-[auto_minmax(0,1fr)_auto]")
    .children(
      h.span.class("row-start-1 -mx-0.5 inline-flex shrink-0").children(Spinner(h, { resolve: m })),
      h.p.class("row-start-1 min-w-0 truncate text-left", LABEL).children(status),
      progress.startedAt !== null &&
        GitActionElapsed(h, { key: "elapsed", props: { startedAt: progress.startedAt } }),
      detailLine(h, progress.pull ? null : progress.output),
    );
};

/** apps/web GitActionSuccessButtonContent, with the titles apps/web gives each outcome. */
export const gitSuccessContent = <Msg>(
  h: Html.H<Msg>,
  m: M,
  success: GitSuccess,
  createdChangeRequestTitle: string,
) => {
  const title =
    success._tag === "Pull"
      ? success.pulled
        ? m(msg("Pulled"))
        : m(msg("Already up to date"))
      : success.createdChangeRequest
        ? createdChangeRequestTitle
        : success.title;
  const description =
    success._tag === "Pull"
      ? success.pulled
        ? success.upstreamRef !== null
          ? m(msg`Updated ${{ ref: success.refName }} from ${{ upstream: success.upstreamRef }}`)
          : m(msg`Updated ${{ ref: success.refName }} from upstream`)
        : m(msg`${{ ref: success.refName }} is already synchronized.`)
      : success.createdChangeRequest
        ? null
        : success.description;
  return h.div
    .attr("role", "status")
    .attr("aria-live", "polite")
    .class(ROW_CONTENT_CLASS, "grid-cols-[auto_minmax(0,1fr)]")
    .children(
      LucideIcon(h, Check, { size: 14 }).attr("class", "size-3.5 shrink-0 text-success"),
      h.p.class("min-w-0 truncate text-left", LABEL).children(title),
      detailLine(h, description),
    );
};

/** apps/web's "Run action on default branch?" dialog: abort, continue here, or branch off first. */
export const defaultBranchDialog = <Msg>(
  h: Html.H<Msg>,
  m: M,
  options: {
    readonly copy: {
      readonly title: string;
      readonly description: string;
      readonly continueLabel: string;
    };
    readonly featureBranchReason: string | null;
    readonly canContinue: boolean;
    readonly canBranch: boolean;
    readonly onAbort: Msg;
    readonly onContinue: Msg;
    readonly onBranch: Msg;
  },
) =>
  Dialog.Root(h, {
    key: "default-branch",
    props: { open: true },
    onEmit: Dialog.events(h, { onClose: () => options.onAbort }),
    view: (dialog) =>
      Dialog.Content(h, dialog, {
        size: "xl",
        resolve: m,
        children: [
          Dialog.Header(h).children(
            Dialog.Title(h, dialog).children(options.copy.title),
            Dialog.Description(h, dialog).children(options.copy.description),
            options.featureBranchReason !== null &&
              h.p.class("text-xs text-muted-foreground").children(options.featureBranchReason),
          ),
          Dialog.Footer(h, { variant: "bare" })
            .class("sm:items-center")
            .children(
              Button(h, { variant: "outline", size: "sm", onPress: options.onAbort })
                .class("w-full sm:mr-auto sm:w-auto")
                .children(m(msg("Abort"))),
              Button(h, {
                variant: "outline",
                size: "sm",
                disabled: !options.canContinue,
                onPress: options.onContinue,
              })
                .class("h-auto min-h-8 w-full max-w-full whitespace-normal sm:min-h-7 sm:w-auto")
                .children(options.copy.continueLabel),
              Button(h, {
                size: "sm",
                disabled: !options.canBranch || options.featureBranchReason !== null,
                onPress: options.onBranch,
              })
                .class("h-auto min-h-8 w-full max-w-full whitespace-normal sm:min-h-7 sm:w-auto")
                .children(m(msg("Check out feature branch & continue"))),
            ),
        ],
      }),
  });
