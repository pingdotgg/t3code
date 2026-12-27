import { useGT, useLocale, useMessages } from "gt-react-native";
import { useState, type ComponentProps } from "react";
import { Pressable, View, type ViewInstance } from "react-native";
import Animated from "react-native-reanimated";
import Svg, { Circle } from "react-native-svg";
import { withUniwind } from "uniwind";
import { useIsFocused } from "@react-navigation/native";
import { useKeyboardState } from "react-native-keyboard-controller";
import { resolveProviderSlashCommandsForCwd } from "@t3tools/client-runtime/providerSkills";
import {
  deriveContextWindowDisplay,
  type ContextWindowDisplay,
} from "@t3tools/client-runtime/state/context-window";
import {
  contextWindowCopy,
  contextWindowGauge,
  contextWindowPopoverCopy,
  type ContextWindowGauge,
  type ContextWindowTone,
} from "@t3tools/client-runtime/state/context-window-copy";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type ServerConfig as T3ServerConfig,
  type ServerProvider,
} from "@t3tools/contracts";

import { useComposerChrome } from "../../components/ComposerSurface";
import { AnchoredPopover } from "../../components/ui/AnchoredPopover";
import { AppText } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { useAndroidControlSizing } from "../../components/ui/useAndroidControlSizing";
import { cn } from "../../lib/cn";
import { isModelSelectionUnavailable } from "../../lib/modelOptions";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { useEnvironmentScopeDenied } from "../../state/session";
import { useComposerDraftSettings } from "../../state/use-composer-drafts";
import { useQuietThreadStructure } from "../../state/use-thread-detail";
import { ComposerCommandPopover } from "./ComposerCommandPopover";
import { ComposerPopoverAnchor } from "./ComposerPopoverAnchor";
import type { useComposerCommandMenu } from "./use-composer-command-menu";

type CommandMenu = Pick<
  ReturnType<typeof useComposerCommandMenu>,
  "trigger" | "items" | "isLoading" | "error" | "onSelect"
>;

export type ContextCompactionAction = {
  readonly serverConfig: T3ServerConfig | null;
  readonly projectCwd?: string | null | undefined;
  readonly hasCompactableConversation: boolean;
  readonly disabled: boolean;
  readonly onSendCommand?: ((text: string) => Promise<unknown>) | undefined;
};

export type UsageProps = {
  readonly thread: EnvironmentThreadShell | null;
  readonly draftKey: string;
  readonly draftText: string;
  readonly hidden: boolean;
  readonly compaction?: ContextCompactionAction | null | undefined;
};

export function contextUsageProps(
  input: {
    readonly isDraft?: boolean | undefined;
    readonly environmentId: EnvironmentId;
    readonly draftKey?: string | undefined;
    readonly selectedThread: EnvironmentThreadShell;
    readonly hidden: boolean;
    readonly serverConfig: T3ServerConfig | null;
    readonly projectCwd: string | null;
    readonly hasCompactableConversation: boolean;
    readonly canOperateThread: boolean;
    readonly connectionState: string;
    readonly queueCount: number;
    readonly onResumeQueue: unknown;
    readonly sendBlockedReason?: string | null | undefined;
    readonly activeThreadBusy: boolean;
    readonly isCompacting?: boolean | undefined;
    readonly redirectsApproval: boolean;
    readonly queuedEdit?: unknown;
    readonly onSendCommand?: ((text: string) => Promise<unknown>) | undefined;
  },
  draftText: string,
  locked: boolean,
): UsageProps {
  return {
    thread: input.isDraft ? null : input.selectedThread,
    draftKey: input.draftKey ?? scopedThreadKey(input.environmentId, input.selectedThread.id),
    draftText,
    hidden: input.hidden,
    compaction: input.isDraft
      ? null
      : {
          serverConfig: input.serverConfig,
          projectCwd: input.projectCwd,
          hasCompactableConversation: input.hasCompactableConversation,
          disabled:
            !input.canOperateThread ||
            input.connectionState !== "connected" ||
            locked ||
            input.queueCount > 0 ||
            input.onResumeQueue != null ||
            (input.sendBlockedReason ?? null) !== null ||
            input.activeThreadBusy ||
            Boolean(input.isCompacting) ||
            input.redirectsApproval ||
            input.queuedEdit != null,
          onSendCommand: input.onSendCommand,
        },
  };
}

function useContextWindowState(thread: EnvironmentThreadShell | null) {
  const structure = useQuietThreadStructure(
    thread && { environmentId: thread.environmentId, threadId: thread.id },
  );
  return {
    display: deriveContextWindowDisplay(structure?.projection ?? null, thread?.modelSelection),
    hasPendingRuntimeRequest:
      structure?.projection.runtimeRequests.some((request) => request.status === "pending") ===
      true,
  };
}

function useUsagePresentation(props: UsageProps, unavailable: boolean) {
  const focused = useIsFocused();
  const keyboardVisible = useKeyboardState((state) => state.isVisible);
  const scopeKey = props.thread
    ? scopedThreadKey(props.thread.environmentId, props.thread.id)
    : props.draftKey;
  const [anchor, setAnchor] = useState<ViewInstance | null>(null);
  const [opened, setOpened] = useState<{
    scopeKey: string;
    draftKey: string;
    text: string;
    keyboardWasVisible: boolean;
  } | null>(null);
  if (
    opened &&
    (unavailable ||
      props.hidden ||
      !focused ||
      opened.scopeKey !== scopeKey ||
      opened.draftKey !== props.draftKey ||
      opened.text !== props.draftText ||
      (opened.keyboardWasVisible && !keyboardVisible))
  )
    setOpened(null);
  else if (opened && keyboardVisible && !opened.keyboardWasVisible)
    setOpened({ ...opened, keyboardWasVisible: true });
  const toggle = () => {
    if (unavailable || props.hidden || !focused) return;
    setOpened((current) =>
      current
        ? null
        : {
            scopeKey,
            draftKey: props.draftKey,
            text: props.draftText,
            keyboardWasVisible: keyboardVisible,
          },
    );
  };
  return { anchor, setAnchor, open: opened !== null, toggle, close: () => setOpened(null) };
}

const ThemedCircle = withUniwind(Circle);

function toneTextClassName(tone: ContextWindowTone): string {
  return tone === "error"
    ? "text-danger-foreground"
    : tone === "warning"
      ? "text-warning-foreground"
      : "text-foreground-muted";
}

function toneStrokeClassName(tone: ContextWindowTone): string {
  return tone === "error"
    ? "accent-danger-foreground"
    : tone === "warning"
      ? "accent-warning-foreground"
      : "accent-foreground-muted";
}

function isCompactionProviderReady(
  provider: ServerProvider | null,
  projectCwd: string | null | undefined,
): boolean {
  return (
    provider !== null &&
    provider.installed &&
    provider.status === "ready" &&
    provider.auth.status !== "unauthenticated" &&
    provider.availability !== "unavailable" &&
    resolveProviderSlashCommandsForCwd(provider, projectCwd ?? null).some(
      (command) => command.name === "compact",
    )
  );
}

function resolveCompactionControl(input: {
  readonly thread: EnvironmentThreadShell | null;
  readonly compaction: ContextCompactionAction | null;
  readonly displayStatus: ContextWindowDisplay["status"];
  readonly operateDenied: boolean;
  readonly freshSessionArmed: boolean;
  readonly hasPendingRuntimeRequest: boolean;
}) {
  const { thread, compaction } = input;
  const onSendCommand = compaction?.onSendCommand;
  const provider =
    compaction && thread
      ? (compaction.serverConfig?.providers.find(
          (entry) => entry.instanceId === thread.modelSelection.instanceId,
        ) ?? null)
      : null;
  const visible =
    compaction !== null &&
    onSendCommand !== undefined &&
    thread !== null &&
    compaction.hasCompactableConversation &&
    isCompactionProviderReady(provider, compaction.projectCwd);
  const modelUnavailable =
    compaction !== null &&
    thread !== null &&
    isModelSelectionUnavailable(compaction.serverConfig, thread.modelSelection, thread.projectId);
  return {
    onSendCommand: visible ? onSendCommand : undefined,
    disabled:
      Boolean(compaction?.disabled) ||
      (thread !== null && input.operateDenied) ||
      input.freshSessionArmed ||
      modelUnavailable ||
      input.displayStatus === "updating" ||
      input.hasPendingRuntimeRequest,
  };
}

export function ComposerContextUsage(props: UsageProps) {
  const gt = useGT();
  const locale = useLocale();
  const messages = useMessages();
  const { controlSize } = useComposerChrome();
  const operateDenied = useEnvironmentScopeDenied(
    props.thread?.environmentId ?? ("local" as EnvironmentId),
    AuthOrchestrationOperateScope,
  );
  const freshSessionArmed = useComposerDraftSettings(props.draftKey).freshContext === true;
  const { display, hasPendingRuntimeRequest } = useContextWindowState(props.thread);
  const { anchor, setAnchor, open, toggle, close } = useUsagePresentation(
    props,
    display.status === "unavailable",
  );
  if (display.status === "unavailable") {
    return null;
  }
  const gauge = contextWindowGauge(display);
  const { label } = contextWindowCopy(display, locale, messages);
  const compact = resolveCompactionControl({
    thread: props.thread,
    compaction: props.compaction ?? null,
    displayStatus: display.status,
    operateDenied,
    freshSessionArmed,
    hasPendingRuntimeRequest,
  });
  return (
    <>
      <Pressable
        ref={setAnchor}
        accessibilityLabel={label}
        accessibilityHint={gt("View context usage")}
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        hitSlop={{ left: 4, right: 4 }}
        className="h-[44px] min-w-[36px] shrink-0 items-center justify-center rounded-xl px-1.5 active:bg-subtle"
        onPress={toggle}
      >
        <ContextUsageRing gauge={gauge} size={controlSize ?? "regular"} />
      </Pressable>
      {open && anchor ? (
        <AnchoredPopover anchor={anchor} title={gt("Context window")} onClose={close}>
          <ContextUsagePopoverBody
            display={display}
            gauge={gauge}
            compactDisabled={compact.disabled}
            onCompact={
              compact.onSendCommand
                ? () => {
                    close();
                    void compact.onSendCommand!("/compact").catch((error: unknown) => {
                      Dialog.alert(
                        gt("Context compaction failed"),
                        error instanceof Error ? error.message : gt("Try again."),
                      );
                    });
                  }
                : undefined
            }
          />
        </AnchoredPopover>
      ) : null}
    </>
  );
}

function ContextUsagePopoverBody(props: {
  readonly display: ContextWindowDisplay;
  readonly gauge: ContextWindowGauge;
  readonly compactDisabled: boolean;
  readonly onCompact?: (() => void) | undefined;
}) {
  const gt = useGT();
  const locale = useLocale();
  const messages = useMessages();
  const copy = contextWindowPopoverCopy(props.display, locale, messages);
  return (
    <>
      <View className="gap-0.5">
        <View className="flex-row items-baseline justify-between gap-2">
          <AppText textRole="body" style={{ fontVariant: ["tabular-nums"] }}>
            {copy.detail}
          </AppText>
          {copy.usedSummary ? (
            <AppText
              textRole="footnote"
              className={cn("font-t3-medium", toneTextClassName(props.gauge.tone))}
              style={{ fontVariant: ["tabular-nums"] }}
            >
              {copy.usedSummary}
            </AppText>
          ) : null}
        </View>
        {copy.remainingSummary ? (
          <AppText
            textRole="footnote"
            className="text-foreground-muted"
            style={{ fontVariant: ["tabular-nums"] }}
          >
            {copy.remainingSummary}
          </AppText>
        ) : null}
      </View>
      {copy.breakdown.length > 0 ? (
        <View className="gap-0.5 border-t border-separator pt-2">
          {copy.breakdown.map((line) => (
            <AppText
              key={line}
              textRole="footnote"
              className="text-foreground-muted"
              style={{ fontVariant: ["tabular-nums"] }}
            >
              {line}
            </AppText>
          ))}
        </View>
      ) : null}
      {copy.autoCompactNote ? (
        <AppText
          textRole="footnote"
          className="text-foreground-muted"
          style={{ fontVariant: ["tabular-nums"] }}
        >
          {copy.autoCompactNote}
        </AppText>
      ) : null}
      {props.onCompact ? (
        <Button
          label={gt("Compact context")}
          icon="arrow.down.right.and.arrow.up.left"
          size="compact"
          tone="secondary"
          fullWidth
          disabled={props.compactDisabled}
          onPress={props.onCompact}
        />
      ) : null}
      <AppText textRole="footnote" className="text-foreground-muted">
        {gt("Latest reported usage. Unsent text is not included.")}
      </AppText>
    </>
  );
}

export function ComposerSuggestions({
  menu,
  hidden = false,
  style,
}: {
  readonly menu: CommandMenu | null;
  readonly hidden?: boolean | undefined;
  readonly style?: ComponentProps<typeof Animated.View>["style"];
}) {
  if (hidden) return null;
  return menu?.trigger && (menu.items.length > 0 || menu.trigger.kind === "pull-request") ? (
    <ComposerPopoverAnchor>
      <Animated.View style={style}>
        <ComposerCommandPopover
          items={menu.items}
          triggerKind={menu.trigger.kind}
          isLoading={menu.isLoading}
          error={menu.error}
          onSelect={menu.onSelect}
        />
      </Animated.View>
    </ComposerPopoverAnchor>
  ) : null;
}

ComposerContextUsage.Suggestions = ComposerSuggestions;

function ContextUsageRing({
  gauge,
  size,
}: {
  readonly gauge: ContextWindowGauge;
  readonly size: "regular" | "large";
}) {
  const { scale } = useAndroidControlSizing();
  const ringSize = Math.round((size === "large" ? 28 : 24) * scale);
  const strokeWidth = 2;
  const radius = ringSize / 2 - strokeWidth / 2 - 0.5;
  const circumference = 2 * Math.PI * radius;
  const center = ringSize / 2;
  const fontSize = Math.round(
    (gauge.isFull ? (size === "large" ? 7 : 6) : size === "large" ? 8 : 7) * scale,
  );
  return (
    <View style={{ width: ringSize, height: ringSize }} className="items-center justify-center">
      <View
        pointerEvents="none"
        style={{ width: ringSize, height: ringSize, transform: [{ rotate: "-90deg" }] }}
      >
        <Svg width={ringSize} height={ringSize}>
          <ThemedCircle
            cx={center}
            cy={center}
            r={radius}
            colorClassName="accent-foreground-muted/25"
            stroke="currentColor"
            strokeWidth={strokeWidth}
            fill="none"
          />
          {gauge.percentage > 0 ? (
            <ThemedCircle
              cx={center}
              cy={center}
              r={radius}
              colorClassName={toneStrokeClassName(gauge.tone)}
              stroke="currentColor"
              strokeWidth={strokeWidth}
              strokeLinecap="round"
              strokeDasharray={`${circumference} ${circumference}`}
              strokeDashoffset={circumference * (1 - gauge.percentage / 100)}
              fill="none"
            />
          ) : null}
        </Svg>
      </View>
      <View pointerEvents="none" className="absolute inset-0 items-center justify-center">
        <AppText
          allowFontScaling={false}
          numberOfLines={1}
          className={cn("text-center font-t3-bold", toneTextClassName(gauge.tone))}
          style={{
            fontSize,
            lineHeight: Math.round((size === "large" ? 10 : 9) * scale),
            fontVariant: ["tabular-nums"],
          }}
        >
          {gauge.text}
        </AppText>
      </View>
    </View>
  );
}
