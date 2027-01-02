import { T, useGT } from "gt-react-native";
import type { EnvironmentId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import {
  makeTerminalSpanChunker,
  TERMINAL_PALETTES,
  terminalOutputSpans,
  type TerminalSpan,
} from "@t3tools/shared/terminalOutput";
import type React from "react";
import { memo, useMemo, useRef, useState } from "react";
import { ScrollView, View, useWindowDimensions } from "react-native";
import { GestureDetector, usePanGesture } from "react-native-gesture-handler";
import Animated, { clamp, useAnimatedStyle, useSharedValue } from "react-native-reanimated";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { tryCopyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { useDeadlinePassed } from "../../lib/clock";
import { cn } from "../../lib/cn";
import { useServerConfigs } from "../../state/entities";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useEnvironmentQuery } from "../../state/query";

const FOLLOW_SLACK = 8;

export function useCommandOutputStreaming(environmentId: EnvironmentId): boolean {
  return (
    useServerConfigs().get(environmentId)?.environment.capabilities.commandOutputStreaming === true
  );
}

const OutputRuns = memo(function OutputRuns({ spans }: { spans: ReadonlyArray<TerminalSpan> }) {
  return spans.map((span, index) =>
    span.style === null ? (
      span.text
    ) : (
      // Runs never reorder.
      // oxlint-disable-next-line react/no-array-index-key
      <Text key={index} style={span.style}>
        {span.text}
      </Text>
    ),
  );
});

/** Mount only while useCommandOutputStreaming holds; unmount to stop subscriptions for collapsed rows or other threads. */
export function ThreadCommandOutput(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly itemId: TurnItemId;
  readonly resizeLabel?: string;
  readonly themeAppearance: "light" | "dark";
}) {
  const gt = useGT();
  const { data, error } = useEnvironmentQuery(
    orchestrationEnvironment.v2.commandOutput({
      environmentId: props.environmentId,
      input: { threadId: props.threadId, itemId: props.itemId },
    }),
  );
  const scrollRef = useRef<React.ComponentRef<typeof ScrollView>>(null);
  const followRef = useRef(true);
  const text = data?.output.text ?? "";
  const [chunkSpans] = useState(() => makeTerminalSpanChunker());
  const chunks = useMemo(
    () =>
      chunkSpans(
        terminalOutputSpans(
          text.replaceAll("\t", "    "),
          TERMINAL_PALETTES[props.themeAppearance],
        ),
      ),
    [chunkSpans, text, props.themeAppearance],
  );
  if (text.length === 0 && data?.savedOutputPath === undefined) {
    const message = error
      ? gt`Couldn't load output: ${{ error }}`
      : data === null
        ? gt`Loading output…`
        : data.running
          ? null
          : gt`No output.`;
    return message === null ? null : (
      <Text className="pt-1.5 font-mono text-2xs leading-normal text-foreground-muted">
        {message}
      </Text>
    );
  }
  const output = (
    <ScrollView
      ref={scrollRef}
      nestedScrollEnabled
      directionalLockEnabled
      showsVerticalScrollIndicator
      className={props.resizeLabel ? "shrink" : "max-h-60"}
      onLayout={() => {
        if (followRef.current) scrollRef.current?.scrollToEnd({ animated: false });
      }}
      contentContainerStyle={{ paddingRight: 8 }}
      scrollEventThrottle={100}
      onScroll={(event) => {
        const { contentOffset, contentSize, layoutMeasurement } = event.nativeEvent;
        followRef.current =
          contentSize.height - contentOffset.y - layoutMeasurement.height <= FOLLOW_SLACK;
      }}
      onContentSizeChange={() => {
        if (followRef.current) scrollRef.current?.scrollToEnd({ animated: false });
      }}
    >
      {data?.output.truncated ? (
        <Text className="pb-0.5 text-3xs text-foreground-muted">
          <T>Earlier output not shown</T>
        </Text>
      ) : null}
      <Text
        selectable
        className={cn(
          "font-mono text-2xs text-foreground-muted",
          !props.resizeLabel && "leading-normal",
        )}
      >
        {chunks.map((spans, index) => (
          // Chunks never reorder.
          // oxlint-disable-next-line react/no-array-index-key
          <OutputRuns key={index} spans={spans} />
        ))}
      </Text>
    </ScrollView>
  );
  return (
    <>
      {props.resizeLabel ? (
        <ResizableOutput label={props.resizeLabel}>{output}</ResizableOutput>
      ) : (
        <View className="pt-1.5">{output}</View>
      )}
      {data?.savedOutputPath !== undefined ? (
        <CommandOutputNotice path={data.savedOutputPath} />
      ) : null}
    </>
  );
}

export function CommandOutputNotice({ path }: { path: string | null }) {
  const gt = useGT();
  const [until, setUntil] = useState<number | null>(null);
  const expired = useDeadlinePassed(until);
  return (
    <View className="flex-row flex-wrap items-center">
      <Text className="text-xs text-foreground-muted">{gt`Output truncated`}</Text>
      {path ? (
        <Button
          tone="text"
          label={until !== null && !expired ? gt`Copied` : gt`Copy log path`}
          onPress={async () => {
            if (await tryCopyTextWithHaptic(path)) setUntil(Date.now() + 1500);
            else Dialog.alert(gt`Could not copy`, gt`Try again.`);
          }}
        />
      ) : null}
    </View>
  );
}

function ResizableOutput({ label, children }: { label: string; children: React.ReactNode }) {
  const gt = useGT();
  const max = Math.max(64, Math.floor(useWindowDimensions().height * 0.5));
  const height = useSharedValue(64);
  const start = useSharedValue(0);
  const gesture = usePanGesture({
    onBegin: () => {
      start.set(Math.min(height.value, max));
    },
    onUpdate: (event) => {
      height.set(clamp(start.value + event.translationY, 32, max));
    },
  });
  const style = useAnimatedStyle(() => ({ maxHeight: Math.min(max, height.value) }));
  return (
    <View className="border-t border-border-subtle pt-1.5">
      <Animated.View className="pl-3" style={style}>
        {children}
      </Animated.View>
      <GestureDetector gesture={gesture}>
        <View
          accessible
          accessibilityRole="adjustable"
          accessibilityLabel={[gt`Resize command output`, label].join(", ")}
          accessibilityActions={[{ name: "increment" }, { name: "decrement" }]}
          onAccessibilityAction={(event) => {
            const delta = event.nativeEvent.actionName === "increment" ? 32 : -32;
            height.set(clamp(Math.min(height.value, max) + delta, 32, max));
          }}
          className="-mt-8 h-14 w-24 self-center items-center justify-end pb-2"
        >
          <View className="h-1 w-9 rounded-full bg-foreground-muted/40" />
        </View>
      </GestureDetector>
    </View>
  );
}
