import { useAtomValue } from "@effect/atom-react";
import {
  createPipelineEscalationWatcher,
  pipelineRunStateLabel,
  pipelineStepPosition,
  stepName,
} from "@t3tools/client-runtime/pipeline-run-presentation";
import { hasUnseenCompletion } from "@t3tools/client-runtime/state/thread-status";
import type { EnvironmentId, PipelineRunId, ThreadId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { msg } from "gt-i18n";
import { useEffect, useState } from "react";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { useIsFocused } from "../../lib/screenState.ts";
import type { DetailRoutes } from "../../routes.ts";
import { usePipelineRun, usePipelineStepWait } from "../../state/pipelineRuns.ts";
import { environmentThreadDetails, environmentThreadShells } from "../../state/threads.ts";
import { Button } from "../../ui/Button.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { threadLinkStep } from "./messageLinks.ts";
import { PipelineStatusPill } from "./PipelineRunSheet.tsx";
import { pipelineRunProgressLabel, pipelineRunTone } from "./pipelineRunView.ts";

const NO_SHELL_ATOM = Atom.make(null);

const BAR_LAYOUT = {
  flexDirection: "row",
  alignItems: "center",
  gap: 8,
  paddingLeft: 14,
  paddingRight: 8,
  paddingTop: 8,
  paddingBottom: 8,
  borderWidth: 1,
} as const;

/**
 * apps/mobile's PipelineRunPanel, folded into a row above the composer of a run's parent thread
 * (the coordinator chat): name, status and step. The steps and the run actions open in the Run sheet.
 */
export function PipelineRunBar(props: {
  readonly environmentId: EnvironmentId;
  readonly runId: PipelineRunId;
}) {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const { run, error } = usePipelineRun(props.environmentId, props.runId);
  const { wait } = usePipelineStepWait(props.environmentId, run);
  const tone = run === null ? null : pipelineRunTone(run, wait, m);
  return (
    <Pressable
      onPress={() =>
        navigation.push("PipelineRun", { environmentId: props.environmentId, runId: props.runId })
      }
      layout={BAR_LAYOUT}
      style={{ background: theme.cardAlt, borderColor: theme.borderSubtle, cornerRadius: 20 }}
    >
      <Icon name="point.3.connected.trianglepath.dotted" size={14} color={theme.muted} />
      <View layout={{ flex: 1, minWidth: 0, gap: 2 }}>
        <Text
          fontSize={14}
          fontWeight="bold"
          color={theme.foreground}
          numberOfLines={1}
          iosRenderer="label"
        >
          {run?.definition.name ?? m(msg("Pipeline"))}
        </Text>
        <Text fontSize={12} color={theme.secondary} numberOfLines={1} iosRenderer="label">
          {run === null
            ? (error ?? m(msg("Loading pipeline…")))
            : `${pipelineRunProgressLabel(run, m)} · ${stepName(
                run,
                Math.min(run.currentStepIndex, run.steps.length - 1),
                m,
              )} · ${pipelineRunStateLabel(run, wait, m)}`}
        </Text>
      </View>
      {tone === null ? null : <PipelineStatusPill label={tone.label} tone={tone.tone} />}
      <Icon name="chevron.right" size={13} color={theme.chevron} />
    </Pressable>
  );
}

/** apps/mobile's PipelineStepParentBar: a step thread's place in its run, the coordinator and the run. */
export function PipelineStepParentBar(props: {
  readonly environmentId: EnvironmentId;
  readonly runId: PipelineRunId;
  readonly stepId: string;
  /** Whether this screen is the inspector preview, which pushes instead of going back. */
  readonly preview: boolean;
}) {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const { run } = usePipelineRun(props.environmentId, props.runId);
  const parentShell = useAtomValue(
    run === null
      ? NO_SHELL_ATOM
      : environmentThreadShells.threadShellAtom({
          environmentId: props.environmentId,
          threadId: run.parentThreadId,
        }),
  );
  const coordinatorUnread = parentShell !== null && hasUnseenCompletion(parentShell);
  const position = run === null ? null : pipelineStepPosition(run, props.stepId, m);
  const label =
    position === null
      ? m(msg("Pipeline"))
      : m(msg`Pipeline · step ${{ number: position.number }}/${{ total: position.total }}`);
  const openParent = (parentThreadId: ThreadId) => {
    const parent = { environmentId: props.environmentId, threadId: parentThreadId };
    const state = navigation.getState();
    if (!props.preview && threadLinkStep(state.routes, state.index, parent) === "pop") {
      navigation.goBack();
      return;
    }
    navigation.push("Thread", { ...parent, title: run?.definition.name ?? "", subtitle: "" });
  };

  return (
    <View
      layout={BAR_LAYOUT}
      style={{ background: theme.cardAlt, borderColor: theme.borderSubtle, cornerRadius: 20 }}
    >
      <Pressable
        onPress={() =>
          navigation.push("PipelineRun", {
            environmentId: props.environmentId,
            runId: props.runId,
          })
        }
        layout={{ flex: 1, minWidth: 0, gap: 2 }}
      >
        <Text
          fontSize={14}
          fontWeight="bold"
          color={theme.foreground}
          numberOfLines={1}
          iosRenderer="label"
        >
          {label}
        </Text>
        {position === null ? null : (
          <Text fontSize={12} color={theme.secondary} numberOfLines={1} iosRenderer="label">
            {position.name}
          </Text>
        )}
      </Pressable>
      {run === null ? null : (
        <>
          <View>
            <Button
              compact
              tone="secondary"
              label={m(msg({ context: "pipeline coordinator agent" })`Coordinator`)}
              onPress={() =>
                navigation.push("PipelineCoordinator", {
                  environmentId: props.environmentId,
                  threadId: run.parentThreadId,
                  title: run.definition.name,
                  subtitle: "",
                })
              }
            />
            {coordinatorUnread ? (
              <View
                layout={{ position: "absolute", right: 0, top: 0, width: 10, height: 10 }}
                style={{ background: theme.primary, cornerRadius: 5 }}
              />
            ) : null}
          </View>
          <Button
            compact
            tone="text"
            label={m(msg({ context: "verb, opens a pipeline" })`Open`)}
            onPress={() => openParent(run.parentThreadId)}
          />
        </>
      )}
    </View>
  );
}

/**
 * apps/mobile's PipelineEscalationWatcher: opens the coordinator over a step thread when the
 * step's agent hands the user's request to it. Only a call seen in flight while the thread is on
 * screen counts.
 */
export function PipelineEscalationWatcher(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly runId: PipelineRunId;
}) {
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const focused = useIsFocused();
  const { run } = usePipelineRun(props.environmentId, props.runId);
  const turnItems = useAtomValue(
    environmentThreadDetails.quietVisibleTurnItemsAtom({
      environmentId: props.environmentId,
      threadId: props.threadId,
    }),
  );
  const [watchEscalation] = useState(createPipelineEscalationWatcher);
  const parentThreadId = run?.parentThreadId ?? null;
  const runName = run?.definition.name ?? "";
  const threadKey = focused ? `${props.environmentId}:${props.threadId}` : null;
  // Opens the coordinator sheet on a live event from the thread's stream.
  useEffect(() => {
    if (watchEscalation(threadKey, turnItems) && parentThreadId !== null) {
      navigation.push("PipelineCoordinator", {
        environmentId: props.environmentId,
        threadId: parentThreadId,
        title: runName,
        subtitle: "",
      });
    }
  }, [
    watchEscalation,
    threadKey,
    turnItems,
    parentThreadId,
    runName,
    props.environmentId,
    navigation,
  ]);
  return null;
}
