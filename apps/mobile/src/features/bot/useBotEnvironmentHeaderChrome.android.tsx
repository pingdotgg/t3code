import type { BotEnvironmentSwitcherTone } from "@t3tools/client-runtime/bot";
import type { EnvironmentId } from "@t3tools/contracts";
import * as Haptics from "expo-haptics";
import { useGT } from "gt-react-native";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import {
  I18nManager,
  Pressable,
  ScrollView,
  View,
  type LayoutChangeEvent,
  type ScrollViewInstance,
} from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText } from "../../components/ui/AppText";
import { useHardwareBack } from "../../lib/backHandler";
import {
  resolveAndroidMachineStripScrollX,
  summarizeOtherBotEnvironments,
  useBotEnvironmentSwitcherLabel,
  type BotEnvironmentHeaderChrome,
  type BotEnvironmentHeaderOption,
  type UseBotEnvironmentHeaderChromeInput,
} from "./botEnvironmentHeader.types";

const DOT_CLASS: Readonly<Record<BotEnvironmentSwitcherTone, string>> = {
  danger: "bg-danger-foreground",
  attention: "bg-warning-foreground",
  working: "bg-adaptive-emerald-600-400",
  idle: "bg-foreground/25",
};

function BotAndroidExpandedMachineStrip({
  items,
  activeEnvironmentId,
  onSelectEnvironment,
  onCollapse,
}: {
  readonly items: ReadonlyArray<BotEnvironmentHeaderOption>;
  readonly activeEnvironmentId: EnvironmentId;
  readonly onSelectEnvironment: (environmentId: EnvironmentId) => void;
  readonly onCollapse: () => void;
}) {
  const gt = useGT();
  const scrollViewRef = useRef<ScrollViewInstance>(null);
  const viewportWidthRef = useRef(0);
  const contentWidthRef = useRef(0);
  const chipLayoutsRef = useRef(
    new Map<EnvironmentId, { readonly x: number; readonly width: number }>(),
  );

  const scrollActiveIntoView = useEffectEvent((targetEnvironmentId: EnvironmentId) => {
    const chip = chipLayoutsRef.current.get(targetEnvironmentId);
    if (!chip) return;
    const targetX = resolveAndroidMachineStripScrollX({
      chipX: chip.x,
      chipWidth: chip.width,
      viewportWidth: viewportWidthRef.current,
      contentWidth: contentWidthRef.current,
    });
    if (targetX === null) return;
    scrollViewRef.current?.scrollTo({ x: targetX, animated: false });
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scrolls the selected machine chip into view when expanded or switched
  useEffect(() => {
    scrollActiveIntoView(activeEnvironmentId);
  }, [activeEnvironmentId]);

  const handleViewportLayout = (event: LayoutChangeEvent) => {
    viewportWidthRef.current = event.nativeEvent.layout.width;
    scrollActiveIntoView(activeEnvironmentId);
  };

  return (
    <ScrollView
      ref={scrollViewRef}
      horizontal
      showsHorizontalScrollIndicator={false}
      keyboardShouldPersistTaps="handled"
      accessibilityRole="tablist"
      accessibilityLabel={gt`Switch Bot machine`}
      onLayout={handleViewportLayout}
      onContentSizeChange={(width) => {
        contentWidthRef.current = width;
        scrollActiveIntoView(activeEnvironmentId);
      }}
      contentContainerClassName="flex-row items-center gap-1.5 pe-1"
    >
      {items.map((item) => {
        const selected = item.environmentId === activeEnvironmentId;
        const pending = item.status.pendingCount;
        const chipLabel =
          pending > 0 && item.status.tone === "danger"
            ? gt`${{ label: item.label }}, ${{ count: pending }} pending, error`
            : pending > 0
              ? gt`${{ label: item.label }}, ${{ count: pending }} pending`
              : item.status.tone === "danger"
                ? gt`${{ label: item.label }}, error`
                : item.label;
        return (
          <Pressable
            key={item.environmentId}
            accessibilityRole="tab"
            accessibilityLabel={chipLabel}
            accessibilityState={{ selected }}
            onLayout={(event) => {
              const { x, width } = event.nativeEvent.layout;
              chipLayoutsRef.current.set(item.environmentId, { x, width });
              if (selected) {
                scrollActiveIntoView(activeEnvironmentId);
              }
            }}
            onPress={() => {
              onCollapse();
              if (!selected) {
                onSelectEnvironment(item.environmentId);
              }
            }}
            className="min-h-[48px] justify-center"
          >
            {({ pressed }) => (
              <View
                className={`h-8 flex-row items-center gap-1.5 rounded-full px-3 ${
                  selected
                    ? "border border-border-subtle bg-thread-selected"
                    : pressed
                      ? "bg-foreground/5"
                      : ""
                }`}
              >
                <View className={`size-1.5 shrink-0 rounded-full ${DOT_CLASS[item.status.tone]}`} />
                <AppText
                  textRole="caption"
                  numberOfLines={1}
                  data-privacy="project"
                  className={
                    selected
                      ? "max-w-[128px] font-t3-medium text-thread-selected-foreground"
                      : "max-w-[128px] font-t3-medium text-foreground-muted"
                  }
                >
                  {item.label}
                </AppText>
                {pending > 0 ? (
                  <View
                    className={`min-h-4 min-w-4 shrink-0 items-center justify-center rounded-full px-1 py-0.5 ${
                      item.status.tone === "danger" ? "bg-danger" : "bg-warning"
                    }`}
                  >
                    <AppText
                      textRole="caption"
                      maxFontSizeMultiplier={1.2}
                      className={`font-t3-semibold ${
                        item.status.tone === "danger"
                          ? "text-danger-foreground"
                          : "text-warning-foreground"
                      }`}
                    >
                      {pending > 99 ? "99+" : pending}
                    </AppText>
                  </View>
                ) : null}
              </View>
            )}
          </Pressable>
        );
      })}
    </ScrollView>
  );
}

export function useBotEnvironmentHeaderChrome({
  title,
  items,
  activeEnvironmentId,
  active = true,
  onSelectEnvironment,
}: UseBotEnvironmentHeaderChromeInput): BotEnvironmentHeaderChrome {
  const gt = useGT();
  const [expanded, setExpanded] = useState(false);
  const summary = summarizeOtherBotEnvironments(items, activeEnvironmentId);
  const collapsedLabel = useBotEnvironmentSwitcherLabel(summary);
  const { activeItem, otherPendingCount, otherHasDanger } = summary;
  const canExpand = active && items.length > 1 && activeItem !== null;
  if (expanded && !canExpand) {
    setExpanded(false);
  }
  const isExpanded = expanded && canExpand;

  useHardwareBack(isExpanded, () => {
    setExpanded(false);
    return true;
  });

  if (items.length <= 1 || activeItem === null || collapsedLabel === null) {
    return {};
  }

  if (isExpanded) {
    return {
      renderTitleContent: () => (
        <BotAndroidExpandedMachineStrip
          items={items}
          activeEnvironmentId={activeItem.environmentId}
          onSelectEnvironment={onSelectEnvironment}
          onCollapse={() => setExpanded(false)}
        />
      ),
      actionsOverride: [
        {
          accessibilityLabel: gt`Collapse machine switcher`,
          icon: "xmark",
          separateBackground: false,
          onPress: () => setExpanded(false),
        },
      ],
      menusOverride: [],
    };
  }

  return {
    renderTitleContent: (subtitle) => (
      <View className="min-w-0 flex-row items-center gap-2">
        {/* Higher flexShrink lets long subtitles truncate down to the 44dp title floor before squeezing the pill. */}
        <View className="min-w-[44px] shrink" style={{ flexShrink: 4 }}>
          <AppText
            textRole="title"
            numberOfLines={1}
            className="font-t3-medium text-header-foreground"
          >
            {title}
          </AppText>
          {subtitle ? (
            <AppText textRole="label" numberOfLines={1} className="text-foreground-muted">
              {subtitle}
            </AppText>
          ) : null}
        </View>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={collapsedLabel}
          accessibilityState={{ expanded: false }}
          onPress={() => {
            void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
            setExpanded(true);
          }}
          className="min-h-[48px] min-w-0 max-w-[136px] shrink justify-center"
        >
          {({ pressed }) => (
            <View
              className={`h-[30px] min-w-0 flex-row items-center gap-1.5 rounded-full border border-border-subtle px-2.5 ${
                pressed ? "bg-foreground/10" : "bg-thread-selected"
              }`}
            >
              <View
                className={`size-1.5 shrink-0 rounded-full ${DOT_CLASS[activeItem.status.tone]}`}
              />
              <AppText
                textRole="caption"
                numberOfLines={1}
                data-privacy="project"
                className="min-w-0 shrink font-t3-medium text-thread-selected-foreground"
              >
                {activeItem.label}
              </AppText>
              {otherPendingCount > 0 ? (
                <View
                  className={`min-h-4 min-w-4 shrink-0 items-center justify-center rounded-full px-1 py-0.5 ${
                    otherHasDanger ? "bg-danger" : "bg-warning"
                  }`}
                >
                  <AppText
                    textRole="caption"
                    maxFontSizeMultiplier={1.2}
                    className={`font-t3-semibold ${
                      otherHasDanger ? "text-danger-foreground" : "text-warning-foreground"
                    }`}
                  >
                    {otherPendingCount > 99 ? "99+" : otherPendingCount}
                  </AppText>
                </View>
              ) : otherHasDanger ? (
                <View className="size-1.5 shrink-0 rounded-full bg-danger-foreground" />
              ) : null}
              <View
                className="-ms-1 shrink-0"
                style={I18nManager.isRTL ? { transform: [{ scaleX: -1 }] } : undefined}
              >
                <SymbolView name="chevron.right" size={10} tintColorClassName="accent-icon-muted" />
              </View>
            </View>
          )}
        </Pressable>
      </View>
    ),
  };
}
