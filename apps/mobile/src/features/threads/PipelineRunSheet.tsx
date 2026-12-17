import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { EnvironmentId, PipelineRunId } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { JiraAgentThreadBar } from "../../components/JiraAgentIndicator";
import { LinearAgentThreadBar } from "../../components/LinearAgentIndicator";
import { AppText as Text } from "../../components/ui/AppText";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { PipelineRunDetails } from "./PipelineRunPanel";
import { useOpenLinkedThread } from "./useOpenLinkedThread";

export type PipelineRunRouteParams = {
  readonly environmentId: string;
  readonly runId: string;
};

/** A pipeline run's steps and starting prompt, opened from the run summary above the coordinator chat. */
export function PipelineRunSheet({ route }: StaticScreenProps<PipelineRunRouteParams>) {
  const gt = useGT();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const openThread = useOpenLinkedThread();
  const environmentId = EnvironmentId.make(route.params.environmentId);
  const runQuery = useEnvironmentQuery(
    serverEnvironment.pipelineRunLive({
      environmentId,
      input: { runId: PipelineRunId.make(route.params.runId) },
    }),
  );
  const run = runQuery.data?.run ?? null;

  return (
    <View collapsable={false} className="flex-1 bg-sheet">
      <SheetHeader
        title={run?.definition.name ?? gt`Pipeline`}
        onClose={() => navigation.goBack()}
      />
      <LinearAgentThreadBar
        environmentId={environmentId}
        threadId={null}
        runId={PipelineRunId.make(route.params.runId)}
      />
      <JiraAgentThreadBar
        environmentId={environmentId}
        threadId={null}
        runId={PipelineRunId.make(route.params.runId)}
      />
      <ScreenContent>
        <ScrollView
          contentInsetAdjustmentBehavior="automatic"
          className="flex-1"
          contentContainerClassName="px-4 pt-3"
          contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
        >
          {run === null ? (
            <Text className="text-sm text-foreground-muted">
              {runQuery.error ?? gt`Loading pipeline…`}
            </Text>
          ) : (
            <PipelineRunDetails
              environmentId={environmentId}
              run={run}
              onOpenThread={(threadId) => {
                navigation.goBack();
                openThread({
                  environmentId: route.params.environmentId,
                  threadId: String(threadId),
                });
              }}
            />
          )}
        </ScrollView>
      </ScreenContent>
    </View>
  );
}
