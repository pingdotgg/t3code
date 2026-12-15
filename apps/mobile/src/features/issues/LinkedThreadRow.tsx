import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type IssueLinkedThreadsResult,
  type ThreadIssueKey,
} from "@t3tools/contracts";
import { T, useGT } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { Menu } from "../../components/ui/Menu";
import { m } from "../../i18n/messages";
import { useEnvironmentScope } from "../../state/session";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";

/** A thread the issue is linked to. Long press offers to unlink it, like a linked pull request. */
export function LinkedThreadRow(props: {
  readonly environmentId: EnvironmentId;
  readonly issueKey: ThreadIssueKey;
  readonly thread: IssueLinkedThreadsResult["threads"][number];
  readonly onOpen: () => void;
  readonly onUnlinked: () => void;
}) {
  const { environmentId, issueKey, thread } = props;
  const gt = useGT();
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const unlink = useAtomCommand(threadEnvironment.unlinkIssue, { reportFailure: false });
  const [pending, setPending] = useState(false);
  const title = thread.title || gt`Untitled thread`;

  const unlinkThread = async () => {
    if (pending) return;
    setPending(true);
    const result = await unlink({ environmentId, input: { threadId: thread.id, ...issueKey } });
    setPending(false);
    if (result._tag === "Success") {
      props.onUnlinked();
      return;
    }
    if (isAtomCommandInterrupted(result)) return;
    Dialog.alert(
      gt`Could not unlink the issue`,
      errorDisplayMessage(squashAtomCommandFailure(result), m) ?? gt`The server refused it.`,
    );
  };

  const row = (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={gt`Open thread ${{ title }}`}
      accessibilityHint={canOperate ? gt`Long press to unlink it from this issue` : undefined}
      disabled={pending}
      onPress={props.onOpen}
      className="flex-row items-center gap-2 rounded-2xl bg-grouped-card p-3 active:opacity-70"
    >
      <SymbolView name="bubble.left" size={15} tintColorClassName="accent-icon-muted" />
      <View className="min-w-0 flex-1">
        <Text className="text-sm" numberOfLines={2}>
          {title}
        </Text>
        {thread.archivedAt !== null ? (
          <Text className="text-2xs text-foreground-muted" numberOfLines={1}>
            <T>Archived thread</T>
          </Text>
        ) : null}
      </View>
      <SymbolView name="chevron.right" size={12} tintColorClassName="accent-icon-muted" />
    </Pressable>
  );
  if (!canOperate) return row;
  return (
    <Menu
      shouldOpenOnLongPress
      title={title}
      actions={[
        { id: "open", title: gt`Open thread`, image: "bubble.left" },
        {
          id: "unlink",
          title: gt`Unlink from issue`,
          image: "xmark",
          attributes: { destructive: true },
        },
      ]}
      onPressAction={({ nativeEvent }) => {
        if (nativeEvent.event === "open") props.onOpen();
        else if (nativeEvent.event === "unlink") void unlinkThread();
      }}
    >
      {row}
    </Menu>
  );
}
