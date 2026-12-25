import { useAtomValue } from "@effect/atom-react";
import { readWorkflowQuestion, workflowRunState } from "@t3tools/client-runtime/workflows";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { WorkflowRunsAboutInput } from "@t3tools/contracts/workflow";
import * as Equal from "effect/Equal";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { serverEnvironment } from "../../state/server.ts";
import { AppText as Text } from "../../ui/AppText.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { WorkflowChip, workflowToneColor } from "./WorkflowStepCard.tsx";

// Compared by value, so a presentations push that changes no server keeps the same list.
const workflowServersAtom = Atom.map(environmentPresentations.presentationsAtom, (presentations) =>
  [...presentations]
    .filter(([, presentation]) => presentation.serverConfig?.settings.workflowsEnabled === true)
    .map(([environmentId]) => environmentId),
).pipe(Atom.withEquality<ReadonlyArray<EnvironmentId>>(Equal.equals));

/** apps/mobile's WorkflowRunsAbout: the runs about `item` on any server; hidden while there are none. */
export function WorkflowRunsAbout(props: {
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
  const environmentIds = useAtomValue(workflowServersAtom);
  const rows = useAtomValue(
    serverEnvironment.workflowRunsAboutEverywhere({ environmentIds, input: props.item }),
  );
  if (rows.length === 0) return null;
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
      {rows.map(({ environmentId, node }) => {
        const state = workflowRunState(node, m);
        const question = node.questions[0];
        return (
          <Pressable
            key={`${environmentId}:${node.run.runId}`}
            onPress={() =>
              navigation.push("WorkflowRun", {
                environmentId,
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
