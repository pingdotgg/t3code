import { Command, Component, Subscription, UiSchema, type View } from "@effect/ui";
import { formatRelativeTimeLabel } from "../../lib/time.ts";
import { Html } from "@effect/ui/html";
import {
  allWorkflowRunNodes,
  buildWorkflowFeed,
  buildWorkflowTimeline,
  groupWorkflowRuns,
  readWorkflowQuestion,
  workflowAgentSummary,
  workflowAnswer,
  workflowFlowFocus,
  workflowPausedBeat,
  workflowReferenceIssue,
  workflowReferenceLabel,
  workflowReferencePullRequest,
  workflowResultLines,
  workflowRunNow,
  workflowSaidStart,
  workflowStepReferences,
  workflowWithdrawal,
  type WorkflowBeat,
  type WorkflowFeedRow,
  type WorkflowQuickSteps,
  type WorkflowRunNode,
} from "@t3tools/client-runtime/workflows";
import {
  WorkflowRunDetail,
  WorkflowRunsSnapshot,
  type WorkflowQuestion,
  type WorkflowRun,
  type WorkflowRunReference,
  ThreadId,
} from "@t3tools/contracts";
import { formatDuration } from "@t3tools/shared/orchestrationTiming";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import {
  ArrowLeft,
  CircleCheck,
  CircleDot,
  GitMerge,
  GitPullRequestArrow,
  GitPullRequestClosed,
  Link,
  Square,
} from "lucide";
import { msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { MountWordsMarkdown } from "../../lib/wordsMarkdown.ts";
import * as WorkflowsApi from "../../services/WorkflowsApi.ts";
import { Alert, Button, Input, LinkButton, LucideIcon, PlainButton } from "../../ui/index.ts";
import { Icons } from "../Icons.ts";
import {
  interleave,
  nthTry,
  part,
  WORKFLOW_TONE_CLASS,
  WorkflowChip,
  WorkflowStateWord,
} from "./workflowUi.ts";

const SAID_SHOWN = 320;

// apps/web's referenceGlyph: the kind's icon in the PR-state ink its own page uses.
const OPEN_TONE = "text-emerald-600 dark:text-emerald-300/90";
const MERGED_TONE = "text-violet-600 dark:text-violet-300/90";

const referenceGlyph = (reference: WorkflowRunReference) => {
  if (workflowReferencePullRequest(reference) !== null) {
    if (reference.state === "merged") return { icon: GitMerge, tone: MERGED_TONE };
    if (reference.state === "closed")
      return { icon: GitPullRequestClosed, tone: "text-red-600 dark:text-red-300/90" };
    return { icon: GitPullRequestArrow, tone: OPEN_TONE };
  }
  if (workflowReferenceIssue(reference) !== null) {
    return reference.state === "closed"
      ? { icon: CircleCheck, tone: MERGED_TONE }
      : { icon: CircleDot, tone: OPEN_TONE };
  }
  return { icon: Link, tone: "text-muted-foreground" };
};

const queuedText = (ahead: number | undefined, resolve: MFunctionType) =>
  ahead === undefined || ahead === 0
    ? resolve(msg("queued, next in line", { $context: "a workflow step waits for a free place" }))
    : resolve(
        msg("{count, plural, one {queued, {count} ahead} other {queued, {count} ahead}}", {
          count: ahead,
        }),
      );

export const WorkflowRunFeedProps = Schema.Struct({
  runId: Schema.String,
  snapshot: WorkflowRunsSnapshot,
  theme: Schema.Literals(["dark", "light"]),
});
export type WorkflowRunFeedProps = typeof WorkflowRunFeedProps.Type;

export const WorkflowRunFeedModel = Schema.Struct({
  detail: Schema.NullOr(WorkflowRunDetail),
  detailError: Schema.NullOr(Schema.String),
  picked: Schema.NullOr(Schema.String),
  confirmingCancel: Schema.Boolean,
  actionError: Schema.NullOr(Schema.String),
  reasons: Schema.Record(Schema.String, Schema.String),
  reasonNeededFor: Schema.Record(Schema.String, Schema.String),
  expanded: Schema.Record(Schema.String, Schema.Boolean),
});
export type WorkflowRunFeedModel = typeof WorkflowRunFeedModel.Type;

export const WorkflowRunFeedMessage = UiSchema.TaggedEnum({
  SucceededGetRun: { detail: WorkflowRunDetail },
  FailedGetRun: { message: Schema.String },
  PickedRow: { key: Schema.String },
  PressedStop: {},
  PressedConfirmStop: {},
  PressedKeepRunning: {},
  PressedResume: {},
  PressedOpenRun: { runId: Schema.NullOr(Schema.String) },
  PressedOpenThread: { threadId: Schema.String },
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
  RequestedOpenThread: { threadId: ThreadId },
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
 * apps/web's workflowRunRefreshKey: a live run's detail is read again whenever the live snapshot
 * changes, since its steps don't move `updatedAt`; an ended run's only when it is updated.
 */
const refreshKey = (props: WorkflowRunFeedProps) => {
  const run = props.snapshot.runs.find((candidate) => candidate.runId === props.runId);
  if (run !== undefined && run.endedAt !== null) return `${props.runId}@${run.updatedAt}`;
  return [
    ...props.snapshot.runs.map((candidate) => `${candidate.runId}@${candidate.updatedAt}`),
    ...props.snapshot.questions.map((question) => `${question.runId}:${question.name}`),
  ].join("|");
};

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
  reads: { i18n: { owner: I18n, optional: true } },
})
  .make({
    init: () => ({
      detail: null,
      detailError: null,
      picked: null,
      confirmingCancel: false,
      actionError: null,
      reasons: {},
      reasonNeededFor: {},
      expanded: {},
    }),
    update: {
      SucceededGetRun: ($, { detail }) => $.evolve({ detail, detailError: null }),
      FailedGetRun: ($, { message }) => $.evolve({ detailError: message }),
      PickedRow: ($, { key }) => $.evolve({ picked: key }),
      PressedStop: ($) => $.evolve({ confirmingCancel: true, actionError: null }),
      PressedKeepRunning: ($) => $.evolve({ confirmingCancel: false }),
      PressedConfirmStop: ($) =>
        $.evolve({ confirmingCancel: false }).run(CancelWorkflowRun.make({ runId: $.props.runId })),
      PressedResume: ($) =>
        $.evolve({ actionError: null }).run(ResumeWorkflowRun.make({ runId: $.props.runId })),
      PressedOpenRun: ($, { runId }) => $.emit(WorkflowRunFeedEvents.RequestedSelectRun({ runId })),
      // The workflow contracts carry thread ids as plain strings.
      PressedOpenThread: ($, { threadId }) =>
        $.emit(WorkflowRunFeedEvents.RequestedOpenThread({ threadId: ThreadId.make(threadId) })),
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
    subscriptions: ({ props }) => {
      return [
        Subscription.make("run-detail", [refreshKey(props)], () =>
          Stream.unwrap(
            Effect.map(WorkflowsApi.WorkflowsApi, (api) => {
              const read = api.getRun(props.runId).pipe(
                Effect.match({
                  onSuccess: (detail) => WorkflowRunFeedMessage.SucceededGetRun({ detail }),
                  onFailure: (error) =>
                    WorkflowRunFeedMessage.FailedGetRun({
                      message: WorkflowsApi.workflowsErrorText(error),
                    }),
                }),
              );
              return Stream.fromEffect(read);
            }),
          ),
        ),
      ];
    },
    view: (h, model) => {
      const { all, node } = findNode(h.props.snapshot, h.props.runId);
      if (node === null) return h.div;
      const { run } = node;
      const m = messagesFor(h.reads.i18n?.locale);
      const clockMs = Date.now();
      const ended = run.endedAt !== null;
      const nowMs = ended ? Date.parse(run.endedAt ?? run.updatedAt) : clockMs;
      const parent = all.find((candidate) => candidate.run.runId === run.parentRunId)?.run ?? null;
      const detail = model.detail?.run.runId === run.runId ? model.detail : null;
      const steps = detail?.steps;
      const references = detail?.references ?? [];
      const busy =
        h.isRunning(ResumeWorkflowRun) ||
        h.isRunning(CancelWorkflowRun) ||
        h.isRunning(AnswerWorkflowQuestion);
      const ranMs = ended
        ? Date.parse(run.endedAt ?? run.updatedAt) - Date.parse(run.startedAt)
        : Math.max(1000, Math.round((clockMs - Date.parse(run.startedAt)) / 1000) * 1000);

      const feed: ReadonlyArray<WorkflowFeedRow> | null =
        steps === undefined
          ? null
          : buildWorkflowFeed(
              buildWorkflowTimeline({
                run,
                steps,
                children: node.children.map((child) => child.run),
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
      const pausedAt = feed === null ? null : workflowPausedBeat(feed, run.status);
      const pausedApart = run.status === "paused" && pausedAt === null;
      const resultLines = workflowResultLines(run.result);
      const endWord = m(
        run.status === "completed"
          ? msg("Finished", { $context: "how a workflow run ended" })
          : run.status === "stopped"
            ? msg("Stopped", { $context: "how a workflow run ended" })
            : run.status === "skipped"
              ? msg("Skipped", { $context: "how a workflow run ended" })
              : msg("Cancelled", { $context: "how a workflow run ended" }),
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
      const lastAgent = beats
        .filter((beat) => beat.kind === "agent" && beat.status === "completed")
        .reduce<WorkflowBeat | undefined>(
          (best, beat) => (best === undefined || beat.endMs >= best.endMs ? beat : best),
          undefined,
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
      const shownBeat = beats.find((beat) => `step:${beat.name}` === focus);
      const shownQuick = (feed ?? []).find(
        (row): row is WorkflowQuickSteps =>
          row.kind === "quick" && `quick:${row.steps[0]?.name}` === focus,
      );
      const shownQuestion = loose.find((question) => `question:${question.name}` === focus);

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
                  msg("tries again by itself in {duration}", {
                    duration: formatDuration(resumes - clockMs),
                  }),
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
                  ? m(msg("Paused", { $context: "a workflow run is paused" }))
                  : m(msg("Paused at {step}", { step: name })),
              sub: [
                attempts > 0 ? nthTry(attempts, m) : null,
                formatRelativeTimeLabel(run.updatedAt, clockMs, m),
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
              : h.p.class("flex items-center gap-2 text-xs text-muted-foreground").children(
                  h.span
                    .class("font-medium", WORKFLOW_TONE_CLASS.input)
                    .children(
                      m(msg("Needs you", { $context: "the workflow run waits on a person" })),
                    ),
                  h.span.children(
                    m(
                      msg("asked {time} · the run waits for you", {
                        time: formatRelativeTimeLabel(question.askedAt, clockMs, m),
                      }),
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
                          onPress: WorkflowRunFeedMessage.PressedAddReason({ key }),
                          disabled: busy,
                        })
                          .class(
                            "h-auto px-0 font-normal text-muted-foreground hover:text-foreground",
                          )
                          .children(m(msg("Add a reason")))
                      : null,
                    question.thread === null
                      ? null
                      : Button(h, {
                          variant: "link",
                          size: "micro",
                          onPress: WorkflowRunFeedMessage.PressedOpenThread({
                            threadId: question.thread.threadId,
                          }),
                        })
                          .class(
                            "h-auto px-0 font-normal text-muted-foreground hover:text-foreground",
                          )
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
                    .attr("aria-label", m(msg("Reason for {title}", { title: view.title })))
                    .attr(
                      "placeholder",
                      m(msg("Why, in a sentence. It goes with whichever answer you pick.")),
                    ),
                  neededFor !== undefined && reason.trim() === ""
                    ? h.p
                        .class("mt-1 text-xs text-muted-foreground")
                        .children(m(msg("{reasonFor} needs a reason.", { reasonFor: neededFor })))
                    : null,
                ),
          );
      };

      const AgentCard = (beat: WorkflowBeat) => {
        const under = beat.status === "running";
        const summary = workflowAgentSummary(beat);
        const start = summary.said === null ? null : workflowSaidStart(summary.said, SAID_SHOWN);
        const expandKey = `said:${beat.name}`;
        const all = model.expanded[expandKey] === true;
        const sub = [
          under ? m(msg("working")) : null,
          formatDuration(elapsedOf(beat)),
          beat.attempts > 1 ? nthTry(beat.attempts, m) : null,
          beat.thread?.environmentId
            ? m(msg("on {environment}", { environment: beat.thread.environmentId }))
            : null,
        ]
          .filter((part) => part !== null)
          .join(" · ");
        const thread = beat.thread;
        return h.section
          .attr("aria-label", beat.name)
          .class("min-w-0")
          .children(
            CardHead({
              mark: h.span
                .class(under ? "text-info" : "text-muted-foreground")
                .children(Icons.sparkles(h, 15)),
              name: beat.name,
              sub,
              action:
                thread === null
                  ? null
                  : smallButton(
                      WorkflowRunFeedMessage.PressedOpenThread({ threadId: thread.threadId }),
                      "ghost",
                    ).children(
                      under
                        ? m(msg("Watch live"))
                        : m(msg("Transcript", { $context: "button that opens an agent's thread" })),
                      Icons.externalLink(h, 11),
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
                        onPress: WorkflowRunFeedMessage.ToggledSaid({ key: expandKey }),
                      })
                        .attr("aria-expanded", all ? "true" : "false")
                        .class("mt-1 h-auto px-0 font-normal text-muted-foreground underline")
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
            const asked = questionOf(beat);
            if (asked !== null) return QuestionCard(asked, false);
            const answer = workflowAnswer(beat.result);
            const withdrawal = answer === null ? workflowWithdrawal(beat.result) : null;
            if (withdrawal !== null) {
              return Note(
                beat.name,
                `${m(msg("withdrawn"))} · ${length}`,
                h.p.class("mt-3 text-sm").children(
                  withdrawal.reason === null
                    ? m(msg("Withdrawn by {by}.", { by: withdrawal.by }))
                    : m(
                        msg("Withdrawn by {by}: {reason}", {
                          by: withdrawal.by,
                          reason: withdrawal.reason,
                        }),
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
                  ? msg("You said {choice}.", { choice: part("choice") })
                  : msg("You said {choice}: {reason}", {
                      choice: part("choice"),
                      reason: answer.reason,
                    })
                : answer.reason === null
                  ? msg("{who} said {choice}.", { who, choice: part("choice") })
                  : msg("{who} said {choice}: {reason}", {
                      who,
                      choice: part("choice"),
                      reason: answer.reason,
                    }),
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
                  : h.p.class("mt-1 text-xs text-muted-foreground").children(
                      m(
                        msg("answered {time}", {
                          time: formatRelativeTimeLabel(answer.answeredAt, clockMs, m),
                        }),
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
                ? m(msg("wakes in {duration}", { duration: formatDuration(wakes - nowMs) }))
                : m(msg("about to wake")),
            );
          }
          case "wait":
            return Note(
              beat.name,
              under
                ? m(msg("{duration} so far", { duration: length }))
                : `${m(msg("waited"))} · ${length}`,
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
              return Note(
                beat.name,
                `${m(msg("running for {duration}", { duration: length }))}${tries}`,
              );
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

      // apps/web's WorkflowReferenceChip; this port has no side pane, so the chip opens the link.
      const ReferenceChip = (reference: WorkflowRunReference, small = false) => {
        const label = workflowReferenceLabel(reference);
        const title = reference.title === label ? "" : reference.title;
        const glyph = referenceGlyph(reference);
        return h.a
          .key(`${reference.kind}:${reference.key}`)
          .attr("href", reference.url ?? "#")
          .attr("target", "_blank")
          .attr("rel", "noreferrer")
          .attr("aria-label", title === "" ? label : `${label} ${title}`)
          .class(
            "inline-flex min-w-0 max-w-72 cursor-pointer items-center gap-1.5 rounded-full border border-border bg-card text-foreground hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset focus-visible:outline-none",
            small ? "py-px ps-1.5 pe-2 text-2xs" : "py-0.5 ps-2 pe-2.5 text-xs",
          )
          .children(
            h.span
              .attr("aria-hidden", "true")
              .class("inline-flex shrink-0", glyph.tone)
              .children(LucideIcon(h, glyph.icon, { size: 12 })),
            h.span.class("shrink-0 text-muted-foreground").children(label),
            small || title === "" ? null : h.span.class("min-w-0 truncate").children(title),
          );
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
              .class(
                "min-w-0 max-w-[60%] shrink-0 truncate text-sm",
                input.tone === "working" || input.tone === "input" || current
                  ? "font-medium text-foreground"
                  : "text-foreground/75",
              )
              .children(input.name),
            input.aside
              ? h.span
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
        return TimelineRow({
          key: `step:${beat.name}`,
          tone: beatTone(beat, asks),
          name: beat.kind === "run" ? (beat.childRun?.title ?? beat.name) : beat.name,
          aside: asks
            ? m(msg("Asks you", { $context: "a workflow step waits on a person's answer" }))
            : beat.status === "failed"
              ? (beat.detail ?? m(msg("failed")))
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
                  : null,
          duration:
            beat.status === "running" && beat.kind === "ask"
              ? null
              : formatDuration(elapsedOf(beat)),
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
                              msg("{names} and {count} more", {
                                names: row.steps
                                  .slice(0, 2)
                                  .map((step) => step.name)
                                  .join(" · "),
                                count: row.steps.length - 2,
                              }),
                            ),
                      duration: formatDuration(Math.max(0, row.endMs - row.startMs)),
                    }),
                  ]
                : row.kind === "together"
                  ? [
                      h.div
                        .key(`together:${row.beats[0]?.name}`)
                        .class("px-1 pt-1 text-[11px] text-muted-foreground")
                        .children(m(msg("{count} in parallel", { count: row.beats.length }))),
                      ...row.beats.map((beat) => beatRow(beat, true)),
                    ]
                  : [beatRow(row)],
            ),
            loose.map((question) =>
              TimelineRow({
                key: `question:${question.name}`,
                tone: "input",
                name: readWorkflowQuestion(question).title,
                aside: m(
                  msg("Asks you", { $context: "a workflow step waits on a person's answer" }),
                ),
              }),
            ),
            pausedApart
              ? TimelineRow({
                  key: "pause",
                  tone: "failed",
                  name: m(msg("Paused", { $context: "a workflow run is paused" })),
                  aside: run.detail,
                })
              : null,
            ended
              ? TimelineRow({
                  key: "end",
                  tone: run.status === "completed" ? "done" : "quiet",
                  name: endWord,
                  duration: formatRelativeTimeLabel(run.endedAt ?? run.updatedAt, clockMs, m),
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
                    .children(touched.map((reference) => ReferenceChip(reference, true))),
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
        if (shownQuestion !== undefined) return QuestionCard(shownQuestion, false);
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
                sub: formatRelativeTimeLabel(run.endedAt ?? run.updatedAt, clockMs, m),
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
              .class("-ms-2 md:hidden")
              .children(
                LucideIcon(h, ArrowLeft),
                m(msg("Runs", { $context: "noun, the list of workflow runs" })),
              ),
            parent === null
              ? null
              : Button(h, {
                  variant: "link",
                  size: "micro",
                  onPress: WorkflowRunFeedMessage.PressedOpenRun({ runId: parent.runId }),
                })
                  .class("h-auto px-0 font-normal text-muted-foreground underline")
                  .children(m(msg("Part of {title}", { title: parent.title }))),
            h.div.class("flex items-center gap-2").children(
              h.h2.class("min-w-0 flex-1 text-base font-semibold break-words").children(run.title),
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
              ? Alert(h, { variant: "error", size: "sm" })
                  .attr("role", "alertdialog")
                  .attr("aria-label", m(msg("Cancel run")))
                  .class("mt-2 flex flex-wrap items-center gap-2 text-foreground")
                  .children(
                    h.span.class("min-w-0 flex-1").children(
                      m(
                        msg("Cancel {title}? Its agents stop and the run cannot be resumed.", {
                          title: run.title,
                        }),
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
                  m(
                    msg("started {time}", {
                      time: formatRelativeTimeLabel(run.startedAt, clockMs, m),
                    }),
                  ),
                ),
                run.status === "paused"
                  ? null
                  : h.span.children(
                      `· ${
                        ended
                          ? m(msg("took {duration}", { duration: formatDuration(ranMs) }))
                          : m(msg("{duration} so far", { duration: formatDuration(ranMs) }))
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
                            reference.title !== "" && run.title.includes(reference.title),
                          ),
                        ),
                    ),
                  ),
            model.actionError
              ? Alert(h, { variant: "error", size: "sm" }).class("mt-1").children(model.actionError)
              : null,
          ),
          model.detailError !== null && detail === null
            ? h.p.class("mt-4 text-xs text-destructive").children(model.detailError)
            : feed === null || (feed.length === 0 && run.status === "paused" && loose.length === 0)
              ? h.div.children(
                  feed === null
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
                  node.questions.map((question) =>
                    h.div.key(question.name).class("mt-4").children(QuestionCard(question, false)),
                  ),
                )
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
    Component.provide(CancelWorkflowRun.layer),
    Component.provide(AnswerWorkflowQuestion.layer),
  );

export type { WorkflowRun, WorkflowRunNode };
