import { useAtomValue } from "@effect/atom-react";
import type { ScopedThreadRef } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { createContext, useContext, useEffect, useRef, useState } from "react";
import { useRoute } from "react-nitro-navigation";
import { LiquidGlassView } from "react-nitro-glass";
import {
  AnimationCurve,
  createListDataSource,
  List,
  type ListItem,
  type ListRenderers,
  Text,
  TextInput,
  type TextInputRef,
  useSafeAreaInsets,
  View,
  type ViewRef,
} from "react-nitro-renderer";

import type { RootRoutes } from "../../routes.ts";
import { environmentThreadDetails, sendMessage, visitThread } from "../../state/threads.ts";
import { Icon } from "../../ui/Icon.tsx";
import { hideFlippedScrollEdgeEffects, subscribeKeyboard } from "../../ui/uikit.ts";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { Markdown } from "../markdown/Markdown.tsx";
import { buildFeedRows, type FeedRow } from "./feed.ts";

type Rows = {
  [Type in FeedRow["type"]]: Omit<Extract<FeedRow, { type: Type }>, "key"> & {
    readonly threadRef: ScopedThreadRef;
  };
};

const COMPOSER_HEIGHT = 52;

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

function Composer(props: { readonly threadRef: ScopedThreadRef; readonly bottomInset: number }) {
  const theme = useTheme();
  const container = useRef<ViewRef>(null);
  const input = useRef<TextInputRef>(null);
  const [draft, setDraft] = useState("");
  const [error, setError] = useState<string | null>(null);
  const canSend = draft.trim() !== "";

  // Keyboard frames come from UIKit; the composer rides them with the system's timing.
  useEffect(
    () =>
      subscribeKeyboard((height, duration) => {
        const view = container.current;
        if (view === null) return;
        const offset = -Math.max(0, height - props.bottomInset);
        if (duration === 0) view.setTranslation(0, offset, 0);
        else
          view
            .animate(duration, AnimationCurve.EaseOut, () => view.setTranslation(0, offset, 0))
            .startAnimation();
      }),
    [props.bottomInset],
  );

  const send = () => {
    const text = draft.trim();
    if (text === "") return;
    setDraft("");
    setError(null);
    input.current?.setText("");
    input.current?.blur();
    void sendMessage({ ...props.threadRef, text }).then((result) => {
      if (result === null) setError("This thread is still loading.");
      else if (result._tag === "Failure")
        setError(Cause.pretty(result.cause).split("\n")[0] ?? null);
    });
  };

  return (
    <View
      ref={container}
      layout={{ position: "absolute", left: 12, right: 12, bottom: props.bottomInset + 8, gap: 6 }}
    >
      {error === null ? null : (
        <Text fontSize={13} color={theme.danger} layout={{ paddingLeft: 16 }}>
          {error}
        </Text>
      )}
      <LiquidGlassView
        style={{ cornerRadius: COMPOSER_HEIGHT / 2 }}
        layout={{
          flexDirection: "row",
          alignItems: "center",
          minHeight: COMPOSER_HEIGHT,
          paddingLeft: 18,
          paddingRight: 6,
          gap: 8,
        }}
      >
        <TextInput
          ref={input}
          defaultValue=""
          placeholder="Ask anything"
          onTextChanged={(change) => setDraft(change.text)}
          layout={{ flex: 1, height: COMPOSER_HEIGHT }}
        />
        <Pressable
          onPress={send}
          layout={{ width: 40, height: 40, justifyContent: "center", alignItems: "center" }}
          style={{ background: canSend ? theme.primary : theme.groupedCard, cornerRadius: 20 }}
        >
          <Icon
            name="arrow.up"
            size={18}
            color={canSend ? theme.primaryForeground : theme.tertiary}
          />
        </Pressable>
      </LiquidGlassView>
    </View>
  );
}

export function ThreadScreen() {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const { environmentId, threadId } = useRoute().params as RootRoutes["Thread"];
  const [threadRef] = useState<ScopedThreadRef>(() => ({ environmentId, threadId }));
  const items = useAtomValue(environmentThreadDetails.timelineVisibleTurnItemsAtom(threadRef));
  const thread = useAtomValue(environmentThreadDetails.threadAtom(threadRef));
  const runs = thread?.projection.runs;
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [keyboardHeight, setKeyboardHeight] = useState(0);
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

  useEffect(() => subscribeKeyboard((height) => setKeyboardHeight(height)), []);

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
      <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
        <List
          dataSource={rows}
          renderers={renderers}
          estimatedItemSize={60}
          // Flipped: `top` pads the visual bottom under the composer, `bottom` the nav bar.
          contentPadding={{
            top: COMPOSER_HEIGHT + 24 + Math.max(insets.bottom, keyboardHeight),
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
        <Composer threadRef={threadRef} bottomInset={insets.bottom} />
      </View>
    </ToggleRunContext.Provider>
  );
}
