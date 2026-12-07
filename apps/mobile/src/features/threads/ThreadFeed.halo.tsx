// Halo's thread feed additions. ThreadFeed.tsx keeps only the hook-ups, so the daily upstream
// sync rarely conflicts there.
import { toServerClock } from "@t3tools/client-runtime/clock";
import type { ToolGroupSummaryKind } from "@t3tools/client-runtime/work-log/presentation";
import type {
  EnvironmentId,
  MessageId,
  ToolActivityIcon,
  ToolActivitySurface,
} from "@t3tools/contracts";
import { formatDuration } from "@t3tools/shared/orchestrationTimingCopy";
import * as Haptics from "expo-haptics";
import { part, plural, useGT, useMessages } from "gt-react-native";
import { type ReactNode, useContext, useEffect, useRef, useState } from "react";
import { type ColorValue, Pressable, View } from "react-native";
import { runOnJS, type SharedValue, useAnimatedReaction } from "react-native-reanimated";

import { ProviderIcon } from "../../components/ProviderIcon";
import { AppText as Text } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";
import { SYSTEM_FONT_FAMILY } from "../../lib/fontFamilies";
import type { deriveThreadWorkLogSizing } from "../../lib/layout";
import { flattenThemeColor, themeColorWithAlpha } from "../../lib/mobileTheme";
import type { ThreadFeedEntry } from "../../lib/threadActivity";
import type { NativeMarkdownTextStyle } from "../../native/SelectableMarkdownText";
import { LiveActivityDots, LiveActivityLabel } from "./live-activity-dots";
import { ShimmeringWorkContent, ThreadDisclosureChevron } from "./thread-work-log";
import { ThreadMediaVisibleContext } from "./ThreadMarkdownVideo";
import { useVisibleSecondClock } from "./use-visible-second-clock";
import { WorkLogBlock } from "./work-log-layout";

/** Halo renders reasoning as it streams, so the feed tells the renderer whether it still is. */
export type HaloRenderReasoning = (
  text: string,
  sourceId?: MessageId,
  streaming?: boolean,
) => ReactNode;

/**
 * A folded tool group's header: its summary and chevron, with the current operation beneath
 * while the group works. Takes upstream's toggle props so ThreadFeed's call site stays as
 * upstream wrote it; Halo's header shows no tool icon, so the icon props go unused.
 */
export function ThreadWorkGroupToggle(props: {
  readonly environmentId: EnvironmentId;
  readonly rowSizing: ReturnType<typeof deriveThreadWorkLogSizing>;
  readonly expanded: boolean;
  readonly hiddenCount: number;
  readonly iconSubtleColor: ColorValue;
  readonly summary: string;
  readonly summaryKind: ToolGroupSummaryKind;
  readonly summaryToolIcon?: "browser" | "device" | "t3-code" | "pull-request" | "brain";
  readonly themeAppearance: "light" | "dark";
  readonly toolSurface?: ToolActivitySurface;
  readonly toolIcon?: ToolActivityIcon;
  readonly toolSourceKey?: string | undefined;
  readonly hasFailure: boolean;
  readonly shimmer: boolean;
  readonly currentOperation?: string | undefined;
  readonly onToggle: () => void;
}) {
  const gt = useGT();
  const visible = useContext(ThreadMediaVisibleContext);
  const statusLabel = props.hasFailure
    ? gt`${{ preview: props.summary }}, tool call failed`
    : props.summary;
  const accessibilityLabel = props.currentOperation
    ? `${statusLabel}. ${props.currentOperation}`
    : statusLabel;
  const isThought = props.summaryKind === "reasoning";

  return (
    <WorkLogBlock layout="group-header">
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: props.expanded }}
        accessibilityLabel={accessibilityLabel}
        accessibilityHint={
          isThought
            ? props.expanded
              ? gt`Double tap to hide thought process.`
              : gt`Double tap to show thought process.`
            : props.expanded
              ? gt`${plural(
                  { count: props.hiddenCount },
                  {
                    one: part`Double tap to hide ${{ count: props.hiddenCount }} tool call.`,
                    other: part`Double tap to hide ${{ count: props.hiddenCount }} tool calls.`,
                  },
                )}`
              : gt`${plural(
                  { count: props.hiddenCount },
                  {
                    one: part`Double tap to show ${{ count: props.hiddenCount }} tool call.`,
                    other: part`Double tap to show ${{ count: props.hiddenCount }} tool calls.`,
                  },
                )}`
        }
        hitSlop={6}
        onPress={() => {
          void Haptics.selectionAsync();
          props.onToggle();
        }}
        className="max-w-full self-start justify-center py-0.5 active:opacity-70"
        style={{ minHeight: props.rowSizing.estimatedRowHeight }}
      >
        <View className="max-w-full flex-row items-center gap-1.5">
          {/* An expected non-zero exit is routine work; the failed step shows red when expanded. */}
          <Text numberOfLines={1} className="shrink text-sm text-foreground-muted">
            {props.summary}
          </Text>
          <ThreadDisclosureChevron
            expanded={props.expanded}
            collapsedDirection="right"
            size={11}
            tintColor={props.iconSubtleColor}
          />
        </View>
        {props.currentOperation ? (
          <View className="mt-0.5 max-w-full flex-row items-center gap-1.5">
            {props.shimmer ? (
              <ShimmeringWorkContent
                animate={visible}
                className="flex-none shrink"
                compact
                icon="ellipsis"
                iconSubtleColor={props.iconSubtleColor}
                label={props.currentOperation}
                showIcon={false}
                themeAppearance={props.themeAppearance}
              />
            ) : (
              <Text numberOfLines={1} className="shrink text-xs text-foreground-muted">
                {props.currentOperation}
              </Text>
            )}
          </View>
        ) : null}
      </Pressable>
    </WorkLogBlock>
  );
}

/** The live "Thinking" row: activity dots (or the starting provider's logo) and its label. */
export function ThreadThinkingRow(props: {
  readonly rowSizing: ReturnType<typeof deriveThreadWorkLogSizing>;
  readonly iconSubtleColor: ColorValue;
  readonly label?: string;
  readonly pausedLabel: string | null;
  /** Replaces "Thinking" while the provider has not started a turn. */
  readonly providerStartingLabel?: string | undefined;
  /** The starting provider, whose logo replaces the activity marker. */
  readonly providerStartingDriver?: string | undefined;
}) {
  const gt = useGT();
  const visible = useContext(ThreadMediaVisibleContext);
  const label = props.pausedLabel ?? props.providerStartingLabel ?? props.label ?? gt`Thinking`;
  const driver = props.providerStartingDriver;
  return (
    <View
      accessible
      accessibilityLabel={label}
      className="min-h-8 flex-row items-center gap-2 px-1 py-0.5"
      style={{ minHeight: props.rowSizing.estimatedRowHeight }}
    >
      {props.pausedLabel ? (
        <Text numberOfLines={1} className="text-sm text-foreground-muted">
          {label}
        </Text>
      ) : (
        <>
          {driver === undefined ? (
            <LiveActivityDots animate={visible} />
          ) : (
            <View style={{ opacity: 0.7 }}>
              <ProviderIcon provider={driver} size={14} />
            </View>
          )}
          <LiveActivityLabel label={label} />
        </>
      )}
    </View>
  );
}

type HaloMarkdownStyleSet = {
  readonly nativeTextStyle: NativeMarkdownTextStyle & { readonly codeBackgroundColor?: string };
};

function haloNativeTextStyle(
  style: HaloMarkdownStyleSet["nativeTextStyle"],
  overrides: Partial<NativeMarkdownTextStyle> = {},
): NativeMarkdownTextStyle {
  const { codeBackgroundColor: _codeBackgroundColor, ...rest } = style;
  return {
    ...rest,
    fontFamily: SYSTEM_FONT_FAMILY,
    headingFontFamily: SYSTEM_FONT_FAMILY,
    boldFontFamily: SYSTEM_FONT_FAMILY,
    ...overrides,
  };
}

/** Halo sets chat markdown in the system font and quiets inline code in replies. */
export function withHaloMarkdownStyles(
  theme: Readonly<Record<"--color-md-body" | "--color-thread-canvas", string>>,
  styles: { readonly user: HaloMarkdownStyleSet; readonly assistant: HaloMarkdownStyleSet },
) {
  return {
    user: { nativeTextStyle: haloNativeTextStyle(styles.user.nativeTextStyle) },
    assistant: {
      nativeTextStyle: haloNativeTextStyle(styles.assistant.nativeTextStyle, {
        // A step quieter than the prose, so identifiers don't outweigh the sentence around them.
        inlineCodeColor: flattenThemeColor(
          themeColorWithAlpha(theme["--color-md-body"], 0.78),
          theme["--color-thread-canvas"],
        ),
      }),
    },
  };
}

function RunFoldWorking({
  environmentId,
  startedAt,
  currentOperation,
  pausedLabel,
  quiet,
}: {
  readonly environmentId: EnvironmentId;
  readonly startedAt: string;
  readonly currentOperation: string | undefined;
  readonly pausedLabel: string | null;
  readonly quiet: boolean;
}) {
  const visible = useContext(ThreadMediaVisibleContext);
  const nowMs = toServerClock(
    environmentId,
    useVisibleSecondClock(visible && pausedLabel === null && !quiet),
  );
  const seconds = Math.floor((nowMs - Date.parse(startedAt)) / 1_000);
  const gt = useGT();
  const messages = useMessages();
  const duration = seconds > 0 ? formatDuration(seconds * 1_000, messages) : gt`${{ seconds: 0 }}s`;
  if (pausedLabel !== null) {
    return (
      <Text numberOfLines={1} className="shrink text-sm text-foreground-muted">
        {pausedLabel}
      </Text>
    );
  }
  // Under a streaming reply only the dots show, so the row does not compete with the text.
  if (quiet) {
    return (
      <View accessible accessibilityLabel={gt`Working`}>
        <LiveActivityDots animate={visible} />
      </View>
    );
  }
  return (
    <View className="min-w-0 shrink flex-row items-center gap-2">
      <LiveActivityDots animate={visible} />
      <LiveActivityLabel label={currentOperation ?? gt`Working`} />
      <Text numberOfLines={1} className="shrink-0 text-sm tabular-nums text-foreground-muted">
        {duration}
      </Text>
    </View>
  );
}

/** The turn fold's header: live activity while the run works, otherwise its label and chevron. */
export function HaloRunFoldHeader({
  entry,
  environmentId,
  textSizeKey,
  minHeight,
  iconColor,
  pausedLabel,
  error,
  loading,
  onToggle,
}: {
  readonly entry: Extract<ThreadFeedEntry, { type: "run-fold" }>;
  readonly environmentId: EnvironmentId;
  readonly textSizeKey: string;
  readonly minHeight: number;
  readonly iconColor: ColorValue;
  readonly pausedLabel: string | null;
  readonly error: string | null;
  readonly loading: boolean;
  readonly onToggle: () => void;
}) {
  const content =
    entry.workingSince !== undefined && error === null ? (
      <RunFoldWorking
        environmentId={environmentId}
        startedAt={entry.workingSince}
        currentOperation={entry.currentOperation}
        pausedLabel={pausedLabel}
        quiet={entry.quiet === true}
      />
    ) : (
      <Text
        key={textSizeKey}
        numberOfLines={1}
        className={cn(
          "shrink text-sm tabular-nums",
          entry.failed ? "font-t3-medium text-danger-foreground" : "text-foreground-muted",
        )}
      >
        {entry.label}
        {error ? ` · ${error}` : ""}
      </Text>
    );
  // Omit the explicit label while live so screen readers aggregate the operation and localized
  // duration from child text on focus without live-region announcements on every tick.
  const accessibilityLabel =
    entry.workingSince !== undefined && error === null
      ? undefined
      : error
        ? `${entry.label} · ${error}`
        : entry.label;

  return entry.canExpand === false ? (
    <View
      className="max-w-full self-start flex-row items-center gap-1.5 py-0.5"
      style={{ minHeight }}
    >
      {content}
    </View>
  ) : (
    <Pressable
      accessibilityRole="button"
      {...(accessibilityLabel !== undefined ? { accessibilityLabel } : {})}
      accessibilityState={{ expanded: entry.expanded, busy: loading }}
      onPress={() => {
        void Haptics.selectionAsync();
        onToggle();
      }}
      hitSlop={6}
      className="max-w-full self-start flex-row items-center gap-1.5 py-0.5 active:opacity-70"
      style={{ minHeight }}
    >
      {content}
      <ThreadDisclosureChevron
        expanded={entry.expanded}
        collapsedDirection="right"
        size={11}
        tintColor={iconColor}
      />
    </Pressable>
  );
}

const JUMP_HIGHLIGHT_MS = 1500;

/** Briefly tints the row a message jump landed on, so the eye finds it. */
export function useHaloJumpHighlight() {
  const [rowId, setRowId] = useState<string | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears the pending highlight timer on unmount
  useEffect(
    () => () => {
      if (timerRef.current !== null) clearTimeout(timerRef.current);
    },
    [],
  );
  const highlight = (targetRowId: string | undefined) => {
    if (targetRowId === undefined) return;
    setRowId(targetRowId);
    if (timerRef.current !== null) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => {
      setRowId((current) => (current === targetRowId ? null : current));
      timerRef.current = null;
    }, JUMP_HIGHLIGHT_MS);
  };
  return { rowId, highlight };
}

/** Sits behind a feed row's content, inside its disclosure row, while the row is highlighted. */
export function HaloJumpHighlight(props: { readonly visible: boolean }) {
  return props.visible ? (
    <View pointerEvents="none" className="absolute inset-0 rounded-xl bg-primary/10" />
  ) : null;
}

/**
 * Re-reports list metrics when the composer's end inset changes, so the jump-to-end button
 * follows the composer. Only the shared value enters the worklet closure; capturing component
 * props would copy the whole feed to the UI thread on every render.
 */
export function useHaloInsetMetricsRefresh(inset: SharedValue<number>, onChange: () => void) {
  useAnimatedReaction(
    () => inset.value,
    (next, previous) => {
      if (previous !== null && next !== previous) {
        runOnJS(onChange)();
      }
    },
    [inset, onChange],
  );
}

// A thread switch remounts the feed. Starting from the last viewport size lays rows out once,
// instead of waiting for a native onLayout pass and re-rendering before scrolling to the end.
let lastFeedViewport: {
  splitLayout: boolean;
  windowWidth: number;
  windowHeight: number;
  width: number;
  height: number;
} | null = null;

export function haloInitialFeedViewport(
  splitLayout: boolean,
  windowWidth: number,
  windowHeight: number,
): { readonly width: number; readonly height: number } {
  const last =
    lastFeedViewport &&
    lastFeedViewport.splitLayout === splitLayout &&
    lastFeedViewport.windowWidth === windowWidth &&
    lastFeedViewport.windowHeight === windowHeight
      ? lastFeedViewport
      : null;
  return {
    width: last?.width ?? (splitLayout ? 0 : windowWidth),
    height: last?.height ?? (splitLayout ? 0 : windowHeight),
  };
}

export function rememberHaloFeedViewport(viewport: NonNullable<typeof lastFeedViewport>) {
  if (viewport.width > 0 && viewport.height > 0) lastFeedViewport = viewport;
}
