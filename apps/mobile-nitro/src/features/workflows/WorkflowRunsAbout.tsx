import { useAtomValue } from "@effect/atom-react";
import { readWorkflowQuestion, workflowRunState, allWorkflowRunNodes, groupWorkflowRuns } from "@t2code/client-runtime/workflows";
import type { EnvironmentId } from "@t2code/contracts/baseSchemas";
import type { WorkflowRunsAboutInput } from "@t2code/contracts/workflow";
import * as Atom from "effect/reactivity/Atom";
import { AsyncResult } from "effect/reactivity";
import { msg } from "gt-i18n";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { serverEnvironment } from "../../state/server.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { WorkflowChip, workflowToneColor } from "./WorkflowStepCard.tsx";

const NO_RUNS = Atom.make(
  AsyncResult.initial<{
    readonly runs: [];
    readonly questions: [];
  }>(),
);

/** apps/mobile's WorkflowRunsAbout: the runs whose subject is `item`; hidden while there are none. */
export function WorkflowRunsAbout(props: {
  readonly environmentId: EnvironmentId;
  readonly item: WorkflowRunsAboutInput;
  /** The size of the screen's other section headings, so the runs read like one of them. */
  readonly headingSize: number;
  /** The screen's row insets; none of it shows while there are no runs. */
  readonly paddingHorizontal?: number;
  readonly paddingBottom?: number;
}) {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const enabled = useAtomValue(
    environmentPresentations.presentationsAtom,
    (presentations) =>
      presentations.get(props.environmentId)?.serverConfig?.settings.workflowsEnabled === true,
  );
  const aboutResult = useAtomValue(
    enabled
      ? serverEnvironment.workflowRunsAbout({
          environmentId: props.environmentId,
          input: props.item,
        })
      : NO_RUNS,
  );
  const about = AsyncResult.getOrElse(aboutResult, () => null);
  if (about === null || about.runs.length === 0) return null;
  const nodes = allWorkflowRunNodes(groupWorkflowRuns([], about.runs, about.questions));
  return (
    <View
      layout={{
        gap: 8,
        paddingLeft: props.paddingHorizontal ?? 0,
        paddingRight: props.paddingHorizontal ?? 0,
        paddingBottom: props.paddingBottom ?? 0,
      }}
    >
      <Text fontSize={props.headingSize} fontWeight="semibold" color={theme.foreground}>
        {m(msg("Workflow runs"))}
      </Text>
      {nodes.map((node) => {
        const state = workflowRunState(node, m);
        const question = node.questions[0];
        return (
          <Pressable
            key={node.run.runId}
            onPress={() =>
              navigation.push("WorkflowRun", {
                environmentId: props.environmentId,
                runId: node.run.runId,
                title: node.run.workflow,
              })
            }
            layout={{ flexDirection: "row", alignItems: "center", gap: 8, padding: 12 }}
            style={{ background: theme.groupedCard, cornerRadius: 16 }}
          >
            <WorkflowChip name={node.run.workflow} />
            <View layout={{ flex: 1 }}>
              <Text fontSize={14} color={theme.foreground} numberOfLines={2}>
                {node.run.title}
              </Text>
              {question === undefined ? null : (
                <Text fontSize={11} color={theme.muted} numberOfLines={1} iosRenderer="label">
                  {readWorkflowQuestion(question).title}
                </Text>
              )}
            </View>
            <Text fontSize={12} fontWeight="medium" color={workflowToneColor(theme, state.tone)}>
              {state.word}
            </Text>
            <Icon name="chevron.right" size={12} color={theme.iconMuted} />
          </Pressable>
        );
      })}
    </View>
  );
}
