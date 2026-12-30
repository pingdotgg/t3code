import { useIsFocused, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { EnvironmentId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { turnItemDetailRevision } from "@t3tools/client-runtime/work-log/item-detail";
import { mcpAppFromToolItem } from "@t3tools/shared/toolOutput";
import { T, useGT } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { AppBar } from "../../components/ui/AppBar";
import { orchestrationEnvironment } from "../../state/orchestration";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { useThreadShell, useThreadShells } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { ThreadMcpApp } from "./McpAppWebView";

type McpAppFullscreenScreenProps = StaticScreenProps<{
  readonly environmentId: string;
  readonly threadId: string;
  readonly conversationThreadId?: string;
  readonly itemId: string;
  readonly revision?: string;
}>;

function useConversationThreadId(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  requested: string | undefined,
): ThreadId {
  const shells = useThreadShells();
  return requested !== undefined && descendsFrom(shells, environmentId, requested, threadId)
    ? ThreadId.make(requested)
    : threadId;
}

function descendsFrom(
  shells: ReadonlyArray<EnvironmentThreadShell>,
  environmentId: EnvironmentId,
  threadId: string,
  ancestorId: ThreadId,
): boolean {
  const parents = new Map(
    shells
      .filter((shell) => shell.environmentId === environmentId)
      .filter((shell) => shell.lineage.relationshipToParent === "fork")
      .map((shell) => [shell.id as string, shell.lineage.parentThreadId]),
  );
  let current: string | null | undefined = threadId;
  for (let depth = 0; depth < 64 && current != null; depth += 1) {
    if (current === ancestorId) return true;
    current = parents.get(current);
  }
  return false;
}

/** Resolve apps from stored tool calls so links cannot supply apps the call never produced. */
export function McpAppFullscreenScreen({ route }: McpAppFullscreenScreenProps) {
  const gt = useGT();
  const navigation = useNavigation();
  const { environmentId, threadId, itemId } = route.params;
  if (!environmentId?.trim() || !threadId?.trim() || !itemId?.trim()) {
    return (
      <View className="flex-1 bg-screen">
        <AppBar
          title={gt`App`}
          onClose={() => navigation.goBack()}
          closeAccessibilityLabel={gt`Exit full screen`}
        />
        <Text className="m-6 text-sm text-foreground-muted">
          <T>This app cannot be shown.</T>
        </Text>
      </View>
    );
  }
  return (
    <McpAppFullscreen
      params={route.params}
      environmentId={EnvironmentId.make(environmentId)}
      threadId={ThreadId.make(threadId)}
      itemId={TurnItemId.make(itemId)}
    />
  );
}

function McpAppFullscreen({
  params,
  environmentId,
  threadId,
  itemId,
}: {
  readonly params: McpAppFullscreenScreenProps["route"]["params"];
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly itemId: TurnItemId;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  // Wait for focus before goBack; an exit under another screen must not pop that screen.
  const focused = useIsFocused();
  const exitPending = useRef(false);
  const onClose = () => {
    if (navigation.isFocused()) {
      navigation.goBack();
      return;
    }
    if (exitPending.current) return;
    exitPending.current = true;
    const unsubscribe = navigation.addListener("focus", () => {
      unsubscribe();
      navigation.goBack();
    });
  };
  const [size, setSize] = useState({ width: 0, height: 0 });
  const conversationThreadId = useConversationThreadId(
    environmentId,
    threadId,
    params.conversationThreadId,
  );
  const detail = useEnvironmentQuery(
    orchestrationEnvironment.turnItem({
      environmentId,
      input: {
        threadId,
        itemId,
        ...(params.revision === undefined ? {} : { revision: params.revision }),
      },
    }),
  );
  const item = detail.data?.item;
  // Keep one reference per app; refetches must not rebuild the host.
  const derived = item?.type === "dynamic_tool" ? mcpAppFromToolItem(item) : undefined;
  const [app, setApp] = useState(derived);
  if (derived?.attachmentId !== app?.attachmentId) setApp(derived);
  const conversation = useThreadShell(scopeThreadRef(environmentId, conversationThreadId));
  const awaitingUser =
    conversation?.hasPendingApprovals === true ||
    conversation?.pendingSubagentRequest === "approval" ||
    // Not hasPendingUserInput: that includes background waits, which have no card to cover.
    conversation?.source.pendingRuntimeRequest?.kind === "user_input";
  // A request for the user is server state with no local handler to react in.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- closes the focused screen through the navigator when the server asks the user for input or approval
  useEffect(() => {
    if (awaitingUser && focused && !exitPending.current) navigation.goBack();
  }, [awaitingUser, focused, navigation]);

  return (
    <View className="flex-1 bg-screen">
      <AppBar
        title={app?.server ?? gt`App`}
        onClose={onClose}
        closeAccessibilityLabel={gt`Exit full screen`}
      />
      <View
        className="flex-1"
        style={{ paddingBottom: insets.bottom }}
        onLayout={(event) =>
          setSize({
            width: Math.round(event.nativeEvent.layout.width),
            height: Math.round(event.nativeEvent.layout.height - insets.bottom),
          })
        }
      >
        {app === undefined ? (
          detail.data === undefined ? null : (
            <Text className="m-6 text-sm text-foreground-muted">
              <T>This app cannot be shown.</T>
            </Text>
          )
        ) : size.width > 0 ? (
          <ThreadMcpApp
            environmentId={environmentId}
            threadId={threadId}
            conversationThreadId={conversationThreadId}
            itemId={itemId}
            revision={params.revision ?? (item == null ? "" : turnItemDetailRevision(item))}
            app={app}
            width={size.width}
            height={size.height}
            displayMode="fullscreen"
            onExitFullscreen={onClose}
          />
        ) : null}
      </View>
    </View>
  );
}
