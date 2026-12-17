import { useNavigation } from "@react-navigation/native";
import { formatCount, formatPercent, formatTokens } from "@t3tools/shared/usageFormat";
import {
  buildWrappedStoryModel,
  formatWrappedHour,
  formatWrappedLongDate,
  formatWrappedShortDate,
  formatWrappedStreakSpan,
  type WrappedModelHabitVariant,
  type WrappedSlideId,
  type WrappedStoryModel,
  type WrappedTimingVariant,
} from "@t3tools/shared/wrappedStoryModel";
import { T, useGT, Var } from "gt-react-native";
import { useState } from "react";
import { Pressable, ScrollView, Share, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { IconButton } from "../../components/ui/IconButton";
import { environmentCatalog } from "../../connection/catalog";
import { cn } from "../../lib/cn";
import { useAtomCommand } from "../../state/use-atom-command";
import { useWrapped, useWrappedMachines } from "../../state/wrapped";
import { ConnectionStatusDot } from "../connection/ConnectionStatusDot";

const WRAPPED_YEAR = 2026;
const HOURS_24 = [
  0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23,
] as const;

function resolveLocalTimeZone(): string {
  return new Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

function timingHeadline(timing: WrappedTimingVariant, gt: ReturnType<typeof useGT>): string {
  switch (timing) {
    case "early-bird":
      return gt`Early Bird`;
    case "morning-person":
      return gt`Morning Person`;
    case "afternoon-ace":
      return gt`Afternoon Ace`;
    case "sunset-coder":
      return gt`Sunset Coder`;
    case "night-owl":
      return gt`Night Owl`;
    case "free-spirit":
      return gt`Free Spirit`;
  }
}

function timingWindowText(
  timing: WrappedTimingVariant,
  count: number,
  gt: ReturnType<typeof useGT>,
): string {
  const formatted = formatCount(count);
  switch (timing) {
    case "early-bird":
      return gt`${{ count: formatted }} runs from 4–9 AM`;
    case "morning-person":
      return gt`${{ count: formatted }} runs from 9 AM–12 PM`;
    case "afternoon-ace":
      return gt`${{ count: formatted }} runs from 12–5 PM`;
    case "sunset-coder":
      return gt`${{ count: formatted }} runs from 5–8 PM`;
    case "night-owl":
      return gt`${{ count: formatted }} runs from 8 PM–4 AM`;
    case "free-spirit":
      return gt`No single peak`;
  }
}

function modelHabitTitle(habit: WrappedModelHabitVariant, gt: ReturnType<typeof useGT>): string {
  switch (habit) {
    case "solo-act":
      return gt`Solo act.`;
    case "on-repeat":
      return gt`On repeat.`;
    case "duet":
      return gt`Duet.`;
    case "shuffle":
      return gt`Shuffle.`;
  }
}

function WrappedSlideBody({
  slideId,
  model,
  onReplay,
  onShare,
}: {
  readonly slideId: WrappedSlideId;
  readonly model: WrappedStoryModel;
  readonly onReplay: () => void;
  readonly onShare: () => void;
}) {
  const gt = useGT();

  if (slideId === "cover") {
    const span =
      model.firstDay && model.lastDay
        ? `${formatWrappedShortDate(model.firstDay).toUpperCase()} – ${formatWrappedShortDate(model.lastDay).toUpperCase()}`
        : "";
    return (
      <View className="flex-1 justify-center gap-4">
        <Text className="text-5xl font-extrabold tracking-tight text-foreground">T3 Code</Text>
        <Text className="text-5xl font-extrabold tracking-tight text-foreground">
          <T>Wrapped</T>
        </Text>
        <Text className="text-5xl font-extrabold tracking-tight text-primary">{model.year}</Text>
        {span ? (
          <Text className="mt-4 font-mono text-xs font-semibold tracking-widest text-foreground-muted uppercase">
            {span}
          </Text>
        ) : null}
      </View>
    );
  }

  if (slideId === "era" && model.era) {
    const line1 = model.era === "before-alpha" ? gt`Before` : gt`Class of`;
    const line2 =
      model.era === "before-alpha" ? gt`alpha.` : model.era === "alpha" ? gt`Alpha.` : gt`Beta.`;
    const subtitle =
      model.era === "before-alpha"
        ? gt`Before the first alpha milestone`
        : model.era === "alpha"
          ? gt`Alpha era in T3 Code`
          : gt`T3 Code beta era`;
    return (
      <View className="flex-1 justify-center gap-3">
        <Text className="font-mono text-xs font-semibold tracking-widest text-primary uppercase">
          <T>YOUR T3 ERA</T>
        </Text>
        <Text className="text-5xl font-extrabold tracking-tight text-foreground">{line1}</Text>
        <Text className="text-5xl font-extrabold tracking-tight text-primary">{line2}</Text>
        {model.firstDay ? (
          <Text className="mt-4 text-lg font-medium text-foreground">
            <T>
              First saved thread · <Var>{formatWrappedShortDate(model.firstDay)}</Var>
            </T>
          </Text>
        ) : null}
        <Text className="text-base text-foreground-muted">{subtitle}</Text>
      </View>
    );
  }

  if (slideId === "prompts") {
    return (
      <View className="flex-1 justify-center gap-2">
        <Text className="text-xl font-semibold text-foreground-muted">
          <T>You sent</T>
        </Text>
        <Text className="text-6xl font-extrabold tracking-tight text-foreground tabular-nums">
          {formatCount(model.prompts)}
        </Text>
        <Text className="text-4xl font-extrabold tracking-tight text-primary">
          <T>prompts</T>
        </Text>
        <Text className="mt-4 text-lg text-foreground-muted">
          {model.machines === 1 ? (
            <T>
              <Var>{formatCount(model.threads)}</Var> threads · 1 machine
            </T>
          ) : (
            <T>
              <Var>{formatCount(model.threads)}</Var> threads · <Var>{model.machines}</Var> machines
            </T>
          )}
        </Text>
      </View>
    );
  }

  if (slideId === "streak") {
    const bars = model.dailyBars.slice(-45);
    const maxCount = Math.max(1, ...bars.map((entry) => entry.count));
    return (
      <View className="flex-1 justify-center gap-6">
        <View className="gap-2">
          <Text className="font-mono text-xs font-semibold tracking-widest text-primary uppercase">
            <T>Active days</T>
          </Text>
          <Text className="text-5xl font-extrabold tracking-tight text-foreground tabular-nums">
            <T>
              <Var>{formatCount(model.activeDays)}</Var> active days
            </T>
          </Text>
          {model.streak ? (
            <Text className="text-lg text-foreground-muted">
              <T>
                <Var>{model.streak.length}</Var>-day streak ·{" "}
                <Var>{formatWrappedStreakSpan(model.streak.start, model.streak.end)}</Var>
              </T>
            </Text>
          ) : null}
        </View>
        <View className="rounded-2xl border border-border bg-card p-4">
          <View className="h-32 flex-row items-end gap-0.5">
            {bars.map((bar) => {
              const pct = bar.count > 0 ? Math.max(8, Math.round((bar.count / maxCount) * 100)) : 4;
              return (
                <View
                  key={bar.day}
                  className={cn(
                    "flex-1 rounded-t-xs",
                    bar.inStreak
                      ? "bg-primary"
                      : bar.count > 0
                        ? "bg-foreground/35"
                        : "bg-foreground/10",
                  )}
                  style={{ height: `${pct}%` }}
                />
              );
            })}
          </View>
          <View className="mt-3 flex-row justify-between">
            <Text className="font-mono text-2xs font-semibold text-foreground-muted uppercase">
              {formatWrappedShortDate(bars[0]?.day ?? model.firstDay)}
            </Text>
            <Text className="font-mono text-2xs font-semibold text-foreground-muted uppercase">
              {formatWrappedShortDate(bars.at(-1)?.day ?? model.lastDay)}
            </Text>
          </View>
        </View>
      </View>
    );
  }

  if (slideId === "busiest") {
    const isTied = model.busiestDays.length >= 2;
    return (
      <View className="flex-1 justify-center gap-3">
        <Text className="font-mono text-xs font-semibold tracking-widest text-primary uppercase">
          {isTied ? <T>Busiest days</T> : <T>Busiest day</T>}
        </Text>
        <Text className="text-6xl font-extrabold tracking-tight text-foreground tabular-nums">
          {formatCount(model.busiestCount)}
        </Text>
        <Text className="text-3xl font-extrabold tracking-tight text-primary">
          {isTied ? <T>runs each</T> : <T>agent runs</T>}
        </Text>
        <Text className="mt-3 text-lg text-foreground-muted">
          {model.busiestDays.length === 2 ? (
            <T>
              You hit the same high twice.{" "}
              <Var>{formatWrappedLongDate(model.busiestDays[0] ?? null)}</Var> and{" "}
              <Var>{formatWrappedLongDate(model.busiestDays[1] ?? null)}</Var>.
            </T>
          ) : model.busiestDays.length > 2 ? (
            model.busiestDays.map((day) => formatWrappedLongDate(day)).join(" · ")
          ) : (
            <T>
              Your biggest day of the year was{" "}
              <Var>{formatWrappedLongDate(model.busiestDays[0] ?? null)}</Var>.
            </T>
          )}
        </Text>
      </View>
    );
  }

  if (slideId === "timing") {
    const maxHourly = Math.max(1, ...model.hourly);
    return (
      <View className="flex-1 justify-center gap-6">
        <View className="gap-2">
          <Text className="font-mono text-xs font-semibold tracking-widest text-primary uppercase">
            <T>YOUR CODING PERSONALITY</T>
          </Text>
          <Text className="text-5xl font-extrabold tracking-tight text-foreground">
            {timingHeadline(model.timing, gt)}.
          </Text>
          <Text className="text-lg font-semibold text-foreground">
            {timingWindowText(model.timing, model.timingWindowCount, gt)}
          </Text>
          <Text className="text-base text-foreground-muted">
            {model.timing === "free-spirit" ? (
              <T>No single peak</T>
            ) : (
              <T>
                Peak hour · <Var>{formatWrappedHour(model.peakHour)}</Var>
              </T>
            )}
          </Text>
        </View>
        <View className="rounded-2xl border border-border bg-card p-4">
          <View className="h-28 flex-row items-end gap-0.5">
            {HOURS_24.map((hour) => {
              const count = model.hourly[hour] ?? 0;
              const pct =
                model.timing === "free-spirit"
                  ? Math.max(36, Math.round((count / maxHourly) * 60))
                  : Math.max(4, Math.round((count / maxHourly) * 100));
              const isPeak = model.timing !== "free-spirit" && hour === model.peakHour;
              return (
                <View
                  key={`h-${hour}`}
                  className={cn("flex-1 rounded-t-xs", isPeak ? "bg-primary" : "bg-foreground/25")}
                  style={{ height: `${pct}%` }}
                />
              );
            })}
          </View>
          <View className="mt-3 flex-row justify-between">
            <Text className="font-mono text-2xs font-semibold text-foreground-muted">
              {formatWrappedHour(0)}
            </Text>
            <Text className="font-mono text-2xs font-semibold text-foreground-muted">
              {formatWrappedHour(12)}
            </Text>
            <Text className="font-mono text-2xs font-semibold text-foreground-muted">
              {formatWrappedHour(21)}
            </Text>
          </View>
        </View>
      </View>
    );
  }

  if (slideId === "models" && model.modelHabit) {
    const formatModelVal = (val: number) =>
      model.modelUsesTokens ? formatTokens(val) : formatCount(val);
    return (
      <View className="flex-1 justify-center gap-6">
        <View className="gap-1">
          <Text className="font-mono text-xs font-semibold tracking-widest text-primary uppercase">
            {model.modelUsesTokens ? <T>Your lineup · tokens</T> : <T>Your lineup · model turns</T>}
          </Text>
          <Text className="text-5xl font-extrabold tracking-tight text-foreground">
            {modelHabitTitle(model.modelHabit, gt)}
          </Text>
        </View>
        <View className="gap-4 rounded-2xl border border-border bg-card p-5">
          {model.modelRows.map((row) => (
            <View key={row.key} className="gap-1.5">
              <View className="flex-row items-baseline justify-between gap-2">
                <Text numberOfLines={1} className="flex-1 text-base font-semibold text-foreground">
                  {row.label ?? <T>Other models</T>}
                </Text>
                <Text className="font-mono text-sm font-bold text-foreground tabular-nums">
                  {formatModelVal(row.value)} · {formatPercent(row.share)}
                </Text>
              </View>
              <View className="h-3 overflow-hidden rounded-full bg-foreground/10">
                <View
                  className={cn(
                    "h-full rounded-full",
                    row.barTone === "primary"
                      ? "bg-primary"
                      : row.barTone === "secondary"
                        ? "bg-foreground/65"
                        : "bg-foreground/30",
                  )}
                  style={{ width: `${Math.max(4, Math.round(row.share * 100))}%` }}
                />
              </View>
            </View>
          ))}
        </View>
      </View>
    );
  }

  const recapTitle = model.isShortHistory
    ? gt`My ${{ year: model.year }}`
    : timingHeadline(model.timing, gt);

  return (
    <ScrollView
      showsVerticalScrollIndicator={false}
      contentContainerClassName="flex-grow justify-center gap-5 py-4"
    >
      <View className="gap-1">
        <Text className="text-4xl font-extrabold tracking-tight text-foreground">{recapTitle}</Text>
        <View className="flex-row items-baseline gap-2">
          <Text className="text-6xl font-extrabold tracking-tight text-primary tabular-nums">
            {formatCount(model.prompts)}
          </Text>
          <Text className="text-2xl font-extrabold text-foreground">
            <T>prompts</T>
          </Text>
        </View>
      </View>

      <View className="flex-row flex-wrap gap-3">
        <View className="min-w-[45%] flex-1 rounded-2xl border border-border bg-card p-4">
          <Text className="font-mono text-2xs font-semibold tracking-widest text-foreground-muted uppercase">
            <T>THREADS</T>
          </Text>
          <Text className="mt-1 text-3xl font-extrabold text-foreground tabular-nums">
            {formatCount(model.threads)}
          </Text>
        </View>
        <View className="min-w-[45%] flex-1 rounded-2xl border border-border bg-card p-4">
          <Text className="font-mono text-2xs font-semibold tracking-widest text-foreground-muted uppercase">
            <T>ACTIVE DAYS</T>
          </Text>
          <Text className="mt-1 text-3xl font-extrabold text-foreground tabular-nums">
            {formatCount(model.activeDays)}
          </Text>
        </View>
        {!model.isShortHistory && model.topModelShort ? (
          <View className="min-w-[45%] flex-1 rounded-2xl border border-border bg-card p-4">
            <Text className="font-mono text-2xs font-semibold tracking-widest text-foreground-muted uppercase">
              <T>TOP MODEL</T>
            </Text>
            <Text numberOfLines={1} className="mt-1 text-2xl font-extrabold text-foreground">
              {model.topModelShort}
            </Text>
          </View>
        ) : null}
        {!model.isShortHistory ? (
          <View className="min-w-[45%] flex-1 rounded-2xl border border-border bg-card p-4">
            <Text className="font-mono text-2xs font-semibold tracking-widest text-foreground-muted uppercase">
              <T>PEAK HOUR</T>
            </Text>
            <Text className="mt-1 text-2xl font-extrabold text-foreground tabular-nums">
              {model.timing === "free-spirit" ? (
                <T>No single peak</T>
              ) : (
                formatWrappedHour(model.peakHour)
              )}
            </Text>
          </View>
        ) : null}
      </View>

      <View className="flex-row flex-wrap gap-3 pt-2">
        <Button label={gt`Share`} tone="primary" icon="square.and.arrow.up" onPress={onShare} />
        <Button label={gt`Replay`} tone="secondary" onPress={onReplay} />
      </View>
    </ScrollView>
  );
}

function WrappedLoadedRunner({ onClose }: { readonly onClose: () => void }) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const retryNow = useAtomCommand(environmentCatalog.retryNow, "environment retry");
  const live = useWrapped(WRAPPED_YEAR, resolveLocalTimeZone());
  const [ignoredOffline, setIgnoredOffline] = useState(false);
  const [index, setIndex] = useState(1);

  const totalCount = live.environments.length;
  const connectedCount = live.environments.filter((env) => env.isConnected).length;
  const failedCount = live.environments.filter((env) => env.isConnected && env.hasError).length;
  const readyCount = connectedCount - failedCount;
  // A failed machine is only called out when the recap goes ahead without it; when nothing
  // loaded, the "Could not load" screen below says why.
  const leftOutCount = totalCount - connectedCount + (readyCount > 0 ? failedCount : 0);
  const anyFailedLeftOut = readyCount > 0 && failedCount > 0;

  if (leftOutCount > 0 && !ignoredOffline) {
    const offlineCount = leftOutCount;
    return (
      <View
        className="flex-1 justify-between bg-background px-6"
        style={{ paddingTop: insets.top + 16, paddingBottom: insets.bottom + 24 }}
      >
        <View className="flex-row items-center justify-between">
          <Text className="font-mono text-xs font-semibold tracking-widest text-foreground-muted uppercase">
            <T>
              WRAPPED <Var>{WRAPPED_YEAR}</Var>
            </T>
          </Text>
          <IconButton accessibilityLabel={gt`Close Wrapped`} icon="xmark" onPress={onClose} />
        </View>
        <View className="gap-3">
          <Text className="text-4xl font-extrabold text-foreground">
            {offlineCount === 1 ? (
              <T>One machine</T>
            ) : (
              <T>
                <Var>{offlineCount}</Var> machines
              </T>
            )}
          </Text>
          <Text className="text-4xl font-extrabold text-primary">
            {anyFailedLeftOut ? <T>unavailable.</T> : <T>offline.</T>}
          </Text>
          <Text className="text-base text-foreground-muted">
            <T>
              <Var>{readyCount}</Var> of <Var>{totalCount}</Var> machines ready.
            </T>
          </Text>
          <View className="mt-4 flex-row flex-wrap gap-3">
            {connectedCount > 0 ? (
              <Button
                label={gt`View available stats`}
                tone="primary"
                onPress={() => setIgnoredOffline(true)}
              />
            ) : null}
            <Button
              label={gt`Reconnect`}
              tone={connectedCount > 0 ? "secondary" : "primary"}
              onPress={() => {
                for (const env of live.environments) {
                  if (!env.isConnected || env.hasError) {
                    void retryNow(env.environmentId);
                  }
                }
              }}
            />
          </View>
        </View>
        <View />
      </View>
    );
  }

  if (live.isPending || live.merged === null) {
    if (!live.isPending && totalCount > 0) {
      const deniedDiagnostics = live.environments.every(
        (env) => !env.isConnected || !env.canReadDiagnostics,
      );
      return (
        <View
          className="flex-1 justify-between bg-background px-6"
          style={{ paddingTop: insets.top + 16, paddingBottom: insets.bottom + 24 }}
        >
          <View className="flex-row items-center justify-between">
            <Text className="font-mono text-xs font-semibold tracking-widest text-foreground-muted uppercase">
              <T>
                WRAPPED <Var>{WRAPPED_YEAR}</Var>
              </T>
            </Text>
            <IconButton accessibilityLabel={gt`Close Wrapped`} icon="xmark" onPress={onClose} />
          </View>
          <View className="gap-2">
            <Text className="text-4xl font-extrabold text-foreground">
              <T>Could not load</T>
            </Text>
            <Text className="text-4xl font-extrabold text-primary">
              <T>Wrapped.</T>
            </Text>
            <Text className="mt-2 text-base text-foreground-muted">
              {deniedDiagnostics ? (
                <T>Diagnostics access is required to view Wrapped.</T>
              ) : (
                <T>Check your environment connection and try again.</T>
              )}
            </Text>
          </View>
          <View />
        </View>
      );
    }
    return (
      <View
        className="flex-1 items-center justify-center gap-4 bg-background px-6"
        style={{ paddingTop: insets.top, paddingBottom: insets.bottom }}
      >
        <AppActivityIndicator />
        <Text className="text-base font-medium text-foreground-muted">
          <T>Reading your year...</T>
        </Text>
      </View>
    );
  }

  const model = buildWrappedStoryModel(live.merged);
  if (model.isEmpty) {
    return (
      <View
        className="flex-1 justify-between bg-background px-6"
        style={{ paddingTop: insets.top + 16, paddingBottom: insets.bottom + 24 }}
      >
        <View className="flex-row items-center justify-between">
          <Text className="font-mono text-xs font-semibold tracking-widest text-foreground-muted uppercase">
            <T>
              WRAPPED <Var>{WRAPPED_YEAR}</Var>
            </T>
          </Text>
          <IconButton accessibilityLabel={gt`Close Wrapped`} icon="xmark" onPress={onClose} />
        </View>
        <View className="gap-2">
          <Text className="text-4xl font-extrabold text-foreground">
            <T>No prompts</T>
          </Text>
          <Text className="text-4xl font-extrabold text-primary">
            <T>yet.</T>
          </Text>
          <Text className="mt-2 text-base text-foreground-muted">
            <T>Start a thread to get going.</T>
          </Text>
        </View>
        <View />
      </View>
    );
  }

  const slides = model.slideIds;
  const lastIndex = slides.length - 1;
  const activeIndex = Math.max(0, Math.min(lastIndex, index));
  const activeSlide = slides[activeIndex] ?? "cover";

  const handleShare = () => {
    const title = model.isShortHistory
      ? gt`My ${{ year: model.year }}`
      : timingHeadline(model.timing, gt);
    const lines = [
      `T3 Code Wrapped ${model.year} · ${title}`,
      `${formatCount(model.prompts)} prompts · ${formatCount(model.threads)} threads · ${formatCount(model.activeDays)} active days`,
      model.topModelShort ? `Top model: ${model.topModelShort}` : null,
      "t3.codes",
    ].filter(Boolean);
    void Share.share({ message: lines.join("\n") });
  };

  return (
    <View
      className="flex-1 bg-background px-6"
      style={{ paddingTop: insets.top + 12, paddingBottom: insets.bottom + 20 }}
    >
      <View className="flex-row gap-1.5 pb-4">
        {slides.map((slideId, idx) => (
          <Pressable
            key={slideId}
            accessibilityRole="button"
            accessibilityLabel={gt`Slide ${{ current: idx + 1 }} of ${{ total: slides.length }}`}
            onPress={() => setIndex(idx)}
            className="h-1 flex-1 overflow-hidden rounded-full bg-foreground/15"
          >
            {idx <= activeIndex ? <View className="h-full w-full bg-primary" /> : null}
          </Pressable>
        ))}
      </View>

      <View className="flex-row items-center justify-between pb-2">
        <Text className="font-mono text-xs font-semibold tracking-widest text-foreground-muted uppercase">
          <T>
            WRAPPED <Var>{WRAPPED_YEAR}</Var>
          </T>
        </Text>
        <View className="flex-row items-center gap-2">
          <Text className="font-mono text-xs font-semibold text-foreground-muted tabular-nums">
            {String(activeIndex + 1).padStart(2, "0")} / {String(slides.length).padStart(2, "0")}
          </Text>
          <IconButton accessibilityLabel={gt`Close Wrapped`} icon="xmark" onPress={onClose} />
        </View>
      </View>

      <WrappedSlideBody
        slideId={activeSlide}
        model={model}
        onReplay={() => setIndex(0)}
        onShare={handleShare}
      />

      {activeIndex < lastIndex ? (
        <View className="flex-row items-center justify-between pt-3">
          <Button
            label={gt`Back`}
            tone="text"
            disabled={activeIndex === 0}
            onPress={() => setIndex(Math.max(0, activeIndex - 1))}
          />
          <Button
            label={gt`Next`}
            tone="primary"
            onPress={() => setIndex(Math.min(lastIndex, activeIndex + 1))}
          />
        </View>
      ) : null}
    </View>
  );
}

export function WrappedRouteScreen() {
  const gt = useGT();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const machines = useWrappedMachines();
  const [started, setStarted] = useState(false);

  const connected = machines.filter((machine) => machine.isConnected);
  const handleClose = () => {
    if (navigation.canGoBack()) {
      navigation.goBack();
    }
  };

  if (started) {
    return <WrappedLoadedRunner onClose={handleClose} />;
  }

  return (
    <View
      className="flex-1 justify-between bg-background px-6"
      style={{ paddingTop: insets.top + 16, paddingBottom: insets.bottom + 24 }}
    >
      <View className="flex-row items-center justify-between">
        <Text className="font-mono text-xs font-semibold tracking-widest text-foreground-muted uppercase">
          <T>
            WRAPPED <Var>{WRAPPED_YEAR}</Var>
          </T>
        </Text>
        <IconButton accessibilityLabel={gt`Close Wrapped`} icon="xmark" onPress={handleClose} />
      </View>

      <View className="gap-2">
        <Text className="text-5xl font-extrabold tracking-tight text-foreground">T3 Code</Text>
        <Text className="text-5xl font-extrabold tracking-tight text-foreground">
          <T>Wrapped</T>
        </Text>
        <Text className="text-5xl font-extrabold tracking-tight text-primary">{WRAPPED_YEAR}</Text>

        <View className="mt-6 flex-row flex-wrap gap-2">
          {machines.map((machine) => (
            <View
              key={machine.environmentId}
              className="flex-row items-center gap-1 rounded-full border border-border bg-card py-1.5 pr-3 pl-2"
            >
              <ConnectionStatusDot
                state={machine.isConnected ? "connected" : "available"}
                pulse={false}
                size={8}
              />
              <Text numberOfLines={1} className="max-w-44 text-xs font-medium text-foreground">
                {machine.label}
              </Text>
            </View>
          ))}
        </View>

        <View className="mt-6">
          <Button
            label={gt`Get my year`}
            tone="primary"
            disabled={connected.length === 0}
            onPress={() => setStarted(true)}
          />
        </View>
      </View>

      <Text className="font-mono text-xs font-semibold tracking-widest text-foreground-muted uppercase">
        {connected.length === 0 ? (
          <T>CONNECT A T3 CODE SERVER TO START</T>
        ) : connected.length === 1 ? (
          <T>1 MACHINE READY</T>
        ) : (
          <T>
            <Var>{connected.length}</Var> MACHINES READY
          </T>
        )}
      </Text>
    </View>
  );
}
