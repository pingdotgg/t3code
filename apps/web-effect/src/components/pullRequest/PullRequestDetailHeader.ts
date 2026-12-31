import { formatRelativeTimeLabel } from "@t3tools/client-runtime/relative-time";
import {
  type PullRequestAction,
  type PullRequestDetail,
  PullRequestMergeMethod,
  type PullRequestStack,
} from "@t3tools/contracts/pullRequest";
import { type ResolvedKeybindingsConfig } from "@t3tools/contracts/keybindings";
import { localeOf } from "../../i18n/messages.ts";
import * as Html from "effect/ui/html/Html";
import { textDirection } from "@t3tools/shared/textDirection";
import {
  allowedPullRequestUpdateMethods,
  canPerformPullRequestAction,
} from "@t3tools/client-runtime/pull-request-actions";
import {
  changeRequestSigil,
  sourceControlClients,
} from "@t3tools/client-runtime/source-control-clients";
import { msg, select, plural, part } from "gt-i18n";
import type { M } from "gt-i18n";

import {
  ArrowLeft,
  ArrowUpRight,
  BookOpen,
  Check,
  ChevronDown,
  CircleCheck,
  Clock,
  Copy,
  Ellipsis,
  ExternalLink,
  FileDiff,
  FolderGit2,
  GitBranch,
  GitMerge,
  GitPullRequestArrow,
  GitPullRequestClosed,
  GitPullRequestDraft,
  Hash,
  Layers,
  Link,
  Link2,
  Lock,
  MessageCircleQuestion,
  MessageSquare,
  MessagesSquare,
  Pencil,
  RefreshCw,
  RotateCcw,
  ScrollText,
  Trash2,
  TriangleAlert,
  X,
} from "lucide";
import { shortcutLabelForCommand } from "../../lib/keybindings.ts";
import { readUiState, UpdateUiState } from "../../lib/appsWebUiState.ts";

import * as Dialog from "../../ui/Dialog.ts";
import {
  Alert,
  Badge,
  Button,
  Input,
  LinkButton,
  LucideIcon,
  Menu,
  PlainButton,
  Popover,
  Tooltip,
  type LucideIconNode,
} from "../../ui/index.ts";
import { Icons } from "../Icons.ts";
import {
  ActorLabel,
  allowedActions,
  APPROVAL_NOTE,
  checksSummary,
  DiffStat,
  MUTED,
  pullRequestCheckoutCommand,
  pullRequestStateKey,
  pullRequestStateLabel,
  providerPresentation,
  StateBadge,
  changeRequestTerm,
} from "./presentation.ts";
import type { PullRequestLoaded } from "./pullRequestWrites.ts";
import { latestReviewOutcomes } from "./PullRequestConversation.ts";
import {
  PullRequestDetailPanelMessage as Msg,
  type PullRequestDetailPanelMessage,
  type DetailH,
  type DetailState,
  type StackAction,
} from "./pullRequestDetailSchema.ts";

/** The header Approve's inline confirm, armed apart from the other actions. */
export const APPROVE_ARM_KEY = "approve-review";

/**
 * apps/web's resolvePullRequestViewerReview: whether the viewer can approve from the header, or
 * already has on the current head. Null without the full verdict history, where an existing
 * approval would read as missing or a stale one as current.
 */
function viewerReviewOf(loaded: PullRequestLoaded): "approve" | "approved" | null {
  const { detail, activity } = loaded;
  if (
    activity === null ||
    (activity.commentsTruncated && activity.currentApprovers === undefined)
  ) {
    return null;
  }
  if (sourceControlClients.find(detail.provider)?.omitsReviewVerdicts === true) return null;
  if (detail.state !== "open" || detail.isDraft) return null;
  if (
    !detail.capabilities.review.verdicts.includes("approve") ||
    !detail.viewerPermissions.verdicts.includes("approve")
  ) {
    return null;
  }
  // Logins are case-insensitive on every host we support.
  const viewer = detail.viewer?.toLowerCase();
  if (viewer === undefined || detail.author?.login.toLowerCase() === viewer) return null;
  const own = latestReviewOutcomes(activity).get(viewer);
  return own?.outcome === "approved" && !own.stale ? "approved" : "approve";
}

/**
 * apps/web's PullRequestApproveAction: Approve in two presses, Approved once the viewer has, or
 * Finish review while a review draft is started, so one-press approve never leaves it behind.
 */
function ApproveControl(
  h: DetailH,
  model: DetailState,
  m: M,
  viewerReview: "approve" | "approved",
  headSha: string | null,
  emphasized: boolean,
  approvalAdvisory: boolean,
) {
  const variant = emphasized ? "default" : "outline";
  const note = m(APPROVAL_NOTE);
  // apps/web: without write access, the approve controls say the approval doesn't count.
  const tooltip = (label: string) =>
    approvalAdvisory
      ? h.span.children(label, h.span.class("mt-0.5 block text-muted-foreground").children(note))
      : label;
  if (model.pendingComments.length > 0 || model.reviewSummary.trim().length > 0) {
    const label = m(msg("Finish review"));
    return Tooltip.Trigger(h, {
      key: "finish-review",
      label,
      render: (trigger) =>
        Button(h, {
          element: trigger(h.button),
          variant,
          size: "xs",
          onPress: Msg.RequestedFinishReviewFromGuide(),
        }).children(
          LucideIcon(h, MessageSquare, { size: 14 }),
          h.span.class("@max-[30rem]/pr-header:sr-only").children(label),
        ),
    });
  }
  if (viewerReview === "approved" || model.approvedHead?.sha === headSha) {
    const label = m(msg("You approved"));
    return Tooltip.Trigger(h, {
      key: "approved",
      label: tooltip(label),
      render: (trigger) =>
        trigger(h.button.attr("type", "button"))
          .class("inline-flex")
          .attr("aria-description", approvalAdvisory ? note : undefined)
          .children(
            Badge(h, { variant: "outline", size: "control" })
              .attr("role", "img")
              .attr("aria-label", label)
              .children(
                LucideIcon(h, Check, { size: 14 }),
                h.span.class("@max-[30rem]/pr-header:hidden").children(label),
              ),
          ),
    });
  }
  const pending = model.pending === "approve";
  const armed = model.armed === APPROVE_ARM_KEY;
  const approveLabel = m(msg({ context: "review verdict" })`Approve`);
  const label = pending
    ? m(msg("Approving..."))
    : armed
      ? m(msg("Confirm approve?"))
      : approveLabel;
  return Tooltip.Trigger(h, {
    key: "approve",
    label: tooltip(label),
    render: (trigger) =>
      Button(h, {
        element: trigger(h.button),
        variant,
        size: "xs",
        disabled: model.pending !== null,
        onPress: Msg.PressedApprove(),
      })
        .on("blur", () => (armed ? Msg.PressedCancelConfirm() : undefined))
        .attr("aria-label", label)
        .attr("aria-description", approvalAdvisory ? note : undefined)
        .children(
          LucideIcon(h, Check, { size: 14 }),
          h.span
            .class("grid", armed || pending ? "" : "@max-[30rem]/pr-header:hidden")
            .children(
              h.span
                .attr("aria-hidden", "true")
                .class("invisible col-start-1 row-start-1")
                .children(approveLabel),
              h.span.class("col-start-1 row-start-1").children(label),
            ),
        ),
  });
}

/** Closing the title editor gives focus back to its Edit title button, as apps/web's. */
export const EditTitleButton = Html.ref("PullRequestEditTitle", "button");
export const EditTitleInput = Html.ref("PullRequestEditTitleInput", "input");

export const MERGE_METHOD_LABEL: Record<PullRequestMergeMethod, string> = {
  merge: msg("Merge"),
  squash: msg("Squash and merge"),
  rebase: msg("Rebase and merge"),
  "fast-forward": msg("Fast-forward merge"),
};

const AUTO_MERGE_LABEL: Record<PullRequestMergeMethod, string> = {
  merge: msg("Auto-merge (merge)"),
  squash: msg("Auto-merge (squash and merge)"),
  rebase: msg("Auto-merge (rebase and merge)"),
  "fast-forward": msg("Auto-merge (fast-forward merge)"),
};

type PrimaryControl =
  | "resolve"
  | "ready"
  | "enable-auto-merge"
  | "auto-merge-armed"
  | "merge"
  | "merged"
  | "closed"
  | null;

/** apps/web's resolvePullRequestPrimaryControl. */
function resolvePrimaryControl(
  detail: PullRequestDetail,
  actions: ReadonlySet<string>,
  hasMergeMethod: boolean,
): PrimaryControl {
  if (detail.state === "merged") return "merged";
  if (detail.state === "closed") return "closed";
  if (detail.mergeability === "conflicting") return "resolve";
  if (detail.isDraft) return actions.has("ready") ? "ready" : null;
  if (detail.autoMergeEnabled) return "auto-merge-armed";
  if (!hasMergeMethod) return null;
  const checks = checksSummary(detail.checks).state;
  // Workflows awaiting approval read as pending, as apps/web counts them.
  const checksState =
    checks !== "failing" && detail.checks.some((check) => check.status === "action-required")
      ? "pending"
      : checks;
  if (
    detail.autoMergeEnabled === false &&
    checksState !== null &&
    checksState !== "passing" &&
    actions.has("enable-auto-merge")
  ) {
    return "enable-auto-merge";
  }
  return actions.has("merge") ? "merge" : null;
}

export const CONFIRMED_ACTIONS = new Set<string>([
  "merge",
  "close",
  "delete-branch",
  "revert",
  "enable-auto-merge",
  "approve-workflows",
]);

const CONFIRM_LABEL: Record<string, string> = {
  merge: msg("Confirm merge?"),
  close: msg("Confirm close?"),
  "delete-branch": msg("Confirm delete?"),
  revert: msg("Confirm revert?"),
  "enable-auto-merge": msg("Confirm auto-merge?"),
  "approve-workflows": msg("Confirm approve?"),
};

export function allowedMergeMethods(
  detail: PullRequestDetail,
): ReadonlyArray<PullRequestMergeMethod> {
  return detail.capabilities.mergeMethods.filter((method) =>
    method === "fast-forward"
      ? detail.mergeCapabilities["fast-forward"] === true
      : detail.mergeCapabilities[method],
  );
}

/** The merge method picked last, on any pull request (apps/web's uiState pullRequestMergeMethod). */
export const lastMergeMethodStore = {
  read: () => readUiState().pullRequestMergeMethod,
  save: (method: PullRequestMergeMethod) =>
    UpdateUiState.make({ change: { _tag: "SetMergeMethod", method } }),
};

/** apps/web's resolvePullRequestMergeMethod: this panel's pick, the last one picked, else the first allowed. */
export function mergeMethodOf(
  picked: PullRequestMergeMethod | null,
  allowed: ReadonlyArray<PullRequestMergeMethod>,
): PullRequestMergeMethod | null {
  for (const method of [picked, lastMergeMethodStore.read()]) {
    if (method !== null && allowed.includes(method)) return method;
  }
  return allowed[0] ?? null;
}

/** The layers a stack merge through this pull request lands, and the heads it pins. */
export function stackMergePlan(stack: PullRequestStack, number: number) {
  const position = stack.layers.findIndex((layer) => layer.number === number) + 1;
  const layers = stack.layers.slice(0, position).filter((layer) => layer.state !== "merged");
  const unmerged = stack.layers.filter((layer) => layer.state !== "merged");
  const mergeBlocked =
    layers.length === 0 ||
    layers.some((layer) => layer.state !== "open" || layer.isDraft === true || !layer.headSha);
  const rebaseBlocked =
    unmerged.length === 0 || unmerged.some((layer) => layer.state !== "open" || !layer.headSha);
  const heads = (list: typeof layers) =>
    list.flatMap((layer) =>
      layer.headSha ? [{ number: layer.number, headSha: layer.headSha }] : [],
    );
  return {
    position,
    mergeBlocked,
    rebaseBlocked,
    mergeHeads: heads(layers),
    rebaseHeads: heads(unmerged),
    top: stack.layers.at(-1)?.number ?? number,
  };
}

/** apps/web's stack gating: who may merge, rebase or arm the stack through this layer. */
export function stackControls(detail: PullRequestDetail, loaded: PullRequestLoaded) {
  const actions = allowedActions(detail);
  const methods = allowedMergeMethods(detail);
  const supportsStackActions =
    detail.capabilities.stacks === true && detail.capabilities.stackActions === true;
  const stackAutoMerge = supportsStackActions && detail.capabilities.stackAutoMerge === true;
  // A queued pull request merges through its queue, so stack merges step aside.
  const queued = detail.mergeQueue !== undefined;
  return {
    supportsStackActions,
    /** A stack takes over merging, so the single Merge and auto-merge step aside. */
    ownsMerge: supportsStackActions && loaded.stack !== null,
    /** Membership is still unknown, so a single merge waits (apps/web's mergeBlockedReason). */
    blockedReason:
      supportsStackActions && loaded.stack === null && (loaded.stackStale || loaded.stackFailed)
        ? loaded.stackFailed
          ? msg("Couldn't check stack membership")
          : msg("Checking stack membership…")
        : null,
    canMerge: !queued && supportsStackActions && actions.has("merge") && methods.length > 0,
    canRebase: supportsStackActions && detail.viewerPermissions.stackRebase === true,
    canAutoMerge:
      !queued && stackAutoMerge && actions.has("enable-auto-merge") && methods.length > 0,
    autoMergeArmed: !queued && stackAutoMerge && detail.autoMergeEnabled === true,
    canCancelAutoMerge: stackAutoMerge && actions.has("disable-auto-merge"),
  };
}

/**
 * apps/web's stack confirm gating: a stack that turned stale or ineligible while the dialog was
 * open keeps its confirm button off.
 */
export function stackActionBlocked(action: StackAction, loaded: PullRequestLoaded, busy: boolean) {
  const stack = loaded.stack;
  if (stack === null || busy || loaded.stackStale) return true;
  const plan = stackMergePlan(stack, loaded.detail.number);
  const controls = stackControls(loaded.detail, loaded);
  return action === "merge"
    ? !controls.canMerge || plan.mergeBlocked
    : action === "enable-auto-merge"
      ? !controls.canAutoMerge || controls.autoMergeArmed || plan.mergeBlocked
      : !controls.canRebase || plan.rebaseBlocked;
}

function StackPopover(
  h: DetailH,
  model: DetailState,
  loaded: PullRequestLoaded,
  stack: PullRequestStack,
  m: M,
) {
  const { detail } = loaded;
  const plan = stackMergePlan(stack, detail.number);
  const controls = stackControls(detail, loaded);
  const busy = model.pending !== null;
  const stale = loaded.stackStale;
  const mergeDisabled = busy || stale || plan.mergeBlocked;
  const rebaseDisabled = busy || stale || plan.rebaseBlocked;
  const mergeLayers = plan.mergeHeads.length;
  const unmergedAhead = stack.layers
    .slice(0, plan.position)
    .filter((layer) => layer.state !== "merged");
  const blockedByLayer = unmergedAhead.some(
    (layer) => layer.state !== "open" || layer.isDraft === true,
  );
  const item = (
    key: string,
    label: string,
    icon: LucideIconNode,
    disabled: boolean,
    onPress: PullRequestDetailPanelMessage,
  ) =>
    Button(h, { variant: "ghost", size: "compact", align: "start", disabled, onPress })
      .key(key)
      .class("w-full")
      .children(LucideIcon(h, icon, { size: 14 }), h.span.children(label));
  const hasActions =
    controls.canMerge || controls.canRebase || controls.canAutoMerge || controls.canCancelAutoMerge;
  return Popover.Root(h, {
    key: "stack",
    props: { open: model.stackOpen, side: "bottom", align: "start" },
    onEmit: Popover.events(h, {
      onOpen: () => Msg.RequestedOpenStack(),
      onClose: () => Msg.RequestedCloseStack(),
    }),
    view: (popover) =>
      h.span.class("inline-flex").children(
        Button(h, {
          element: popover.trigger({ element: h.button }),
          variant: "ghost",
          size: "xs",
        })
          .attr(
            "aria-label",
            m(
              msg`Stack ${{ number: stack.number }}, layer ${{ position: plan.position }} of ${{ size: stack.layers.length }}`,
            ),
          )
          .attr(
            "title",
            m(
              msg`View stack #${{ number: stack.number }}, layer ${{ position: plan.position }} of ${{ size: stack.layers.length }}`,
            ),
          )
          .children(
            Icons.layers(h, 14),
            `${plan.position}/${stack.layers.length}`,
            loaded.stackFailed
              ? h.span.class("text-warning").children(LucideIcon(h, TriangleAlert, { size: 12 }))
              : null,
          ),
        Popover.Content(h, popover, {
          popupClass: "w-80",
          children: [
            h.div.class("mb-2 flex items-center justify-between gap-2").children(
              Popover.Title(h, popover).children(m(msg`Stack #${{ number: stack.number }}`)),
              LinkButton(h, { href: stack.url, variant: "ghost-muted", size: "micro" })
                .attr("aria-label", m(msg("Open stack on host")))
                .children(Icons.externalLink(h, 10)),
            ),
            Popover.Description(h, popover).children(m(msg`Based on ${{ branch: stack.base }}`)),
            loaded.stackFailed
              ? item(
                  "retry",
                  m(msg("Retry stack refresh")),
                  RefreshCw,
                  busy,
                  Msg.PressedRetryStack(),
                )
              : null,
            h.ol.class("mt-2 flex flex-col gap-0.5").children(
              stack.layers.toReversed().map((layer) =>
                Button(h, {
                  variant: layer.number === detail.number ? "secondary" : "ghost",
                  size: "compact",
                  align: "start",
                  disabled: layer.number === detail.number || busy,
                  onPress: Msg.PressedStackLayer({ number: layer.number }),
                })
                  .key(String(layer.number))
                  .attr("aria-label", m(msg`Open #${{ number: layer.number }} from the stack`))
                  .class("w-full")
                  .attr("aria-current", layer.number === detail.number ? "true" : "false")
                  .children(
                    StateBadge(h, { state: layer.state, isDraft: layer.isDraft === true }, m),
                    h.span.class(`font-mono ${MUTED}`).children(`#${layer.number}`),
                    h.span
                      .attr("dir", layer.title ? textDirection(layer.title) : undefined)
                      .class("min-w-0 flex-1 truncate text-start")
                      .children(layer.title || layer.headBranch),
                  ),
              ),
            ),
            hasActions
              ? h.div
                  .class("mt-2 flex flex-col gap-0.5 border-t border-border pt-2")
                  .children(
                    controls.canMerge && !controls.autoMergeArmed
                      ? item(
                          "merge",
                          m(msg`Merge stack (${{ count: mergeLayers }})`),
                          GitMerge,
                          mergeDisabled,
                          Msg.PressedStackAction({ action: "merge" }),
                        )
                      : null,
                    controls.canAutoMerge && !controls.autoMergeArmed
                      ? item(
                          "auto-merge",
                          m(msg`Auto-merge stack (${{ count: mergeLayers }})`),
                          Clock,
                          mergeDisabled,
                          Msg.PressedStackAction({ action: "enable-auto-merge" }),
                        )
                      : null,
                    controls.autoMergeArmed && controls.canCancelAutoMerge
                      ? item(
                          "cancel-auto-merge",
                          m(msg("Cancel stack auto-merge")),
                          X,
                          busy,
                          Msg.PressedCancelStackAutoMerge(),
                        )
                      : null,
                    controls.canRebase
                      ? item(
                          "rebase",
                          m(msg("Rebase stack")),
                          RefreshCw,
                          rebaseDisabled,
                          Msg.PressedStackAction({ action: "update-branch" }),
                        )
                      : null,
                    blockedByLayer
                      ? h.p
                          .class(`px-2 py-1 text-xs ${MUTED}`)
                          .children(
                            m(msg("Every layer being merged must be open and ready for review.")),
                          )
                      : null,
                  )
              : null,
          ],
        }),
      ),
  });
}

/** apps/web's header button for a stack: Merge stack, or Auto-merge stack while checks run. */
function StackPrimary(
  h: DetailH,
  model: DetailState,
  loaded: PullRequestLoaded,
  stack: PullRequestStack,
  m: M,
) {
  const { detail } = loaded;
  const term = changeRequestTerm(detail.provider);
  const controls = stackControls(detail, loaded);
  const plan = stackMergePlan(stack, detail.number);
  const checks = checksSummary(detail.checks).state;
  const leadsWithAutoMerge = controls.canAutoMerge && checks !== null && checks !== "passing";
  const selected = stack.layers[plan.position - 1];
  if (
    !(leadsWithAutoMerge || controls.canMerge) ||
    controls.autoMergeArmed ||
    selected?.state !== "open"
  )
    return null;
  const stale = loaded.stackStale;
  const disabled = model.pending !== null || stale || plan.mergeBlocked;
  const count = plan.mergeHeads.length;
  const label = stale
    ? m(msg("Checking the stack with the host…"))
    : m(
        msg`${plural({ count }, { one: part`Merge stack through #${{ number: detail.number }} into ${{ base: stack.base }} (${{ count }} ${select({ term }, { mr: "merge request", cr: "change request", other: "pull request" })})`, other: part`Merge stack through #${{ number: detail.number }} into ${{ base: stack.base }} (${{ count }} ${select({ term }, { mr: "merge requests", cr: "change requests", other: "pull requests" })})` })}`,
      );
  return Tooltip.Trigger(h, {
    key: "stack-primary",
    label,
    render: (trigger) =>
      Button(h, {
        element: trigger(h.button),
        variant: "default",
        size: "xs",
        disabled,
        onPress: Msg.PressedStackAction({
          action: leadsWithAutoMerge ? "enable-auto-merge" : "merge",
        }),
      }).children(
        LucideIcon(h, leadsWithAutoMerge ? Clock : GitMerge, { size: 14 }),
        h.span.children(leadsWithAutoMerge ? m(msg("Auto-merge stack")) : m(msg("Merge stack"))),
      ),
  });
}

/** apps/web's stack confirm dialog: what the action does and every layer it lands. */
export function StackConfirmDialog(
  h: DetailH,
  model: DetailState,
  loaded: PullRequestLoaded | null,
  m: M,
) {
  const action = model.stackConfirm;
  const stack = loaded?.stack ?? null;
  if (action === null || loaded === null || stack === null) return null;
  const { detail } = loaded;
  const term = changeRequestTerm(detail.provider);
  const position = stack.layers.findIndex((layer) => layer.number === detail.number) + 1;
  const layers =
    action === "update-branch"
      ? stack.layers.filter((layer) => layer.state !== "merged")
      : stack.layers.slice(0, position).filter((layer) => layer.state !== "merged");
  const count = layers.length;
  const methods = allowedMergeMethods(detail);
  const method = mergeMethodOf(model.mergeMethod, methods) ?? "merge";
  const host = providerPresentation(detail.provider).name;
  const title =
    action === "merge"
      ? msg`${plural({ count }, { one: part`Merge ${{ count }} ${select({ term }, { mr: "merge request", cr: "change request", other: "pull request" })}?`, other: part`Merge ${{ count }} ${select({ term }, { mr: "merge requests", cr: "change requests", other: "pull requests" })}?` })}`
      : action === "enable-auto-merge"
        ? msg`${plural({ count }, { one: part`Auto-merge ${{ count }} ${select({ term }, { mr: "merge request", cr: "change request", other: "pull request" })}?`, other: part`Auto-merge ${{ count }} ${select({ term }, { mr: "merge requests", cr: "change requests", other: "pull requests" })}?` })}`
        : msg`${plural({ count }, { one: part`Rebase ${{ count }} ${select({ term }, { mr: "merge request", cr: "change request", other: "pull request" })}?`, other: part`Rebase ${{ count }} ${select({ term }, { mr: "merge requests", cr: "change requests", other: "pull requests" })}?` })}`;
  const description =
    action === "merge"
      ? msg`Merge #${{ number: detail.number }} and its unmerged layers below into ${{ base: stack.base }} using ${{ method }}. ${{ host }} checks their rules before merging or queueing them and rebases the remaining stack after merging.`
      : action === "enable-auto-merge"
        ? msg`Merge #${{ number: detail.number }} and its unmerged layers below into ${{ base: stack.base }} using ${{ method }} once every one of them meets the requirements on ${{ host }}. This may happen immediately.`
        : msg`Rebase the remote branches from bottom to top onto ${{ base: stack.base }}. This rewrites branch history and may restart checks. If a layer fails, earlier updates remain.`;
  return Dialog.Root(h, {
    key: "stack-confirm",
    props: { open: true },
    onEmit: Dialog.events(h, { onClose: () => Msg.CancelledStackAction() }),
    view: (dialog) =>
      Dialog.Content(h, dialog, {
        resolve: m,
        children: [
          Dialog.Header(h).children(
            Dialog.Title(h, dialog).children(m(title)),
            Dialog.Description(h, dialog).children(m(description)),
          ),
          Dialog.Panel(h).children(
            h.ul.class("max-h-48 space-y-1 overflow-y-auto text-sm").children(
              layers.map((layer) =>
                h.li
                  .key(String(layer.number))
                  .class("flex items-center gap-2 rounded-md bg-muted/50 px-3 py-2")
                  .children(
                    StateBadge(h, { state: layer.state, isDraft: layer.isDraft === true }, m),
                    h.span.class(`font-mono ${MUTED}`).children(`#${layer.number}`),
                    h.span
                      .attr("dir", layer.title ? textDirection(layer.title) : undefined)
                      .class("min-w-0 flex-1 truncate")
                      .children(layer.title || layer.headBranch),
                  ),
              ),
            ),
          ),
          Dialog.Footer(h).children(
            Button(h, { variant: "outline", onPress: Msg.CancelledStackAction() }).children(
              m(msg("Cancel")),
            ),
            Button(h, {
              disabled: stackActionBlocked(action, loaded, model.pending !== null),
              onPress: Msg.ConfirmedStackAction(),
            }).children(
              action === "merge"
                ? m(msg("Merge stack"))
                : action === "enable-auto-merge"
                  ? m(msg("Enable auto-merge"))
                  : m(msg("Rebase stack")),
            ),
          ),
        ],
      }),
  });
}

const STATE_TONE = {
  open: "text-emerald-600 dark:text-emerald-300/90",
  draft: "text-zinc-500 dark:text-zinc-400/80",
  closed: "text-red-600 dark:text-red-300/90",
  merged: "text-violet-600 dark:text-violet-300/90",
} as const;

/** The actions menu entries, by value; the menu lists those this pull request offers. */
interface HeaderAction {
  readonly value: string;
  readonly label: string;
  readonly icon?: LucideIconNode;
  readonly destructive?: boolean;
  readonly separatorBefore?: boolean;
  readonly disabled?: boolean;
  /** apps/web's second line under the label. */
  readonly description?: string;
  /** The keybinding the action also has, as the menu shows it. */
  readonly shortcut?: string | null;
}

function headerActions(
  model: DetailState,
  detail: PullRequestDetail,
  m: M,
  keybindings: ResolvedKeybindingsConfig,
  primary: PrimaryControl,
  canMergeSingle: boolean,
): ReadonlyArray<HeaderAction> {
  const term = changeRequestTerm(detail.provider);
  const actions = allowedActions(detail);
  const isOpen = detail.state === "open";
  // apps/web's menu leaves out what the primary button already does.
  const conflicting = detail.mergeability === "conflicting";
  const hasMethod = allowedMergeMethods(detail).length > 0;
  const autoMergeArmed = detail.autoMergeEnabled === true;
  const showsDraftToggle =
    isOpen &&
    actions.has(detail.isDraft ? "ready" : "draft") &&
    !(detail.isDraft && primary === "ready");
  const showsEnableAutoMerge =
    canMergeSingle &&
    isOpen &&
    !autoMergeArmed &&
    primary !== "enable-auto-merge" &&
    !detail.isDraft &&
    !conflicting &&
    actions.has("enable-auto-merge") &&
    hasMethod;
  const showsMergeNow =
    detail.mergeQueue === undefined &&
    canMergeSingle &&
    isOpen &&
    (primary === "enable-auto-merge" || primary === "auto-merge-armed") &&
    detail.unresolvedThreadsBlockMerge !== true &&
    actions.has("merge") &&
    !detail.isDraft &&
    !conflicting &&
    hasMethod;
  const showsDeleteBranch =
    !isOpen &&
    detail.capabilities.deleteBranch === true &&
    detail.capabilities.actions.includes("delete-branch") &&
    detail.viewerPermissions.actions.includes("delete-branch");
  const pending = model.pending !== null;
  const armed = (key: string, label: string) =>
    model.armed === key ? (CONFIRM_LABEL[key] ? m(CONFIRM_LABEL[key]) : label) : label;
  const list: Array<HeaderAction | null> = [
    { value: "link-thread", label: m(msg("Link to thread")), icon: Link2 },
    {
      value: "refresh",
      label: m(msg({ context: "verb, menu item" })`Refresh`),
      icon: RefreshCw,
      disabled: model.refreshing,
    },
    {
      value: "ask",
      label: m(msg("Ask a question")),
      icon: MessageCircleQuestion,
      description: model.besideComposer
        ? m(
            msg`Adds the ${select({ term }, { mr: "merge request", cr: "change request", other: "pull request" })} to this thread's composer.`,
          )
        : m(
            msg`Opens a thread that knows which ${select({ term }, { mr: "merge request", cr: "change request", other: "pull request" })} you mean.`,
          ),
    },
    {
      value: "explain",
      label: m(
        msg`Explain this ${select({ term }, { mr: "MR", cr: "change request", other: "PR" })}`,
      ),
      icon: BookOpen,
      description: m(msg("A walk through the diff and what to read closely.")),
    },
    { value: "review", label: m(msg("Review in thread")), icon: MessagesSquare },
    ...(model.loaded?.guidesEnabled === true
      ? [{ value: "guide", label: m(msg("Write guide")), icon: ScrollText }]
      : []),
    showsDraftToggle
      ? {
          value: detail.isDraft ? "ready" : "draft",
          label: detail.isDraft ? m(msg("Ready for review")) : m(msg("Convert to draft")),
          icon: detail.isDraft ? GitPullRequestArrow : GitPullRequestDraft,
          separatorBefore: true,
          disabled: pending,
        }
      : null,
    showsMergeNow
      ? {
          value: "merge",
          label: armed("merge", m(msg("Merge now"))),
          icon: GitMerge,
          disabled: pending,
        }
      : null,
    showsEnableAutoMerge
      ? {
          value: "enable-auto-merge",
          label: armed("enable-auto-merge", m(msg("Enable auto-merge"))),
          icon: Clock,
          disabled: pending,
        }
      : null,
    canMergeSingle && isOpen && autoMergeArmed && actions.has("disable-auto-merge")
      ? {
          value: "disable-auto-merge",
          label:
            detail.mergeQueue === undefined
              ? m(msg("Disable auto-merge"))
              : m(msg("Remove from queue")),
          icon: Clock,
          disabled: pending,
        }
      : null,
    isOpen && detail.baseComparison === "behind" && actions.has("update-branch")
      ? {
          value: "update-branch",
          label: m(msg("Update branch")),
          icon: GitBranch,
          disabled: pending,
        }
      : null,
    (detail.workflowApprovalsRequired ?? 0) > 0 && actions.has("approve-workflows")
      ? {
          value: "approve-workflows",
          label: armed("approve-workflows", m(msg("Approve workflows to run"))),
          icon: CircleCheck,
          disabled: pending,
        }
      : null,
    {
      value: "open-host",
      label: m(msg("Open on host")),
      icon: ArrowUpRight,
      separatorBefore: true,
    },
    {
      value: "copy-link",
      label: m(msg("Copy link")),
      icon: Link,
      shortcut: shortcutLabelForCommand("thread.copyReference", { keybindings }),
    },
    {
      value: "copy-number",
      label: m(
        msg`Copy ${select({ term }, { mr: "MR", cr: "change request", other: "PR" })} number`,
      ),
      icon: Hash,
      shortcut: shortcutLabelForCommand("pullRequest.copyNumber", { keybindings }),
    },
    pullRequestCheckoutCommand(detail) === null
      ? null
      : {
          value: "copy-checkout",
          label: m(msg("Copy checkout command")),
          icon: Copy,
        },
    isOpen && actions.has("close")
      ? {
          value: "close",
          label: armed(
            "close",
            m(
              msg`Close ${select({ term }, { mr: "merge request", cr: "change request", other: "pull request" })}`,
            ),
          ),
          icon: GitPullRequestClosed,
          destructive: true,
          separatorBefore: true,
          disabled: pending,
        }
      : null,
    detail.state === "closed" && actions.has("reopen")
      ? {
          value: "reopen",
          label: m(msg("Reopen")),
          icon: GitPullRequestArrow,
          separatorBefore: true,
          disabled: pending,
        }
      : null,
    detail.state === "merged" && actions.has("revert")
      ? {
          value: "revert",
          label: armed("revert", m(msg("Revert changes"))),
          icon: RotateCcw,
          separatorBefore: true,
          disabled: pending,
        }
      : null,
    showsDeleteBranch
      ? {
          value: "delete-branch",
          label: armed("delete-branch", m(msg("Delete branch"))),
          icon: Trash2,
          destructive: true,
          separatorBefore: true,
          disabled: pending,
        }
      : null,
  ];
  return list.filter((entry): entry is HeaderAction => entry !== null);
}

function headerActionMessage(
  value: string,
  detail: PullRequestDetail,
  methods: ReadonlyArray<PullRequestMergeMethod>,
  m: M,
): PullRequestDetailPanelMessage | undefined {
  const method = methods.find((candidate) => `method:${candidate}` === value);
  if (method !== undefined) return Msg.SelectedMergeMethod({ method });
  switch (value) {
    case "refresh":
      return Msg.PressedRefresh();
    case "ask":
      return Msg.PressedAskPullRequest();
    case "explain":
      return Msg.PressedExplainPullRequest();
    case "review":
      return Msg.PressedLaunchReviewThread();
    case "guide":
      return Msg.SelectedTab({ tab: "guide" });
    case "update-branch":
      return Msg.PressedUpdateBranch({ method: "merge" });
    case "open-host":
      return Msg.PressedOpenExternal({ url: detail.url });
    case "copy-link":
      return Msg.PressedCopy({ text: detail.url, label: m(msg("Copied")) });
    case "copy-number":
      return Msg.PressedCopy({
        text: `${changeRequestSigil(detail.provider)}${detail.number}`,
        label: m(msg("Copied")),
      });
    case "link-thread":
      return Msg.PressedLinkToThread();
    case "copy-checkout": {
      const command = pullRequestCheckoutCommand(detail);
      return command === null
        ? undefined
        : Msg.PressedCopy({ text: command, label: m(msg("Checkout command copied")) });
    }
    default: {
      const action = PULL_REQUEST_ACTIONS.find((candidate) => candidate === value);
      return action === undefined ? undefined : Msg.PressedAction({ action });
    }
  }
}

const PULL_REQUEST_ACTIONS: ReadonlyArray<PullRequestAction> = [
  "merge",
  "ready",
  "draft",
  "close",
  "reopen",
  "delete-branch",
  "enable-auto-merge",
  "disable-auto-merge",
  "revert",
  "approve-workflows",
];

/** apps/web's PullRequestCopyableCode: the value itself is the button, with a code tooltip. */
function CopyableCode(
  h: DetailH,
  options: {
    readonly key: string;
    readonly value: string;
    readonly copyLabel: string;
    readonly onCopy: PullRequestDetailPanelMessage;
    readonly className?: string;
    readonly side?: "top" | "bottom";
  },
) {
  return Tooltip.Trigger(h, {
    key: options.key,
    label: `${options.copyLabel}: ${options.value}`,
    variant: "code",
    side: options.side ?? "top",
    render: (trigger) =>
      PlainButton(h, { element: trigger(h.button), onPress: options.onCopy })
        .attr("aria-label", options.copyLabel)
        .class(
          "relative grid w-fit min-w-0 max-w-full shrink cursor-pointer rounded px-1 py-0.5 text-left outline-none transition-colors pointer-coarse:after:absolute pointer-coarse:after:size-full pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11 hover:bg-accent/45 hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background",
          options.className ?? "",
        )
        .children(h.code.class("col-start-1 row-start-1 min-w-0 truncate").children(options.value)),
  });
}

/** apps/web's PullRequestBaseBranch: the base, with a warning once the branch falls behind it. */
function BaseBranch(
  h: DetailH,
  model: DetailState,
  detail: PullRequestDetail,
  stacked: boolean,
  m: M,
) {
  const label = [
    stacked ? LucideIcon(h, Layers, { size: 12, label: m(msg("Stacked pull request")) }) : null,
    h.code.class("flex min-w-0").children(h.span.class("truncate").children(detail.baseBranch)),
  ];
  const behind =
    detail.state === "open" &&
    detail.baseComparison === "behind" &&
    detail.mergeability === "mergeable";
  if (!behind) {
    return Tooltip.Trigger(h, {
      key: "base-branch",
      label: stacked
        ? m(msg`Stacked on ${{ baseBranch: detail.baseBranch }}`)
        : h.bdi.attr("dir", "ltr").children(detail.baseBranch),
      render: (trigger) =>
        trigger(h.button.attr("type", "button"))
          .class("inline-flex min-w-0 max-w-[40%] shrink-0 items-center gap-1 text-start")
          .children(label),
    });
  }
  const methods = canPerformPullRequestAction(detail, "update-branch")
    ? allowedPullRequestUpdateMethods(detail)
    : [];
  const baseBranch = detail.baseBranch;
  const summary =
    detail.behindBy === undefined
      ? m(msg`This branch is out-of-date with ${{ baseBranch }}.`)
      : m(
          msg`${plural({ count: detail.behindBy }, { one: part`This branch is out-of-date with ${{ baseBranch }} by ${{ formatted: detail.behindBy.toLocaleString() }} commit.`, other: part`This branch is out-of-date with ${{ baseBranch }} by ${{ formatted: detail.behindBy.toLocaleString() }} commits.` })}`,
        );
  return Popover.Root(h, {
    key: "base-freshness",
    props: { open: model.headerMenu === "freshness", side: "bottom", align: "start" },
    onEmit: Popover.events(h, {
      onOpen: () => Msg.RequestedOpenHeaderMenu({ menu: "freshness" }),
      onClose: () => Msg.RequestedCloseHeaderMenu(),
    }),
    view: (popover) =>
      h.span.class("contents").children(
        popover
          .trigger({ element: h.button, openOnHover: true, delay: 0, closeDelay: 120 })
          .attr("type", "button")
          .attr("aria-label", summary)
          .class(
            "inline-flex min-w-0 max-w-[40%] shrink-0 cursor-help items-center gap-1 rounded-sm text-warning-foreground outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
          )
          .children(...label, LucideIcon(h, TriangleAlert).attr("class", "size-3.5 shrink-0")),
        Popover.Content(h, popover, {
          popupClass: "max-w-80 px-3 py-2",
          padding: "none",
          children: [
            h.p.class("text-xs text-foreground").children(summary),
            h.p
              .class("mt-0.5 text-xs text-muted-foreground")
              .children(m(msg("Changes can be cleanly merged."))),
            methods.length > 0
              ? h.span.class("mt-2 flex flex-wrap items-center gap-1.5").children(
                  methods.map((method) =>
                    Button(h, {
                      size: "xs",
                      variant: "outline",
                      disabled: model.pending !== null,
                      onPress: Msg.PressedUpdateBranch({ method }),
                    })
                      .key(method)
                      .children(
                        LucideIcon(h, GitMerge, { size: 12 }),
                        method === "rebase"
                          ? m(msg("Update with rebase"))
                          : m(msg("Update branch")),
                      ),
                  ),
                )
              : null,
          ],
        }),
      ),
  });
}

/** The Check out menu: the loaded header's, and the loading ghost's once the list row is known. */
export function CheckoutMenu(h: DetailH, model: Pick<DetailState, "headerMenu" | "pending">, m: M) {
  const pending = model.pending;
  return Menu.Root(h, {
    key: "checkout",
    props: {
      open: model.headerMenu === "checkout",
      items: [
        { value: "worktree", label: m(msg("In a separate worktree")) },
        { value: "local", label: m(msg("In this repository")) },
      ],
      side: "bottom",
      align: "end",
    },
    onEmit: Menu.events(h, {
      onOpen: () => Msg.RequestedOpenHeaderMenu({ menu: "checkout" }),
      onClose: () => Msg.RequestedCloseHeaderMenu(),
      onPick: (value) =>
        value === "local" || value === "worktree"
          ? Msg.PressedCheckout({ mode: value })
          : undefined,
    }),
    view: (menu) =>
      h.div.class("contents").children(
        Button(h, {
          variant: "outline",
          size: "xs",
          disabled: pending !== null,
          element: menu.trigger({ element: h.button }),
        })
          .attr(
            "aria-label",
            pending === "checkout" ? m(msg("Checking out...")) : m(msg("Check out")),
          )
          .children(
            LucideIcon(h, GitBranch, { size: 14 }),
            h.span
              .class("@max-[35rem]/pr-header:hidden")
              .children(pending === "checkout" ? m(msg("Checking out...")) : m(msg("Check out"))),
            h.span
              .class("text-muted-foreground")
              .children(LucideIcon(h, ChevronDown, { size: 14 })),
          ),
        Menu.Popup(h, menu).children(
          Menu.Item(h, menu, { value: "worktree" })
            .attr("aria-label", m(msg("In a separate worktree")))
            .children(LucideIcon(h, FolderGit2, { size: 14 }), m(msg("In a separate worktree"))),
          Menu.Item(h, menu, { value: "local" })
            .attr("aria-label", m(msg("In this repository")))
            .children(LucideIcon(h, GitBranch, { size: 14 }), m(msg("In this repository"))),
        ),
      ),
  });
}

export function PullRequestDetailHeader(
  h: DetailH,
  model: DetailState,
  m: M,
  keybindings: ResolvedKeybindingsConfig,
) {
  const loaded = model.loaded;
  if (loaded === null) return null;
  const { detail, stack } = loaded;
  const term = changeRequestTerm(detail.provider);
  const actions = allowedActions(detail);
  const methods = allowedMergeMethods(detail);
  const mergeMethod = mergeMethodOf(model.mergeMethod, methods);
  const isOpen = detail.state === "open";
  const pending = model.pending;
  const canEditPr =
    detail.capabilities.edit?.changeRequest === true &&
    detail.viewerPermissions.editChangeRequest !== false;
  const stateKey = pullRequestStateKey(detail.state, detail.isDraft);
  const checkoutCommand = pullRequestCheckoutCommand(detail);

  const { nowMs } = model;

  const stackGate = stackControls(detail, loaded);
  const stackBlocked = stackGate.blockedReason;
  // A stack owns merging, so the single Merge and auto-merge give way to its controls.
  const primaryKind = resolvePrimaryControl(
    detail,
    stackGate.ownsMerge
      ? new Set(
          [...actions].filter((action) => action !== "merge" && action !== "enable-auto-merge"),
        )
      : actions,
    methods.length > 0,
  );
  // apps/web: a host that won't merge over unresolved threads says so on the Merge button.
  const mergeBlocked =
    stackBlocked ??
    (primaryKind === "merge" && detail.unresolvedThreadsBlockMerge === true
      ? msg("Resolve all threads before merging")
      : null);
  const viewerReview = viewerReviewOf(loaded);
  const menuActions = headerActions(
    model,
    detail,
    m,
    keybindings,
    primaryKind,
    stackBlocked === null,
  );
  const queue = detail.mergeQueue;
  const autoMergeLabel = queue
    ? m(
        msg`Queued (#${{ position: queue.position }}, ${select({ state: queue.state }, { queued: "waiting", mergeable: "ready to merge", unmergeable: "cannot merge", locked: "locked", other: "awaiting checks" })})`,
      )
    : detail.autoMergeMethod
      ? m(AUTO_MERGE_LABEL[detail.autoMergeMethod])
      : m(msg("Auto-merge"));
  const confirmable = (action: "merge" | "enable-auto-merge", label: string) => {
    const armed = model.armed === `primary:${action}`;
    return Button(h, {
      variant: "default",
      size: "xs",
      disabled: pending !== null,
      onPress: Msg.PressedAction({ action, primary: true }),
    })
      .on("blur", () => (armed ? Msg.PressedCancelConfirm() : undefined))
      .attr(
        "aria-label",
        pending === action
          ? action === "merge"
            ? m(msg("Merging..."))
            : m(msg("Enabling..."))
          : armed
            ? action === "merge"
              ? m(msg("Confirm merge?"))
              : m(msg("Confirm auto-merge?"))
            : label,
      )
      .children(
        LucideIcon(h, armed ? Check : GitMerge, { size: 14 }),
        h.span
          .class("@max-[30rem]/pr-header:hidden")
          .children(
            pending === action
              ? action === "merge"
                ? m(msg("Merging..."))
                : m(msg("Enabling..."))
              : armed
                ? action === "merge"
                  ? m(msg("Confirm merge?"))
                  : m(msg("Confirm auto-merge?"))
                : label,
          ),
      );
  };
  const armedBadge = Tooltip.Trigger(h, {
    key: "auto-merge-armed",
    label: m(
      msg`${{ label: autoMergeLabel }}: the host will merge this on its own once its requirements are met`,
    ),
    render: (trigger) =>
      trigger(h.button.attr("type", "button"))
        .class("inline-flex")
        .children(
          Badge(h, { variant: "info", size: "control" })
            .attr("role", "img")
            .attr("aria-label", autoMergeLabel)
            .children(
              LucideIcon(h, GitMerge, { size: 14 }),
              h.span.class("@max-[30rem]/pr-header:hidden").children(autoMergeLabel),
            ),
        ),
  });
  // apps/web's PullRequestPrimaryAction: one prominent control for where the pull request stands.
  const primary =
    primaryKind === "resolve"
      ? Tooltip.Trigger(h, {
          key: "resolve-conflicts",
          label: m(msg("Resolve conflicts")),
          render: (trigger) =>
            Button(h, {
              element: trigger(h.button),
              variant: "destructive-outline",
              size: "xs",
              disabled: pending !== null,
              onPress: Msg.PressedResolveConflicts(),
            })
              .attr("aria-label", m(msg("Resolve conflicts")))
              .children(
                LucideIcon(h, TriangleAlert, { size: 14 }),
                h.span.class("@max-[30rem]/pr-header:hidden").children(m(msg("Resolve conflicts"))),
              ),
        })
      : primaryKind === "ready"
        ? Button(h, {
            variant: "default",
            size: "xs",
            disabled: pending !== null,
            onPress: Msg.PressedAction({ action: "ready" }),
          })
            .attr("aria-label", m(msg("Ready for review")))
            .children(
              LucideIcon(h, GitPullRequestArrow, { size: 14 }),
              h.span.class("@max-[30rem]/pr-header:hidden").children(m(msg("Ready for review"))),
            )
        : primaryKind === "enable-auto-merge" && mergeMethod !== null
          ? confirmable("enable-auto-merge", m(AUTO_MERGE_LABEL[mergeMethod]))
          : primaryKind === "auto-merge-armed"
            ? armedBadge
            : primaryKind === "merge" && mergeMethod !== null
              ? confirmable("merge", m(MERGE_METHOD_LABEL[mergeMethod]))
              : primaryKind === "merged" || primaryKind === "closed"
                ? Badge(h, { variant: "outline", size: "control" }).children(
                    h.span.class("flex items-center gap-1", STATE_TONE[stateKey]).children(
                      LucideIcon(h, stateKey === "merged" ? GitMerge : GitPullRequestClosed, {
                        size: 14,
                      }),
                      pullRequestStateLabel(detail.state, detail.isDraft, m),
                    ),
                  )
                : null;
  const armedAlongside =
    isOpen && detail.autoMergeEnabled === true && primaryKind !== "auto-merge-armed"
      ? armedBadge
      : null;

  const checkoutMenu = CheckoutMenu(h, model, m);

  const actionsMenu = Menu.Root(h, {
    key: "actions",
    props: {
      open: model.headerMenu === "actions",
      items: [
        ...menuActions.map((entry) => ({
          value: entry.value,
          label: entry.label,
          disabled: entry.disabled,
        })),
        ...(queue === undefined ? methods : []).map((method) => ({
          value: `method:${method}`,
          label: m(MERGE_METHOD_LABEL[method]),
          checked: method === mergeMethod,
        })),
      ],
      side: "bottom",
      align: "end",
    },
    onEmit: Menu.events(h, {
      onOpen: () => Msg.RequestedOpenHeaderMenu({ menu: "actions" }),
      onClose: () => Msg.RequestedCloseHeaderMenu(),
      onPick: (value) => headerActionMessage(value, detail, methods, m),
    }),
    view: (menu) =>
      h.div.class("contents").children(
        Button(h, {
          variant: "ghost",
          size: "icon-xs",
          element: menu.trigger({ element: h.button }),
        })
          .attr(
            "aria-label",
            m(
              msg`More ${select({ term }, { mr: "merge request", cr: "change request", other: "pull request" })} actions`,
            ),
          )
          .children(LucideIcon(h, Ellipsis, { size: 16 })),
        Menu.Popup(h, menu).children(
          menuActions.flatMap((entry, index) => [
            entry.separatorBefore && index > 0
              ? Menu.Separator(h, menu).key(`sep:${entry.value}`)
              : null,
            Menu.Item(h, menu, {
              value: entry.value,
              variant: entry.destructive ? "destructive" : "default",
              closeOnClick: !CONFIRMED_ACTIONS.has(entry.value) || model.armed === entry.value,
            })
              .key(entry.value)
              .attr("aria-label", entry.label)
              .children(
                entry.icon
                  ? LucideIcon(h, entry.icon, { size: 14 }).attr(
                      "class",
                      entry.description ? "mt-1 size-3.5 shrink-0 self-start" : "size-3.5",
                    )
                  : null,
                entry.description
                  ? h.span
                      .class("flex min-w-0 flex-col")
                      .children(
                        h.span.children(entry.label),
                        h.span
                          .class("max-w-64 text-xs text-muted-foreground")
                          .children(entry.description),
                      )
                  : entry.label,
                entry.shortcut ? Menu.Shortcut(h).children(entry.shortcut) : null,
              ),
          ]),
          isOpen && actions.has("merge") && methods.length > 1
            ? [
                Menu.Separator(h, menu).key("sep:methods"),
                Menu.GroupLabel(h, menu, { group: "methods" })
                  .key("methods-label")
                  .children(m(msg("Merge method"))),
                menu
                  .radioGroup(h.div)
                  .key("methods")
                  .children(
                    methods.map((method) =>
                      Menu.RadioItem(h, menu, { value: `method:${method}`, closeOnClick: false })
                        .key(method)
                        .attr("aria-label", m(MERGE_METHOD_LABEL[method]))
                        .children(
                          h.span
                            .class("flex min-w-0 items-center gap-2")
                            .children(
                              LucideIcon(h, GitMerge, { size: 14 }).attr("class", "size-3.5"),
                              h.span.children(m(MERGE_METHOD_LABEL[method])),
                            ),
                        ),
                    ),
                  ),
              ]
            : null,
        ),
      ),
  });

  return h.div
    .class(
      "@container/pr-header grid min-w-0 shrink-0 grid-cols-[minmax(0,1fr)_auto] items-start gap-x-2 border-b border-border/60",
    )
    .children(
      h.div
        .class(
          "flex h-7 min-w-0 items-center gap-1 overflow-hidden pl-4 text-sm text-muted-foreground sm:text-xs",
        )
        .children(
          PlainButton(h, {
            onPress: Msg.PressedOpenExternal({
              url: detail.url.replace(/\/(pull|merge_requests)\/\d+.*$/, ""),
            }),
          })
            .attr("aria-label", m(msg`Open ${{ repository: detail.repository }} repository`))
            .class(
              "min-w-0 cursor-pointer truncate text-left font-medium text-muted-foreground underline-offset-2 hover:text-foreground hover:underline",
            )
            .children(detail.repository),
          PlainButton(h, { onPress: Msg.PressedOpenExternal({ url: detail.url }) })
            .attr(
              "aria-label",
              m(
                msg`Open ${select({ term }, { mr: "merge request", cr: "change request", other: "pull request" })} #${{ number: detail.number }} on host`,
              ),
            )
            .class(
              "inline-flex shrink-0 cursor-pointer items-center gap-0.5 font-medium underline-offset-2 hover:underline",
              STATE_TONE[stateKey],
            )
            .children(`#${detail.number}`, LucideIcon(h, ExternalLink, { size: 10 })),
        ),
      h.div.class("mr-4 flex h-7 shrink-0 select-none items-center justify-end gap-1").children(
        detail.visibility === "private"
          ? Badge(h, { variant: "outline", size: "lg" }).children(
              h.span
                .class("flex items-center gap-1 text-muted-foreground")
                .children(LucideIcon(h, Lock, { size: 14 }), m(msg("Private"))),
            )
          : null,
        stack !== null ? StackPopover(h, model, loaded, stack, m) : null,
        stack !== null ? StackPrimary(h, model, loaded, stack, m) : null,
        armedAlongside,
        viewerReview !== null &&
          ApproveControl(
            h,
            model,
            m,
            viewerReview,
            detail.headSha ?? null,
            detail.viewerPermissions.approvalAdvisory !== true &&
              !stackGate.ownsMerge &&
              primaryKind !== "merge" &&
              primaryKind !== "enable-auto-merge",
            detail.viewerPermissions.approvalAdvisory === true,
          ),
        mergeBlocked !== null && (primaryKind === "merge" || primaryKind === "enable-auto-merge")
          ? Tooltip.Trigger(h, {
              key: "merge-blocked",
              label: m(mergeBlocked),
              render: (trigger) =>
                Button(h, {
                  element: trigger(h.button),
                  variant: "default",
                  size: "xs",
                  disabled: true,
                }).children(
                  LucideIcon(h, GitMerge, { size: 14 }),
                  h.span
                    .class("@max-[30rem]/pr-header:hidden")
                    .children(
                      primaryKind === "merge" && mergeMethod !== null
                        ? m(MERGE_METHOD_LABEL[mergeMethod])
                        : m(msg("Auto-merge")),
                    ),
                ),
            })
          : primary,
        loaded.stackFailed && stack === null && stackBlocked !== null
          ? Button(h, {
              variant: "ghost",
              size: "xs",
              onPress: Msg.PressedRetryStack(),
            }).children(m(msg("Retry stack lookup")))
          : null,
        checkoutMenu,
        actionsMenu,
      ),
      h.div.class("col-span-2 mt-1 min-w-0 px-4 pb-4").children(
        model.editingTitle !== null
          ? h.div
              .class("flex items-center gap-2")
              // Escape from the Save and Cancel buttons closes the editor, not the page.
              .on(
                "keydown",
                ({ key, composing }) =>
                  key === "Escape" && !composing ? Msg.PressedCancelTitle() : undefined,
                { preventDefault: true },
              )
              .children(
                Input(h, {
                  value: model.editingTitle,
                  onUpdate: (value) => Msg.UpdatedTitleDraft({ value }),
                })
                  .attr(
                    "aria-label",
                    m(
                      msg`${select({ term }, { mr: "Merge request", cr: "Change request", other: "Pull request" })} title`,
                    ),
                  )
                  .ref(EditTitleInput)
                  .attr("dir", textDirection(model.editingTitle) ?? "auto")
                  .on(
                    "keydown",
                    ({ key, composing }) =>
                      key === "Enter" && !composing
                        ? Msg.PressedSaveTitle()
                        : key === "Escape" && !composing
                          ? Msg.PressedCancelTitle()
                          : undefined,
                    { preventDefault: true },
                  ),
                Button(h, {
                  variant: "default",
                  size: "sm",
                  disabled: pending === "title",
                  onPress: Msg.PressedSaveTitle(),
                }).children(m(msg("Save"))),
                Button(h, {
                  variant: "outline",
                  size: "sm",
                  onPress: Msg.PressedCancelTitle(),
                }).children(m(msg("Cancel"))),
              )
          : h.div.class("group flex min-h-7 min-w-0 items-center gap-1 sm:min-h-6").children(
              h.h1
                .class(
                  "min-w-0 flex-1 truncate text-base font-semibold leading-snug text-foreground",
                )
                .attr("title", model.savingTitle ?? detail.title)
                .attr("dir", textDirection(model.savingTitle ?? detail.title))
                .children(model.savingTitle ?? detail.title),
              canEditPr
                ? Button(h, {
                    variant: "ghost-muted",
                    size: "icon-xs",
                    onPress: Msg.PressedEditTitle(),
                  })
                    .ref(EditTitleButton)
                    .attr("aria-label", m(msg("Edit title")))
                    .class("opacity-0 group-hover:opacity-100 focus-visible:opacity-100")
                    .children(LucideIcon(h, Pencil, { size: 14 }))
                : null,
            ),
        h.div
          .class("mt-2 flex min-h-5 min-w-0 items-center gap-2 text-xs text-muted-foreground")
          .children(
            h.span
              .class(
                "flex max-w-[calc(100%-5rem)] shrink-0 items-center gap-1.5 whitespace-nowrap only:max-w-full",
              )
              .children(
                ActorLabel(h, loaded.activity?.author ?? detail.author).class("text-foreground"),
                h.span
                  .attr("aria-hidden", "true")
                  .class("shrink-0 text-muted-foreground/50")
                  .children("·"),
                h.span.children(
                  m(
                    msg({
                      context: "followed by a relative time such as 5m ago or just now",
                    })`updated ${{ time: formatRelativeTimeLabel(detail.updatedAt, m, nowMs) }}`,
                  ),
                ),
              ),
            checkoutCommand === null
              ? null
              : CopyableCode(h, {
                  key: "copy-checkout",
                  value: checkoutCommand,
                  copyLabel: m(msg("Copy checkout command")),
                  onCopy: Msg.PressedCopy({
                    text: checkoutCommand,
                    label: m(msg("Checkout command copied")),
                  }),
                  className: "ml-auto font-mono",
                  side: "bottom",
                }),
          ),
        h.div
          .class("mt-4 flex min-h-5 min-w-0 items-center gap-2 text-xs text-muted-foreground")
          .children(
            h.span
              .class(
                "flex min-w-0 flex-1 items-center gap-1.5 font-mono text-xs text-muted-foreground/70",
              )
              .children(
                BaseBranch(h, model, detail, loaded.stackedBase, m),
                LucideIcon(h, ArrowLeft, {
                  size: 14,
                  label: m(
                    msg({
                      context:
                        "screen reader label for an arrow between the base branch, read before it, and the head branch, read after it",
                    })`receives changes from`,
                  ),
                }).attr("class", "size-3.5 shrink-0 opacity-60"),
                CopyableCode(h, {
                  key: "copy-head",
                  value: detail.headBranch,
                  copyLabel: m(
                    msg`Copy ${select({ term }, { mr: "merge request", cr: "change request", other: "pull request" })} branch`,
                  ),
                  onCopy: Msg.PressedCopy({
                    text: detail.headBranch,
                    label: m(msg("Branch name copied")),
                  }),
                }),
              ),
            h.span
              .class("ml-auto inline-flex shrink-0 items-baseline justify-end gap-2")
              .children(
                h.span
                  .class("inline-flex min-w-16 items-baseline justify-end gap-1.5 tabular-nums")
                  .children(
                    LucideIcon(h, FileDiff, { size: 14 }),
                    m(
                      msg`${plural({ count: detail.changedFiles }, { one: part`${{ formatted: detail.changedFiles.toLocaleString(localeOf(m)) }} file`, other: part`${{ formatted: detail.changedFiles.toLocaleString(localeOf(m)) }} files` })}`,
                    ),
                  ),
                DiffStat(h, m, detail, "shrink-0 font-mono text-2xs"),
              ),
          ),
      ),
    );
}

export function PullRequestDetailBanners(h: DetailH, model: DetailState, m: M) {
  const detail = model.loaded?.detail;
  const dismiss = Button(h, {
    variant: "ghost-muted",
    size: "icon-micro",
    onPress: Msg.DismissedNotice(),
  })
    .attr("aria-label", m(msg("Dismiss")))
    .children(Icons.x(h, 11));
  return [
    model.unseenHeadSha !== null && detail?.headSha
      ? Alert(h, { variant: "warning", size: "sm" })
          .key("new-commits")
          .class("flex items-center justify-between gap-2")
          .children(
            h.span.children(
              m(
                msg`New commits were pushed. A merge or review still applies to ${{ sha: detail.headSha.slice(0, 7) }}.`,
              ),
            ),
            Button(h, {
              variant: "outline",
              size: "micro",
              disabled: model.refreshing,
              onPress: Msg.PressedLoadNewCommits(),
            }).children(m(msg("Load new commits"))),
          )
      : null,
    model.notice
      ? Alert(h, { variant: "success", size: "sm" })
          .key("notice")
          .class("flex items-center justify-between gap-2")
          .children(h.span.children(model.notice), dismiss)
      : null,
    model.writeError
      ? Alert(h, { variant: "error", size: "sm" })
          .key("write-error")
          .class("flex items-center justify-between gap-2")
          .children(h.span.children(model.writeError), dismiss)
      : null,
    model.error
      ? Alert(h, { variant: "error", size: "sm" }).key("load-error").children(model.error)
      : null,
    detail?.mergeQueueRemoval
      ? Alert(h, { variant: "warning", size: "sm" })
          .key("queue")
          .children(
            detail.mergeQueueRemoval.reason
              ? m(msg`Removed from the merge queue: ${{ reason: detail.mergeQueueRemoval.reason }}`)
              : m(msg("Removed from the merge queue.")),
          )
      : null,
  ];
}
