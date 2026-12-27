import { useAtomValue } from "@effect/atom-react";
import { readWorkflowQuestion, workflowRunState } from "@t3tools/client-runtime/workflows";
import type { WorkflowRunsAboutInput } from "@t3tools/contracts/workflow";
import { StackActions, useNavigation } from "@react-navigation/native";
import { useGT, useMessages } from "gt-react-native";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";
import { useServerConfigs } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { PullRequestSectionHeading } from "../pull-requests/PullRequestSectionHeading";
import { WORKFLOW_TONE_CLASS, WorkflowChip } from "./WorkflowsScreen";

/** The workflow runs about `item` on any server with workflows on; hidden while there are none. */
export function WorkflowRunsAbout(props: { readonly item: WorkflowRunsAboutInput }) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const environmentIds = [...useServerConfigs()]
    .filter(([, config]) => config.settings.workflowsEnabled === true)
    .map(([environmentId]) => environmentId);
  const rows = useAtomValue(
    serverEnvironment.workflowRunsAboutEverywhere({ environmentIds, input: props.item }),
  );
  if (rows.length === 0) return null;
  return (
    <View className="gap-2">
      <PullRequestSectionHeading>{gt`Workflow runs`}</PullRequestSectionHeading>
      {rows.map(({ environmentId, node }) => {
        const state = workflowRunState(node, m);
        const question = node.questions[0];
        return (
          <Pressable
            key={`${environmentId}:${node.run.runId}`}
            accessibilityRole="button"
            accessibilityLabel={`${node.run.title}, ${state.word}`}
            onPress={() =>
              navigation.dispatch(
                StackActions.push("WorkflowRun", {
                  environmentId,
                  runId: node.run.runId,
                }),
              )
            }
            className="flex-row items-center gap-2 rounded-2xl bg-grouped-card p-3 active:opacity-70"
          >
            <WorkflowChip name={node.run.workflow} />
            <View className="min-w-0 flex-1">
              <Text className="text-sm" numberOfLines={2}>
                {node.run.title}
              </Text>
              {question === undefined ? null : (
                <Text className="text-2xs text-foreground-muted" numberOfLines={1}>
                  {readWorkflowQuestion(question).title}
                </Text>
              )}
            </View>
            <Text className={cn("font-t3-medium text-xs", WORKFLOW_TONE_CLASS[state.tone])}>
              {state.word}
            </Text>
            <SymbolView name="chevron.right" size={12} tintColorClassName="accent-icon-muted" />
          </Pressable>
        );
      })}
    </View>
  );
}
