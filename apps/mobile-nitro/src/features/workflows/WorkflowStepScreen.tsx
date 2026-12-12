import { useAtomValue } from "@effect/atom-react";
import {
  allWorkflowRunNodes,
  groupWorkflowRuns,
  withWorkflowRun,
  workflowResultLines,
  workflowRunChildren,
} from "@t3tools/client-runtime/workflows";
import { markdownPlainText } from "@t3tools/shared/markdownPlainText";
import { AsyncResult } from "effect/reactivity";
import { msg } from "gt-i18n";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { serverEnvironment } from "../../state/server.ts";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import {
  BeatCard,
  Card,
  Facts,
  useWorkflowSessionId,
  useWorkflowThreadTarget,
  workflowQueryError,
  workflowRunFeedOf,
  workflowRunTitle,
} from "./WorkflowStepCard.tsx";
import { useOpenWorkflowThread } from "./WorkflowSubject.tsx";

/** apps/mobile's WorkflowStepSheet: one step of a run, its facts, and its thread. */
export function WorkflowStepScreen() {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const params = useRoute().params as DetailRoutes["WorkflowStep"];
  const { environmentId, runId, step } = params;
  const sessionId = useWorkflowSessionId(environmentId);
  const liveResult = useAtomValue(serverEnvironment.workflowsLive({ environmentId, input: {} }));
  const detailResult = useAtomValue(
    serverEnvironment.workflowRun({ environmentId, input: { runId } }),
  );
  const live = AsyncResult.getOrElse(liveResult, () => null);
  const detail = AsyncResult.getOrElse(detailResult, () => null);
  const snapshot = live === null ? null : withWorkflowRun(live, detail);
  const node =
    snapshot === null
      ? undefined
      : allWorkflowRunNodes(
          groupWorkflowRuns(snapshot.workflows, snapshot.runs, snapshot.questions),
        ).find((candidate) => candidate.run.runId === runId);
  const feed = node === undefined || detail === null ? [] : workflowRunFeedOf(node, detail);
  const beat = feed
    .flatMap((row) => (row.kind === "quick" ? [] : row.kind === "together" ? row.beats : [row]))
    .find((candidate) => candidate.name === step);
  // A pill of quick steps is opened by its first one, and a step can join a pill once it ends.
  const quick = feed.find(
    (row) => row.kind === "quick" && row.steps.some((candidate) => candidate.name === step),
  );
  const quickSteps = quick?.kind === "quick" ? quick.steps : [];
  // A thread or a run replaces the leaf sheet so back navigation still works.
  const threadTarget = useWorkflowThreadTarget(environmentId);
  const openThread = useOpenWorkflowThread("replace");
  const openRun = (childRunId: string) =>
    navigation.replace("WorkflowRun", {
      environmentId,
      runId: childRunId,
      title: workflowRunTitle(
        (node === undefined ? [] : workflowRunChildren(node, detail)).find(
          (child) => child.runId === childRunId,
        )?.workflow,
        m,
      ),
    });
  const error =
    detailResult._tag === "Failure"
      ? workflowQueryError(detailResult.cause, m)
      : liveResult._tag === "Failure"
        ? workflowQueryError(liveResult.cause, m)
        : null;
  const thread = beat?.thread == null ? null : threadTarget(beat.thread);

  return (
    <View layout={{ flex: 1 }} style={{ background: theme.sheet }}>
      <ScrollPage paddingTop={8} paddingBottom={24} paddingHorizontal={16}>
        {quickSteps.length > 0 ? (
          <Card key="quick">
            {quickSteps.map((quickStep) => {
              const lines =
                quickStep.said === null
                  ? workflowResultLines(quickStep.result)
                  : [{ label: null, value: markdownPlainText(quickStep.said) }];
              return (
                <View key={quickStep.name} layout={{ gap: 4 }}>
                  <Text fontSize={14} fontWeight="medium" color={theme.foreground}>
                    {quickStep.name}
                  </Text>
                  <Facts
                    facts={lines.flatMap((line) =>
                      line.label === null ? [] : [{ label: line.label, value: line.value }],
                    )}
                  />
                  {lines
                    .filter((line) => line.label === null)
                    .map((line) => (
                      <Text key={line.value} fontSize={14} color={theme.secondary}>
                        {line.value}
                      </Text>
                    ))}
                </View>
              );
            })}
          </Card>
        ) : beat === undefined ? (
          <Text
            key="loading"
            fontSize={14}
            color={theme.muted}
            textAlign="center"
            layout={{ paddingTop: 24 }}
          >
            {error ?? m(msg("Loading the step…"))}
          </Text>
        ) : (
          <BeatCard
            key="beat"
            beat={beat}
            sessionId={sessionId}
            onOpenThread={
              thread === null ? null : () => openThread(thread, beat.childRun?.title ?? beat.name)
            }
            onOpenRun={openRun}
          />
        )}
      </ScrollPage>
    </View>
  );
}
