import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import type { GitStackedAction, VcsStatusResult } from "@t3tools/contracts/git";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Clock from "effect/Clock";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";
import {
  Check,
  ChevronDown,
  CloudDownload,
  CloudUpload,
  GitCommitHorizontal,
  Github,
  Info,
  type IconNode,
} from "lucide";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { Button, Dialog, LucideIcon, Menu, PlainButton, Spinner, Tooltip } from "../../ui/index.ts";
import {
  icon,
  LABEL,
  SPLIT,
  SPLIT_DIVIDER,
  SPLIT_PRIMARY,
  SPLIT_SECONDARY,
} from "./detailsStyles.ts";
import { canCreateFeatureBranch, type GitAccess } from "./gitAccess.ts";
import type { PendingDefaultBranch } from "./gitRun.ts";
import {
  createdChangeRequestTitle,
  defaultBranchDialogCopy,
  featureBranchUnavailableReason,
  formatGitActionElapsed,
  gitMenuItems,
  gitMenuNotice,
  isDefaultBranchAction,
  resolveQuickAction,
  type GitQuickActionIcon,
} from "./vcs.ts";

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
  /** A push can be stopped while it runs, as apps/web's Cancel. */
  cancellable: Schema.Boolean,
  /** The feature branch the run made so far, which a stopped run still follows. */
  createdBranch: Schema.NullOr(Schema.String),
});
export type GitProgress = typeof GitProgress.Type;

/** What the git row shows for a while after an action succeeds, as apps/web's inline success. */
export const GitSuccess = Schema.Union([
  Schema.TaggedStruct("Action", {
    /** The server's title, unless a change request was created (the view names it by host). */
    title: Schema.String,
    description: Schema.NullOr(Schema.String),
    createdChangeRequest: Schema.Boolean,
    /** The feature branch the action made, which the thread follows (apps/web's branchFollower). */
    createdBranch: Schema.NullOr(Schema.String),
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

/** `dir`: Git's own output reads left to right; a summary, as written. */
const detailLine = <Msg>(h: Html.H<Msg>, text: string | null, dir: "ltr" | "auto") =>
  h.div
    .class(
      "col-start-2 grid min-w-0 transition-[grid-template-rows,opacity] duration-200 ease-out motion-reduce:transition-none",
      text === null ? "grid-rows-[0fr] opacity-0" : "grid-rows-[1fr] opacity-100",
    )
    .children(
      h.div.class("min-h-0 overflow-hidden").children(
        h.p
          .attr("title", text ?? undefined)
          .attr("dir", dir)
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
      // A stoppable run shows its Cancel button where the time would be.
      progress.startedAt !== null &&
        !progress.cancellable &&
        GitActionElapsed(h, { key: "elapsed", props: { startedAt: progress.startedAt } }),
      detailLine(h, progress.pull ? null : progress.output, "ltr"),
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
      h.p.attr("dir", "auto").class("min-w-0 truncate text-left", LABEL).children(title),
      detailLine(h, description, "auto"),
    );
};

/** apps/web's "Run action on default branch?" dialog: abort, continue here, or branch off first. */
const defaultBranchDialog = <Msg>(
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

const PUBLISH_ITEM = "\u0000publish";

const QUICK_ACTION_ICONS: Record<GitQuickActionIcon, IconNode> = {
  commit: GitCommitHorizontal,
  push: CloudUpload,
  pull: CloudDownload,
  source: Github,
  info: Info,
};

// apps/web GitActionItemIcon.
const GIT_MENU_ICONS: Readonly<Record<string, IconNode>> = {
  commit: GitCommitHorizontal,
  push: CloudUpload,
  create_pr: Github,
};

export type GitMenuAction = "commit" | "push" | "create_pr";

/** apps/web GitActionsControl's quick action and its menu, with its progress and success rows. */
export function gitActionsControl<Msg>(
  h: Html.H<Msg>,
  m: M,
  options: {
    readonly key: string;
    readonly status: VcsStatusResult;
    readonly access: GitAccess;
    readonly progress: GitProgress | null;
    readonly success: GitSuccess | null;
    /** The status stream failed; `status` is what it showed last. */
    readonly statusFailed: boolean;
    readonly open: boolean;
    readonly onOpen: () => Msg;
    readonly onClose: () => Msg;
    readonly onQuick: (action: GitStackedAction | "pull" | "publish") => Msg;
    readonly onPick: (action: GitMenuAction) => Msg;
    readonly onPublish: () => Msg;
    readonly onCancel: () => Msg;
  },
) {
  const { status, access } = options;
  const quick = resolveQuickAction(status, m);
  const items = gitMenuItems(status, m);
  const running = options.progress !== null;
  const canPublish = access.sourceControlWrite && status.isRepo && !status.hasPrimaryRemote;
  const notice = gitMenuNotice(status, m);
  const statusError = options.statusFailed ? m(msg("Git status is unavailable.")) : null;
  const hasMenuContent =
    canPublish ||
    notice !== null ||
    statusError !== null ||
    (access.sourceControlWrite && items.some((item) => !item.disabled));
  const disabledReason = !access.sourceControlWrite
    ? m(msg("This connection cannot change source control."))
    : quick.action === null
      ? (quick.hint ?? m(msg("This action is currently unavailable.")))
      : null;
  const quickAction = quick.action;
  const primaryContent = [
    icon(h, QUICK_ACTION_ICONS[quick.icon]),
    h.span.class("ml-0 truncate", LABEL).children(quick.label),
  ];
  const multiline = "h-auto min-h-8 py-1.5";
  const primary =
    options.progress !== null
      ? h.div
          .attr("aria-disabled", "true")
          .class(SPLIT_PRIMARY, multiline, "cursor-default")
          .children(gitProgressContent(h, m, options.progress))
      : options.success !== null
        ? h.div
            .class(SPLIT_PRIMARY, multiline, "cursor-default")
            .children(
              gitSuccessContent(h, m, options.success, createdChangeRequestTitle(status, m)),
            )
        : disabledReason !== null || quickAction === null
          ? Tooltip.Trigger(h, {
              key: "git-hint",
              label: disabledReason ?? m(msg("This action is currently unavailable.")),
              render: (trigger) =>
                trigger(h.button)
                  .attr("type", "button")
                  .attr("aria-disabled", "true")
                  .class(SPLIT_PRIMARY)
                  .children(...primaryContent),
            })
          : Tooltip.Trigger(h, {
              key: "git-run",
              label: quick.label,
              render: (trigger) =>
                PlainButton(h, {
                  element: trigger(h.button),
                  onPress: options.onQuick(quickAction),
                })
                  .class(SPLIT_PRIMARY)
                  .children(...primaryContent),
            });
  const label = m(msg("Git actions"));
  if (running) {
    return h.div
      .attr("role", "group")
      .attr("aria-label", label)
      .class(SPLIT, "bg-black/[0.035] dark:bg-white/[0.055]")
      .children(
        primary,
        options.progress?.cancellable === true &&
          h.div.class("flex h-8 shrink-0 items-center self-start overflow-clip pe-2").children(
            Button(h, {
              size: "xs",
              variant: "ghost-destructive",
              onPress: options.onCancel(),
            }).children(m(msg("Cancel"))),
          ),
      );
  }
  const chevronLabel = m(msg("Git action options"));
  const menuItems = [
    ...items.map((item) => ({
      value: item.value,
      label: item.label,
      disabled: !access.sourceControlWrite || item.disabled,
    })),
    ...(canPublish ? [{ value: PUBLISH_ITEM, label: m(msg("Publish repository...")) }] : []),
  ];
  return Menu.Root(h, {
    key: options.key,
    props: { open: options.open, items: menuItems, align: "end" },
    onEmit: Menu.events(h, {
      onOpen: options.onOpen,
      onClose: options.onClose,
      onPick: (value) =>
        value === PUBLISH_ITEM
          ? options.onPublish()
          : value === "commit" || value === "push" || value === "create_pr"
            ? options.onPick(value)
            : undefined,
    }),
    view: (menu) =>
      h.div
        .attr("role", "group")
        .attr("aria-label", label)
        .class(SPLIT)
        .children(
          primary,
          h.span.attr("aria-hidden", "true").class(SPLIT_DIVIDER),
          Tooltip.Trigger(h, {
            key: "split-chevron",
            label: chevronLabel,
            render: (trigger) =>
              trigger(menu.trigger({ element: h.button }))
                .attr("aria-label", chevronLabel)
                .attr("disabled", hasMenuContent ? undefined : "")
                .class(SPLIT_SECONDARY)
                .children(icon(h, ChevronDown)),
          }),
          Menu.Popup(h, menu)
            .attr("aria-label", chevronLabel)
            .class("w-[262px]")
            .children(
              items.map((item) => {
                const node = GIT_MENU_ICONS[item.value];
                return (
                  Menu.Item(h, menu, { value: item.value })
                    .key(item.value)
                    // apps/web explains a disabled item in a hover popover.
                    .attr("title", item.reason ?? undefined)
                    .children(node === undefined ? null : icon(h, node), item.label)
                );
              }),
              canPublish &&
                Menu.Item(h, menu, { value: PUBLISH_ITEM })
                  .key(PUBLISH_ITEM)
                  .children(icon(h, CloudUpload), m(msg("Publish repository..."))),
              notice !== null && h.p.class("px-2 py-1.5 text-xs text-warning").children(notice),
              statusError !== null &&
                h.p.class("px-2 py-1.5 text-xs text-destructive").children(statusError),
            ),
        ),
  });
}

/** apps/web's default-branch confirmation, for the action it holds. */
export function pendingDefaultBranchDialog<Msg>(
  h: Html.H<Msg>,
  m: M,
  pending: PendingDefaultBranch,
  status: VcsStatusResult | null,
  access: GitAccess,
  threadId: ThreadId | null,
  on: { readonly abort: Msg; readonly continue: Msg; readonly branch: Msg },
) {
  const action = pending.run.action;
  if (action === "pull" || !isDefaultBranchAction(action)) return null;
  return defaultBranchDialog(h, m, {
    copy: defaultBranchDialogCopy(
      { action, branch: pending.branch, includesCommit: pending.includesCommit, status },
      m,
    ),
    featureBranchReason: featureBranchUnavailableReason(
      {
        action,
        branch: pending.branch,
        hasWorkingTreeChanges: status?.hasWorkingTreeChanges ?? true,
      },
      m,
    ),
    canContinue: access.sourceControlWrite,
    canBranch: canCreateFeatureBranch(access, threadId),
    onAbort: on.abort,
    onContinue: on.continue,
    onBranch: on.branch,
  });
}
