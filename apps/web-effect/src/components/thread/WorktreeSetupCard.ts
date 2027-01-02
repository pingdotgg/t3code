import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import { worktreeSetupStageLabel } from "@t3tools/client-runtime/contract-labels";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { WorktreeSetupSnapshot, type WorktreeSetupStage } from "@t3tools/contracts/worktreeSetup";
import { formatDuration } from "@t3tools/shared/orchestrationTimingCopy";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { msg, type M } from "gt-i18n";
import {
  Check,
  ChevronDown,
  ChevronRight,
  Circle,
  CircleAlert,
  Minus,
  Terminal,
  X,
  type IconNode,
} from "lucide";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { ThreadApi } from "../../services/ThreadApi.ts";
import { Button } from "../../ui/Button.ts";
import { LucideIcon } from "../../ui/Lucide.ts";
import { Spinner } from "../../ui/Spinner.ts";
import { shimmerLabel } from "./activityShimmer.ts";
import { LiveDuration } from "./LiveDuration.ts";

// apps/web WorktreeSetupCard: a new worktree's stages as work-log rows, with the setup script's
// last output lines, and Cancel / Open terminal while it runs.

export const WorktreeSetupCardMessage = UiSchema.TaggedEnum({
  ToggledDetails: {},
  PressedCancel: {},
  PressedOpenTerminal: { terminalId: Schema.String },
});
type WorktreeSetupCardMessage = typeof WorktreeSetupCardMessage.Type;

export const WorktreeSetupCardEvents = UiSchema.TaggedEnum({
  RequestedOpenSetupTerminal: { terminalId: Schema.String },
});

export const WorktreeSetupCardProps = Schema.Struct({
  /** The thread's machine, whose host stamps the setup's times. */
  environmentId: Schema.NullOr(EnvironmentId),
  threadId: ThreadId,
  snapshot: WorktreeSetupSnapshot,
  /** The folded form once the agent has started: one summary row, no Cancel. */
  embedded: Schema.Boolean,
  /** The project folder, named in Details while the server checks it. */
  projectRoot: Schema.optional(Schema.String),
});

/**
 * Stops a running setup. As in apps/web the outcome is not reported: the card shows the result,
 * and a setup that already ended has nothing to cancel.
 */
export class CancelWorktreeSetup extends Command.Service<CancelWorktreeSetup>()(
  "t3/thread/CancelWorktreeSetup",
  { args: { threadId: ThreadId }, success: Component.Noop },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ThreadApi;
      return ({ threadId }) =>
        api.cancelWorktreeSetup(threadId).pipe(Effect.ignore, Effect.as(Component.noop));
    }),
  );
}

type H = Html.H<WorktreeSetupCardMessage>;
type Stage = WorktreeSetupStage;

const ICON_CLASS = "size-4 shrink-0 stroke-2";
const STATUS_ICONS: Record<Exclude<Stage["status"], "running">, IconNode> = {
  done: Check,
  failed: X,
  warning: CircleAlert,
  skipped: Minus,
  pending: Circle,
};

function stageIcon(h: H, m: M, status: Stage["status"]) {
  return status === "running"
    ? Spinner(h, { size: 16, resolve: m })
    : LucideIcon(h, STATUS_ICONS[status], { size: 16, strokeWidth: 2 }).attr("class", ICON_CLASS);
}

function stageTone(status: Stage["status"]): string {
  switch (status) {
    case "failed":
      return "text-destructive-foreground";
    case "warning":
      return "text-warning-foreground";
    case "pending":
      return "text-secondary-label opacity-40";
    case "running":
    case "skipped":
    case "done":
      return "text-secondary-label";
  }
}

export function worktreeSetupHeaderLabel(snapshot: WorktreeSetupSnapshot, m: M): string {
  switch (snapshot.phase) {
    case "running":
      return m(msg("Setting up worktree…"));
    case "done":
      return snapshot.stages.some((stage) => stage.status === "failed")
        ? m(msg("Worktree ready, setup script failed"))
        : m(msg("Worktree ready"));
    case "failed":
      return m(msg("Worktree setup failed"));
    case "cancelled":
      return m(msg("Worktree setup cancelled"));
  }
}

function elapsed(m: M, startedAt: string | null, endMs: number | null): string | null {
  if (startedAt === null || endMs === null) return null;
  const start = Date.parse(startedAt);
  if (!Number.isFinite(start) || !Number.isFinite(endMs)) return null;
  return formatDuration(Math.max(0, endMs - start), m);
}

/** A finished duration; a running one is a LiveDuration. */
function duration(m: M, startedAt: string | null, endedAt: string | null): string | null {
  return endedAt === null ? null : elapsed(m, startedAt, Date.parse(endedAt));
}

function line(
  h: H,
  m: M,
  input: {
    readonly id: string;
    readonly status: Stage["status"];
    readonly label: string;
    readonly trailing: ReadonlyArray<
      string | ReturnType<typeof LiveDuration<WorktreeSetupCardMessage>> | null
    >;
  },
) {
  return h.div
    .attr("data-worktree-setup-stage", input.id)
    .attr("data-worktree-setup-status", input.status)
    .class("relative w-full min-w-0 rounded-md px-0.5 py-0.5")
    .children(
      h.div
        .class("flex min-h-6 min-w-0 items-center gap-1.5 text-sm leading-relaxed select-none")
        .children(
          h.div
            .class("flex min-w-0 flex-1 items-baseline gap-1.5")
            .children(
              h.span
                .class("relative w-6 shrink-0 leading-0")
                .children(
                  h.span
                    .class(
                      "inline-flex size-6 items-center justify-center align-[calc(0.5cap_-_0.75rem)] text-icon-muted",
                      input.status === "pending" ? "opacity-40" : "",
                    )
                    .children(stageIcon(h, m, input.status)),
                ),
              input.status === "running"
                ? shimmerLabel(h, input.label, `block min-w-0 flex-1 ${stageTone(input.status)}`)
                : h.span
                    .class("block min-w-0 flex-1 truncate", stageTone(input.status))
                    .children(input.label),
            ),
          input.trailing[0]
            ? h.span
                .attr("dir", "ltr")
                .class("max-w-1/2 min-w-0 truncate text-xs text-muted-foreground tabular-nums")
                .children(input.trailing[0])
            : null,
          input.trailing[1]
            ? h.span
                .class("shrink-0 text-xs text-muted-foreground tabular-nums")
                .children(input.trailing[1])
            : null,
        ),
    );
}

function stageRow(
  h: H,
  m: M,
  environmentId: EnvironmentId | null,
  snapshot: WorktreeSetupSnapshot,
  stage: Stage,
) {
  const label =
    stage.id === "setup-script" && snapshot.setupScript
      ? snapshot.setupScript.name
      : worktreeSetupStageLabel(stage.id, m);
  const detail =
    stage.status === "pending"
      ? null
      : stage.status === "skipped"
        ? (stage.detail ?? m(msg({ context: "worktree setup stage status" })`skipped`))
        : stage.id === "checkout" && stage.status === "running" && stage.percent !== null
          ? `${stage.percent}%`
          : stage.detail;
  const end = stage.endedAt ?? snapshot.endedAt;
  const start = Date.parse(stage.startedAt ?? "");
  const time =
    stage.status === "skipped" || stage.status === "pending"
      ? null
      : // A stage interrupted by the setup ending stops with it.
        end === null
        ? snapshot.phase === "running" && Number.isFinite(start)
          ? LiveDuration(h, {
              key: `live:${stage.id}:${start}`,
              props: { environmentId, sinceMs: start },
            })
          : null
        : elapsed(m, stage.startedAt, Date.parse(end));
  return line(h, m, { id: stage.id, status: stage.status, label, trailing: [detail, time] });
}

const OUTPUT_TAIL_LINES = 4;

function outputTail(h: H, lines: ReadonlyArray<string>, failed: boolean) {
  return h.pre
    .class(
      "mb-1 ml-8 overflow-hidden rounded-md border px-2.5 py-1.5 font-mono text-2xs leading-relaxed select-text",
      failed
        ? "border-destructive/20 bg-error-surface text-destructive-foreground"
        : "border-border bg-code text-muted-foreground",
    )
    .children(
      Array.from({ length: OUTPUT_TAIL_LINES }, (_, slot) => {
        const text = lines[lines.length - OUTPUT_TAIL_LINES + slot] ?? "";
        return h.div
          .key(String(slot))
          .class("truncate whitespace-pre")
          .children(text.length === 0 ? " " : text);
      }),
    );
}

function details(h: H, m: M, snapshot: WorktreeSetupSnapshot, projectRoot: string | undefined) {
  const term = (label: string) => h.dt.class("text-foreground/80").children(label);
  const value = (text: string) =>
    h.dd.class("min-w-0 truncate font-mono").attr("title", text).children(text);
  return h.dl
    .class(
      "mt-1 mb-1.5 ml-8 grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-xs text-muted-foreground",
    )
    .children(
      ...(projectRoot ? [term(m(msg("Project"))), value(projectRoot)] : []),
      ...(snapshot.branch ? [term(m(msg("Branch"))), value(snapshot.branch)] : []),
      ...(snapshot.baseRef
        ? [term(m(msg({ context: "git base branch" })`Base`)), value(snapshot.baseRef)]
        : []),
      ...(snapshot.worktreePath ? [term(m(msg("Path"))), value(snapshot.worktreePath)] : []),
      ...(snapshot.setupScript
        ? [term(m(msg({ context: "setup script" })`Setup`)), value(snapshot.setupScript.command)]
        : []),
    );
}

function summaryRow(h: H, m: M, snapshot: WorktreeSetupSnapshot) {
  const status: Stage["status"] =
    snapshot.phase === "failed" ||
    snapshot.phase === "cancelled" ||
    snapshot.stages.some((stage) => stage.id === "setup-script" && stage.status === "failed")
      ? "failed"
      : "done";
  return line(h, m, {
    id: "summary",
    status,
    label: worktreeSetupHeaderLabel(snapshot, m),
    trailing: [null, duration(m, snapshot.startedAt, snapshot.endedAt)],
  });
}

function headerRow(h: H, m: M, snapshot: WorktreeSetupSnapshot) {
  const finishedWithFailedStage =
    snapshot.phase === "done" && snapshot.stages.some((stage) => stage.status === "failed");
  const tone =
    snapshot.phase === "failed"
      ? "text-destructive-foreground"
      : finishedWithFailedStage
        ? "text-warning-foreground"
        : "text-muted-foreground";
  const time = duration(m, snapshot.startedAt, snapshot.endedAt);
  return h.div
    .class("border-b border-border/60 pb-2 pt-1")
    .children(
      h.div
        .class(
          "flex h-6 min-w-0 items-baseline gap-2 px-1 text-sm leading-relaxed tabular-nums",
          tone,
        )
        .children(
          h.span.class("min-w-0 shrink truncate").children(worktreeSetupHeaderLabel(snapshot, m)),
          time === null
            ? null
            : h.span.class("ml-auto shrink-0 text-xs text-muted-foreground").children(time),
        ),
    );
}

function actionButton(h: H, label: string, icon: IconNode, onPress: WorktreeSetupCardMessage) {
  return Button(h, { size: "xs", variant: "ghost-muted", onPress }).children(
    LucideIcon(h, icon),
    label,
  );
}

/** apps/web WorktreeSetupCard. A running stage's clock is its own component, so only it repaints. */
export const WorktreeSetupCard = Html.component({
  name: "WorktreeSetupCard",
  props: WorktreeSetupCardProps,
  model: Schema.Struct({ detailsOpen: Schema.Boolean }),
  message: WorktreeSetupCardMessage,
  events: WorktreeSetupCardEvents,
  reads: { i18n: I18n },
  restore: false,
})
  .make({
    init: () => ({ detailsOpen: false }),
    update: {
      ToggledDetails: ($) => $.evolve({ detailsOpen: (open) => !open }),
      PressedCancel: ($) => $.run(CancelWorktreeSetup.make({ threadId: $.props.threadId })),
      PressedOpenTerminal: ($, { terminalId }) =>
        $.emit(WorktreeSetupCardEvents.RequestedOpenSetupTerminal({ terminalId })),
    },
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n.locale);
      const { snapshot, embedded } = h.props;
      const running = snapshot.phase === "running";
      // The server is still checking the project: there is no setup to cancel yet.
      const checkingProject = snapshot.stages.some(
        (stage) => stage.id === "check-project" && stage.status === "running",
      );
      const setupStage = snapshot.stages.find((stage) => stage.id === "setup-script");
      const terminalId = snapshot.setupScript?.terminalId ?? null;
      const showTerminal =
        terminalId !== null && setupStage !== undefined && setupStage.status !== "pending";
      const collapsed = embedded && !running;
      const showHeader = !embedded && !running && snapshot.phase !== "done";
      const showTail =
        setupStage !== undefined &&
        (setupStage.status === "failed" ||
          (setupStage.status === "running" && setupStage.tail.length > 0));
      return h.section
        .attr("aria-label", m(msg("Worktree setup")))
        .attr("data-worktree-setup-phase", snapshot.phase)
        .children(
          showHeader ? headerRow(h, m, snapshot) : null,
          collapsed
            ? summaryRow(h, m, snapshot)
            : h.div
                .class(showHeader ? "pt-1.5" : "")
                .children(
                  snapshot.stages.map((stage) =>
                    h.div
                      .key(stage.id)
                      .children(
                        stageRow(h, m, h.props.environmentId, snapshot, stage),
                        stage.id === "setup-script" && showTail
                          ? outputTail(h, stage.tail, stage.status === "failed")
                          : null,
                      ),
                  ),
                ),
          snapshot.phase === "failed" && snapshot.error
            ? h.p.class("mt-1 ml-8 text-xs text-muted-foreground").children(snapshot.error)
            : null,
          h.div
            .class(
              "mt-0.5 ml-[calc(--spacing(6)+2px-(--spacing(2)-1px))] flex flex-wrap items-center gap-0.5",
            )
            .children(
              Button(h, {
                size: "xs",
                variant: "ghost-muted",
                onPress: WorktreeSetupCardMessage.ToggledDetails(),
              })
                .attr("aria-expanded", model.detailsOpen ? "true" : "false")
                .children(
                  LucideIcon(h, model.detailsOpen ? ChevronDown : ChevronRight),
                  m(msg("Details")),
                ),
              showTerminal && terminalId !== null
                ? actionButton(
                    h,
                    m(msg("Open terminal")),
                    Terminal,
                    WorktreeSetupCardMessage.PressedOpenTerminal({ terminalId }),
                  )
                : null,
              !embedded && running && !checkingProject
                ? actionButton(h, m(msg("Cancel")), X, WorktreeSetupCardMessage.PressedCancel())
                : null,
            ),
          model.detailsOpen
            ? details(h, m, snapshot, checkingProject ? h.props.projectRoot : undefined)
            : null,
          // The collapsed summary hides the failed setup's exit status and output, so Details does.
          model.detailsOpen && collapsed && setupStage?.status === "failed" && setupStage.detail
            ? h.p
                .class("mb-1 ml-8 wrap-anywhere text-xs text-muted-foreground tabular-nums")
                .children(setupStage.detail)
            : null,
          model.detailsOpen &&
            collapsed &&
            setupStage?.status === "failed" &&
            setupStage.tail.length > 0
            ? outputTail(h, setupStage.tail, true)
            : null,
        );
    },
  })
  .pipe(Component.provide(CancelWorktreeSetup.layer));
