import { toServerClock } from "@t3tools/client-runtime/clock";
import { formatRelativeTimeLabel } from "@t3tools/client-runtime/relative-time";
import { textDirection } from "@t3tools/shared/textDirection";
import type * as View from "effect/ui/View";
import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import * as Clock from "effect/Clock";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";

import * as Html from "effect/ui/html/Html";
import * as HtmlCommand from "effect/ui/html/HtmlCommand";
import {
  allWorkflowRunNodes,
  buildWorkflowFeed,
  buildWorkflowTimeline,
  groupWorkflowRuns,
  readWorkflowQuestion,
  workflowAgentSummary,
  workflowAnswer,
  workflowFlowFocus,
  workflowOneLine,
  workflowPausedBeat,
  workflowResultLines,
  workflowRunChildren,
  workflowRunNow,
  workflowSaidStart,
  workflowStepReferences,
  workflowStepTime,
  workflowWithdrawal,
  withWorkflowRun,
  type WorkflowBeat,
  type WorkflowFeedRow,
  type WorkflowQuickSteps,
  type WorkflowRunNode,
} from "@t3tools/client-runtime/workflows";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  WorkflowRunsSnapshot,
  type WorkflowQuestion,
  type WorkflowRun,
  type WorkflowRunReference,
} from "@t3tools/contracts/workflow";
import { formatModelSlugName } from "@t3tools/shared/model";
import { formatDuration } from "@t3tools/shared/orchestrationTiming";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Schema from "effect/Schema";
import { ArrowLeft, ArrowUpRight, Square } from "lucide";
import { msg, plural, part as gtPart } from "gt-i18n";
import type { M } from "gt-i18n";

import { I18n } from "../../i18n/I18n.ts";
import { localeOf, messagesFor } from "../../i18n/messages.ts";
import { MountWordsMarkdown } from "../../lib/wordsMarkdown.ts";
import { GetWorkflowRun } from "../../queries/GetWorkflowRun.ts";
import { LiveServerConfig } from "../../queries/LiveServerConfig.ts";
import { LiveShells } from "../../queries/LiveShells.ts";
import { LiveWorkflowRuns } from "../../queries/LiveWorkflowRuns.ts";
import { ProviderGlyph } from "../sidebar/sidebarVisuals.ts";
import * as WorkflowsApi from "../../services/WorkflowsApi.ts";
import { Alert, Button, Input, LinkButton, LucideIcon, PlainButton } from "../../ui/index.ts";
import { Icons } from "../Icons.ts";
import {
  interleave,
  nthTry,
  part,
  WORKFLOW_TONE_CLASS,
  WorkflowChip,
  WorkflowReferenceChip,
  WorkflowStateWord,
} from "./workflowUi.ts";
import { WorkflowPaneTabSchema } from "./paneTabs.ts";
import { AppClock, appClockMs } from "../../lib/appClock.ts";

const SAID_SHOWN = 320;

const queuedText = (ahead: number | undefined, resolve: M) =>
  ahead === undefined || ahead === 0
    ? resolve(msg({ context: "a workflow step waits for a free place" })`queued, next in line`)
    : resolve(
        msg`${plural({ count: ahead }, { one: gtPart`queued, ${{ count: ahead }} ahead`, other: gtPart`queued, ${{ count: ahead }} ahead` })}`,
      );

// What opened a transcript or linked item beside the run, by `opener`, which takes focus back.
const OpenerRef = Html.ref("WorkflowFeedOpener", "button");

export const WorkflowRunFeedProps = Schema.Struct({
  /** The environment running the workflow; the feed reads its runs from `LiveWorkflowRuns`. */
  environmentId: EnvironmentId,
  runId: Schema.String,
  theme: Schema.Literals(["dark", "light"]),
  /** What shows beside the run now, so the control that opened it reads as pressed. */
  shownTab: Schema.optional(Schema.NullOr(WorkflowPaneTabSchema)),
  /** Shown inside a view that has its own way back, so the feed shows none. */
  embedded: Schema.optional(Schema.Boolean),
  /** The view around it decides the run's questions, so each shows as a way there. */
  decides: Schema.optional(Schema.Boolean),
  /** The control that opened what just closed beside the run, which takes focus back. */
  focusOpener: Schema.optional(Schema.NullOr(Schema.String)),
});
export type WorkflowRunFeedProps = typeof WorkflowRunFeedProps.Type;

export const WorkflowRunFeedModel = Schema.Struct({
  picked: Schema.NullOr(Schema.String),
  confirmingCancel: Schema.Boolean,
  actionError: Schema.NullOr(Schema.String),
  reasons: Schema.Record(Schema.String, Schema.String),
  reasonNeededFor: Schema.Record(Schema.String, Schema.String),
  expanded: Schema.Record(Schema.String, Schema.Boolean),
  /** The clock the feed reads; null until it first ticks, when the view reads the time itself. */
  nowMs: Schema.NullOr(Schema.Number),
});
export type WorkflowRunFeedModel = typeof WorkflowRunFeedModel.Type;

export const WorkflowRunFeedMessage = UiSchema.TaggedEnum({
  TickedClock: { nowMs: Schema.Number },
  PickedRow: { key: Schema.String },
  PressedStop: {},
  PressedConfirmStop: {},
  PressedKeepRunning: {},
  PressedResume: {},
  PressedOpenRun: { runId: Schema.NullOr(Schema.String) },
  PressedOpenThread: {
    threadId: Schema.String,
    environmentId: Schema.NullOr(Schema.String),
    opener: Schema.String,
  },
  PressedOpenReference: { kind: Schema.String, key: Schema.String, opener: Schema.String },
  ReadiedFocusOpener: {},
  FocusedOpener: { found: Schema.Boolean },
  PressedDecide: {},
  PressedChoice: {
    key: Schema.String,
    name: Schema.String,
    choice: Schema.String,
    requireReason: Schema.Boolean,
  },
  PressedAddReason: { key: Schema.String },
  UpdatedReason: { key: Schema.String, value: Schema.String },
  ToggledSaid: { key: Schema.String },
  SucceededAction: {},
  FailedAction: { message: Schema.String },
});
export type WorkflowRunFeedMessage = typeof WorkflowRunFeedMessage.Type;

export const WorkflowRunFeedEvents = UiSchema.TaggedEnum({
  RequestedSelectRun: { runId: Schema.NullOr(Schema.String) },
  /** `environmentId` is the linked environment the thread is in, when not the run's own. */
  /** `opener` names the control that asked, for `focusOpener` once what it opened closes. */
  RequestedOpenThread: {
    threadId: Schema.String,
    environmentId: Schema.NullOr(Schema.String),
    opener: Schema.String,
  },
  RequestedOpenReference: { kind: Schema.String, key: Schema.String, opener: Schema.String },
  RequestedDecide: {},
  /** `focusOpener` was handled; `found` is false when that control no longer shows. */
  FocusedOpener: { found: Schema.Boolean },
});
export type WorkflowRunFeedEvents = typeof WorkflowRunFeedEvents.Type;

const actionResult = Effect.match({
  onSuccess: () => WorkflowRunFeedMessage.SucceededAction(),
  onFailure: (error: WorkflowsApi.WorkflowsRequestError) =>
    WorkflowRunFeedMessage.FailedAction({ message: WorkflowsApi.workflowsErrorText(error) }),
});

export class ResumeWorkflowRun extends Command.Service<ResumeWorkflowRun>()(
  "workflows/ResumeWorkflowRun",
  { args: { runId: Schema.String }, success: WorkflowRunFeedMessage },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      WorkflowsApi.WorkflowsApi,
      (api) =>
        ({ runId }) =>
          api.resume(runId).pipe(actionResult),
    ),
  );
}

export class CancelWorkflowRun extends Command.Service<CancelWorkflowRun>()(
  "workflows/CancelWorkflowRun",
  { args: { runId: Schema.String }, success: WorkflowRunFeedMessage },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      WorkflowsApi.WorkflowsApi,
      (api) =>
        ({ runId }) =>
          api.cancel(runId).pipe(actionResult),
    ),
  );
}

export class AnswerWorkflowQuestion extends Command.Service<AnswerWorkflowQuestion>()(
  "workflows/AnswerWorkflowQuestion",
  {
    args: {
      runId: Schema.String,
      name: Schema.String,
      choice: Schema.String,
      reason: Schema.NullOr(Schema.String),
    },
    success: WorkflowRunFeedMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      WorkflowsApi.WorkflowsApi,
      (api) =>
        ({ runId, name, choice, reason }) =>
          api
            .answer({ runId, name, choice, ...(reason === null ? {} : { reason }) })
            .pipe(actionResult),
    ),
  );
}

const questionKey = (question: WorkflowQuestion) =>
  `${question.runId}:${question.name}:${question.askedAt}`;

const findNode = (snapshot: WorkflowRunsSnapshot, runId: string) => {
  const all = allWorkflowRunNodes(groupWorkflowRuns([], snapshot.runs, snapshot.questions));
  return { all, node: all.find((candidate) => candidate.run.runId === runId) ?? null };
};

/**
 * apps/web's workflowRunRefreshKey, as the `GetWorkflowRun` revision: a live run's detail is read
 * again whenever the live snapshot changes, since its steps don't move `updatedAt`; an ended
 * run's only when it is updated.
 */
export const revisionOf = (snapshot: WorkflowRunsSnapshot, runId: string) => {
  const run = snapshot.runs.find((candidate) => candidate.runId === runId);
  if (run !== undefined && run.endedAt !== null) return `${runId}@${run.updatedAt}`;
  return [
    ...snapshot.runs.map((candidate) => `${candidate.runId}@${candidate.updatedAt}`),
    ...snapshot.questions.map((question) => `${question.runId}:${question.name}`),
  ].join("|");
};

const wholeSeconds = (ms: number) => Math.max(1000, Math.round(ms / 1000) * 1000);

const elapsedOf = (beat: WorkflowBeat) => Math.max(0, beat.endMs - beat.startMs);

type StepTone = "working" | "input" | "done" | "failed" | "quiet";

const beatTone = (beat: WorkflowBeat, asks: boolean): StepTone =>
  asks
    ? "input"
    : beat.status === "failed"
      ? "failed"
      : beat.status === "running"
        ? beat.kind === "sleep" || beat.kind === "wait" || beat.kind === "queue"
          ? "quiet"
          : "working"
        : "done";

const MARK_CLASS: Record<StepTone, string> = {
  working: "border-info bg-info",
  input: "border-warning bg-warning",
  done: "border-transparent bg-muted-foreground/45",
  failed: "border-destructive bg-destructive",
  quiet: "border-muted-foreground/50 bg-background",
};

export const WorkflowRunFeed = Html.component({
  name: "WorkflowRunFeed",
  props: WorkflowRunFeedProps,
  model: WorkflowRunFeedModel,
  message: WorkflowRunFeedMessage,
  events: WorkflowRunFeedEvents,
  reads: { now: AppClock, i18n: I18n },
  queries: {
    runs: {
      query: LiveWorkflowRuns,
      args: ({ props }) => ({ environmentId: props.environmentId }),
    },
    // apps/web's agent cards name the thread's model and show its provider's mark.
    shells: {
      query: LiveShells,
      args: ({ props }) => ({ environmentId: props.environmentId }),
    },
    config: {
      query: LiveServerConfig,
      args: ({ props }) => ({ environmentId: props.environmentId }),
    },
    detail: {
      query: GetWorkflowRun,
      args: ({ props, queries }) =>
        Option.match(AsyncResult.value(queries.runs), {
          onNone: () => undefined,
          onSome: (snapshot) => ({
            environmentId: props.environmentId,
            runId: props.runId,
            revision: revisionOf(snapshot, props.runId),
          }),
        }),
    },
    // apps/web reads the parent on its own when the list has dropped it, so its link still shows.
    parent: {
      query: GetWorkflowRun,
      args: ({ props, queries }) =>
        Option.match(AsyncResult.value(queries.runs), {
          onNone: () => undefined,
          onSome: (snapshot) => {
            const detail = Option.getOrNull(AsyncResult.value(queries.detail));
            const run = withWorkflowRun(snapshot, detail).runs.find(
              (candidate) => candidate.runId === props.runId,
            );
            const parentId = run?.parentRunId ?? null;
            return parentId === null || snapshot.runs.some((other) => other.runId === parentId)
              ? undefined
              : {
                  environmentId: props.environmentId,
                  runId: parentId,
                  revision: revisionOf(snapshot, parentId),
                };
          },
        }),
    },
  },
})
  .make({
    init: () => ({
      picked: null,
      confirmingCancel: false,
      actionError: null,
      reasons: {},
      reasonNeededFor: {},
      expanded: {},
      nowMs: null,
    }),
    // apps/web's useRunNowMs: "so far", "wakes in" and "tries again in" count each second while
    // the run is under way, and each minute after.
    subscriptions: ({ props, queries }) => {
      const snapshot = Option.getOrNull(AsyncResult.value(queries.runs));
      const run = snapshot === null ? null : findNode(snapshot, props.runId).node?.run;
      const live = run !== undefined && run !== null && run.endedAt === null;
      const opener = props.focusOpener ?? null;
      return [
        opener !== null &&
          Subscription.make("focus-opener", opener, () =>
            Stream.make(WorkflowRunFeedMessage.ReadiedFocusOpener()),
          ),
        Subscription.make(
          `clock:${live ? "second" : "minute"}`,
          Stream.fromSchedule(Schedule.spaced(live ? "1 second" : "1 minute")).pipe(
            Stream.mapEffect(() => Clock.currentTimeMillis),
            Stream.map((nowMs) => WorkflowRunFeedMessage.TickedClock({ nowMs })),
          ),
        ),
      ];
    },
    update: {
      TickedClock: ($, { nowMs }) => $.evolve({ nowMs }),
      PickedRow: ($, { key }) => $.evolve({ picked: key }),
      PressedStop: ($) => $.evolve({ confirmingCancel: true, actionError: null }),
      PressedKeepRunning: ($) => $.evolve({ confirmingCancel: false }),
      PressedConfirmStop: ($) =>
        $.evolve({ confirmingCancel: false }).run(CancelWorkflowRun.make({ runId: $.props.runId })),
      PressedResume: ($) =>
        $.evolve({ actionError: null }).run(ResumeWorkflowRun.make({ runId: $.props.runId })),
      PressedOpenRun: ($, { runId }) => $.emit(WorkflowRunFeedEvents.RequestedSelectRun({ runId })),
      PressedOpenThread: ($, { threadId, environmentId, opener }) =>
        $.emit(WorkflowRunFeedEvents.RequestedOpenThread({ threadId, environmentId, opener })),
      PressedOpenReference: ($, { kind, key, opener }) =>
        $.emit(WorkflowRunFeedEvents.RequestedOpenReference({ kind, key, opener })),
      ReadiedFocusOpener: ($) => {
        const opener = $.props.focusOpener;
        return opener === null || opener === undefined
          ? $
          : $.run(
              HtmlCommand.focus(
                OpenerRef.at(opener),
                ({ found }) => WorkflowRunFeedMessage.FocusedOpener({ found }),
                { preventScroll: true },
              ),
            );
      },
      FocusedOpener: ($, { found }) => $.emit(WorkflowRunFeedEvents.FocusedOpener({ found })),
      PressedDecide: ($) => $.emit(WorkflowRunFeedEvents.RequestedDecide()),
      PressedChoice: ($, { key, name, choice, requireReason }) => {
        const given = ($.model.reasons[key] ?? "").trim();
        // The server refuses it without a reason, so the field opens and says so instead.
        if (requireReason && given === "") {
          return $.evolve({
            reasons: (reasons) => ({ ...reasons, [key]: reasons[key] ?? "" }),
            reasonNeededFor: (needed) => ({ ...needed, [key]: choice }),
          });
        }
        return $.evolve({ actionError: null }).run(
          AnswerWorkflowQuestion.make({
            runId: $.props.runId,
            name,
            choice,
            reason: given === "" ? null : given,
          }),
        );
      },
      PressedAddReason: ($, { key }) =>
        $.evolve({ reasons: (reasons) => ({ ...reasons, [key]: reasons[key] ?? "" }) }),
      UpdatedReason: ($, { key, value }) =>
        $.evolve({ reasons: (reasons) => ({ ...reasons, [key]: value }) }),
      ToggledSaid: ($, { key }) =>
        $.evolve({ expanded: (expanded) => ({ ...expanded, [key]: !expanded[key] }) }),
      SucceededAction: ($) => $.evolve({ actionError: null }),
      FailedAction: ($, { message }) => $.evolve({ actionError: message }),
    },
    view: (h, model) => {
      const snapshot = Option.getOrNull(AsyncResult.value(h.queries.runs));
      if (snapshot === null) return h.div;
      const detail = Option.getOrNull(AsyncResult.value(h.queries.detail));
      // A run the list leaves out, as an old one a link names, is read on its own.
      const { all, node } = findNode(withWorkflowRun(snapshot, detail), h.props.runId);
      if (node === null) return h.div;
      const { run } = node;
      const m = messagesFor(h.reads.i18n.locale);
      const clockMs = toServerClock(h.props.environmentId, model.nowMs ?? appClockMs(h.reads.now));
      const ended = run.endedAt !== null;
      const nowMs = ended ? Date.parse(run.endedAt ?? run.updatedAt) : clockMs;
      const parent =
        all.find((candidate) => candidate.run.runId === run.parentRunId)?.run ??
        Option.getOrNull(
          Option.filter(
            Option.map(AsyncResult.value(h.queries.parent), (read) => read.run),
            (read) => read.runId === run.parentRunId,
          ),
        );
      const detailError = Option.getOrNull(
        Option.map(AsyncResult.error(h.queries.detail), WorkflowsApi.workflowsErrorText),
      );
      const steps = detail?.steps;
      const references = detail?.references ?? [];
      const shownTab = h.props.shownTab ?? null;
      // An open transcript is one thread in one environment; `env` is absent for the run's own.
      const openThread = shownTab !== null && "thread" in shownTab ? shownTab : null;
      const busy =
        h.isRunning(ResumeWorkflowRun) ||
        h.isRunning(CancelWorkflowRun) ||
        h.isRunning(AnswerWorkflowQuestion);
      const ranMs = ended
        ? Date.parse(run.endedAt ?? run.updatedAt) - Date.parse(run.startedAt)
        : wholeSeconds(clockMs - Date.parse(run.startedAt));

      const feed: ReadonlyArray<WorkflowFeedRow> | null =
        steps === undefined
          ? null
          : buildWorkflowFeed(
              buildWorkflowTimeline({
                run,
                steps,
                children: workflowRunChildren(node, detail),
                nowMs,
              }),
            );
      const beats = (feed ?? []).flatMap((row) =>
        row.kind === "quick" ? [] : row.kind === "together" ? row.beats : [row],
      );
      const questionOf = (beat: WorkflowBeat) =>
        beat.kind === "ask" && beat.status === "running"
          ? (node.questions.find((question) => question.name === beat.name) ?? null)
          : null;
      const loose = node.questions.filter(
        (question) => !beats.some((beat) => questionOf(beat) === question),
      );
      const failed = detailError !== null && detail === null;
      const withoutSteps =
        failed ||
        feed === null ||
        (feed.length === 0 && run.status === "paused" && loose.length === 0);
      const pausedAt = feed === null ? null : workflowPausedBeat(feed, run.status);
      const pausedApart = run.status === "paused" && pausedAt === null;
      // A list sends a large result cut short; the run itself has all of it.
      const resultLines = workflowResultLines(detail?.run.result ?? run.result);
      const endWord = m(
        run.status === "completed"
          ? msg({ context: "how a workflow run ended" })`Finished`
          : run.status === "stopped"
            ? msg({ context: "how a workflow run ended" })`Stopped`
            : run.status === "skipped"
              ? msg({ context: "how a workflow run ended" })`Skipped`
              : msg({ context: "how a workflow run ended" })`Cancelled`,
      );

      const keys = new Set([
        ...(feed ?? []).flatMap((row) =>
          row.kind === "quick" ? [`quick:${row.steps[0]?.name}`] : [],
        ),
        ...beats.map((beat) => `step:${beat.name}`),
        ...loose.map((question) => `question:${question.name}`),
        ...(pausedApart ? ["pause"] : []),
        ...(ended ? ["end"] : []),
      ]);
      const lastAnswer = beats.findLast(
        (beat) => beat.kind === "ask" && beat.status === "completed",
      );
      const answered = lastAnswer === undefined ? null : workflowAnswer(lastAnswer.result);
      const resultSaysMore =
        resultLines.length > 0 &&
        !(
          resultLines.length === 1 &&
          answered !== null &&
          resultLines[0]?.value === answered.choice
        );
      const latest = (found: ReadonlyArray<WorkflowBeat>) =>
        found.reduce<WorkflowBeat | undefined>(
          (best, beat) => (best === undefined || beat.endMs >= best.endMs ? beat : best),
          undefined,
        );
      const lastAgent = latest(
        beats.filter((beat) => beat.kind === "agent" && beat.status === "completed"),
      );
      const finishedFocus =
        run.status !== "completed" || resultSaysMore || lastAgent === undefined
          ? "end"
          : `step:${lastAgent.name}`;
      const focus =
        model.picked !== null && keys.has(model.picked)
          ? model.picked
          : feed === null
            ? null
            : ended
              ? finishedFocus
              : workflowFlowFocus({
                  rows: feed,
                  status: run.status,
                  ended,
                  questions: node.questions.map((question) => question.name),
                });
      // A waiting question stands above the steps, so the panel shows what led up to it.
      const asking =
        focus !== null &&
        (focus.startsWith("question:") ||
          beats.some(
            (beat) =>
              `step:${beat.name}` === focus &&
              // Answered, its question is gone a moment before the step itself says it is done.
              (questionOf(beat) !== null || (beat.kind === "ask" && beat.status === "running")),
          ));
      // The latest agent's reply is what a person weighs before answering; failing that, the last
      // step that left something behind. A sleep or a wait has nothing to say.
      const before = asking
        ? (latest(beats.filter((beat) => beat.kind === "agent" && beat.status !== "running")) ??
          beats.findLast(
            (beat) =>
              beat.status !== "running" &&
              beat.kind !== "ask" &&
              beat.kind !== "sleep" &&
              beat.kind !== "wait" &&
              beat.kind !== "queue",
          ) ??
          null)
        : null;
      const quickBefore =
        asking && before === null
          ? (feed ?? []).findLast((row) => row.kind === "quick")
          : undefined;
      const shown = asking
        ? before !== null
          ? `step:${before.name}`
          : quickBefore?.kind === "quick"
            ? `quick:${quickBefore.steps[0]?.name}`
            : null
        : focus;
      const shownBeat = beats.find((beat) => `step:${beat.name}` === shown);
      const shownQuick = (feed ?? []).find(
        (row): row is WorkflowQuickSteps =>
          row.kind === "quick" && `quick:${row.steps[0]?.name}` === shown,
      );

      const Facts = (facts: ReadonlyArray<{ readonly label: string; readonly value: string }>) =>
        h.dl
          .class(
            "mt-3 grid grid-cols-[minmax(0,max-content)_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-sm",
          )
          .children(
            facts.map((fact) =>
              h.div
                .key(fact.label)
                .class("contents")
                .children(
                  h.dt.class("truncate text-muted-foreground").children(fact.label),
                  h.dd.class("break-words whitespace-pre-wrap").children(fact.value),
                ),
            ),
          );

      const ResultLines = (
        lines: ReadonlyArray<{ readonly label: string | null; readonly value: string }>,
      ) =>
        lines.length === 0
          ? null
          : lines.every((line) => line.label === null)
            ? h.div
                .class("mt-3 space-y-1 text-sm")
                .children(
                  lines.map((line) =>
                    h.p
                      .key(line.value)
                      .class("break-words whitespace-pre-wrap")
                      .children(line.value),
                  ),
                )
            : Facts(lines.map((line) => ({ label: line.label ?? "", value: line.value })));

      const CardHead = (input: {
        readonly mark?: View.Input<WorkflowRunFeedMessage>;
        readonly name: string;
        readonly sub?: string | null;
        readonly action?: View.Input<WorkflowRunFeedMessage>;
      }) =>
        h.div
          .class("min-w-0")
          .children(
            h.div
              .class("flex min-w-0 items-center gap-2")
              .children(
                input.mark
                  ? h.span.class("grid h-6 shrink-0 place-items-center").children(input.mark)
                  : null,
                h.div
                  .attr("dir", "auto")
                  .class("min-w-0 flex-1 truncate text-base leading-6 font-semibold")
                  .children(input.name),
                input.action ? h.div.class("shrink-0").children(input.action) : null,
              ),
            input.sub
              ? h.div.class("mt-0.5 text-xs break-words text-muted-foreground").children(input.sub)
              : null,
          );

      const smallButton = (
        message: WorkflowRunFeedMessage,
        variant: "primary" | "outline" | "ghost" = "outline",
        disabled = false,
      ) =>
        Button(h, {
          onPress: message,
          disabled,
          size: "compact",
          variant:
            variant === "primary" ? "default" : variant === "outline" ? "outline" : "ghost-muted",
        });

      const PauseCard = (name: string | null, attempts: number, reason: string | null) => {
        const resumes = run.resumesAt === null ? Number.NaN : Date.parse(run.resumesAt);
        const next = run.retired
          ? m(msg("cannot go on until its workflow version is registered again"))
          : !Number.isFinite(resumes)
            ? m(msg("waits for you to resume it"))
            : resumes > clockMs
              ? m(
                  msg`tries again by itself in ${{ duration: formatDuration(wholeSeconds(resumes - clockMs)) }}`,
                )
              : m(msg("about to try again by itself"));
        const kept = (steps ?? []).some((step) => step.status === "completed");
        return h.section
          .attr("aria-label", m(msg("Why it paused")))
          .class("min-w-0")
          .children(
            CardHead({
              mark: h.span.class("text-destructive").children(Icons.info(h, 14)),
              name:
                name === null
                  ? m(msg({ context: "a workflow run is paused" })`Paused`)
                  : m(msg`Paused at ${{ step: name }}`),
              sub: [
                attempts > 0 ? nthTry(attempts, m) : null,
                formatRelativeTimeLabel(run.updatedAt, m, clockMs),
                next,
              ]
                .filter((part) => part !== null)
                .join(" · "),
              action: smallButton(
                WorkflowRunFeedMessage.PressedResume(),
                "primary",
                busy || run.retired,
              ).children(m(msg("Resume"))),
            }),
            reason
              ? h.p.class("mt-3 text-sm break-words whitespace-pre-wrap").children(reason)
              : null,
            kept
              ? h.p
                  .class("mt-2 text-xs text-muted-foreground")
                  .children(
                    m(msg("Only the failed step runs again; what finished before it is kept.")),
                  )
              : null,
          );
      };

      const QuestionCard = (question: WorkflowQuestion, inline: boolean) => {
        const view = readWorkflowQuestion(question);
        const key = questionKey(question);
        const reason = model.reasons[key];
        const neededFor = model.reasonNeededFor[key];
        return h.section
          .key(key)
          .attr("aria-label", view.title)
          .class("min-w-0 rounded-xl border border-warning/30 bg-warning/8 px-3 py-2.5")
          .children(
            inline
              ? null
              : h.p
                  .class("flex items-center gap-2 text-xs text-muted-foreground")
                  .children(
                    h.span
                      .class("font-medium", WORKFLOW_TONE_CLASS.input)
                      .children(
                        m(msg({ context: "the workflow run waits on a person" })`Needs you`),
                      ),
                    h.span.children(
                      m(
                        msg`asked ${{ time: formatRelativeTimeLabel(question.askedAt, m, clockMs) }} · the run waits for you`,
                      ),
                    ),
                  ),
            h.h3
              .class("text-sm font-semibold break-words", inline ? "" : "mt-1")
              .children(view.title),
            view.body
              ? h.div
                  .class("t3-words-markdown mt-1 text-sm")
                  .onMount(MountWordsMarkdown({ markdown: view.body, theme: h.props.theme }))
                  .children(view.body)
              : null,
            view.links.length === 0
              ? null
              : h.div
                  .class("mt-2 flex flex-wrap items-center gap-2")
                  .children(
                    view.links.map((link) =>
                      LinkButton(h, { href: link.url, variant: "outline", size: "compact" })
                        .key(`${link.label}:${link.url}`)
                        .children(link.label, Icons.externalLink(h, 11)),
                    ),
                  ),
            h.div.class("mt-2.5 flex flex-wrap items-start gap-2").children(
              view.choices.map((choice, index) =>
                h.div
                  .key(choice.value)
                  .class("flex flex-col items-start gap-1")
                  .children(
                    smallButton(
                      WorkflowRunFeedMessage.PressedChoice({
                        key,
                        name: question.name,
                        choice: choice.value,
                        requireReason: choice.requireReason,
                      }),
                      index === 0 ? "primary" : "outline",
                      busy,
                    ).children(choice.value),
                    choice.description === null
                      ? null
                      : h.span
                          .class("max-w-60 text-xs text-muted-foreground")
                          .children(choice.description),
                  ),
              ),
            ),
            reason === undefined || question.thread !== null
              ? h.div
                  .class("mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground")
                  .children(
                    reason === undefined
                      ? Button(h, {
                          variant: "link",
                          size: "micro",
                          padding: "text",
                          weight: "normal",
                          onPress: WorkflowRunFeedMessage.PressedAddReason({ key }),
                          disabled: busy,
                        })
                          .class("text-muted-foreground hover:text-foreground")
                          .children(m(msg("Add a reason")))
                      : null,
                    question.thread === null
                      ? null
                      : Button(h, {
                          variant: "link",
                          size: "micro",
                          padding: "text",
                          weight: "normal",
                          onPress: WorkflowRunFeedMessage.PressedOpenThread({
                            threadId: question.thread.threadId,
                            environmentId: question.thread.environmentId,
                            opener: `ask:${key}`,
                          }),
                        })
                          .ref(OpenerRef.at(`ask:${key}`))
                          .class("text-muted-foreground hover:text-foreground")
                          .children(m(msg("Ask the agent first"))),
                  )
              : null,
            reason === undefined
              ? null
              : h.div.class("mt-2").children(
                  Input(h, {
                    value: reason,
                    size: "sm",
                    disabled: busy,
                    onUpdate: (value) => WorkflowRunFeedMessage.UpdatedReason({ key, value }),
                  })
                    .attr("aria-label", m(msg`Reason for ${{ title: view.title }}`))
                    .attr("dir", textDirection(reason) ?? "auto")
                    .attr(
                      "placeholder",
                      m(msg("Why, in a sentence. It goes with whichever answer you pick.")),
                    ),
                  neededFor !== undefined && reason.trim() === ""
                    ? h.p
                        .class("mt-1 text-xs text-muted-foreground")
                        .children(m(msg`${{ reasonFor: neededFor }} needs a reason.`))
                    : null,
                ),
          );
      };

      /** A question decided elsewhere: what it asks, and the way to where it is answered. */
      const DecisionLink = (question: WorkflowQuestion) =>
        h.div
          .class("flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border px-3 py-2")
          .children(
            h.span
              .class("text-xs font-medium", WORKFLOW_TONE_CLASS.input)
              .children(m(msg({ context: "the workflow run waits on a person" })`Needs you`)),
            h.span
              .attr("dir", "auto")
              .class("min-w-0 flex-1 truncate text-sm")
              .children(readWorkflowQuestion(question).title),
            h.span
              .class("text-xs text-muted-foreground")
              .children(formatRelativeTimeLabel(question.askedAt, m, clockMs)),
            Button(h, { size: "xs", onPress: WorkflowRunFeedMessage.PressedDecide() }).children(
              m(msg("Go to decision")),
            ),
          );

      const AgentCard = (beat: WorkflowBeat) => {
        const under = beat.status === "running";
        const summary = workflowAgentSummary(beat);
        const agentThread =
          beat.thread === null ||
          (beat.thread.environmentId !== null &&
            beat.thread.environmentId !== undefined &&
            beat.thread.environmentId !== h.props.environmentId)
            ? undefined
            : Option.getOrUndefined(AsyncResult.value(h.queries.shells))?.threads.find(
                (thread) => thread.id === beat.thread?.threadId,
              );
        const driver =
          agentThread === undefined
            ? undefined
            : Option.getOrUndefined(AsyncResult.value(h.queries.config))?.providers.find(
                (provider) => provider.instanceId === agentThread.provider,
              )?.driver;
        // The model while it works, or when it said nothing, as apps/web's card notes it.
        const modelNote =
          agentThread !== undefined && (under || summary.said === null)
            ? formatModelSlugName(agentThread.model)
            : null;
        const start = summary.said === null ? null : workflowSaidStart(summary.said, SAID_SHOWN);
        const expandKey = `said:${beat.name}`;
        const all = model.expanded[expandKey] === true;
        const sub = [
          modelNote,
          under ? m(msg("working")) : null,
          formatDuration(elapsedOf(beat)),
          beat.attempts > 1 ? nthTry(beat.attempts, m) : null,
          beat.thread?.environmentId
            ? m(msg`on ${{ environment: beat.thread.environmentId }}`)
            : null,
        ]
          .filter((part) => part !== null)
          .join(" · ");
        const thread = beat.thread;
        const open =
          thread !== null &&
          openThread !== null &&
          thread.threadId === openThread.thread &&
          (thread.environmentId ?? undefined) === openThread.env;
        return h.section
          .attr("aria-label", beat.name)
          .class("min-w-0")
          .children(
            CardHead({
              mark:
                ProviderGlyph(h, driver, h.props.theme === "dark") ??
                h.span
                  .class(under ? "text-info" : "text-muted-foreground")
                  .children(Icons.sparkles(h, 15)),
              name: beat.name,
              sub,
              action:
                thread === null
                  ? null
                  : Button(h, {
                      size: "compact",
                      variant: open ? "secondary" : "ghost-muted",
                      onPress: WorkflowRunFeedMessage.PressedOpenThread({
                        threadId: thread.threadId,
                        environmentId: thread.environmentId,
                        opener: `transcript:${beat.name}`,
                      }),
                    })
                      .ref(OpenerRef.at(`transcript:${beat.name}`))
                      .attr("aria-pressed", open ? "true" : "false")
                      .children(
                        under
                          ? m(msg("Watch live"))
                          : m(msg({ context: "button that opens an agent's thread" })`Transcript`),
                        LucideIcon(h, ArrowUpRight, { size: 12 }),
                      ),
            }),
            beat.status === "failed" && beat.detail
              ? h.p
                  .class("mt-3 flex gap-1.5 text-sm text-destructive")
                  .children(h.span.class("break-words whitespace-pre-wrap").children(beat.detail))
              : null,
            summary.said === null
              ? null
              : h.div.class("mt-3 border-t border-border/60 pt-3").children(
                  h.div
                    .key(all ? "all" : "start")
                    .class("t3-words-markdown text-sm")
                    .onMount(
                      MountWordsMarkdown({
                        markdown: start !== null && !all ? start : summary.said,
                        theme: h.props.theme,
                      }),
                    )
                    .children(start !== null && !all ? start : summary.said),
                  start !== null
                    ? Button(h, {
                        variant: "link",
                        size: "micro",
                        padding: "text",
                        weight: "normal",
                        onPress: WorkflowRunFeedMessage.ToggledSaid({ key: expandKey }),
                      })
                        .attr("aria-expanded", all ? "true" : "false")
                        .class("mt-1 text-muted-foreground underline")
                        .children(all ? m(msg("Show less")) : m(msg("Show more")))
                    : null,
                ),
            summary.facts.length === 0 ? null : Facts(summary.facts),
          );
      };

      const Note = (label: string, sub: string, more: View.Input<WorkflowRunFeedMessage> = null) =>
        h.section
          .attr("aria-label", label)
          .class("min-w-0")
          .children(CardHead({ name: label, sub }), more);

      const BeatCard = (beat: WorkflowBeat) => {
        const under = beat.status === "running";
        const length = formatDuration(elapsedOf(beat));
        const tries = beat.attempts > 1 ? ` · ${nthTry(beat.attempts, m)}` : "";
        switch (beat.kind) {
          case "agent":
            return AgentCard(beat);
          case "ask": {
            const answer = workflowAnswer(beat.result);
            const withdrawal = answer === null ? workflowWithdrawal(beat.result) : null;
            if (withdrawal !== null) {
              return Note(
                beat.name,
                `${m(msg("withdrawn"))} · ${length}`,
                h.p
                  .class("mt-3 text-sm")
                  .children(
                    withdrawal.reason === null
                      ? m(msg`Withdrawn by ${{ by: withdrawal.by }}.`)
                      : m(
                          msg`Withdrawn by ${{ by: withdrawal.by }}: ${{ reason: withdrawal.reason }}`,
                        ),
                  ),
              );
            }
            if (answer === null) {
              return Note(
                beat.name,
                under ? m(msg("waiting")) : `${m(msg("nobody answered"))} · ${length}`,
              );
            }
            const who = answer.answeredBy;
            const said = m(
              who === null
                ? answer.reason === null
                  ? msg`You said ${{ choice: part("choice") }}.`
                  : msg`You said ${{ choice: part("choice") }}: ${{ reason: answer.reason }}`
                : answer.reason === null
                  ? msg`${{ who }} said ${{ choice: part("choice") }}.`
                  : msg`${{ who }} said ${{ choice: part("choice") }}: ${{ reason: answer.reason }}`,
            );
            return h.section
              .attr("aria-label", beat.name)
              .class("min-w-0")
              .children(
                CardHead({ name: beat.name, sub: length }),
                h.p.class("mt-3 text-sm").children(
                  interleave(said, {
                    choice: h.span.class("font-semibold").children(answer.choice),
                  }),
                ),
                answer.answeredAt === null
                  ? null
                  : h.p
                      .class("mt-1 text-xs text-muted-foreground")
                      .children(
                        m(
                          msg`answered ${{ time: formatRelativeTimeLabel(answer.answeredAt, m, clockMs) }}`,
                        ),
                      ),
              );
          }
          case "sleep": {
            if (!under) return Note(beat.name, `${m(msg("slept"))} · ${length}`);
            const wakes = beat.detail === null ? Number.NaN : Date.parse(beat.detail);
            return Note(
              beat.name,
              Number.isFinite(wakes) && wakes > nowMs
                ? m(msg`wakes in ${{ duration: formatDuration(wakes - nowMs) }}`)
                : m(msg("about to wake")),
            );
          }
          case "wait":
            return Note(
              beat.name,
              under ? m(msg`${{ duration: length }} so far`) : `${m(msg("waited"))} · ${length}`,
            );
          case "queue":
            return Note(
              beat.name,
              under
                ? `${queuedText(beat.ahead, m)} · ${length}`
                : `${m(msg("queued"))} · ${length}`,
            );
          case "run": {
            const title = beat.childRun?.title ?? beat.name;
            const child =
              node.children.find((candidate) => candidate.run.runId === beat.childRun?.runId) ??
              null;
            return h.section
              .attr("aria-label", title)
              .class("min-w-0")
              .children(
                CardHead({
                  mark: WorkflowChip(h, beat.childRun?.workflow ?? beat.name),
                  name: title,
                  sub:
                    child === null
                      ? `${beat.childRun?.workflow ?? ""} · ${length}`
                      : `${child.run.workflow} · ${workflowRunNow(child, m)}`,
                  action: smallButton(
                    WorkflowRunFeedMessage.PressedOpenRun({ runId: beat.childRun?.runId ?? null }),
                  ).children(m(msg("Open run"))),
                }),
                child === null
                  ? null
                  : h.div.class("mt-2").children(WorkflowStateWord(h, child, m)),
              );
          }
          case "step":
            if (under) {
              return Note(beat.name, `${m(msg`running for ${{ duration: length }}`)}${tries}`);
            }
            return Note(
              beat.name,
              `${beat.status === "failed" ? `${m(msg("failed"))} · ${length}` : length}${tries}`,
              beat.status === "failed" && beat.detail
                ? h.p
                    .class("mt-3 text-sm break-words whitespace-pre-wrap text-destructive")
                    .children(beat.detail)
                : ResultLines(workflowResultLines(beat.result)),
            );
        }
      };

      // `place` tells apart the same item's chips on a step and in what the run touched.
      const ReferenceChip = (reference: WorkflowRunReference, place: string, small = false) => {
        const opener = `${place}|${reference.kind}:${reference.key}`;
        return WorkflowReferenceChip(h, {
          reference,
          small,
          open:
            shownTab !== null &&
            "kind" in shownTab &&
            shownTab.kind === reference.kind &&
            shownTab.key === reference.key,
          onOpen: WorkflowRunFeedMessage.PressedOpenReference({
            kind: reference.kind,
            key: reference.key,
            opener,
          }),
        }).ref(OpenerRef.at(opener));
      };

      const TimelineRow = (input: {
        readonly key: string;
        readonly tone: StepTone;
        readonly name: string;
        readonly aside?: string | null;
        readonly duration?: string | null;
        readonly sub?: boolean;
      }) => {
        const selected = model.picked === input.key && keys.has(input.key);
        const current = focus === input.key;
        return PlainButton(h, { onPress: WorkflowRunFeedMessage.PickedRow({ key: input.key }) })
          .key(input.key)
          .attr("aria-current", selected ? "true" : "false")
          .class(
            "relative flex w-full min-w-0 cursor-pointer items-center gap-2.5 rounded-lg pe-2 text-left",
            input.sub ? "py-1 ps-5" : "py-1.5 ps-1",
            current ? "bg-surface-raised" : "hover:bg-surface-raised/60",
          )
          .children(
            h.span
              .attr("aria-hidden", "true")
              .class(
                "size-2.5 shrink-0 rounded-full border-2",
                MARK_CLASS[input.tone],
                input.tone === "working" ? "animate-none" : "",
              ),
            h.span
              .attr("dir", "auto")
              .class(
                "min-w-0 max-w-[60%] shrink-0 truncate text-sm",
                input.tone === "working" || input.tone === "input" || current
                  ? "font-medium text-foreground"
                  : "text-foreground/75",
              )
              .children(input.name),
            input.aside
              ? h.span
                  .attr("dir", "auto")
                  .class(
                    "min-w-0 flex-1 truncate text-xs",
                    input.tone === "failed" ? "text-destructive" : "text-muted-foreground",
                  )
                  .children(input.aside)
              : h.span.class("flex-1"),
            h.span
              .class("min-w-12 shrink-0 text-right text-xs text-muted-foreground tabular-nums")
              .children(input.duration ?? ""),
          );
      };

      const beatRow = (beat: WorkflowBeat, sub = false) => {
        const asks = questionOf(beat) !== null;
        const answer = beat.kind === "ask" ? workflowAnswer(beat.result) : null;
        const said = beat.kind === "agent" ? workflowAgentSummary(beat).said : null;
        return TimelineRow({
          key: `step:${beat.name}`,
          tone: beatTone(beat, asks),
          name: beat.kind === "run" ? (beat.childRun?.title ?? beat.name) : beat.name,
          aside: asks
            ? m(msg({ context: "a workflow step waits on a person's answer" })`Asks you`)
            : beat.status === "failed"
              ? workflowOneLine(beat.detail ?? m(msg("failed")))
              : answer !== null
                ? answer.choice
                : beat.status === "running"
                  ? beat.kind === "agent"
                    ? m(msg("working"))
                    : beat.kind === "sleep"
                      ? m(msg("about to wake"))
                      : beat.kind === "queue"
                        ? queuedText(beat.ahead, m)
                        : null
                  : said === null
                    ? null
                    : workflowOneLine(said),
          duration:
            beat.status === "running" && beat.kind === "ask"
              ? null
              : workflowStepTime(elapsedOf(beat), m, localeOf(m)),
          sub,
        });
      };

      const Timeline = (rows: ReadonlyArray<WorkflowFeedRow>) =>
        h.nav
          .attr("aria-label", m(msg("Steps so far")))
          .class("flex w-full min-w-0 flex-col gap-0.5 lg:w-80 lg:shrink-0")
          .children(
            rows.flatMap((row) =>
              row.kind === "quick"
                ? [
                    TimelineRow({
                      key: `quick:${row.steps[0]?.name}`,
                      tone: "done",
                      name:
                        row.steps.length <= 2
                          ? row.steps.map((step) => step.name).join(" · ")
                          : m(
                              msg`${{
                                names: row.steps
                                  .slice(0, 2)
                                  .map((step) => step.name)
                                  .join(" · "),
                              }} and ${{ count: row.steps.length - 2 }} more`,
                            ),
                      duration: workflowStepTime(
                        Math.max(0, row.endMs - row.startMs),
                        m,
                        localeOf(m),
                      ),
                    }),
                  ]
                : row.kind === "together"
                  ? [
                      h.div
                        .key(`together:${row.beats[0]?.name}`)
                        .class("px-1 pt-1 text-[11px] text-muted-foreground")
                        .children(m(msg`${{ count: row.beats.length }} in parallel`)),
                      ...row.beats.map((beat) => beatRow(beat, true)),
                    ]
                  : [beatRow(row)],
            ),
            loose.map((question) =>
              TimelineRow({
                key: `question:${question.name}`,
                tone: "input",
                name: readWorkflowQuestion(question).title,
                aside: m(msg({ context: "a workflow step waits on a person's answer" })`Asks you`),
              }),
            ),
            pausedApart
              ? TimelineRow({
                  key: "pause",
                  tone: "failed",
                  name: m(msg({ context: "a workflow run is paused" })`Paused`),
                  aside: run.detail,
                })
              : null,
            ended
              ? TimelineRow({
                  key: "end",
                  tone: run.status === "completed" ? "done" : "quiet",
                  name: endWord,
                  duration: formatRelativeTimeLabel(run.endedAt ?? run.updatedAt, m, clockMs),
                })
              : null,
          );

      const Panel = () => {
        if (shownBeat !== undefined) {
          const touched =
            references.length > 1 ? workflowStepReferences(references, shownBeat.name) : [];
          return h.div
            .key(`panel:${shownBeat.name}`)
            .attr("data-step", shownBeat.name)
            .class("flex flex-col gap-3")
            .children(
              shownBeat === pausedAt
                ? PauseCard(shownBeat.name, shownBeat.attempts, shownBeat.detail ?? run.detail)
                : null,
              BeatCard(shownBeat),
              touched.length === 0
                ? null
                : h.div
                    .class("mt-4 flex flex-wrap gap-1.5")
                    .children(
                      touched.map((reference) =>
                        ReferenceChip(reference, `step:${shownBeat.name}`, true),
                      ),
                    ),
            );
        }
        if (shownQuick !== undefined) {
          return h.section.attr("aria-label", m(msg("Quick steps"))).children(
            h.ul.class("space-y-1.5 text-sm").children(
              shownQuick.steps.map((step) =>
                h.li
                  .key(step.name)
                  .class("break-words")
                  .children(
                    h.span.class("font-semibold").children(step.name),
                    ResultLines(workflowResultLines(step.result)),
                  ),
              ),
            ),
          );
        }
        if (asking) return null;
        if (focus === "pause") return PauseCard(null, run.pauses, run.detail);
        if (focus === "end") {
          return h.section
            .attr("aria-label", endWord)
            .class("min-w-0")
            .children(
              CardHead({
                mark:
                  run.status === "completed"
                    ? h.span.class("text-success").children(Icons.check(h, 14))
                    : null,
                name: endWord,
                sub: formatRelativeTimeLabel(run.endedAt ?? run.updatedAt, m, clockMs),
              }),
              run.status !== "completed" && run.detail
                ? h.p.class("mt-3 text-sm break-words whitespace-pre-wrap").children(run.detail)
                : null,
              ResultLines(resultLines),
            );
        }
        return h.p.class("text-xs text-muted-foreground").children(m(msg("Nothing yet.")));
      };

      return h.article
        .attr("aria-label", run.title)
        .class("mx-auto flex w-full max-w-5xl min-w-0 flex-col px-5 pt-5 pb-10")
        .children(
          h.header.class("space-y-1").children(
            Button(h, {
              variant: "ghost-muted",
              size: "xs",
              onPress: WorkflowRunFeedMessage.PressedOpenRun({ runId: null }),
            })
              .attr("aria-label", m(msg("Back to the list of runs")))
              .class("-ms-2 md:hidden", h.props.embedded === true ? "hidden" : "")
              .children(
                LucideIcon(h, ArrowLeft),
                m(msg({ context: "noun, the list of workflow runs" })`Runs`),
              ),
            parent === null
              ? null
              : Button(h, {
                  variant: "link",
                  size: "micro",
                  padding: "text",
                  weight: "normal",
                  onPress: WorkflowRunFeedMessage.PressedOpenRun({ runId: parent.runId }),
                })
                  .class("text-muted-foreground underline")
                  .children(m(msg`Part of ${{ title: parent.title }}`)),
            h.div.class("flex items-center gap-2").children(
              h.h2
                .class("min-w-0 flex-1 text-base font-semibold break-words")
                .children(h.bdi.attr("dir", textDirection(run.title)).children(run.title)),
              WorkflowStateWord(h, node, m),
              ended
                ? null
                : Button(h, {
                    variant: "ghost-destructive",
                    size: "xs",
                    onPress: WorkflowRunFeedMessage.PressedStop(),
                    disabled: busy,
                  })
                    .attr("title", m(msg("Cancel run")))
                    .class("[&_svg]:fill-current")
                    .children(LucideIcon(h, Square, { size: 10 }), m(msg("Stop"))),
            ),
            model.confirmingCancel
              ? Alert(h, { variant: "error", size: "sm", plainText: true })
                  .attr("role", "alertdialog")
                  .attr("aria-label", m(msg("Cancel run")))
                  .class("mt-2 flex flex-wrap items-center gap-2")
                  .children(
                    h.span
                      .class("min-w-0 flex-1")
                      .children(
                        m(
                          msg`Cancel ${{ title: run.title }}? Its agents stop and the run cannot be resumed.`,
                        ),
                      ),
                    Button(h, {
                      variant: "outline",
                      size: "compact",
                      onPress: WorkflowRunFeedMessage.PressedKeepRunning(),
                    }).children(m(msg("Keep running"))),
                    Button(h, {
                      variant: "destructive",
                      size: "compact",
                      onPress: WorkflowRunFeedMessage.PressedConfirmStop(),
                    }).children(m(msg("Cancel run"))),
                  )
              : null,
            h.p
              .class("flex flex-wrap items-center gap-x-1.5 text-xs text-muted-foreground")
              .children(
                WorkflowChip(h, run.workflow),
                h.span.children(run.workflow),
                h.span.attr("aria-hidden", "true").children("·"),
                h.span.children(
                  m(msg`started ${{ time: formatRelativeTimeLabel(run.startedAt, m, clockMs) }}`),
                ),
                run.status === "paused"
                  ? null
                  : h.span.children(
                      `· ${
                        ended
                          ? m(msg`took ${{ duration: formatDuration(ranMs) }}`)
                          : m(msg`${{ duration: formatDuration(ranMs) }} so far`)
                      }`,
                    ),
                run.retired
                  ? h.span.children(`· ${m(msg("its version is no longer registered"))}`)
                  : null,
              ),
            references.length === 0
              ? null
              : h.ul
                  .attr("aria-label", m(msg("What the run touched")))
                  .class("flex flex-wrap gap-1.5 pt-1.5")
                  .children(
                    references.map((reference) =>
                      h.li
                        .key(`${reference.kind}:${reference.key}`)
                        .class("min-w-0")
                        .children(
                          ReferenceChip(
                            reference,
                            "touched",
                            reference.title !== "" && run.title.includes(reference.title),
                          ),
                        ),
                    ),
                  ),
            model.actionError
              ? Alert(h, { variant: "error", size: "sm" }).class("mt-1").children(model.actionError)
              : null,
          ),
          withoutSteps
            ? h.div.children(
                failed
                  ? h.p.class("mt-4 text-xs text-destructive").children(detailError)
                  : feed === null
                    ? h.p
                        .attr("role", "status")
                        .class("mt-4 text-xs text-muted-foreground")
                        .children(m(msg("Loading steps…")))
                    : null,
                run.status === "paused"
                  ? h.div
                      .class("mt-4 max-w-2xl border-t border-border pt-4")
                      .children(PauseCard(null, run.pauses, run.detail))
                  : null,
              )
            : null,
          // Above the steps, and the same element whether or not they are there: a card made
          // again when they arrive loses focus.
          node.questions.map((question) =>
            h.div
              .key(question.name)
              .class("mt-4")
              .children(
                h.props.decides === true ? DecisionLink(question) : QuestionCard(question, false),
              ),
          ),
          withoutSteps || feed === null
            ? null
            : h.div.class("mt-4 flex flex-col gap-4 lg:flex-row lg:items-start").children(
                Timeline(feed),
                h.section
                  .attr("aria-label", m(msg("What happened")))
                  .class(
                    "min-w-0 flex-1 border-t border-border pt-4 lg:sticky lg:top-4 lg:border-t-0 lg:border-s lg:ps-6 lg:pt-1",
                  )
                  .children(Panel()),
              ),
        );
    },
  })
  .pipe(
    Component.provide(ResumeWorkflowRun.layer),
    Component.provide(LiveShells.layer),
    Component.provide(LiveServerConfig.layer),
    Component.provide(CancelWorkflowRun.layer),
    Component.provide(AnswerWorkflowQuestion.layer),
  );

export type { WorkflowRun, WorkflowRunNode };
