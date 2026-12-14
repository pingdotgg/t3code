import {
  buildWorkflowRunTree,
  isOwnWorkflowAnswer,
  workflowAgentSummary,
  workflowAnswer,
  workflowOneLine,
  workflowResultLines,
  workflowRunNow,
  workflowStepTime,
  workflowTreeSummaryLine,
  workflowWithdrawal,
  type WorkflowBeat,
  type WorkflowFeedRow,
  type WorkflowRunNode,
  type WorkflowTreeNode,
  type WorkflowTreeSummary,
} from "@t3tools/client-runtime/workflows";
import type { WorkflowQuestion } from "@t3tools/contracts";
import { themeColorWithAlpha } from "@t3tools/shared/mobileTheme";
import { msg, plural, part } from "gt-i18n";
import { useState, type ReactNode } from "react";
import { Text, View } from "nitro-ui-renderer";

import { useLocale, useMessages } from "../../i18n/messages.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { type Theme, useTheme } from "../../ui/theme.ts";

type StepTone = "working" | "input" | "quiet" | "done" | "failed" | "ended";

// The rail's centre is 10pt in; a row is 36pt tall with its mark centred 18pt down. A fork's steps
// are 32pt rows whose dots sit 39pt in and 16pt down, so the branch can be drawn without measuring.
const ROW = 36;
const SUB_ROW = 32;
const LINE = 2;

const toneColor = (theme: Theme, tone: StepTone) =>
  tone === "working"
    ? theme.primary
    : tone === "input"
      ? theme.warningForeground
      : tone === "failed"
        ? theme.danger
        : theme.muted;

/** A step's place on the rail: a ring, filled while it works, ticked when it is done. */
function StepMark(props: { readonly tone: StepTone }) {
  const theme = useTheme();
  const { tone } = props;
  const ring = toneColor(theme, tone);
  const faded = tone === "done" || tone === "quiet" || tone === "ended";
  return (
    <View
      layout={{
        width: 20,
        height: 20,
        borderWidth: 1.6,
        alignItems: "center",
        justifyContent: "center",
      }}
      style={{
        background: theme.screen,
        borderColor: faded ? themeColorWithAlpha(ring, 0.5) : ring,
        cornerRadius: 10,
      }}
    >
      {tone === "working" || tone === "input" || tone === "quiet" ? (
        <View
          layout={{ width: 7, height: 7 }}
          style={{
            background: tone === "quiet" ? themeColorWithAlpha(ring, 0.6) : ring,
            cornerRadius: 3.5,
          }}
        />
      ) : tone === "done" ? (
        <Icon name="checkmark" size={9} color={theme.muted} />
      ) : tone === "failed" ? (
        <Icon name="exclamationmark" size={10} color={theme.danger} />
      ) : (
        <View layout={{ width: 7, height: 1.6 }} style={{ background: theme.muted }} />
      )}
    </View>
  );
}

/** A fork's step: a small dot on the branch, filled while it works or once it is done. */
function StepDot(props: { readonly tone: StepTone }) {
  const theme = useTheme();
  const color = toneColor(theme, props.tone);
  const filled = props.tone !== "quiet";
  return (
    <View
      layout={{ width: 10, height: 10, borderWidth: filled ? 0 : 2 }}
      style={{
        background: filled
          ? props.tone === "done"
            ? themeColorWithAlpha(color, 0.45)
            : color
          : theme.screen,
        borderColor: color,
        cornerRadius: 5,
      }}
    />
  );
}

type VerbTone = "working" | "input" | "quiet";

/** One line of the run: its mark, its name and what came of it, what it is doing, its time. */
function TimelineRow(props: {
  readonly tone: StepTone;
  readonly name: string;
  readonly aside: string | null;
  readonly asideFailed?: boolean;
  readonly verb: string | null;
  readonly verbTone?: VerbTone;
  readonly time: string | null;
  readonly sub?: boolean;
  readonly onPress?: () => void;
}) {
  const theme = useTheme();
  const live = props.tone === "working" || props.tone === "input";
  const verbTone = props.verbTone ?? "working";
  const verbColor =
    verbTone === "working"
      ? theme.primary
      : verbTone === "input"
        ? theme.warningForeground
        : theme.muted;
  const layout = {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    height: props.sub === true ? SUB_ROW : ROW,
  } as const;
  const body = (
    <>
      {props.sub === true ? (
        // The dot's slot puts its centre on the branch, 39pt in.
        <View
          layout={{ width: 20, marginLeft: 29, alignItems: "center", justifyContent: "center" }}
        >
          <StepDot tone={props.tone} />
        </View>
      ) : (
        <StepMark tone={props.tone} />
      )}
      {/* The name keeps its room; what came of it gives way first. */}
      <View layout={{ flex: 1, flexDirection: "row", alignItems: "center", gap: 8 }}>
        <Text
          fontSize={14}
          fontWeight={live ? "medium" : "regular"}
          color={live ? theme.foreground : theme.secondary}
          numberOfLines={1}
          iosRenderer="label"
          // apps/mobile caps the name at 60% of the row; Nitro's layout takes points only.
          layout={{ flexShrink: 1, maxWidth: 180 }}
        >
          {props.name}
        </Text>
        {props.aside === null ? null : (
          <Text
            fontSize={12}
            color={props.asideFailed === true ? theme.danger : theme.muted}
            numberOfLines={1}
            iosRenderer="label"
            layout={{ flex: 1 }}
          >
            {props.aside}
          </Text>
        )}
      </View>
      {props.verb === null ? null : (
        <Text fontSize={12} color={verbColor}>
          {props.verb}
        </Text>
      )}
      <Text fontSize={12} color={theme.muted} textAlign="end" layout={{ minWidth: 40 }}>
        {props.time ?? ""}
      </Text>
    </>
  );
  return props.onPress === undefined ? (
    <View layout={layout}>{body}</View>
  ) : (
    <Pressable onPress={props.onPress} layout={layout}>
      {body}
    </Pressable>
  );
}

/** A straight piece of the rail or the branch. Drawn before the rows it runs beside. */
function Line(props: {
  readonly left: number;
  readonly top: number;
  readonly width?: number;
  readonly height?: number;
  readonly bottom?: number;
}) {
  const theme = useTheme();
  return (
    <View
      layout={{
        position: "absolute",
        left: props.left,
        top: props.top,
        width: props.width ?? LINE,
        ...(props.bottom === undefined
          ? { height: props.height ?? LINE }
          : { bottom: props.bottom }),
      }}
      style={{ background: theme.border }}
    />
  );
}

/** The rail beside a row: from the row above to its mark, and on unless the row is last. */
function Rail(props: { readonly first: boolean; readonly last: boolean }) {
  if (props.first && props.last) return null;
  const top = props.first ? ROW / 2 : 0;
  return props.last ? (
    <Line left={9} top={top} height={props.first ? 0 : ROW / 2} />
  ) : (
    <Line left={9} top={top} bottom={0} />
  );
}

/** Where a fork leaves the rail under its mark, then turns down to its first step's dot. */
function BranchOut() {
  return (
    <>
      <Line left={9} top={ROW / 2 + 10} height={9} />
      <Line left={9} top={ROW / 2 + 18} width={31} />
      <Line left={38} top={ROW / 2 + 18} height={ROW / 2 - 2} />
    </>
  );
}

/** Where a fork rejoins the rail below its last step, and the rail goes on. */
function BranchBack() {
  return (
    <>
      <Line left={38} top={SUB_ROW / 2} height={9} />
      <Line left={9} top={SUB_ROW / 2 + 7} width={31} />
      <Line left={9} top={SUB_ROW / 2 + 7} bottom={0} />
    </>
  );
}

/** The dashed rail below a run that goes on. */
function OpenEnd() {
  const theme = useTheme();
  return (
    <View layout={{ marginLeft: 9, gap: 3, height: 20 }}>
      {[0, 1, 2, 3].map((index) => (
        <View
          key={index}
          layout={{ width: LINE, height: 3 }}
          style={{ background: theme.border }}
        />
      ))}
    </View>
  );
}

const QUESTION_LAYOUT = { marginTop: 4, marginBottom: 8, marginLeft: 32 } as const;

/**
 * apps/mobile's WorkflowTimeline: the run as it went, one line per step that took time or involved
 * someone, read top to bottom. A tap opens the step. A question is answered right under the step
 * that asks it.
 */
export function WorkflowTimeline(props: {
  readonly rows: ReadonlyArray<WorkflowFeedRow>;
  readonly node: WorkflowRunNode;
  /** This device's session on the run's environment: an answer it gave reads as yours. */
  readonly sessionId: string | null;
  /** The question a step waits on a person for. */
  readonly question: (beat: WorkflowBeat) => WorkflowQuestion | null;
  readonly loose: ReadonlyArray<WorkflowQuestion>;
  readonly renderQuestion: (question: WorkflowQuestion) => ReactNode;
  readonly pausedAt: WorkflowBeat | null;
  readonly pause: ReactNode;
  /** `title` names the sheet: the step, or the quick steps it opens together. */
  readonly onOpenStep: (step: string, title: string) => void;
}) {
  const { node } = props;
  const { run } = node;
  const m = useMessages();
  const locale = useLocale();
  const needsYou = () =>
    m(msg({ context: "workflow run status: it waits on a person" })`Needs you`);
  const asks = (beat: WorkflowBeat) =>
    beat.status === "running" && (beat.kind === "ask" || props.question(beat) !== null);

  const toneOf = (beat: WorkflowBeat): StepTone =>
    beat.status === "failed"
      ? "failed"
      : asks(beat)
        ? "input"
        : beat.status === "running"
          ? beat.kind === "sleep" || beat.kind === "wait" || beat.kind === "queue"
            ? "quiet"
            : "working"
          : "done";
  const verbOf = (beat: WorkflowBeat): string | null => {
    if (beat.status !== "running") return null;
    if (asks(beat)) return props.question(beat) === null ? null : needsYou();
    switch (beat.kind) {
      case "agent":
        return m(msg("working"));
      case "sleep":
        return m(msg("sleeping"));
      case "wait":
        return m(msg("waiting"));
      case "queue":
        return beat.ahead === undefined || beat.ahead === 0
          ? m(msg({ context: "a workflow step waits for a free place" })`queued, next in line`)
          : m(
              msg`${plural({ count: beat.ahead }, { one: part`queued, ${{ count: beat.ahead }} ahead`, other: part`queued, ${{ count: beat.ahead }} ahead` })}`,
            );
      default:
        return m(msg("under way"));
    }
  };
  const asideOf = (beat: WorkflowBeat): string | null => {
    if (beat.status === "failed") return workflowOneLine(beat.detail ?? m(msg("failed")));
    if (beat.status === "running") return null;
    switch (beat.kind) {
      case "agent": {
        const said = workflowAgentSummary(beat).said;
        return said === null ? null : workflowOneLine(said);
      }
      case "ask": {
        const answer = workflowAnswer(beat.result);
        if (answer !== null)
          return isOwnWorkflowAnswer(answer, props.sessionId)
            ? m(msg`You answered ${{ choice: answer.choice }}`)
            : answer.answeredBy === null
              ? m(msg`Answered ${{ choice: answer.choice }}`)
              : m(msg`${{ who: answer.answeredBy }} answered ${{ choice: answer.choice }}`);
        const withdrawal = workflowWithdrawal(beat.result);
        return withdrawal === null
          ? m(msg("nobody answered"))
          : m(msg`withdrawn by ${{ by: withdrawal.by }}`);
      }
      case "run": {
        const child = node.children.find(
          (candidate) => candidate.run.runId === beat.childRun?.runId,
        );
        return child === undefined ? null : workflowRunNow(child, m);
      }
      case "step": {
        const first = workflowResultLines(beat.result)[0];
        return first === undefined
          ? null
          : first.label === null
            ? first.value
            : `${first.label}: ${first.value}`;
      }
      default:
        return null;
    }
  };
  // The page has no ticking clock, so a step under way shows no time.
  const timeOf = (beat: WorkflowBeat) =>
    beat.status === "running" ? null : workflowStepTime(beat.endMs - beat.startMs, m, locale);

  const [toggled, setToggled] = useState<ReadonlyMap<string, boolean>>(() => new Map());
  const isOpen = (key: string, defaultOpen: boolean) => toggled.get(key) ?? defaultOpen;
  const toggle = (key: string, defaultOpen: boolean) =>
    setToggled((current) => {
      const next = new Map(current);
      next.set(key, !(current.get(key) ?? defaultOpen));
      return next;
    });
  const tree = buildWorkflowRunTree({
    rows: props.rows,
    openQuestions: node.questions.map((question) => question.name),
  });
  const summaryTone = (summary: WorkflowTreeSummary): StepTone =>
    summary.askingCount > 0
      ? "input"
      : summary.workingCount > 0
        ? "working"
        : summary.runningCount > 0
          ? "quiet"
          : summary.failedCount > 0
            ? "failed"
            : "done";

  const beatRow = (beat: WorkflowBeat, displayName?: string, sub = false) => {
    const name = beat.childRun?.title ?? displayName ?? beat.name;
    return (
      <TimelineRow
        tone={toneOf(beat)}
        name={name}
        aside={asideOf(beat)}
        asideFailed={beat.status === "failed"}
        verb={verbOf(beat)}
        verbTone={
          asks(beat)
            ? "input"
            : beat.kind === "sleep" || beat.kind === "wait" || beat.kind === "queue"
              ? "quiet"
              : "working"
        }
        time={timeOf(beat)}
        sub={sub}
        onPress={() => props.onOpenStep(beat.name, beat.name)}
      />
    );
  };
  const under = (beat: WorkflowBeat) => {
    const asked = props.question(beat);
    return (
      <>
        {asked === null ? null : (
          <View layout={QUESTION_LAYOUT}>{props.renderQuestion(asked)}</View>
        )}
        {beat === props.pausedAt ? <View layout={QUESTION_LAYOUT}>{props.pause}</View> : null}
      </>
    );
  };

  const renderNode = (
    treeNode: WorkflowTreeNode,
  ): { readonly branch?: boolean; readonly body: ReactNode } => {
    switch (treeNode.kind) {
      case "step":
        return {
          body: (
            <>
              {beatRow(treeNode.beat, treeNode.label)}
              {under(treeNode.beat)}
            </>
          ),
        };
      case "quick": {
        const names = treeNode.stepLabels;
        const firstStep = treeNode.row.steps[0]?.name ?? "";
        return {
          body: (
            <TimelineRow
              tone="done"
              name={
                names.length <= 2
                  ? names.join(" · ")
                  : m(
                      msg`${{ names: names.slice(0, 2).join(" · ") }} and ${{ count: names.length - 2 }} more`,
                    )
              }
              aside={null}
              verb={null}
              time={workflowStepTime(
                Math.max(0, treeNode.row.endMs - treeNode.row.startMs),
                m,
                locale,
              )}
              onPress={() =>
                props.onOpenStep(
                  firstStep,
                  names.length > 1 ? names.join(" · ") : (names[0] ?? firstStep),
                )
              }
            />
          ),
        };
      }
      case "fork": {
        const open = isOpen(treeNode.key, treeNode.defaultOpen);
        const { summary } = treeNode;
        const label = treeNode.label ?? m(msg`${{ count: treeNode.lanes.length }} in parallel`);
        return {
          branch: open,
          body: (
            <>
              {open ? <BranchOut /> : null}
              <TimelineRow
                tone={summaryTone(summary)}
                name={label}
                aside={open ? null : workflowTreeSummaryLine(summary, m, locale) || null}
                verb={
                  summary.workingCount > 0
                    ? m(msg`${{ count: summary.workingCount }} running`)
                    : null
                }
                time={
                  summary.runningCount > 0
                    ? null
                    : workflowStepTime(Math.max(0, summary.endMs - summary.startMs), m, locale)
                }
                onPress={() => toggle(treeNode.key, treeNode.defaultOpen)}
              />
              {open ? (
                <View>
                  {treeNode.lanes.map((lane, index) => {
                    const first = index === 0;
                    const last = index === treeNode.lanes.length - 1;
                    return (
                      <View key={lane.key}>
                        {first && last ? null : last ? (
                          <Line left={38} top={first ? SUB_ROW / 2 : 0} height={SUB_ROW / 2} />
                        ) : (
                          <Line left={38} top={first ? SUB_ROW / 2 : 0} bottom={0} />
                        )}
                        {last ? <BranchBack /> : null}
                        {beatRow(lane.primary, lane.label, true)}
                        {under(lane.primary)}
                      </View>
                    );
                  })}
                </View>
              ) : null}
            </>
          ),
        };
      }
      case "section":
      case "loop":
      case "cycle": {
        const open = isOpen(treeNode.key, treeNode.defaultOpen);
        const { summary } = treeNode;
        const label =
          treeNode.kind === "cycle"
            ? m(msg`Rounds ${{ first: treeNode.firstNumber }}–${{ last: treeNode.lastNumber }}`)
            : treeNode.label;
        const children =
          treeNode.kind === "section"
            ? treeNode.children
            : treeNode.kind === "loop"
              ? treeNode.iterations
              : treeNode.rounds.flatMap((round) =>
                  round.nodes.filter((cell): cell is WorkflowTreeNode => cell !== null),
                );
        return {
          body: (
            <>
              <TimelineRow
                tone={summaryTone(summary)}
                name={label}
                aside={open ? null : workflowTreeSummaryLine(summary, m, locale) || null}
                verb={
                  summary.workingCount > 0
                    ? m(msg`${{ count: summary.workingCount }} running`)
                    : null
                }
                time={
                  summary.runningCount > 0
                    ? null
                    : workflowStepTime(Math.max(0, summary.endMs - summary.startMs), m, locale)
                }
                onPress={() => toggle(treeNode.key, treeNode.defaultOpen)}
              />
              {open ? (
                <View layout={{ marginLeft: 10, paddingLeft: 12 }}>
                  {children.map((child, index) => {
                    const rendered = renderNode(child);
                    return (
                      <View key={child.key}>
                        <Rail
                          first={index === 0}
                          last={rendered.branch === true || index === children.length - 1}
                        />
                        {rendered.body}
                      </View>
                    );
                  })}
                </View>
              ) : null}
            </>
          ),
        };
      }
    }
  };

  const items: Array<{
    readonly key: string;
    readonly branch?: boolean;
    readonly body: ReactNode;
  }> = tree.nodes.map((treeNode) => {
    const rendered = renderNode(treeNode);
    return {
      key: treeNode.key,
      ...(rendered.branch ? { branch: true } : {}),
      body: rendered.body,
    };
  });
  for (const asked of props.loose) {
    items.push({
      key: asked.name,
      body: (
        <>
          <TimelineRow
            tone="input"
            name={asked.name}
            aside={null}
            verb={needsYou()}
            verbTone="input"
            time={null}
          />
          <View layout={QUESTION_LAYOUT}>{props.renderQuestion(asked)}</View>
        </>
      ),
    });
  }
  if (run.status === "paused" && props.pausedAt === null) {
    items.push({
      key: "pause",
      body: (
        <>
          <TimelineRow
            tone="failed"
            name={m(msg({ context: "workflow run status" })`Paused`)}
            aside={null}
            verb={null}
            time={null}
          />
          <View layout={QUESTION_LAYOUT}>{props.pause}</View>
        </>
      ),
    });
  }
  const ended = run.endedAt !== null;
  // A finished run needs no closing row; one that stopped another way says how.
  if (ended && run.status !== "completed") {
    items.push({
      key: "end",
      body: (
        <TimelineRow
          tone="ended"
          name={
            run.status === "stopped"
              ? m(msg({ context: "how a workflow run ended" })`Stopped`)
              : run.status === "skipped"
                ? m(msg({ context: "how a workflow run ended" })`Skipped`)
                : m(msg({ context: "how a workflow run ended" })`Cancelled`)
          }
          aside={run.detail}
          verb={null}
          time={null}
        />
      ),
    });
  }

  return (
    <View>
      {items.map((item, index) => (
        <View key={item.key}>
          <Rail
            first={index === 0}
            last={item.branch === true || (index === items.length - 1 && ended)}
          />
          {item.body}
        </View>
      ))}
      {ended ? null : <OpenEnd />}
    </View>
  );
}
