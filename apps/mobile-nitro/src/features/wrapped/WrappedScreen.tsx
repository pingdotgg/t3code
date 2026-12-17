import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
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
import { msg } from "gt-i18n";
import { Platform } from "nitro-ui-core";
import { useState } from "react";
import { Text, View } from "nitro-ui-renderer";

import { type MessageResolver, useMessages } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { environmentCatalog } from "../../state/environments.ts";
import { useWrapped, useWrappedMachines } from "../../state/wrapped.ts";
import { ActivityIndicator } from "../../ui/ActivityIndicator.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { Button } from "../../ui/Button.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useSafeArea } from "../../ui/safeArea.ts";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";

const WRAPPED_YEAR = 2026;
const HOURS_24 = [
  0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23,
] as const;

function resolveLocalTimeZone(): string {
  return new Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

function timingHeadline(timing: WrappedTimingVariant, m: MessageResolver): string {
  switch (timing) {
    case "early-bird":
      return m(msg("Early Bird"));
    case "morning-person":
      return m(msg("Morning Person"));
    case "afternoon-ace":
      return m(msg("Afternoon Ace"));
    case "sunset-coder":
      return m(msg("Sunset Coder"));
    case "night-owl":
      return m(msg("Night Owl"));
    case "free-spirit":
      return m(msg("Free Spirit"));
  }
}

function timingWindowText(timing: WrappedTimingVariant, count: number, m: MessageResolver): string {
  const formatted = formatCount(count);
  switch (timing) {
    case "early-bird":
      return m(msg`${{ count: formatted }} runs from 4–9 AM`);
    case "morning-person":
      return m(msg`${{ count: formatted }} runs from 9 AM–12 PM`);
    case "afternoon-ace":
      return m(msg`${{ count: formatted }} runs from 12–5 PM`);
    case "sunset-coder":
      return m(msg`${{ count: formatted }} runs from 5–8 PM`);
    case "night-owl":
      return m(msg`${{ count: formatted }} runs from 8 PM–4 AM`);
    case "free-spirit":
      return m(msg("No single peak"));
  }
}

function modelHabitTitle(habit: WrappedModelHabitVariant, m: MessageResolver): string {
  switch (habit) {
    case "solo-act":
      return m(msg("Solo act."));
    case "on-repeat":
      return m(msg("On repeat."));
    case "duet":
      return m(msg("Duet."));
    case "shuffle":
      return m(msg("Shuffle."));
  }
}

function SlideContent({
  slideId,
  model,
  onReplay,
}: {
  readonly slideId: WrappedSlideId;
  readonly model: WrappedStoryModel;
  readonly onReplay: () => void;
}) {
  const theme = useTheme();
  const m = useMessages();

  if (slideId === "cover") {
    const span =
      model.firstDay && model.lastDay
        ? `${formatWrappedShortDate(model.firstDay).toUpperCase()} – ${formatWrappedShortDate(model.lastDay).toUpperCase()}`
        : "";
    return (
      <View layout={{ gap: 8, paddingTop: 24, paddingBottom: 24 }}>
        <Text fontSize={44} fontWeight="bold" color={theme.foreground}>
          T3 Code
        </Text>
        <Text fontSize={44} fontWeight="bold" color={theme.foreground}>
          {m(msg("Wrapped"))}
        </Text>
        <Text fontSize={44} fontWeight="bold" color={theme.primary}>
          {String(model.year)}
        </Text>
        {span ? (
          <Text fontSize={13} color={theme.secondary} layout={{ paddingTop: 12 }}>
            {span}
          </Text>
        ) : null}
      </View>
    );
  }

  if (slideId === "era" && model.era) {
    const line1 = model.era === "before-alpha" ? m(msg("Before")) : m(msg("Class of"));
    const line2 =
      model.era === "before-alpha"
        ? m(msg("alpha."))
        : model.era === "alpha"
          ? m(msg("Alpha."))
          : m(msg("Beta."));
    const subtitle =
      model.era === "before-alpha"
        ? m(msg("Before the first alpha milestone"))
        : model.era === "alpha"
          ? m(msg("Alpha era in T3 Code"))
          : m(msg("T3 Code beta era"));
    return (
      <View layout={{ gap: 10, paddingTop: 24, paddingBottom: 24 }}>
        <Text fontSize={12} fontWeight="semibold" color={theme.primary}>
          {m(msg("YOUR T3 ERA"))}
        </Text>
        <Text fontSize={44} fontWeight="bold" color={theme.foreground}>
          {line1}
        </Text>
        <Text fontSize={44} fontWeight="bold" color={theme.primary}>
          {line2}
        </Text>
        {model.firstDay ? (
          <Text
            fontSize={17}
            fontWeight="medium"
            color={theme.foreground}
            layout={{ paddingTop: 12 }}
          >
            {m(msg`First saved thread · ${{ day: formatWrappedShortDate(model.firstDay) }}`)}
          </Text>
        ) : null}
        <Text fontSize={15} color={theme.secondary}>
          {subtitle}
        </Text>
      </View>
    );
  }

  if (slideId === "prompts") {
    return (
      <View layout={{ gap: 8, paddingTop: 24, paddingBottom: 24 }}>
        <Text fontSize={19} fontWeight="semibold" color={theme.secondary}>
          {m(msg("You sent"))}
        </Text>
        <Text fontSize={56} fontWeight="bold" color={theme.foreground}>
          {formatCount(model.prompts)}
        </Text>
        <Text fontSize={36} fontWeight="bold" color={theme.primary}>
          {m(msg("prompts"))}
        </Text>
        <Text fontSize={16} color={theme.secondary} layout={{ paddingTop: 10 }}>
          {model.machines === 1
            ? m(msg`${{ threads: formatCount(model.threads) }} threads · 1 machine`)
            : m(
                msg`${{ threads: formatCount(model.threads) }} threads · ${{ count: model.machines }} machines`,
              )}
        </Text>
      </View>
    );
  }

  if (slideId === "streak") {
    const bars = model.dailyBars.slice(-45);
    const maxCount = Math.max(1, ...bars.map((entry) => entry.count));
    return (
      <View layout={{ gap: 18, paddingTop: 16, paddingBottom: 16 }}>
        <View layout={{ gap: 6 }}>
          <Text fontSize={12} fontWeight="semibold" color={theme.primary}>
            {m(msg("ACTIVE DAYS"))}
          </Text>
          <Text fontSize={42} fontWeight="bold" color={theme.foreground}>
            {m(msg`${{ days: formatCount(model.activeDays) }} active days`)}
          </Text>
          {model.streak ? (
            <Text fontSize={16} color={theme.secondary}>
              {m(
                msg`${{ days: model.streak.length }}-day streak · ${{ span: formatWrappedStreakSpan(model.streak.start, model.streak.end) }}`,
              )}
            </Text>
          ) : null}
        </View>
        <View
          layout={{ padding: 16, gap: 12, borderWidth: 1 }}
          style={{
            background: theme.card,
            cornerRadius: 16,
            borderColor: theme.border,
          }}
        >
          <View layout={{ flexDirection: "row", alignItems: "flex-end", height: 112, gap: 2 }}>
            {bars.map((bar) => {
              const barHeight =
                bar.count > 0 ? Math.max(8, Math.round((bar.count / maxCount) * 112)) : 4;
              return (
                <View
                  key={bar.day}
                  layout={{ flex: 1, height: barHeight }}
                  style={{
                    background: bar.inStreak
                      ? theme.primary
                      : bar.count > 0
                        ? theme.muted
                        : theme.subtleStrong,
                    cornerRadius: 2,
                  }}
                />
              );
            })}
          </View>
          <View layout={{ flexDirection: "row", justifyContent: "space-between" }}>
            <Text fontSize={11} color={theme.secondary}>
              {formatWrappedShortDate(bars[0]?.day ?? model.firstDay)}
            </Text>
            <Text fontSize={11} color={theme.secondary}>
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
      <View layout={{ gap: 8, paddingTop: 24, paddingBottom: 24 }}>
        <Text fontSize={12} fontWeight="semibold" color={theme.primary}>
          {(isTied ? m(msg("Busiest days")) : m(msg("Busiest day"))).toLocaleUpperCase()}
        </Text>
        <Text fontSize={56} fontWeight="bold" color={theme.foreground}>
          {formatCount(model.busiestCount)}
        </Text>
        <Text fontSize={32} fontWeight="bold" color={theme.primary}>
          {isTied ? m(msg("runs each")) : m(msg("agent runs"))}
        </Text>
        <Text fontSize={16} color={theme.secondary} numberOfLines={0} layout={{ paddingTop: 8 }}>
          {model.busiestDays.length === 2
            ? m(
                msg`You hit the same high twice. ${{ first: formatWrappedLongDate(model.busiestDays[0] ?? null) }} and ${{ second: formatWrappedLongDate(model.busiestDays[1] ?? null) }}.`,
              )
            : model.busiestDays.length > 2
              ? model.busiestDays.map((day) => formatWrappedLongDate(day)).join(" · ")
              : m(
                  msg`Your biggest day of the year was ${{ day: formatWrappedLongDate(model.busiestDays[0] ?? null) }}.`,
                )}
        </Text>
      </View>
    );
  }

  if (slideId === "timing") {
    const maxHourly = Math.max(1, ...model.hourly);
    return (
      <View layout={{ gap: 18, paddingTop: 16, paddingBottom: 16 }}>
        <View layout={{ gap: 6 }}>
          <Text fontSize={12} fontWeight="semibold" color={theme.primary}>
            {m(msg("YOUR CODING PERSONALITY"))}
          </Text>
          <Text fontSize={40} fontWeight="bold" color={theme.foreground}>
            {`${timingHeadline(model.timing, m)}.`}
          </Text>
          <Text fontSize={17} fontWeight="semibold" color={theme.foreground}>
            {timingWindowText(model.timing, model.timingWindowCount, m)}
          </Text>
          <Text fontSize={15} color={theme.secondary}>
            {model.timing === "free-spirit"
              ? m(msg("No single peak"))
              : m(msg`Peak hour · ${{ hour: formatWrappedHour(model.peakHour) }}`)}
          </Text>
        </View>
        <View
          layout={{ padding: 16, gap: 12, borderWidth: 1 }}
          style={{
            background: theme.card,
            cornerRadius: 16,
            borderColor: theme.border,
          }}
        >
          <View layout={{ flexDirection: "row", alignItems: "flex-end", height: 100, gap: 3 }}>
            {HOURS_24.map((hour) => {
              const count = model.hourly[hour] ?? 0;
              const barHeight =
                model.timing === "free-spirit"
                  ? Math.max(36, Math.round((count / maxHourly) * 60))
                  : Math.max(5, Math.round((count / maxHourly) * 100));
              const isPeak = model.timing !== "free-spirit" && hour === model.peakHour;
              return (
                <View
                  key={`h-${hour}`}
                  layout={{ flex: 1, height: barHeight }}
                  style={{
                    background: isPeak ? theme.primary : theme.muted,
                    cornerRadius: 2,
                  }}
                />
              );
            })}
          </View>
          <View layout={{ flexDirection: "row", justifyContent: "space-between" }}>
            <Text fontSize={11} color={theme.secondary}>
              {formatWrappedHour(0)}
            </Text>
            <Text fontSize={11} color={theme.secondary}>
              {formatWrappedHour(12)}
            </Text>
            <Text fontSize={11} color={theme.secondary}>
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
      <View layout={{ gap: 18, paddingTop: 16, paddingBottom: 16 }}>
        <View layout={{ gap: 4 }}>
          <Text fontSize={12} fontWeight="semibold" color={theme.primary}>
            {(model.modelUsesTokens
              ? m(msg("Your lineup · tokens"))
              : m(msg("Your lineup · model turns"))
            ).toLocaleUpperCase()}
          </Text>
          <Text fontSize={40} fontWeight="bold" color={theme.foreground}>
            {modelHabitTitle(model.modelHabit, m)}
          </Text>
        </View>
        <View
          layout={{ padding: 16, gap: 14, borderWidth: 1 }}
          style={{
            background: theme.card,
            cornerRadius: 16,
            borderColor: theme.border,
          }}
        >
          {model.modelRows.map((row) => (
            <View key={row.key} layout={{ gap: 6 }}>
              <View layout={{ flexDirection: "row", justifyContent: "space-between", gap: 8 }}>
                <Text
                  fontSize={15}
                  fontWeight="semibold"
                  color={theme.foreground}
                  numberOfLines={1}
                >
                  {row.label ?? m(msg("Other models"))}
                </Text>
                <Text fontSize={13} fontWeight="semibold" color={theme.secondary}>
                  {`${formatModelVal(row.value)} · ${formatPercent(row.share)}`}
                </Text>
              </View>
              <View
                layout={{ height: 10 }}
                style={{ background: theme.subtleStrong, cornerRadius: 5 }}
              >
                <View
                  layout={{
                    height: 10,
                    width: `${Math.max(4, Math.round(row.share * 100))}%`,
                  }}
                  style={{
                    background:
                      row.barTone === "primary"
                        ? theme.primary
                        : row.barTone === "secondary"
                          ? theme.foreground
                          : theme.muted,
                    cornerRadius: 5,
                  }}
                />
              </View>
            </View>
          ))}
        </View>
      </View>
    );
  }

  const recapTitle = model.isShortHistory
    ? m(msg`My ${{ year: model.year }}`)
    : timingHeadline(model.timing, m);

  return (
    <View layout={{ gap: 18, paddingTop: 16, paddingBottom: 16 }}>
      <View layout={{ gap: 4 }}>
        <Text fontSize={36} fontWeight="bold" color={theme.foreground}>
          {recapTitle}
        </Text>
        <View layout={{ flexDirection: "row", alignItems: "baseline", gap: 8 }}>
          <Text fontSize={52} fontWeight="bold" color={theme.primary}>
            {formatCount(model.prompts)}
          </Text>
          <Text fontSize={22} fontWeight="bold" color={theme.foreground}>
            {m(msg("prompts"))}
          </Text>
        </View>
      </View>

      <View layout={{ gap: 10 }}>
        <View layout={{ flexDirection: "row", gap: 10 }}>
          <View
            layout={{ flex: 1, padding: 14, gap: 4, borderWidth: 1 }}
            style={{
              background: theme.card,
              cornerRadius: 16,
              borderColor: theme.border,
            }}
          >
            <Text fontSize={11} fontWeight="semibold" color={theme.secondary}>
              {m(msg("THREADS"))}
            </Text>
            <Text fontSize={26} fontWeight="bold" color={theme.foreground}>
              {formatCount(model.threads)}
            </Text>
          </View>
          <View
            layout={{ flex: 1, padding: 14, gap: 4, borderWidth: 1 }}
            style={{
              background: theme.card,
              cornerRadius: 16,
              borderColor: theme.border,
            }}
          >
            <Text fontSize={11} fontWeight="semibold" color={theme.secondary}>
              {m(msg("ACTIVE DAYS"))}
            </Text>
            <Text fontSize={26} fontWeight="bold" color={theme.foreground}>
              {formatCount(model.activeDays)}
            </Text>
          </View>
        </View>

        {!model.isShortHistory ? (
          <View layout={{ flexDirection: "row", gap: 10 }}>
            {model.topModelShort ? (
              <View
                layout={{ flex: 1, padding: 14, gap: 4, borderWidth: 1 }}
                style={{
                  background: theme.card,
                  cornerRadius: 16,
                  borderColor: theme.border,
                }}
              >
                <Text fontSize={11} fontWeight="semibold" color={theme.secondary}>
                  {m(msg("TOP MODEL"))}
                </Text>
                <Text fontSize={22} fontWeight="bold" color={theme.foreground} numberOfLines={1}>
                  {model.topModelShort}
                </Text>
              </View>
            ) : null}
            <View
              layout={{ flex: 1, padding: 14, gap: 4, borderWidth: 1 }}
              style={{
                background: theme.card,
                cornerRadius: 16,
                borderColor: theme.border,
              }}
            >
              <Text fontSize={11} fontWeight="semibold" color={theme.secondary}>
                {m(msg("PEAK HOUR"))}
              </Text>
              <Text fontSize={22} fontWeight="bold" color={theme.foreground}>
                {model.timing === "free-spirit"
                  ? m(msg("No single peak"))
                  : formatWrappedHour(model.peakHour)}
              </Text>
            </View>
          </View>
        ) : null}
      </View>

      <Button label={m(msg("Replay"))} tone="primary" onPress={onReplay} />
    </View>
  );
}

function WrappedLoadedRunner() {
  const theme = useTheme();
  const m = useMessages();
  const insets = useSafeArea("left", "right", "bottom");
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
      <View layout={{ padding: 20, gap: 12 }}>
        <Text fontSize={36} fontWeight="bold" color={theme.foreground}>
          {offlineCount === 1 ? m(msg("One machine")) : m(msg`${{ count: offlineCount }} machines`)}
        </Text>
        <Text fontSize={36} fontWeight="bold" color={theme.primary}>
          {anyFailedLeftOut ? m(msg("unavailable.")) : m(msg("offline."))}
        </Text>
        <Text fontSize={16} color={theme.secondary}>
          {m(msg`${{ ready: readyCount }} of ${{ total: totalCount }} machines ready.`)}
        </Text>
        <View layout={{ paddingTop: 12, gap: 10 }}>
          {connectedCount > 0 ? (
            <Button
              label={m(msg("View available stats"))}
              tone="primary"
              onPress={() => setIgnoredOffline(true)}
            />
          ) : null}
          <Button
            label={m(msg("Reconnect"))}
            tone={connectedCount > 0 ? "secondary" : "primary"}
            onPress={() => {
              for (const env of live.environments) {
                if (!env.isConnected || env.hasError) {
                  void runAtomCommand(
                    appAtomRegistry,
                    environmentCatalog.retryNow,
                    env.environmentId,
                  );
                }
              }
            }}
          />
        </View>
      </View>
    );
  }

  if (live.isPending || live.merged === null) {
    if (!live.isPending && totalCount > 0) {
      const deniedDiagnostics = live.environments.every(
        (env) => !env.isConnected || !env.canReadDiagnostics,
      );
      return (
        <View layout={{ padding: 20, gap: 10 }}>
          <Text fontSize={36} fontWeight="bold" color={theme.foreground}>
            {m(msg("Could not load"))}
          </Text>
          <Text fontSize={36} fontWeight="bold" color={theme.primary}>
            {m(msg("Wrapped."))}
          </Text>
          <Text fontSize={16} color={theme.secondary}>
            {deniedDiagnostics
              ? m(msg("Diagnostics access is required to view Wrapped."))
              : m(msg("Check your environment connection and try again."))}
          </Text>
        </View>
      );
    }
    return (
      <View layout={{ alignItems: "center", gap: 12, paddingTop: 200 }}>
        <ActivityIndicator />
        <Text fontSize={15} color={theme.secondary}>
          {m(msg("Reading your year..."))}
        </Text>
      </View>
    );
  }

  const model = buildWrappedStoryModel(live.merged);
  if (model.isEmpty) {
    return (
      <View layout={{ padding: 20, gap: 10 }}>
        <Text fontSize={36} fontWeight="bold" color={theme.foreground}>
          {m(msg("No prompts"))}
        </Text>
        <Text fontSize={36} fontWeight="bold" color={theme.primary}>
          {m(msg("yet."))}
        </Text>
        <Text fontSize={16} color={theme.secondary}>
          {m(msg("Start a thread to get going."))}
        </Text>
      </View>
    );
  }

  const slides = model.slideIds;
  const lastIndex = slides.length - 1;
  const activeIndex = Math.max(0, Math.min(lastIndex, index));
  const activeSlide = slides[activeIndex] ?? "cover";

  return (
    <View
      layout={{
        paddingTop: 12,
        paddingLeft: 20 + insets.left,
        paddingRight: 20 + insets.right,
        paddingBottom: 24 + insets.bottom,
        gap: 16,
      }}
    >
      <View layout={{ flexDirection: "row", gap: 6 }}>
        {slides.map((slideId, idx) => (
          <Pressable
            key={slideId}
            onPress={() => setIndex(idx)}
            layout={{ flex: 1, height: 5 }}
            style={{
              background: idx <= activeIndex ? theme.primary : theme.subtleStrong,
              cornerRadius: 3,
            }}
          />
        ))}
      </View>

      <View
        layout={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}
      >
        <Text fontSize={12} fontWeight="semibold" color={theme.secondary}>
          {m(msg`WRAPPED ${{ year: WRAPPED_YEAR }}`)}
        </Text>
        <Text fontSize={12} fontWeight="semibold" color={theme.secondary}>
          {`${String(activeIndex + 1).padStart(2, "0")} / ${String(slides.length).padStart(2, "0")}`}
        </Text>
      </View>

      <SlideContent slideId={activeSlide} model={model} onReplay={() => setIndex(0)} />

      {activeIndex < lastIndex ? (
        <View layout={{ flexDirection: "row", justifyContent: "space-between", paddingTop: 8 }}>
          <Button
            label={m(msg("Back"))}
            tone="text"
            disabled={activeIndex === 0}
            onPress={() => setIndex(Math.max(0, activeIndex - 1))}
          />
          <Button
            label={m(msg("Next"))}
            tone="primary"
            onPress={() => setIndex(Math.min(lastIndex, activeIndex + 1))}
          />
        </View>
      ) : null}
    </View>
  );
}

export function WrappedScreen() {
  const theme = useTheme();
  return (
    <>
      {/* The default leading-title bar lets content run under it; Settings and Usage pages use this one. */}
      {Platform.OS === "ios" ? <NavigationBar itemStyle="standard" /> : null}
      {/* One scroller for every state: UIKit insets the first one below the bar, and one swapped in later starts under it. */}
      <ScrollPage background={theme.screen}>
        <WrappedLaunch />
      </ScrollPage>
    </>
  );
}

function WrappedLaunch() {
  const theme = useTheme();
  const m = useMessages();
  const insets = useSafeArea("left", "right", "bottom");
  const machines = useWrappedMachines();
  const [started, setStarted] = useState(false);

  if (started) {
    return <WrappedLoadedRunner />;
  }

  const connected = machines.filter((machine) => machine.isConnected);
  return (
    <View
      layout={{
        paddingTop: 24,
        paddingLeft: 20 + insets.left,
        paddingRight: 20 + insets.right,
        paddingBottom: 24 + insets.bottom,
        gap: 16,
      }}
    >
      <View layout={{ gap: 4 }}>
        <Text fontSize={44} fontWeight="bold" color={theme.foreground}>
          T3 Code
        </Text>
        <Text fontSize={44} fontWeight="bold" color={theme.foreground}>
          {m(msg("Wrapped"))}
        </Text>
        <Text fontSize={44} fontWeight="bold" color={theme.primary}>
          {String(WRAPPED_YEAR)}
        </Text>
      </View>

      {machines.length > 0 ? (
        <View layout={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
          {machines.map((machine) => (
            <View
              key={machine.environmentId}
              layout={{
                flexDirection: "row",
                alignItems: "center",
                gap: 6,
                paddingLeft: 12,
                paddingRight: 12,
                paddingTop: 6,
                paddingBottom: 6,
                borderWidth: 1,
              }}
              style={{
                background: theme.card,
                cornerRadius: 999,
                borderColor: theme.border,
              }}
            >
              <View
                layout={{ width: 7, height: 7 }}
                style={{
                  background: machine.isConnected ? theme.online : theme.muted,
                  cornerRadius: 4,
                }}
              />
              <Text fontSize={13} color={theme.foreground} numberOfLines={1}>
                {machine.label}
              </Text>
            </View>
          ))}
        </View>
      ) : null}

      <View layout={{ paddingTop: 8 }}>
        <Button
          label={m(msg("Get my year"))}
          tone="primary"
          disabled={connected.length === 0}
          onPress={() => setStarted(true)}
        />
      </View>

      <Text fontSize={12} color={theme.secondary}>
        {connected.length === 0
          ? m(msg("CONNECT A T3 CODE SERVER TO START"))
          : connected.length === 1
            ? m(msg("1 MACHINE READY"))
            : m(msg`${{ count: connected.length }} MACHINES READY`)}
      </Text>
    </View>
  );
}
