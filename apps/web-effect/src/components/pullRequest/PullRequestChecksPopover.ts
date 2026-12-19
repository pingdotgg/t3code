import { Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import {
  PullRequestCheck,
  PullRequestChecksState,
  type PullRequestCheckStatus,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { AsyncResult } from "effect/reactivity";
import { mSource, msg, part, plural } from "gt-i18n";
import type { M as Messages } from "gt-i18n";
import {
  CircleCheck,
  CircleDashed,
  CircleDot,
  CircleSlash,
  CircleX,
  OctagonX,
  type IconNode,
} from "lucide";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { describeSourceControlError } from "../../services/SourceControlApi.ts";
import { Button, LucideIcon, PlainButton, Popover, Spinner } from "../../ui/index.ts";
import { OpenExternal } from "./listShared.ts";
import { PullRequestRefArgs } from "./pullRequestRef.ts";
import { GetPullRequestDetail } from "./pullRequestWrites.ts";

// apps/web PullRequestChecksPopover: a pull request's checks behind its status, on list rows,
// watched pull requests, the thread's Details and the detail panel. Without `checks` it reads
// the pull request only once opened, so a long list asks the host for nothing.

const PASSING_TONE = "text-emerald-600 dark:text-emerald-300/90";
const PENDING_TONE = "text-amber-600 dark:text-amber-400/90";
const MUTED_TONE = "text-muted-foreground/70";

const CHECK_STATUS: Record<
  Exclude<PullRequestCheckStatus, "pending">,
  { readonly Icon: IconNode; readonly tone: string }
> = {
  "action-required": { Icon: CircleDot, tone: PENDING_TONE },
  success: { Icon: CircleCheck, tone: PASSING_TONE },
  failure: { Icon: CircleX, tone: "text-destructive" },
  cancelled: { Icon: OctagonX, tone: MUTED_TONE },
  skipped: { Icon: CircleSlash, tone: MUTED_TONE },
  neutral: { Icon: CircleDashed, tone: MUTED_TONE },
};

const CHECK_STATUS_LABEL = {
  pending: msg({ context: "check status" })`Running`,
  "action-required": msg("Awaiting action"),
  success: msg({ context: "check status" })`Passed`,
  failure: msg({ context: "check status" })`Failed`,
  cancelled: msg({ context: "check status" })`Cancelled`,
  skipped: msg({ context: "check status" })`Skipped`,
  neutral: msg({ context: "check status" })`Neutral`,
} as const;

const CHECKS_STATE = {
  passing: { label: msg("All checks have passed"), Icon: CircleCheck, tone: PASSING_TONE },
  failing: {
    label: msg("Some checks were not successful"),
    Icon: CircleX,
    tone: "text-destructive",
  },
  pending: {
    label: msg("Some checks haven't completed yet"),
    Icon: CircleDot,
    tone: PENDING_TONE,
  },
} as const;

const isWorkflowApproval = (check: Pick<PullRequestCheck, "status" | "url">) =>
  check.status === "action-required" &&
  check.url !== null &&
  /\/actions\/runs\/\d+(?:\/|$)/u.test(check.url);

/** apps/web pullRequestCheckStatusLabel: a workflow run waiting on a maintainer says so. */
export function checkStatusLabel(
  check: Pick<PullRequestCheck, "status" | "url">,
  m: Messages = mSource,
): string {
  return isWorkflowApproval(check)
    ? m(msg("Awaiting approval"))
    : m(CHECK_STATUS_LABEL[check.status]);
}

/** apps/web pullRequestChecksState: the checks' rollup, null when none ran. */
export function checksRollup(
  checks: ReadonlyArray<Pick<PullRequestCheck, "status">>,
): PullRequestChecksState | null {
  if (checks.length === 0) return null;
  const statuses = new Set(checks.map((check) => check.status));
  if (statuses.has("failure") || statuses.has("cancelled")) return "failing";
  if (statuses.has("pending") || statuses.has("action-required")) return "pending";
  return statuses.has("success") ? "passing" : null;
}

/** apps/web pullRequestChecksCountLabel: the short words beside the icon; null when all passed. */
export function checksCountLabel(
  checks: ReadonlyArray<Pick<PullRequestCheck, "status">>,
  m: Messages = mSource,
): string | null {
  const count = (statuses: ReadonlyArray<PullRequestCheckStatus>) =>
    checks.filter((check) => statuses.includes(check.status)).length;
  const failed = count(["failure", "cancelled"]);
  if (failed > 0) {
    return m(
      msg`${plural(
        { count: failed },
        { one: part`${{ count: failed }} failed`, other: part`${{ count: failed }} failed` },
      )}`,
    );
  }
  const awaitingAction = count(["action-required"]);
  if (awaitingAction > 0) {
    return m(
      msg`${plural(
        { count: awaitingAction },
        {
          one: part`${{ count: awaitingAction }} awaiting action`,
          other: part`${{ count: awaitingAction }} awaiting action`,
        },
      )}`,
    );
  }
  const running = count(["pending"]);
  if (running > 0) {
    return m(
      msg`${plural(
        { count: running },
        { one: part`${{ count: running }} running`, other: part`${{ count: running }} running` },
      )}`,
    );
  }
  return null;
}

/** apps/web summarizePullRequestChecks: one line on where the checks stand. */
export function summarizeChecks(
  checks: ReadonlyArray<Pick<PullRequestCheck, "status" | "url">>,
  m: Messages = mSource,
): string {
  if (checks.length === 0) return m(msg("No checks reported"));
  const actionRequired = checks.filter((check) => check.status === "action-required");
  const workflows = actionRequired.filter(isWorkflowApproval).length;
  const others = actionRequired.length - workflows;
  const total = checks.length;
  const failed = checks.filter(
    (check) => check.status === "failure" || check.status === "cancelled",
  ).length;
  const pending = checks.filter((check) => check.status === "pending").length;
  const passed = checks.filter((check) => check.status === "success").length;
  if (failed > 0) return m(msg`${{ failed }} of ${{ total }} failing`);
  if (workflows > 0 && others > 0) {
    return m(
      msg`${plural(
        { workflows },
        { one: part`${{ workflows }} workflow`, other: part`${{ workflows }} workflows` },
      )} and ${plural(
        { checks: others },
        { one: part`${{ checks: others }} check`, other: part`${{ checks: others }} checks` },
      )} awaiting action`,
    );
  }
  if (workflows > 0) {
    return m(
      msg`${plural(
        { count: workflows },
        {
          one: part`${{ count: workflows }} workflow awaiting approval`,
          other: part`${{ count: workflows }} workflows awaiting approval`,
        },
      )}`,
    );
  }
  if (others > 0) {
    return m(
      msg`${plural(
        { count: others },
        {
          one: part`${{ count: others }} check awaiting action`,
          other: part`${{ count: others }} checks awaiting action`,
        },
      )}`,
    );
  }
  if (pending > 0) return m(msg`${{ pending }} of ${{ total }} running`);
  return passed === total
    ? m(msg("All checks passed"))
    : m(msg`${{ passed }} of ${{ total }} passing`);
}

/** apps/web groupPullRequestChecks: what needs attention, what still runs, what finished. */
function groupChecks(checks: ReadonlyArray<PullRequestCheck>) {
  return {
    attention: checks.filter((check) =>
      ["failure", "cancelled", "action-required"].includes(check.status),
    ),
    running: checks.filter((check) => check.status === "pending"),
    completed: checks.filter((check) => ["success", "skipped", "neutral"].includes(check.status)),
  };
}

/** apps/web PullRequestCheckStatusIcon. */
export function CheckStatusIcon<M>(h: Html.H<M>, status: PullRequestCheckStatus) {
  if (status === "pending") {
    return h.span.class("inline-flex shrink-0 text-amber-500").children(Spinner(h, { size: 14 }));
  }
  const { Icon, tone } = CHECK_STATUS[status];
  return LucideIcon(h, Icon, { size: 14 }).attr("class", `size-3.5 shrink-0 ${tone}`);
}

export const ChecksPopoverVariant = Schema.Literals(["icon", "count", "summary"]);

const ChecksPopoverMessage = UiSchema.TaggedEnum({
  RequestedOpen: {},
  RequestedClose: {},
  PressedShowAll: {},
  PressedOpenDetails: { url: Schema.String },
});

const ChecksPopoverProps = Schema.Struct({
  checksState: PullRequestChecksState,
  /** The checks when the caller holds them; null reads the pull request once opened. */
  checks: Schema.NullOr(Schema.Array(PullRequestCheck)),
  reference: Schema.NullOr(PullRequestRefArgs),
  /** The list's rollup moved on since these checks were read. */
  stale: Schema.Boolean,
  /**
   * `icon` shows the state's icon (with `label` beside it on a list row), `count` adds how many
   * failed or run, `summary` the one-line summary.
   */
  variant: ChecksPopoverVariant,
  /** Words beside the icon, for a row that states its status instead of only showing it. */
  label: Schema.NullOr(Schema.String),
  align: Schema.Literals(["start", "end"]),
  /** The trigger's look where its surroundings set one, such as the thread's Details rows. */
  triggerClass: Schema.NullOr(Schema.String),
});
type ChecksPopoverProps = typeof ChecksPopoverProps.Type;

export const PullRequestChecksPopover = Html.component({
  name: "PullRequestChecksPopover",
  props: ChecksPopoverProps,
  model: Schema.Struct({
    open: Schema.Boolean,
    showAll: Schema.Boolean,
    /** Opened once: the read stays, so a closing popover keeps its checks through its exit. */
    read: Schema.Boolean,
  }),
  message: ChecksPopoverMessage,
  reads: { i18n: I18n },
  queries: {
    detail: {
      queryMany: GetPullRequestDetail,
      args: ({ props, model }) =>
        model.read && props.checks === null && props.reference !== null
          ? [{ reference: props.reference }]
          : [],
      restore: false,
    },
  },
})
  .make({
    init: () => ({ open: false, showAll: false, read: false }),
    update: {
      RequestedOpen: ($) => $.evolve({ open: true, read: true }),
      RequestedClose: ($) => $.evolve({ open: false }),
      PressedShowAll: ($) => $.evolve({ showAll: !$.model.showAll }),
      PressedOpenDetails: ($, { url }) => $.run(OpenExternal.make({ url })),
    },
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n.locale);
      const { checksState, checks, stale, variant, label } = h.props;
      const presentation = CHECKS_STATE[checksState];
      const stateLabel = m(presentation.label);
      const summary = checks === null || stale ? null : summarizeChecks(checks, m);
      const variantLabel =
        variant === "count" && checks !== null
          ? checksCountLabel(checks, m)
          : variant === "summary"
            ? summary
            : null;
      const showsSpinner =
        variant === "summary" &&
        checksState === "pending" &&
        !stale &&
        checks !== null &&
        !checks.some((check) => check.status === "action-required");
      const stateIcon = showsSpinner
        ? CheckStatusIcon(h, "pending")
        : LucideIcon(h, presentation.Icon, { size: 14 }).attr(
            "class",
            `${label === null || variant !== "icon" ? "size-3.5" : "size-3 shrink-0"} ${presentation.tone}`,
          );

      const body = () => {
        if (stale) {
          return h.p
            .class("text-xs text-muted-foreground")
            .children(
              m(msg("Check details are out of date. Refresh the pull request to update them.")),
            );
        }
        if (checks !== null) return checksBody(checks);
        if (h.props.reference === null) return null;
        const result = Option.match(h.queries.detail.get({ reference: h.props.reference }), {
          onNone: () => null,
          onSome: (entry) => entry.result,
        });
        const error = result === null ? null : Option.getOrNull(AsyncResult.error(result));
        if (error !== null) {
          return h.p
            .class("text-xs text-muted-foreground")
            .children(describeSourceControlError(error));
        }
        const detail = result === null ? null : Option.getOrNull(AsyncResult.value(result));
        if (detail === null) {
          return h.p
            .class("text-xs text-muted-foreground")
            .children(
              result === null || result.waiting || AsyncResult.isInitial(result)
                ? m(msg("Loading checks…"))
                : m(msg("No checks reported")),
            );
        }
        return checksBody(detail.checks);
      };

      const checksBody = (all: ReadonlyArray<PullRequestCheck>) => {
        if (all.length === 0) {
          return h.p.class("text-xs text-muted-foreground").children(m(msg("No checks reported")));
        }
        const { attention, running, completed } = groupChecks(all);
        const canCollapse = attention.length + running.length > 0 && completed.length > 0;
        const visible = [
          ...attention,
          ...running,
          ...(model.showAll || !canCollapse ? completed : []),
        ];
        const hasDetails = visible.some((check) => check.url !== null);
        return h.div.children(
          h.ul
            .class(
              "grid max-h-64 gap-x-2 gap-y-1 overflow-y-auto",
              hasDetails
                ? "grid-cols-[auto_minmax(0,1fr)_auto_auto]"
                : "grid-cols-[auto_minmax(0,1fr)_auto]",
            )
            .children(
              visible.map((check, index) =>
                h.li
                  .key(`${index}:${check.name}`)
                  .attr("data-check-status", check.status)
                  .class("col-span-full grid grid-cols-subgrid items-center text-xs")
                  .children(
                    CheckStatusIcon(h, check.status),
                    h.span
                      .class("min-w-0 truncate")
                      .attr("title", check.description ?? check.name)
                      .children(check.name),
                    h.span
                      .class("justify-self-end whitespace-nowrap text-muted-foreground")
                      .children(checkStatusLabel(check, m)),
                    check.url === null
                      ? null
                      : PlainButton(h, {
                          onPress: ChecksPopoverMessage.PressedOpenDetails({ url: check.url }),
                        })
                          .attr("aria-label", m(msg`Details for ${{ check: check.name }}`))
                          .class("cursor-pointer text-primary hover:underline")
                          .children(m(msg("Details"))),
                  ),
              ),
            ),
          canCollapse
            ? Button(h, {
                variant: "ghost",
                size: "xs",
                onPress: ChecksPopoverMessage.PressedShowAll(),
              })
                .class("mt-1")
                .attr("aria-expanded", model.showAll ? "true" : "false")
                .children(model.showAll ? m(msg("Show less")) : m(msg("Show all")))
            : null,
        );
      };

      return Popover.Root(h, {
        key: "checks",
        props: {
          open: model.open,
          side: "bottom",
          align: h.props.align,
          collisionAvoidance: { align: "shift", fallbackAxisSide: "none" },
        },
        onEmit: Popover.events(h, {
          onOpen: () => ChecksPopoverMessage.RequestedOpen(),
          onClose: () => ChecksPopoverMessage.RequestedClose(),
        }),
        view: (popover) => {
          const element = popover.trigger({ element: h.button }).attr("type", "button");
          const trigger =
            variant === "icon"
              ? element
                  .attr(
                    "aria-label",
                    label === null ? m(msg`Checks: ${{ summary: stateLabel }}`) : undefined,
                  )
                  .class(
                    "inline-flex shrink-0 cursor-pointer items-center rounded-sm outline-none focus-visible:ring-1 focus-visible:ring-ring",
                    label === null ? "" : "min-w-0 shrink gap-1",
                    h.props.triggerClass ?? "",
                  )
                  .children(
                    stateIcon,
                    label === null
                      ? null
                      : [
                          h.span.class("truncate").children(label),
                          h.span
                            .class("sr-only")
                            .children(m(msg`Checks: ${{ summary: stateLabel }}`)),
                        ],
                  )
              : (h.props.triggerClass === null
                  ? Button(h, { variant: "ghost", size: "sm", element })
                  : element.class(h.props.triggerClass)
                )
                  .attr("aria-label", m(msg`Open checks: ${{ summary: summary ?? stateLabel }}`))
                  .children(
                    stateIcon,
                    variantLabel === null
                      ? null
                      : h.span.class("min-w-0 truncate tabular-nums").children(variantLabel),
                  );
          return h.span.class("contents").children(
            trigger,
            Popover.Content(h, popover, {
              popupClass: "w-80 max-w-[calc(100vw-2rem)]",
              children: [
                h.p.class("mb-2 text-sm font-medium").children(stateLabel),
                summary === null
                  ? null
                  : h.p.class("mb-2 text-xs text-muted-foreground").children(summary),
                body(),
              ],
            }),
          );
        },
      });
    },
  })
  .pipe(Component.provide([GetPullRequestDetail.layer]));

/** The popover with apps/web's defaults: an icon trigger aligned to its start. */
export const ChecksPopover = <M>(
  h: Html.H<M>,
  options: { readonly key: string } & Pick<ChecksPopoverProps, "checksState"> &
    Partial<Omit<ChecksPopoverProps, "checksState">>,
) =>
  PullRequestChecksPopover(h, {
    key: options.key,
    props: {
      checksState: options.checksState,
      checks: options.checks ?? null,
      reference: options.reference ?? null,
      stale: options.stale ?? false,
      variant: options.variant ?? "icon",
      label: options.label ?? null,
      align: options.align ?? "start",
      triggerClass: options.triggerClass ?? null,
    },
  });
