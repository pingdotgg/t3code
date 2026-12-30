import { useAtomValue } from "@effect/atom-react";
import { askedAgo, workflowStartedAgo } from "@t3tools/client-runtime/relative-time";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  allWorkflowRunNodes,
  createWorkflowPressGuard,
  groupWorkflowRuns,
  readWorkflowQuestion,
  workflowAnswer,
  workflowPausedBeat,
  workflowResultLines,
  workflowRunState,
  type WorkflowBeat,
  type WorkflowPressArea,
  type WorkflowQuestionChoice,
  type WorkflowRunNode,
  withWorkflowRun,
} from "@t3tools/client-runtime/workflows";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { WorkflowQuestion } from "@t3tools/contracts/workflow";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import { type ComponentProps, useRef, useState } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { Text, TextInput, type TextInputRef, View, type ViewRef } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { openUrl } from "../../platform/native.ts";
import type { DetailRoutes } from "../../routes.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { Button } from "../../ui/Button.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { RelativeTimeText } from "../../ui/RelativeTimeText.tsx";
import { useSafeArea } from "../../ui/safeArea.ts";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { showAlert } from "../../ui/uikit.ts";
import {
  Card,
  Facts,
  plain,
  reportFailure,
  useWorkflowSessionId,
  useWorkflowThreadTarget,
  workflowQueryError,
  workflowRunFeedOf,
  workflowToneColor,
  WorkflowChip,
} from "./WorkflowStepCard.tsx";
import {
  useOpenWorkflowThread,
  useWorkflowSubjectOpener,
  workflowSubjectLine,
} from "./WorkflowSubject.tsx";
import { WorkflowTimeline } from "./WorkflowTimeline.tsx";

// Module-level, so the field is focused when it mounts and not again on each render.
function focusOnMount(input: TextInputRef | null) {
  input?.focus();
}

// One for the screen: answering a question moves the next card's choices under the finger.
const acceptsPress = createWorkflowPressGuard();

/** Says where it is when pressed: a tap reports no touch position. */
function ChoiceButton({
  onPress,
  ...button
}: Omit<ComponentProps<typeof Button>, "onPress"> & {
  readonly onPress: (area: WorkflowPressArea | null) => void;
}) {
  const box = useRef<ViewRef | null>(null);
  return (
    <View ref={box}>
      <Button {...button} onPress={() => onPress(box.current?.getFrameInWindow() ?? null)} />
    </View>
  );
}

// Opened by a choice the server refuses without a reason; it goes with the answer sent next.
type QuestionReason = { readonly for: string; readonly text: string };

function QuestionCard(props: {
  readonly environmentId: EnvironmentId;
  readonly question: WorkflowQuestion;
  readonly canAnswer: boolean;
  /** Null where this device cannot open the question's thread. */
  readonly onOpenThread: (() => void) | null;
  /** Under its step in the timeline, which already says that it asks. */
  readonly inline?: boolean;
  /** Held by the run: the card is made again under its step once the steps load. */
  readonly reason: QuestionReason | null;
  readonly onReason: (reason: QuestionReason) => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { question, reason, onReason: setReason } = props;
  const view = readWorkflowQuestion(question);
  const [busy, setBusy] = useState<string | null>(null);
  const choose = async (
    { value: choice, requireReason }: WorkflowQuestionChoice,
    area: WorkflowPressArea | null,
  ) => {
    if (busy !== null || !props.canAnswer) return;
    if (!acceptsPress({ question, area, atMs: Date.now() })) return;
    const given = reason?.text.trim() ?? "";
    if (requireReason && given === "") {
      setReason({ for: choice, text: reason?.text ?? "" });
      return;
    }
    setBusy(choice);
    const result = await runAtomCommand(
      appAtomRegistry,
      serverEnvironment.answerWorkflowQuestion,
      {
        environmentId: props.environmentId,
        input: {
          runId: question.runId,
          name: question.name,
          choice,
          ...(given === "" ? {} : { reason: given }),
        },
      },
      { reportFailure: false },
    );
    setBusy(null);
    reportFailure(mNow(msg("Could not send the answer")), result);
  };
  return (
    <Card tone="input">
      {props.inline === true ? null : (
        <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <Text fontSize={12} fontWeight="medium" color={theme.warningForeground}>
            {m(msg({ context: "workflow run status: it waits on a person" })`Needs you`)}
          </Text>
          <RelativeTimeText
            timestamp={question.askedAt}
            sentence={askedAgo}
            fontSize={12}
            color={theme.muted}
          />
        </View>
      )}
      <Text fontSize={16} fontWeight="medium" color={theme.foreground}>
        {view.title}
      </Text>
      {view.body === null ? null : (
        <Text fontSize={14} color={theme.secondary}>
          {plain(view.body)}
        </Text>
      )}
      {view.links.map((link) => (
        <Button
          key={`${link.label}:${link.url}`}
          tone="text"
          label={link.label}
          onPress={() => openUrl(link.url)}
        />
      ))}
      <View layout={{ gap: 8, paddingTop: 4 }}>
        {view.choices.map((choice, index) => (
          <View key={choice.value} layout={{ gap: 4 }}>
            <ChoiceButton
              label={choice.value}
              tone={index === 0 ? "primary" : "secondary"}
              fullWidth
              disabled={!props.canAnswer || busy !== null}
              onPress={(area) => void choose(choice, area)}
            />
            {choice.description === null ? null : (
              <Text fontSize={12} color={theme.muted}>
                {choice.description}
              </Text>
            )}
          </View>
        ))}
        {reason === null ? null : (
          <View layout={{ gap: 4 }}>
            <View
              layout={{ paddingLeft: 12, paddingRight: 12, borderWidth: 1 }}
              style={{
                background: theme.inputBackground,
                borderColor: theme.inputBorder,
                cornerRadius: 12,
              }}
            >
              <TextInput
                ref={focusOnMount}
                defaultValue={reason.text}
                placeholder={m(msg("Why, in a sentence. It goes with whichever answer you pick."))}
                onTextChanged={(change) => setReason({ for: reason.for, text: change.text })}
                layout={{ height: 44 }}
              />
            </View>
            {reason.text.trim() !== "" ? null : (
              <Text fontSize={12} color={theme.muted}>
                {m(msg`${{ choice: reason.for }} needs a reason.`)}
              </Text>
            )}
          </View>
        )}
        {props.onOpenThread === null ? null : (
          <Button tone="text" label={m(msg("Ask the agent first"))} onPress={props.onOpenThread} />
        )}
      </View>
      {props.canAnswer ? null : (
        <Text fontSize={12} color={theme.muted}>
          {m(msg("This connection can read runs but not answer them."))}
        </Text>
      )}
    </Card>
  );
}

function RunBody(props: { readonly environmentId: EnvironmentId; readonly node: WorkflowRunNode }) {
  const { environmentId, node } = props;
  const { run } = node;
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const sessionId = useWorkflowSessionId(environmentId);
  const subjectOpener = useWorkflowSubjectOpener(environmentId);
  const threadTarget = useWorkflowThreadTarget(environmentId);
  const openThread = useOpenWorkflowThread();
  const detailResult = useAtomValue(
    serverEnvironment.workflowRun({ environmentId, input: { runId: run.runId } }),
  );
  const detail = AsyncResult.getOrElse(detailResult, () => null);
  const detailError =
    detailResult._tag === "Failure" ? workflowQueryError(detailResult.cause, m) : null;
  const canOperate = useAtomValue(
    serverEnvironment.cancelWorkflowRun.permissionAtom(environmentId),
  );
  const [busy, setBusy] = useState(false);
  const [reasons, setReasons] = useState<Readonly<Record<string, QuestionReason>>>({});
  // Taken in the handler itself: a second tap can land before the busy state renders.
  const acting = useRef(false);
  const act = async (work: () => Promise<void>) => {
    if (acting.current) return;
    acting.current = true;
    setBusy(true);
    await work();
    acting.current = false;
    setBusy(false);
  };
  const target = { environmentId, input: { runId: run.runId } };
  const resumeRun = () =>
    act(async () =>
      reportFailure(
        mNow(msg("Could not resume the run")),
        await runAtomCommand(appAtomRegistry, serverEnvironment.resumeWorkflowRun, target, {
          reportFailure: false,
        }),
      ),
    );
  const cancelRun = () =>
    act(async () => {
      const choice = await showAlert(
        mNow(msg("Cancel this run?")),
        mNow(msg("Its agents stop and the run cannot be resumed.")),
        [
          { title: mNow(msg("Keep it")), style: "cancel" },
          { title: mNow(msg("Cancel run")), style: "destructive" },
        ],
      );
      if (choice !== 1) return;
      reportFailure(
        mNow(msg("Could not cancel the run")),
        await runAtomCommand(appAtomRegistry, serverEnvironment.cancelWorkflowRun, target, {
          reportFailure: false,
        }),
      );
    });
  const openSubject = run.subject === undefined ? null : subjectOpener(run.subject);
  const openStep = (step: string, title: string) =>
    navigation.push("WorkflowStep", { environmentId, runId: run.runId, step, title });

  const state = workflowRunState(node, m);
  const feed = detail === null ? null : workflowRunFeedOf(node, detail);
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
  const question = (asked: WorkflowQuestion, inline = false) => {
    const thread = asked.thread === null ? null : threadTarget(asked.thread);
    // A step asked again is a new question, so what was typed for the last one does not follow.
    const reasonKey = `${asked.name}:${asked.askedAt}`;
    return (
      <QuestionCard
        inline={inline}
        key={`question:${asked.name}`}
        environmentId={environmentId}
        question={asked}
        canAnswer={canOperate}
        onOpenThread={
          thread === null ? null : () => openThread(thread, readWorkflowQuestion(asked).title)
        }
        reason={reasons[reasonKey] ?? null}
        onReason={(next) => setReasons((current) => ({ ...current, [reasonKey]: next }))}
      />
    );
  };
  const pausedAt = feed === null ? null : workflowPausedBeat(feed, run.status);
  const pause = (
    <Card key="pause" tone="failed">
      <Text fontSize={14} fontWeight="medium" color={theme.danger}>
        {m(msg({ context: "workflow run status" })`Paused`)}
      </Text>
      <Text fontSize={14} color={theme.foreground}>
        {run.detail ?? m(msg("A step failed."))}
      </Text>
      <Text fontSize={12} color={theme.muted}>
        {run.retired
          ? m(msg("It cannot go on until its workflow version is registered again."))
          : run.resumesAt === null
            ? m(msg("It waits for you to resume it."))
            : m(msg("It tries again by itself, or resume it now."))}
      </Text>
      <Button
        label={m(msg("Resume now"))}
        tone="primary"
        disabled={busy || !canOperate || run.retired}
        onPress={() => void resumeRun()}
      />
    </Card>
  );
  const ended = run.endedAt !== null;
  // A list sends a large result cut short; the run itself has all of it.
  const resultLines = workflowResultLines(detail?.run.result ?? run.result);
  // A result worth showing says more than the last answer it may only repeat.
  const lastAnswer = beats.findLast((beat) => beat.kind === "ask" && beat.status === "completed");
  const answered = lastAnswer === undefined ? null : workflowAnswer(lastAnswer.result);
  const resultSaysMore =
    resultLines.length > 0 &&
    !(resultLines.length === 1 && answered !== null && resultLines[0]?.value === answered.choice);

  return (
    <ScrollPage lazy gap={12} paddingTop={12} paddingBottom={24} paddingHorizontal={16}>
      <View key="header" layout={{ gap: 4, paddingLeft: 4, paddingRight: 4 }}>
        <View layout={{ flexDirection: "row", alignItems: "flex-start", gap: 12 }}>
          <Text fontSize={18} fontWeight="bold" color={theme.foreground} layout={{ flex: 1 }}>
            {run.title}
          </Text>
          <Text fontSize={14} fontWeight="medium" color={workflowToneColor(theme, state.tone)}>
            {state.word}
          </Text>
        </View>
        <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <WorkflowChip name={run.workflow} />
          <RelativeTimeText
            timestamp={run.startedAt}
            sentence={workflowStartedAgo(run.workflow)}
            fontSize={12}
            color={theme.muted}
            numberOfLines={1}
            iosRenderer="label"
            layout={{ flexShrink: 1 }}
          />
        </View>
        {run.subject === undefined ? null : (
          <Pressable
            onPress={() => openSubject?.()}
            layout={{ alignSelf: "flex-start", paddingTop: 4 }}
          >
            <Text
              fontSize={14}
              color={openSubject === null ? theme.secondary : theme.primaryText}
              numberOfLines={1}
              iosRenderer="label"
            >
              {workflowSubjectLine(run.subject)}
            </Text>
          </Pressable>
        )}
      </View>
      {feed === null ? (
        <>
          <Text key="loading" fontSize={14} color={theme.muted} layout={{ paddingLeft: 4 }}>
            {detailError ?? m(msg("Loading the run's steps…"))}
          </Text>
          {/* What waits on a person comes with the run, not its steps, so it stays answerable. */}
          {run.status === "paused" ? pause : null}
          {node.questions.map((asked) => question(asked))}
        </>
      ) : feed.length === 0 && run.status === "paused" && loose.length === 0 ? (
        // Paused before any step: the pause is all there is to say.
        pause
      ) : (
        <View key="timeline" layout={{ gap: 16 }}>
          <WorkflowTimeline
            rows={feed}
            node={node}
            sessionId={sessionId}
            question={questionOf}
            loose={loose}
            renderQuestion={(asked) => question(asked, true)}
            pausedAt={pausedAt}
            pause={pause}
            onOpenStep={openStep}
          />
          {ended && run.status === "completed" && resultSaysMore ? (
            <View layout={{ gap: 8 }}>
              <View layout={{ height: 1, marginBottom: 4 }} style={{ background: theme.border }} />
              <Facts
                facts={resultLines.flatMap((line) =>
                  line.label === null ? [] : [{ label: line.label, value: line.value }],
                )}
              />
              {resultLines
                .filter((line) => line.label === null)
                .map((line) => (
                  <Text key={line.value} fontSize={14} color={theme.foreground}>
                    {line.value}
                  </Text>
                ))}
            </View>
          ) : null}
        </View>
      )}
      {!ended && canOperate ? (
        <View key="cancel" layout={{ alignItems: "center" }}>
          <View>
            <Button
              tone="text"
              label={m(msg("Cancel run"))}
              disabled={busy}
              onPress={() => void cancelRun()}
            />
          </View>
        </View>
      ) : null}
    </ScrollPage>
  );
}

function CenteredMessage(props: { readonly title: string; readonly detail: string }) {
  const theme = useTheme();
  const insets = useSafeArea("left", "right");
  return (
    <View
      layout={{
        flex: 1,
        alignItems: "center",
        justifyContent: "center",
        gap: 6,
        paddingTop: 24,
        paddingBottom: 24,
        paddingLeft: insets.left + 24,
        paddingRight: insets.right + 24,
      }}
    >
      <Text fontSize={16} fontWeight="semibold" color={theme.foreground} textAlign="center">
        {props.title}
      </Text>
      <Text fontSize={14} color={theme.muted} textAlign="center">
        {props.detail}
      </Text>
    </View>
  );
}

/** apps/mobile's WorkflowRunRouteScreen: one run, read from top to bottom. */
export function WorkflowRunScreen() {
  const theme = useTheme();
  const m = useMessages();
  const params = useRoute().params as DetailRoutes["WorkflowRun"];
  const { environmentId, runId } = params;
  const liveResult = useAtomValue(serverEnvironment.workflowsLive({ environmentId, input: {} }));
  // A run the list leaves out is read on its own: the list holds only the newest runs.
  const detailResult = useAtomValue(
    serverEnvironment.workflowRun({ environmentId, input: { runId } }),
  );
  const live = AsyncResult.getOrElse(liveResult, () => null);
  const lookingUp =
    live !== null &&
    !live.runs.some((run) => run.runId === runId) &&
    detailResult._tag === "Initial";
  const snapshot =
    live === null || lookingUp
      ? null
      : withWorkflowRun(
          live,
          AsyncResult.getOrElse(detailResult, () => null),
        );
  const liveError = liveResult._tag === "Failure" ? workflowQueryError(liveResult.cause, m) : null;
  const unlistedError =
    detailResult._tag === "Failure" ? workflowQueryError(detailResult.cause, m) : null;
  const node =
    snapshot === null
      ? undefined
      : allWorkflowRunNodes(
          groupWorkflowRuns(snapshot.workflows, snapshot.runs, snapshot.questions),
        ).find((candidate) => candidate.run.runId === runId);
  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      {snapshot === null ? (
        <CenteredMessage
          title={liveError === null ? m(msg("Loading the run…")) : m(msg("Could not load the run"))}
          detail={liveError ?? m(msg("One moment."))}
        />
      ) : node === undefined ? (
        <CenteredMessage
          title={m(msg("This run is not in the list"))}
          detail={unlistedError ?? m(msg("It may be older than the runs this server still lists."))}
        />
      ) : (
        <RunBody key={node.run.runId} environmentId={environmentId} node={node} />
      )}
    </View>
  );
}
