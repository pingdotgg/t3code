import { useAtomValue } from "@effect/atom-react";
import type { ServerProvider } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import * as Haptics from "expo-haptics";
import { useGT, useMessages } from "gt-react-native";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { ScrollView, type ScrollViewInstance, View } from "react-native";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { cursorUsageWindowDetails } from "@t3tools/shared/usageLimitsCopy";

import { ProviderIcon } from "../../components/ProviderIcon";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Sheet } from "../../components/ui/Sheet";
import { ThemedSwitch } from "../../components/ui/ThemedSwitch";
import { cn } from "../../lib/cn";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsDragHandle } from "../settings/components/SettingsDragHandle";
import {
  describeSectionWindows,
  fiveHourVisibilitySummary,
  isUsageLimitsCustomized,
  moveProviderKeyOrder,
  orderUsageLimitSections,
  setFiveHourWindowsHidden,
  setWindowKeyHidden,
  type UsageLimitSection,
  type UsageLimitWindowDescriptor,
} from "./usageLimitsPreferences";

const CARD_GAP = 12;
const EDGE_SCROLL_ZONE = 64;
const EDGE_SCROLL_MAX_STEP = 12;

interface GroupedProviderSection {
  readonly providerKey: string;
  readonly label: string;
  readonly iconDriver?: ServerProvider["driver"];
  readonly isAntigravityHttp: boolean;
  readonly windows: readonly UsageLimitWindowDescriptor[];
}

interface ActiveDrag {
  readonly providerKey: string;
  readonly from: number;
  readonly translation: number;
  readonly scrollDelta: number;
}

function groupSectionsByProvider(
  sections: readonly UsageLimitSection[],
  resolveLabel: (section: UsageLimitSection) => readonly UsageLimitWindowDescriptor[],
): readonly GroupedProviderSection[] {
  const byKey = new Map<string, GroupedProviderSection>();
  const orderedKeys: string[] = [];

  for (const section of sections) {
    const descriptors = resolveLabel(section);
    const existing = byKey.get(section.providerKey);
    if (!existing) {
      orderedKeys.push(section.providerKey);
      byKey.set(section.providerKey, {
        providerKey: section.providerKey,
        label: section.kind === "http" ? section.source.rawLabel : section.label,
        ...(section.kind === "pool" ? { iconDriver: section.driver } : {}),
        isAntigravityHttp: section.kind === "http" && section.isAntigravity,
        windows: descriptors,
      });
      continue;
    }
    const seenKeys = new Set(existing.windows.map((entry) => entry.key));
    const merged = [
      ...existing.windows,
      ...descriptors.filter((entry) => !seenKeys.has(entry.key)),
    ];
    byKey.set(section.providerKey, { ...existing, windows: merged });
  }

  return orderedKeys.map((key) => byKey.get(key)!);
}

export function UsageLimitsCustomizeSheet(props: {
  readonly sections: readonly UsageLimitSection[];
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const insets = useSafeAreaInsets();
  const preferencesResult = useAtomValue(mobilePreferencesAtom);
  const save = useAtomCommand(saveMobilePreferences);
  const ready = AsyncResult.isSuccess(preferencesResult) && !preferencesResult.waiting;
  const preferences = AsyncResult.isSuccess(preferencesResult)
    ? preferencesResult.value
    : undefined;
  const hiddenSet = new Set(preferences?.hiddenUsageLimitWindows ?? []);
  const customized = isUsageLimitsCustomized(preferences);

  const grouped = groupSectionsByProvider(props.sections, (section) =>
    describeSectionWindows(section, (driver, window) =>
      driver === "cursor" && section.kind === "pool"
        ? (cursorUsageWindowDetails(window.id, section.pool, m)?.label ?? window.label)
        : window.label,
    ),
  );
  const orderedGroups = orderUsageLimitSections(grouped, preferences?.usageLimitsProviderOrder);
  const visibleProviderKeys = orderedGroups.map((group) => group.providerKey);
  const fiveHour = fiveHourVisibilitySummary(hiddenSet, props.sections);

  const [drag, setDrag] = useState<ActiveDrag | null>(null);
  const [heights, setHeights] = useState<ReadonlyMap<string, number>>(() => new Map());

  const scrollViewRef = useRef<ScrollViewInstance>(null);
  const scrollOffsetRef = useRef(0);
  const viewportHeightRef = useRef(0);
  const contentHeightRef = useRef(0);
  const listOffsetYRef = useRef(0);
  const cardTopsRef = useRef(new Map<string, number>());
  const dragStartScrollRef = useRef(0);
  const edgeScrollVelocityRef = useRef(0);
  const edgeScrollFrameRef = useRef<number | null>(null);
  const activeDragRef = useRef<{ providerKey: string; from: number; translation: number } | null>(
    null,
  );

  const stopEdgeScroll = () => {
    edgeScrollVelocityRef.current = 0;
    if (edgeScrollFrameRef.current !== null) {
      cancelAnimationFrame(edgeScrollFrameRef.current);
      edgeScrollFrameRef.current = null;
    }
  };

  const stepEdgeScroll = () => {
    const velocity = edgeScrollVelocityRef.current;
    const currentDrag = activeDragRef.current;
    if (velocity === 0 || currentDrag === null) {
      edgeScrollFrameRef.current = null;
      return;
    }
    const maxOffset = Math.max(0, contentHeightRef.current - viewportHeightRef.current);
    const nextOffset = Math.max(0, Math.min(maxOffset, scrollOffsetRef.current + velocity));
    if (nextOffset !== scrollOffsetRef.current) {
      scrollOffsetRef.current = nextOffset;
      scrollViewRef.current?.scrollTo({ y: nextOffset, animated: false });
      setDrag({
        providerKey: currentDrag.providerKey,
        from: currentDrag.from,
        translation: currentDrag.translation,
        scrollDelta: nextOffset - dragStartScrollRef.current,
      });
    }
    edgeScrollFrameRef.current = requestAnimationFrame(stepEdgeScroll);
  };

  const updateEdgeScroll = (providerKey: string, translation: number) => {
    const viewportHeight = viewportHeightRef.current;
    if (viewportHeight <= 0) return;
    const cardTop = listOffsetYRef.current + (cardTopsRef.current.get(providerKey) ?? 0);
    const handleViewportY = cardTop - dragStartScrollRef.current + 28 + translation;
    let velocity = 0;
    if (handleViewportY < EDGE_SCROLL_ZONE) {
      const ratio = Math.min(1, (EDGE_SCROLL_ZONE - handleViewportY) / EDGE_SCROLL_ZONE);
      velocity = -Math.max(2, Math.round(ratio * EDGE_SCROLL_MAX_STEP));
    } else if (handleViewportY > viewportHeight - EDGE_SCROLL_ZONE) {
      const ratio = Math.min(
        1,
        (handleViewportY - (viewportHeight - EDGE_SCROLL_ZONE)) / EDGE_SCROLL_ZONE,
      );
      velocity = Math.max(2, Math.round(ratio * EDGE_SCROLL_MAX_STEP));
    }
    edgeScrollVelocityRef.current = velocity;
    if (velocity !== 0 && edgeScrollFrameRef.current === null) {
      edgeScrollFrameRef.current = requestAnimationFrame(stepEdgeScroll);
    } else if (velocity === 0) {
      stopEdgeScroll();
    }
  };

  const cancelEdgeScrollOnUnmount = useEffectEvent(stopEdgeScroll);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancels any active drag edge-scroll frame when the sheet unmounts
  useEffect(() => () => cancelEdgeScrollOnUnmount(), []);

  const dropIndex = (from: number, totalTranslation: number) => {
    const step = totalTranslation > 0 ? 1 : -1;
    let to = from;
    let remaining = Math.abs(totalTranslation);
    while (to + step >= 0 && to + step < orderedGroups.length) {
      const targetKey = orderedGroups[to + step]?.providerKey;
      const height = (targetKey ? (heights.get(targetKey) ?? 0) : 0) + CARD_GAP;
      if (height <= CARD_GAP || remaining < height / 2) break;
      remaining -= height;
      to += step;
    }
    return to;
  };

  const effectiveDragTranslation = drag ? drag.translation + drag.scrollDelta : 0;
  const dragFrom =
    drag && orderedGroups[drag.from]?.providerKey === drag.providerKey ? drag.from : -1;
  const dragTo = drag && dragFrom >= 0 ? dropIndex(dragFrom, effectiveDragTranslation) : -1;
  const draggedSpan = drag ? (heights.get(drag.providerKey) ?? 0) + CARD_GAP : 0;

  const moveProvider = (fromIndex: number, toIndex: number) => {
    if (!ready || fromIndex === toIndex) return Promise.resolve();
    void Haptics.selectionAsync();
    return save({
      transform: (current) => ({
        usageLimitsProviderOrder: moveProviderKeyOrder(
          visibleProviderKeys,
          current.usageLimitsProviderOrder,
          fromIndex,
          toIndex,
        ),
      }),
    });
  };

  const toggleWindow = (windowKey: string, visible: boolean) => {
    if (!ready) return;
    void Haptics.selectionAsync();
    void save({
      transform: (current) => ({
        hiddenUsageLimitWindows: setWindowKeyHidden(
          current.hiddenUsageLimitWindows,
          windowKey,
          !visible,
        ),
      }),
    });
  };

  const toggleFiveHour = (showFiveHour: boolean) => {
    if (!ready) return;
    void Haptics.selectionAsync();
    void save({
      transform: (current) => ({
        hiddenUsageLimitWindows: setFiveHourWindowsHidden(
          current.hiddenUsageLimitWindows,
          props.sections,
          !showFiveHour,
        ),
      }),
    });
  };

  const resetDefaults = () => {
    if (!ready) return;
    void Haptics.selectionAsync();
    void save({
      usageLimitsProviderOrder: [],
      hiddenUsageLimitWindows: [],
    });
  };

  return (
    <Sheet title={gt`Customize limits`} onClose={props.onClose}>
      <GestureHandlerRootView style={{ flex: 1 }}>
        <ScrollView
          ref={scrollViewRef}
          contentInsetAdjustmentBehavior="automatic"
          showsVerticalScrollIndicator={false}
          scrollEnabled={drag === null}
          scrollEventThrottle={16}
          onScroll={(event) => {
            scrollOffsetRef.current = event.nativeEvent.contentOffset.y;
          }}
          onLayout={(event) => {
            viewportHeightRef.current = event.nativeEvent.layout.height;
          }}
          onContentSizeChange={(_, contentHeight) => {
            contentHeightRef.current = contentHeight;
          }}
          className="flex-1"
          contentContainerClassName="gap-4 px-4 pt-3"
          contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 20) + 12 }}
        >
          <Text className="px-1 text-xs leading-[17px] text-foreground-muted">
            {gt`Drag handles to reorder providers and toggle individual limit windows. Changes apply here, in the chat header, and on Home Screen widgets.`}
          </Text>

          {fiveHour.hasFiveHour ? (
            <View className="flex-row items-center justify-between gap-3 rounded-2xl bg-grouped-card px-4 py-3">
              <View className="min-w-0 flex-1 gap-0.5">
                <Text className="text-[15px] font-t3-medium text-foreground">
                  {gt`Show 5-hour limits`}
                </Text>
                <Text className="text-xs text-foreground-muted">
                  {gt`Quickly show or hide 5-hour session windows across providers.`}
                </Text>
              </View>
              <ThemedSwitch
                accessibilityLabel={gt`Show 5-hour limits`}
                disabled={!ready}
                value={fiveHour.anyVisible}
                onValueChange={toggleFiveHour}
              />
            </View>
          ) : null}

          {orderedGroups.length === 0 ? (
            <View className="rounded-2xl bg-grouped-card px-4 py-6">
              <Text className="text-center text-sm text-foreground-muted">
                {gt`No subscription limits are currently reported on the selected environments.`}
              </Text>
            </View>
          ) : (
            <View
              style={{ gap: CARD_GAP }}
              onLayout={(event) => {
                listOffsetYRef.current = event.nativeEvent.layout.y;
              }}
            >
              {orderedGroups.map((group, index) => {
                const visibleCount = group.windows.filter(
                  (window) => !hiddenSet.has(window.key),
                ).length;
                const isDragging = index === dragFrom;
                const translateY = isDragging
                  ? effectiveDragTranslation
                  : dragFrom >= 0 && dragFrom < dragTo && index > dragFrom && index <= dragTo
                    ? -draggedSpan
                    : dragFrom >= 0 && dragFrom > dragTo && index < dragFrom && index >= dragTo
                      ? draggedSpan
                      : 0;

                return (
                  <View
                    key={group.providerKey}
                    onLayout={(event) => {
                      const { height, y } = event.nativeEvent.layout;
                      cardTopsRef.current.set(group.providerKey, y);
                      setHeights((current) =>
                        current.get(group.providerKey) === height
                          ? current
                          : new Map(current).set(group.providerKey, height),
                      );
                    }}
                    style={{
                      zIndex: isDragging ? 2 : 0,
                      transform: [{ translateY }],
                    }}
                    className={cn(
                      "overflow-hidden rounded-2xl border bg-grouped-card",
                      isDragging ? "border-focus" : "border-border-subtle",
                    )}
                  >
                    <View className="flex-row items-center gap-2.5 pl-4 pr-1 py-2.5">
                      {group.iconDriver ? (
                        <ProviderIcon provider={group.iconDriver} size={18} />
                      ) : group.isAntigravityHttp ? (
                        <ProviderIcon provider="antigravity" size={18} />
                      ) : null}
                      <View className="min-w-0 flex-1">
                        <Text
                          className="text-[15px] font-t3-medium text-foreground"
                          numberOfLines={1}
                        >
                          {group.label}
                        </Text>
                        <Text className="text-xs text-foreground-muted">
                          {visibleCount === 0
                            ? gt`Hidden`
                            : visibleCount === group.windows.length
                              ? gt`All limits shown`
                              : gt`${{ visible: visibleCount }} of ${{ total: group.windows.length }} shown`}
                        </Text>
                      </View>
                      {orderedGroups.length > 1 ? (
                        <SettingsDragHandle
                          title={group.label}
                          canMoveUp={index > 0}
                          canMoveDown={index < orderedGroups.length - 1}
                          onStart={() => {
                            void Haptics.selectionAsync();
                            dragStartScrollRef.current = scrollOffsetRef.current;
                            activeDragRef.current = {
                              providerKey: group.providerKey,
                              from: index,
                              translation: 0,
                            };
                            setDrag({
                              providerKey: group.providerKey,
                              from: index,
                              translation: 0,
                              scrollDelta: 0,
                            });
                          }}
                          onMove={(translation) => {
                            activeDragRef.current = {
                              providerKey: group.providerKey,
                              from: index,
                              translation,
                            };
                            updateEdgeScroll(group.providerKey, translation);
                            setDrag({
                              providerKey: group.providerKey,
                              from: index,
                              translation,
                              scrollDelta: scrollOffsetRef.current - dragStartScrollRef.current,
                            });
                          }}
                          onEnd={(translation, cancelled) => {
                            stopEdgeScroll();
                            activeDragRef.current = null;
                            const scrollDelta =
                              scrollOffsetRef.current - dragStartScrollRef.current;
                            const to = cancelled
                              ? index
                              : dropIndex(index, translation + scrollDelta);
                            if (to === index) {
                              setDrag(null);
                              return;
                            }
                            const drop: ActiveDrag = {
                              providerKey: group.providerKey,
                              from: index,
                              translation,
                              scrollDelta,
                            };
                            setDrag(drop);
                            void moveProvider(index, to).then(
                              () => setDrag((current) => (current === drop ? null : current)),
                              () => setDrag((current) => (current === drop ? null : current)),
                            );
                          }}
                          onStep={(direction) => {
                            void moveProvider(index, index + (direction === "up" ? -1 : 1));
                          }}
                        />
                      ) : null}
                    </View>

                    {group.windows.map((window) => {
                      const visible = !hiddenSet.has(window.key);
                      return (
                        <View
                          key={window.key}
                          className="flex-row items-center justify-between gap-3 border-t border-border-subtle px-4 py-2.5"
                        >
                          <View className="min-w-0 flex-1">
                            <Text
                              className={cn(
                                "text-sm",
                                visible ? "text-foreground" : "text-foreground-muted",
                              )}
                              numberOfLines={1}
                            >
                              {window.label}
                            </Text>
                            {window.accountLabel ? (
                              <Text className="text-xs text-foreground-tertiary" numberOfLines={1}>
                                {window.accountLabel}
                              </Text>
                            ) : null}
                          </View>
                          <ThemedSwitch
                            accessibilityLabel={`${group.label}: ${window.label}`}
                            disabled={!ready}
                            value={visible}
                            onValueChange={(nextVisible) => toggleWindow(window.key, nextVisible)}
                          />
                        </View>
                      );
                    })}
                  </View>
                );
              })}
            </View>
          )}

          {customized ? (
            <Button
              label={gt`Reset to defaults`}
              tone="text"
              disabled={!ready}
              onPress={resetDefaults}
            />
          ) : null}
        </ScrollView>
      </GestureHandlerRootView>
    </Sheet>
  );
}
