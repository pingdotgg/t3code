import { useAtomValue } from "@effect/atom-react";
import { StackActions, useNavigation } from "@react-navigation/native";
import {
  isTandemBubbleWorking,
  tandemApprovalTitle,
  tandemBubbleLine,
  tandemBubblePopLabel,
  tandemBubbleThreadLabel,
  tandemBubbleThreadToKeep,
  tandemPendingApproval,
  tandemPathLabel,
} from "@t3tools/client-runtime/tandem-board";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { TandemApproval } from "@t3tools/contracts/tandemSession";
import { useGT, useMessages } from "gt-react-native";
import { Fragment } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../../components/ui/AppText";
import { useEnvironmentQuery } from "../../../state/query";
import { tandemBoard } from "../../../state/tandemTasks";
import { useAtomCommand } from "../../../state/use-atom-command";
import { SettingsRow } from "./SettingsRow";
import { SettingsSection } from "./SettingsSection";
import { SettingsSelectRow } from "./SettingsSelectRow";

/** What one Mac's live session is working on, kept current while the page is open. */
export function TandemBoardSection({
  environmentId,
  title,
}: {
  readonly environmentId: EnvironmentId;
  readonly title: string;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const canWrite = useAtomValue(tandemBoard.pop.permissionAtom(environmentId));
  const { data, error } = useEnvironmentQuery(tandemBoard.board({ environmentId, input: {} }));
  const pop = useAtomCommand(tandemBoard.pop);
  const promote = useAtomCommand(tandemBoard.promote);
  const stop = useAtomCommand(tandemBoard.stop);
  const bubbles = data?.bubbles ?? [];
  return (
    <SettingsSection
      title={title}
      footer={
        error ??
        [
          ...(data === null ? [] : [m(tandemPathLabel(data.path))]),
          ...(bubbles.length === 0
            ? [gt`Nothing running. Talk to the pill to start something.`]
            : []),
        ].join("\n")
      }
    >
      {bubbles.map((bubble) => {
        const approval = tandemPendingApproval(bubble);
        return (
          <Fragment key={bubble.id}>
            <SettingsSelectRow
              label={bubble.goal}
              value={tandemBubbleLine(bubble)}
              actions={[
                ...(bubble.threadId === null
                  ? []
                  : [{ id: "open", title: m(tandemBubbleThreadLabel(bubble)) }]),
                ...(canWrite && tandemBubbleThreadToKeep(bubble) !== null
                  ? [{ id: "keep", title: gt`Keep as a thread` }]
                  : []),
                ...(canWrite ? [{ id: "pop", title: m(tandemBubblePopLabel(bubble)) }] : []),
              ]}
              onSelect={(id) => {
                if (id === "pop") void pop({ environmentId, input: { bubbleId: bubble.id } });
                else if (bubble.threadId === null) return;
                else if (id === "keep") {
                  void promote({ environmentId, input: { threadId: bubble.threadId } });
                } else {
                  navigation.dispatch(
                    StackActions.push("Thread", { environmentId, threadId: bubble.threadId }),
                  );
                }
              }}
            />
            {approval === null ? null : <PendingApproval approval={approval} />}
          </Fragment>
        );
      })}
      {bubbles.some(isTandemBubbleWorking) ? (
        <SettingsRow
          icon="stop.fill"
          label={gt`Stop all`}
          disabled={!canWrite}
          onPress={() => void stop({ environmentId, input: {} })}
        />
      ) : null}
    </SettingsSection>
  );
}

function PendingApproval({ approval }: { readonly approval: TandemApproval }) {
  const gt = useGT();
  const m = useMessages();
  return (
    <View className="gap-0.5 px-4 pb-3">
      <Text textRole="footnote" className="font-t3-bold text-foreground">
        {m(tandemApprovalTitle(approval))}
      </Text>
      <Text textRole="footnote" className="text-foreground">
        {approval.what}
      </Text>
      <Text textRole="footnote" className="text-foreground-muted">
        {gt`Say yes to Tandem to go ahead`}
      </Text>
    </View>
  );
}
