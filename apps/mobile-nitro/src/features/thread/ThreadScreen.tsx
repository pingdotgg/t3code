import { useAtomValue } from "@effect/atom-react";
import { AuthOrchestrationOperateScope, type ScopedThreadRef } from "@t3tools/contracts";
import { createContext, useContext, useEffect, useState } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "react-nitro-navigation";
import {
  createListDataSource,
  List,
  type ListItem,
  type ListRenderers,
  Text,
  useSafeAreaInsets,
  View,
} from "react-nitro-renderer";

import type { DetailRoutes } from "../../routes.ts";
import { useEnvironmentScope } from "../../state/server.ts";
import {
  environmentThreadDetails,
  composerSettingsAtom,
  environmentThreadShells,
  visitThread,
} from "../../state/threads.ts";
import { Icon } from "../../ui/Icon.tsx";
import { settingsTargetsAtom } from "../settings/EnvironmentPicker.tsx";
import { KeyboardInset } from "../../ui/KeyboardInset.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { hideFlippedScrollEdgeEffects } from "../../ui/uikit.ts";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { Markdown } from "../markdown/Markdown.tsx";
import { Composer } from "./Composer.tsx";
import { buildFeedRows, type FeedRow } from "./feed.ts";
import { PendingApprovalCard, PendingUserInputCard } from "./RequestCards.tsx";
import { QueuedPill } from "./QueueSheet.tsx";
import { resumeThreadRun, stopThread, useThreadRunControls } from "../../state/threadRun.ts";
import { appAtomRegistry } from "../../state/registry.ts";

type Rows = {
  [Type in FeedRow["type"]]: Omit<Extract<FeedRow, { type: Type }>, "key"> & {
    readonly threadRef: ScopedThreadRef;
  };
};

function toListItem(feedRow: FeedRow, threadRef: ScopedThreadRef): ListItem<Rows> {
  // The row's key is the list key; leaving it in the data would spread `key` into JSX.
  const { key, ...row } = feedRow;
  switch (row.type) {
    case "user":
      return { type: row.type, key, data: { ...row, threadRef } };
    case "assistant":
      return { type: row.type, key, data: { ...row, threadRef } };
    case "work":
      return { type: row.type, key, data: { ...row, threadRef } };
    case "activity":
      return { type: row.type, key, data: { ...row, threadRef } };
  }
}
const ToggleRunContext = createContext<(runId: string) => void>(() => {});

/** Cells are flipped back inside the flipped list, which keeps the newest row at the bottom. */
function Upright(props: { readonly children: React.ReactNode }) {
  return <View style={{ scaleY: -1 }}>{props.children}</View>;
}

function UserRow(props: Rows["user"]) {
  const theme = useTheme();
  return (
    <Upright>
      <View
        layout={{
          paddingLeft: 56,
          paddingRight: 16,
          paddingTop: 14,
          alignItems: "flex-end",
          gap: 6,
        }}
      >
        <View
          layout={{ paddingLeft: 16, paddingRight: 16, paddingTop: 10, paddingBottom: 10 }}
          style={{ background: theme.userBubble, cornerRadius: 20 }}
        >
          <Text fontSize={16} lineHeight={22} color={theme.foreground}>
            {props.text}
          </Text>
        </View>
        <Text fontSize={12} color={theme.secondary} layout={{ marginRight: 4 }}>
          {props.time}
        </Text>
      </View>
    </Upright>
  );
}

function AssistantRow(props: Rows["assistant"]) {
  const text = useAtomValue(
    environmentThreadDetails.assistantMessageTextAtom(props.threadRef, props.itemId),
  );
  return (
    <Upright>
      <View layout={{ paddingLeft: 16, paddingRight: 16, paddingTop: 12, paddingBottom: 4 }}>
        <Markdown text={text ?? ""} streaming={props.streaming} />
      </View>
    </Upright>
  );
}

function WorkRow(props: Rows["work"]) {
  const theme = useTheme();
  const toggle = useContext(ToggleRunContext);
  return (
    <Upright>
      <Pressable
        onPress={() => toggle(props.runId)}
        layout={{ paddingLeft: 16, paddingRight: 16, paddingTop: 12 }}
      >
        <View layout={{ flexDirection: "row", alignItems: "center", gap: 6, paddingBottom: 10 }}>
          <Text fontSize={15} color={props.working ? theme.working : theme.secondary}>
            {props.label}
          </Text>
          <Icon
            name={props.expanded ? "chevron.down" : "chevron.right"}
            size={12}
            color={theme.secondary}
          />
        </View>
        <View layout={{ height: 1 }} style={{ background: theme.separator }} />
      </Pressable>
    </Upright>
  );
}

function ActivityRow(props: Rows["activity"]) {
  const theme = useTheme();
  const color = props.failed ? theme.danger : theme.secondary;
  return (
    <Upright>
      <View
        layout={{
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          paddingLeft: 20,
          paddingRight: 16,
          paddingTop: 8,
        }}
      >
        <Icon name={props.icon} size={13} color={color} />
        <Text
          fontSize={14}
          color={color}
          numberOfLines={1}
          ellipsizeMode="tail"
          layout={{ flex: 1 }}
        >
          {props.label}
        </Text>
      </View>
    </Upright>
  );
}

const renderers: ListRenderers<Rows> = {
  user: ({ item }) => <UserRow {...item.data} />,
  assistant: ({ item }) => <AssistantRow {...item.data} />,
  work: ({ item }) => <WorkRow {...item.data} />,
  activity: ({ item }) => <ActivityRow {...item.data} />,
};

export function ThreadScreen() {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const params = useRoute().params as DetailRoutes["Thread"];
  const { environmentId, threadId } = params;
  const target = useAtomValue(settingsTargetsAtom).find(
    (entry) => entry.environmentId === environmentId,
  );
  const [threadRef] = useState<ScopedThreadRef>(() => ({ environmentId, threadId }));
  const items = useAtomValue(environmentThreadDetails.timelineVisibleTurnItemsAtom(threadRef));
  const thread = useAtomValue(environmentThreadDetails.threadAtom(threadRef));
  const shell = useAtomValue(environmentThreadShells.threadShellAtom(threadRef));
  const runs = thread?.projection.runs;
  const requests = useAtomValue(environmentThreadDetails.pendingRequestsAtom(threadRef));
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const approval = requests?.approvals[0] ?? null;
  const userInput = requests?.userInputs[0] ?? null;
  const runControls = useThreadRunControls(threadRef);
  const stop = () => {
    if (runControls.interruptibleRunId !== null)
      void stopThread(threadRef, runControls.interruptibleRunId);
  };
  const resume = async () => {
    await resumeThreadRun(
      threadRef,
      appAtomRegistry.get(composerSettingsAtom(threadRef)).modelSelection ?? null,
    );
  };
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [rows] = useState(() =>
    createListDataSource<Rows>({
      isContentEqualByType: {
        user: (left, right) =>
          left.data.text === right.data.text && left.data.time === right.data.time,
        assistant: (left, right) => left.data.streaming === right.data.streaming,
        work: (left, right) =>
          left.data.label === right.data.label && left.data.expanded === right.data.expanded,
        activity: (left, right) => left.data.label === right.data.label,
      },
    }),
  );

  useEffect(() => {
    void visitThread(threadRef);
  }, [threadRef]);

  const working =
    runs?.some((run) =>
      ["queued", "preparing", "starting", "running", "waiting"].includes(run.status),
    ) ?? false;
  // A running turn's "Working for" label ticks once a second.
  useEffect(() => {
    if (!working) return;
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [working]);

  // The native List owns its rows outside React.
  useEffect(() => {
    const feed = buildFeedRows({ visibleTurnItems: items, runs: runs ?? [] }, expanded, nowMs);
    rows.replaceData(feed.map((row) => toListItem(row, threadRef)).toReversed());
    hideFlippedScrollEdgeEffects();
  }, [expanded, items, nowMs, rows, runs, threadRef]);

  const toggleRun = (runId: string) =>
    setExpanded((current) => {
      const next = new Set(current);
      if (next.has(runId)) next.delete(runId);
      else next.add(runId);
      return next;
    });

  return (
    <ToggleRunContext.Provider value={toggleRun}>
      {/* Native keyboard avoidance: the composer (last child) rides the keyboard, the list gains inset. */}
      <KeyboardInset layout={{ flex: 1 }} style={{ background: theme.screen }}>
        <NavigationBar
          title={{
            text: shell?.title ?? params.title,
            subtitle: target ? `${params.subtitle} · ${target.label}` : params.subtitle,
          }}
          actions={{
            items: [{ id: "review", title: "Review changes", systemImage: "plusminus" }],
            onSelect: () => navigation.push("ThreadReview", { environmentId, threadId }),
          }}
        />
        <List
          dataSource={rows}
          renderers={renderers}
          estimatedItemSize={60}
          // Flipped: `top` pads the visual bottom under the composer, `bottom` the nav bar.
          contentPadding={{
            left: insets.left,
            right: insets.right,
            // The composer's own height is added natively (KeyboardInset) as the draft grows.
            top: insets.bottom + 24,
            bottom: insets.top + 8,
          }}
          style={{ scaleY: -1 }}
          layout={{ flex: 1 }}
        />
        {/* Stands in for the nav bar's scroll edge effect, which is off for the flipped list. */}
        <View
          isUserInteractionEnabled={false}
          layout={{ position: "absolute", top: 0, left: 0, right: 0, height: insets.top + 28 }}
          style={{
            background: {
              type: "linear-gradient",
              colors: [theme.screen, theme.screen, theme.screenClear],
              locations: [0, insets.top / (insets.top + 28), 1],
            },
          }}
        />
        <Composer
          threadRef={threadRef}
          bottomInset={insets.bottom}
          run={{
            controls: runControls,
            approvals: userInput === null ? (requests?.approvals ?? []) : [],
            onStop: stop,
            onResume: resume,
          }}
          accessory={
            <>
              <QueuedPill target={threadRef} count={runControls.queuedCount} />
              {approval ? (
                <PendingApprovalCard
                  key={approval.requestId}
                  threadRef={threadRef}
                  approval={approval}
                  canOperate={canOperate}
                />
              ) : userInput ? (
                <PendingUserInputCard
                  key={userInput.requestId}
                  threadRef={threadRef}
                  request={userInput}
                  canOperate={canOperate}
                  onStop={runControls.interruptibleRunId === null ? null : stop}
                />
              ) : null}
            </>
          }
        />
      </KeyboardInset>
    </ToggleRunContext.Provider>
  );
}
