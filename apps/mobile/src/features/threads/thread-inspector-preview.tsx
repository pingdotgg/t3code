import { useIsFocused, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { EnvironmentId, ThreadId, type ScopedThreadRef } from "@t3tools/contracts";
import { useEffect, useEffectEvent, useRef, useState, type ReactNode } from "react";
import { View } from "react-native";

import { scopedThreadKey } from "../../lib/scopedEntities";
import { useSideChats } from "../../state/entities";
import { LocalPreviewScreen } from "../browser/LocalPreviewRouteScreen";
import { DevicePreviewScreen } from "../devices/DevicePreviewRouteScreen";
import { useWorkspacePaneState } from "../layout/adaptive-workspace-context";
import {
  WorkspaceContentWidthContext,
  WorkspaceSettledContentWidthContext,
  useWorkspaceSettledContentWidth,
} from "../layout/workspace-content-width";
import {
  ThreadInspectorNavigationContext,
  type ThreadInspectorTarget,
} from "./thread-inspector-navigation";
import { linkedThreadRouteParams } from "./linkedThreadRoute";
import { LinkedThreadView } from "./LinkedThreadSheet";
import type {
  SideChatInspectorActions,
  ThreadInspectorPresentation,
} from "./thread-inspector-header";
import { SideChatListView } from "./SideChatListView";
import { ThreadPreviewRoute } from "./thread-preview-route";

/** A thread shown beside or over the workspace does not take the workspace's content width. */
export function InspectorContentScope(props: {
  readonly children: ReactNode;
  readonly settledWidth?: number | null;
}) {
  return (
    <WorkspaceContentWidthContext value={null}>
      <WorkspaceSettledContentWidthContext value={props.settledWidth ?? null}>
        {props.children}
      </WorkspaceSettledContentWidthContext>
    </WorkspaceContentWidthContext>
  );
}

interface SideChatInspectorConfig {
  readonly parent: ScopedThreadRef;
  readonly onNewSideChat?: () => void;
}

interface ThreadInspectorPreviewProps {
  readonly target: ThreadInspectorTarget;
  readonly onClose: () => void;
  readonly onOpen: (target: ThreadInspectorTarget) => void;
  readonly sideChats?: SideChatInspectorConfig;
  readonly renderThread: (
    props: StaticScreenProps<{ readonly environmentId: string; readonly threadId: string }> & {
      readonly inspectorPresentation: ThreadInspectorPresentation;
      readonly inspectorList?: ReactNode;
    },
  ) => ReactNode;
}

export function ThreadInspectorPreview(props: ThreadInspectorPreviewProps) {
  const navigation = useNavigation();
  const focused = useIsFocused();
  const settledWidth = useWorkspaceSettledContentWidth();
  const { target } = props;
  const maximizeDevice = (deviceKey: string | null) => {
    props.onOpen({ ...target, deviceKey: deviceKey ?? undefined });
    navigation.navigate("ThreadDevicePreview", {
      environmentId: target.environmentId,
      threadId: target.threadId,
      deviceKey: deviceKey ?? undefined,
    });
  };
  const renderThread = (sideChats?: SideChatInspectorActions, inspectorList?: ReactNode) => (
    <View className="flex-1 bg-screen">
      <ThreadPreviewRoute environmentId={target.environmentId} threadId={target.threadId}>
        {(route) =>
          props.renderThread({
            route,
            inspectorPresentation: {
              onMaximize: () =>
                navigation.navigate("ThreadInspectorFullscreen", {
                  environmentId: route.params.environmentId,
                  threadId: route.params.threadId,
                }),
              sideChats,
            },
            inspectorList,
          })
        }
      </ThreadPreviewRoute>
    </View>
  );
  if (!focused) return null;
  return (
    <ThreadInspectorNavigationContext value={props.onOpen}>
      <InspectorContentScope settledWidth={settledWidth}>
        {target.type === "localPreview" && target.url ? (
          <LocalPreviewScreen
            key={`${target.environmentId}:${target.url}`}
            environmentId={EnvironmentId.make(target.environmentId)}
            url={target.url}
            onClose={props.onClose}
            onMaximize={(url) => {
              props.onOpen({ ...target, url });
              navigation.navigate("ThreadLocalPreview", {
                environmentId: target.environmentId,
                url,
              });
            }}
          />
        ) : target.type === "linkedThread" && target.linked ? (
          <LinkedThread
            key={`${target.linked.viaEnvironmentId}:${target.environmentId}:${target.threadId}`}
            thread={target}
            linked={target.linked}
          />
        ) : target.type === "device" ? (
          <DevicePreviewScreen
            key={`${target.environmentId}:${target.threadId}`}
            environmentId={EnvironmentId.make(target.environmentId)}
            threadId={ThreadId.make(target.threadId)}
            initialDeviceKey={target.deviceKey}
            onClose={props.onClose}
            onMaximize={maximizeDevice}
          />
        ) : target.type === "thread" &&
          props.sideChats?.parent.environmentId === target.environmentId ? (
          <SideChatInspector
            key={scopedThreadKey(
              props.sideChats.parent.environmentId,
              props.sideChats.parent.threadId,
            )}
            config={props.sideChats}
            threadId={ThreadId.make(target.threadId)}
            onOpen={props.onOpen}
            render={renderThread}
          />
        ) : (
          renderThread()
        )}
      </InspectorContentScope>
    </ThreadInspectorNavigationContext>
  );
}

function SideChatInspector(props: {
  readonly config: SideChatInspectorConfig;
  readonly threadId: ThreadId;
  readonly onOpen: (target: ThreadInspectorTarget) => void;
  readonly render: (actions?: SideChatInspectorActions, list?: ReactNode) => ReactNode;
}) {
  const { config, threadId, onOpen } = props;
  const { parent, onNewSideChat } = config;
  const sideChats = useSideChats(parent);
  const activeIndex = sideChats.findIndex((thread) => thread.id === threadId);
  const [listThreadId, setListThreadId] = useState<ThreadId | null>(null);
  const listOpen = activeIndex >= 0 && listThreadId === threadId;
  if (listThreadId !== null && !listOpen) setListThreadId(null);

  const openSideChat = (next: ThreadId) => {
    onOpen({ type: "thread", environmentId: parent.environmentId, threadId: next });
  };

  if (activeIndex < 0) return props.render();
  return props.render(
    {
      listOpen,
      onToggleList: () => setListThreadId(listOpen ? null : threadId),
      onNewSideChat,
    },
    listOpen ? (
      <SideChatListView
        environmentId={parent.environmentId}
        sideChats={sideChats}
        activeSideChatId={threadId}
        onSelectSideChat={(next) => {
          setListThreadId(null);
          if (next !== threadId) openSideChat(next);
        }}
      />
    ) : undefined,
  );
}

export function SideChatPreviewRecovery(props: {
  readonly parent: ScopedThreadRef;
  readonly threadId: ThreadId;
  readonly onRemoved: (next: ThreadId | undefined) => void;
}) {
  const { parent, threadId } = props;
  const { inspectorVisible } = useWorkspacePaneState();
  const sideChats = useSideChats(parent);
  const activeIndex = sideChats.findIndex((thread) => thread.id === threadId);
  const lastActive = useRef<{
    readonly id: ThreadId;
    readonly neighbours: ReadonlyArray<ThreadId | undefined>;
  } | null>(null);
  const replaceRemovedSideChat = useEffectEvent((next: ThreadId | undefined) =>
    props.onRemoved(inspectorVisible ? next : undefined),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- updates the parent route when a previously visible side chat disappears from the server's list
  useEffect(() => {
    const previous = lastActive.current;
    lastActive.current =
      activeIndex < 0
        ? null
        : {
            id: threadId,
            neighbours: [sideChats[activeIndex + 1]?.id, sideChats[activeIndex - 1]?.id],
          };
    if (activeIndex < 0 && previous?.id === threadId) {
      const next = previous.neighbours.find((id) => sideChats.some((chat) => chat.id === id));
      replaceRemovedSideChat(next ?? sideChats[0]?.id);
    }
  }, [activeIndex, sideChats, threadId]);
  return null;
}

/** A linked environment's read-only thread in the inspector; Maximize gives it the whole screen. */
function LinkedThread(props: {
  readonly thread: Pick<ThreadInspectorTarget, "environmentId" | "threadId">;
  readonly linked: NonNullable<ThreadInspectorTarget["linked"]>;
}) {
  const navigation = useNavigation();
  const params = linkedThreadRouteParams(
    {
      environmentId: EnvironmentId.make(props.thread.environmentId),
      threadId: ThreadId.make(props.thread.threadId),
    },
    {
      viaEnvironmentId: EnvironmentId.make(props.linked.viaEnvironmentId),
      label: props.linked.label,
    },
    props.linked.title ?? null,
  );
  return (
    <LinkedThreadView
      target={{
        viaEnvironmentId: EnvironmentId.make(params.viaEnvironmentId),
        environmentId: EnvironmentId.make(params.environmentId),
        threadId: ThreadId.make(params.threadId),
        label: params.label,
        title: params.title ?? null,
      }}
      presentation={{ onMaximize: () => navigation.navigate("LinkedThreadFullscreen", params) }}
    />
  );
}
