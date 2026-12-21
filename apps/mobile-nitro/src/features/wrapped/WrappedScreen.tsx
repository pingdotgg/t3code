import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { resolveProviderInstanceDisplayName } from "@t3tools/client-runtime/state/provider-instance-display";
import {
  saveUsageAccess,
  usageAccessReadsLabel,
  usagePromptKey,
} from "@t3tools/client-runtime/state/usage-access";
import type { EnvironmentId, UsageProviderKind } from "@t3tools/contracts";
import { wrappedUsageIntro, type WrappedPlayback } from "@t3tools/client-runtime/state/wrapped";
import { formatCount } from "@t3tools/shared/usageFormat";
import {
  buildWrappedStoryModel,
  formatWrappedHour,
  formatWrappedShortDate,
  formatWrappedStreakSpan,
  type WrappedStoryModel,
  type WrappedSlideId,
  type WrappedTimingVariant,
} from "@t3tools/shared/wrappedStoryModel";
import { msg } from "gt-i18n";
import { Platform } from "nitro-ui-core";
import { useState } from "react";
import { Text, View } from "nitro-ui-renderer";

import { type MessageResolver, useFormattingLocale, useMessages } from "../../i18n/messages.ts";
import { environmentCatalog } from "../../state/environments.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { ToggleRow } from "../settings/controls.tsx";
import { useWrapped } from "../../state/wrapped.ts";
import { ActivityIndicator } from "../../ui/ActivityIndicator.tsx";
import { Button } from "../../ui/Button.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useBottomInset } from "../../ui/bottomInsets.ts";
import { useSafeArea } from "../../ui/safeArea.ts";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";

const WRAPPED_YEAR = 2026;
const HOURS_24 = [
  0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23,
] as const;

const PALETTE = {
  ink: "#0B0D12",
  paper: "#F3F0E8",
  paperCream: "#F4F2EC",
  paperInk: "#0E1015",
  emerald: "#04392C",
  mint: "#6EE7B7",
  cobalt: "#153CC6",
  sky: "#7DE3FF",
  obsidian: "#0F1117",
  slate: "#13161F",
  finaleBg: "#191C25",
  finaleBgLight: "#E9E6DE",
  coral: "#FB7185",
  golden: "#FFF3E2",
  espresso: "#191412",
  sunset: "#EA580C",
  terracotta: "#C85A36",
  vermilion: "#BF1E0E",
  vermilionInk: "#FFF6EC",
  vermilionDark: "#160A08",
  bone: "#E8E3D8",
  indigo: "#818CF8",
  indigoLight: "#4F46E5",
} as const;

function wrappedBookendPalette(appearance: "light" | "dark") {
  if (appearance === "light") {
    return {
      bg: PALETTE.paper,
      ink: PALETTE.paperInk,
      dim: "rgba(14,16,21,0.64)",
      muted: "rgba(14,16,21,0.42)",
      dotOffline: "rgba(14,16,21,0.28)",
      accent: PALETTE.indigoLight,
    };
  }
  return {
    bg: PALETTE.ink,
    ink: "#F4EFE6",
    dim: "rgba(244,239,230,0.66)",
    muted: "rgba(244,239,230,0.48)",
    dotOffline: "rgba(244,239,230,0.32)",
    accent: PALETTE.indigo,
  };
}

interface ChapterSpec {
  readonly id: Exclude<WrappedSlideId, "cover">;
  readonly bg: string;
  readonly ink: string;
  readonly dim: string;
  readonly accent: string;
  readonly dark: boolean;
}

const CHAPTERS: readonly ChapterSpec[] = [
  {
    id: "origin",
    bg: PALETTE.paper,
    ink: PALETTE.paperInk,
    dim: "rgba(14,16,21,0.64)",
    accent: PALETTE.cobalt,
    dark: false,
  },
  {
    id: "value",
    bg: PALETTE.emerald,
    ink: "#F6F1E1",
    dim: "rgba(246,241,225,0.72)",
    accent: PALETTE.mint,
    dark: true,
  },
  {
    id: "fleet",
    bg: PALETTE.cobalt,
    ink: "#FFFFFF",
    dim: "rgba(255,255,255,0.78)",
    accent: PALETTE.sky,
    dark: true,
  },
  {
    id: "time",
    bg: PALETTE.obsidian,
    ink: "#FFFFFF",
    dim: "rgba(255,255,255,0.66)",
    accent: PALETTE.coral,
    dark: true,
  },
  {
    id: "rhythm",
    bg: PALETTE.golden,
    ink: PALETTE.espresso,
    dim: "rgba(25,20,18,0.66)",
    accent: PALETTE.sunset,
    dark: false,
  },
  {
    id: "models",
    bg: PALETTE.paperCream,
    ink: PALETTE.paperInk,
    dim: "rgba(14,16,21,0.64)",
    accent: PALETTE.terracotta,
    dark: false,
  },
  {
    id: "leverage",
    bg: PALETTE.vermilion,
    ink: PALETTE.vermilionInk,
    dim: "rgba(255,246,236,0.86)",
    accent: PALETTE.vermilionDark,
    dark: true,
  },
  {
    id: "finale",
    bg: PALETTE.finaleBg,
    ink: "#F5F6F8",
    dim: "rgba(245,246,248,0.62)",
    accent: "#E2E8F0",
    dark: true,
  },
];

function resolveLocalTimeZone(): string {
  return new Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

function modelColor(provider: UsageProviderKind | null, rank: number): string {
  if (provider === "claude") return rank === 0 ? PALETTE.terracotta : "#D4744B";
  if (provider === "antigravity") return "#2F5BFF";
  if (provider === "codex") return "#0E9F6E";
  if (provider === "cursor") return "#7C3AED";
  if (provider === "grok") return "#D97706";
  if (provider === "opencode" || provider === "pi" || provider === "muse") return "#0284C7";
  return "#7B8089";
}

function hourBarColor(hour: number): string {
  if (hour >= 15 && hour <= 19) return "#EA580C";
  if (hour >= 12 && hour <= 21) return "#BE123C";
  return "#5B21B6";
}

function formatUsdHero(usd: number): string {
  if (!Number.isFinite(usd) || usd <= 0) return "$0";
  if (usd >= 1_000_000) return `$${(usd / 1_000_000).toFixed(1)}M`;
  if (usd >= 100_000) return `$${Math.round(usd / 1_000)}K`;
  return `$${Math.round(usd).toLocaleString("en-US")}`;
}

function formatUsdCompact(usd: number): string {
  if (!Number.isFinite(usd) || usd <= 0) return "$0";
  if (usd >= 1_000_000) return `$${(usd / 1_000_000).toFixed(1)}M`;
  if (usd >= 1_000) return `$${(usd / 1_000).toFixed(1)}K`;
  return `$${Math.round(usd).toLocaleString("en-US")}`;
}

function formatTokensCompact(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return "0";
  if (tokens >= 1_000_000_000) return `${(tokens / 1_000_000_000).toFixed(1)}B`;
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}K`;
  return Math.round(tokens).toLocaleString("en-US");
}

function formatHoursHero(seconds: number): string {
  const safe = Math.max(0, Math.round(seconds));
  if (safe >= 3600) return `${Math.round(safe / 3600).toLocaleString("en-US")}h`;
  if (safe >= 60) return `${Math.max(1, Math.round(safe / 60))}m`;
  return `${safe}s`;
}

function formatDurationShort(seconds: number): string {
  const safe = Math.max(0, Math.round(seconds));
  const hours = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  if (hours > 0 && mins > 0) return `${hours}h ${mins}m`;
  if (hours > 0) return `${hours}h`;
  if (mins > 0) return `${mins}m`;
  return `${safe}s`;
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

function activeChaptersFor(
  model: WrappedStoryModel,
  appearance: "light" | "dark",
): readonly ChapterSpec[] {
  return model.slideIds.flatMap((id) =>
    CHAPTERS.filter((chapter) => chapter.id === id).map((chapter) =>
      chapter.id === "finale" && appearance === "light"
        ? {
            ...chapter,
            bg: PALETTE.finaleBgLight,
            ink: PALETTE.paperInk,
            dim: "rgba(14,16,21,0.62)",
            accent: PALETTE.indigoLight,
            dark: false,
          }
        : chapter,
    ),
  );
}

const FLEET_THREADS = [
  [0, 100],
  [8, 91],
  [3, 97],
  [14, 84],
  [22, 94],
  [5, 79],
  [18, 88],
  [11, 100],
  [2, 86],
  [16, 95],
] as const;

function FleetChart({ model }: { readonly model: WrappedStoryModel }) {
  const threads = FLEET_THREADS.slice(0, Math.max(1, model.peakConcurrentThreads));
  const subs = Math.min(14, model.peakConcurrentSubagents);
  const lanes = threads.flatMap(([start, end], group) => {
    const count = Math.floor(subs / threads.length) + (group < subs % threads.length ? 1 : 0);
    return [
      { key: `thread-${group}`, start, end, color: "#FFFFFF" },
      ...Array.from({ length: count }, (_, index) => {
        const spread = 4.5 * ((group + index) % 4);
        return {
          key: `sub-${group}-${index}`,
          start: 30 + spread,
          end: 72 + spread * 0.8,
          color: PALETTE.sky,
        };
      }),
    ];
  });
  const height = Math.min(11, Math.floor(112 / lanes.length));
  return (
    <View layout={{ gap: height, paddingVertical: 14, marginTop: 10 }}>
      <View
        layout={{ position: "absolute", left: "51%", width: "10%", top: 0, bottom: 0 }}
        style={{ background: "rgba(125,227,255,0.08)" }}
      />
      {lanes.map(({ key, start, end, color }) => (
        <View
          key={key}
          layout={{ height }}
          style={{ background: "rgba(255,255,255,0.06)", cornerRadius: height / 2 }}
        >
          <View
            layout={{ marginLeft: `${start}%`, width: `${end - start}%`, height }}
            style={{ background: color, cornerRadius: height / 2 }}
          />
        </View>
      ))}
      <View
        layout={{ position: "absolute", left: "56%", width: 2, top: 0, bottom: 0 }}
        style={{ background: PALETTE.sky }}
      />
    </View>
  );
}

function outputLabel(merged: boolean, m: MessageResolver) {
  return merged
    ? `${m(msg({ context: "navigation tab, pull requests" })`PRs`)} · ${m(msg({ context: "pull request state" })`Merged`)}`
    : m(msg({ context: "noun, page title for one workflow run" })`Run`);
}

function MonthlyChart({ model }: { readonly model: WrappedStoryModel }) {
  const m = useMessages();
  const locale = useFormattingLocale();
  const showPrs = model.monthlyOutput.some((month) => month.mergedPullRequests > 0);
  const values = model.monthlyOutput.map((month) =>
    showPrs ? month.mergedPullRequests : month.runs,
  );
  const first = values.findIndex((value) => value > 0);
  if (first < 0) return null;
  const last = values.findLastIndex((value) => value > 0);
  const start = Math.max(0, Math.min(first, last - 3));
  const visible = values.slice(start, Math.max(last + 1, start + 4));
  const max = Math.max(...visible);
  const best = model.mostProductiveMonthIndex;
  const peak = best !== null && values[best] === max ? best : values.indexOf(max);
  const label = new Intl.DateTimeFormat(locale, { month: visible.length > 7 ? "narrow" : "short" });
  const peakMonth = new Intl.DateTimeFormat(locale, { month: "long" }).format(
    new Date(model.year, peak, 1),
  );
  return (
    <View layout={{ gap: 12, marginTop: 18 }}>
      <Text fontSize={14} fontWeight="semibold" color={PALETTE.vermilionInk}>
        {`${peakMonth} · ${outputLabel(showPrs, m)} × ${formatCount(max, locale)}`}
      </Text>
      <View layout={{ flexDirection: "row", alignItems: "flex-end" }}>
        {visible.map((value, offset) => {
          const month = start + offset;
          const isPeak = month === peak;
          return (
            <View key={month} layout={{ flex: 1, alignItems: "center", gap: 8 }}>
              <View
                layout={{
                  width: "68%",
                  height: value ? Math.max(10, Math.round((136 * value) / max)) : 4,
                }}
                style={{
                  background: isPeak ? PALETTE.vermilionInk : PALETTE.vermilionDark,
                  opacity: isPeak ? 1 : value ? 0.78 : 0.24,
                }}
              />
              <Text
                fontSize={11}
                fontWeight={isPeak ? "bold" : "medium"}
                color={PALETTE.vermilionInk}
              >
                {label.format(new Date(model.year, month, 1))}
              </Text>
            </View>
          );
        })}
      </View>
    </View>
  );
}

function ModelTimeline({ model }: { readonly model: WrappedStoryModel }) {
  const m = useMessages();
  const locale = useFormattingLocale();
  const timeline = model.modelTimeline;
  const first = timeline[0]!.monthIndex;
  const last = timeline.at(-1)!.monthIndex;
  const [selection, setSelection] = useState<number | null>(null);
  const selected =
    selection !== null && selection >= first && selection <= last
      ? selection
      : timeline[Math.floor(timeline.length / 2)]!.monthIndex;
  const top = model.horizonModels[0];
  const annual = model.modelRows[0];
  const shortMonth = new Intl.DateTimeFormat(locale, { month: "short" });
  const percent = new Intl.NumberFormat(locale, { style: "percent" });
  const offsets = last - first < 3 ? [-1, 0, 1] : [-2, -1, 0, 1, 2];

  return (
    <View layout={{ gap: 24, paddingVertical: 16 }}>
      {top && annual ? (
        <View layout={{ gap: 6 }}>
          <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
            <View
              layout={{ width: 24, height: 8 }}
              style={{ background: top.color, cornerRadius: 4 }}
            />
            <Text fontSize={12} fontWeight="semibold" color={PALETTE.paperInk}>
              {`${m(msg("TOP MODEL"))} · ${model.year}`}
            </Text>
          </View>
          <Text fontSize={40} fontWeight="bold" color={PALETTE.paperInk} numberOfLines={0}>
            {top.name}
          </Text>
          <Text fontSize={32} fontWeight="bold" color={modelColor(top.provider, 0)}>
            {percent.format(annual.share)}
          </Text>
        </View>
      ) : null}
      <View>
        {offsets.map((offset) => {
          const month = selected + offset;
          if (month < first || month > last) return <View key={month} layout={{ height: 50 }} />;
          const entry = timeline.find((item) => item.monthIndex === month);
          const active = offset === 0;
          const size = active ? 17 : 15;
          return (
            <Pressable
              key={month}
              onPress={() => setSelection(month)}
              layout={{
                flexDirection: "row",
                alignItems: "center",
                gap: 8,
                minHeight: 50,
                paddingHorizontal: 12,
                paddingVertical: 6,
              }}
              style={{
                background: active ? PALETTE.bone : PALETTE.paperCream,
                cornerRadius: 12,
                opacity: active ? 1 : Math.abs(offset) === 1 ? 0.72 : 0.5,
              }}
            >
              <Text
                fontSize={14}
                fontWeight="semibold"
                color={PALETTE.paperInk}
                layout={{ width: 48 }}
              >
                {shortMonth.format(new Date(model.year, month, 1))}
              </Text>
              <Text
                fontSize={size}
                fontWeight={active ? "bold" : "medium"}
                color={entry?.color ?? PALETTE.paperInk}
                layout={{ flex: 1 }}
                numberOfLines={active ? 0 : 1}
              >
                {entry?.name ?? "–"}
              </Text>
              <Text fontSize={size} fontWeight="bold" color={PALETTE.paperInk} textAlign="end">
                {entry ? percent.format(entry.share) : "–"}
              </Text>
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}

function ChapterContent({
  chapter,
  model,
  onReplay,
}: {
  readonly chapter: ChapterSpec;
  readonly model: WrappedStoryModel;
  readonly onReplay: () => void;
}) {
  const m = useMessages();

  if (chapter.id === "origin") {
    if (!model.era) {
      return (
        <Text fontSize={40} fontWeight="bold" color={chapter.ink}>
          {model.topProjects[0]?.title}
        </Text>
      );
    }
    const line1 = model.era === "before-alpha" ? m(msg("Before")) : m(msg("Class of"));
    const line2 =
      model.era === "before-alpha"
        ? m(msg("alpha."))
        : model.era === "beta"
          ? m(msg("Beta."))
          : m(msg("Alpha."));
    const bars = model.dailyBars.slice(-40);
    const maxCount = Math.max(1, ...bars.map((b) => b.count));

    return (
      <View layout={{ gap: 12, paddingTop: 16, paddingBottom: 16 }}>
        <Text fontSize={11} fontWeight="semibold" color={chapter.accent}>
          {m(msg("YOUR T3 ERA"))}
        </Text>
        <Text fontSize={46} fontWeight="bold" color={chapter.ink}>
          {line1}
        </Text>
        <Text fontSize={46} fontWeight="bold" color={chapter.accent}>
          {line2}
        </Text>
        {model.firstDay ? (
          <Text fontSize={16} fontWeight="medium" color={chapter.ink} layout={{ paddingTop: 6 }}>
            {m(msg`First saved thread · ${{ day: formatWrappedShortDate(model.firstDay) }}`)}
          </Text>
        ) : null}
        {model.streak ? (
          <Text fontSize={14} color={chapter.accent}>
            {m(
              msg`${{ length: model.streak.length }}-day streak · ${{ span: formatWrappedStreakSpan(model.streak.start, model.streak.end) }}`,
            )}
          </Text>
        ) : null}
        <View
          layout={{
            flexDirection: "row",
            alignItems: "flex-end",
            height: 88,
            gap: 2,
            paddingTop: 20,
          }}
        >
          {bars.map((bar) => {
            const h = bar.count > 0 ? Math.max(6, Math.round((bar.count / maxCount) * 76)) : 3;
            return (
              <View
                key={bar.day}
                layout={{ flex: 1, height: h }}
                style={{
                  background: bar.inStreak
                    ? PALETTE.cobalt
                    : bar.count > 0
                      ? "rgba(14,16,21,0.34)"
                      : "rgba(14,16,21,0.10)",
                  cornerRadius: 2,
                }}
              />
            );
          })}
        </View>
      </View>
    );
  }

  if (chapter.id === "value") {
    const hasMoney = model.costUsd > 0;
    const hero = hasMoney ? formatUsdHero(model.costUsd) : formatTokensCompact(model.totalTokens);
    const cachePct = Math.round(Math.min(1, Math.max(0, model.cacheHitRate)) * 100);
    const billedPct = Math.max(8, Math.min(92, 100 - cachePct));

    return (
      <View layout={{ gap: 12, paddingTop: 16, paddingBottom: 16 }}>
        <Text fontSize={11} fontWeight="semibold" color={chapter.dim}>
          {hasMoney ? m(msg("API-EQUIVALENT VALUE")) : m(msg("TOKENS PROCESSED"))}
        </Text>
        <Text fontSize={56} fontWeight="bold" color={chapter.ink}>
          {hero}
        </Text>
        {hasMoney && model.totalTokens > 0 ? (
          <Text fontSize={16} color={chapter.dim}>
            {m(msg`${{ tokens: formatTokensCompact(model.totalTokens) }} tokens processed`)}
          </Text>
        ) : null}
        <View
          layout={{
            height: 58,
            borderWidth: 2,
            flexDirection: "row",
            alignItems: "center",
            overflow: "hidden",
            marginTop: 16,
          }}
          style={{ borderColor: PALETTE.paperCream, cornerRadius: 12 }}
        >
          <View
            layout={{ width: `${billedPct}%`, height: "100%" }}
            style={{ background: PALETTE.mint }}
          />
          <View layout={{ flex: 1, alignItems: "center" }}>
            <Text fontSize={15} fontWeight="semibold" color={PALETTE.mint}>
              {hasMoney
                ? m(msg`${{ amount: formatUsdCompact(model.cacheSavingsUsd) }} saved`)
                : m(msg`${{ pct: cachePct }}% cached`)}
            </Text>
          </View>
        </View>
      </View>
    );
  }

  if (chapter.id === "fleet") {
    const peakAgents = Math.max(1, model.peakConcurrentAgents);
    const fanOut = model.maxSubagentFanOut;
    return (
      <View layout={{ gap: 10, paddingTop: 16, paddingBottom: 16 }}>
        <Text fontSize={11} fontWeight="semibold" color={chapter.accent}>
          {m(msg("PEAK CONCURRENCY"))}
        </Text>
        <Text fontSize={68} fontWeight="bold" color={chapter.ink}>
          {String(peakAgents)}
        </Text>
        <Text fontSize={22} fontWeight="bold" color={chapter.ink}>
          {m(msg("agents running in parallel at your peak."))}
        </Text>
        <FleetChart model={model} />
        {fanOut >= 2 ? (
          <Text fontSize={15} color={chapter.accent}>
            {m(msg`1→${{ count: fanOut }} from a single prompt`)}
          </Text>
        ) : null}
        {model.worktreeThreads >= 2 ? (
          <Text fontSize={15} color={chapter.dim}>
            {`${m(msg("Worktrees"))} · ${formatCount(model.worktreeThreads)}`}
          </Text>
        ) : null}
        {model.liveSteers >= 2 ? (
          <Text fontSize={15} color={chapter.dim}>
            {`${m(msg("Steered the active turn"))} · ${formatCount(model.liveSteers)}×`}
          </Text>
        ) : null}
      </View>
    );
  }

  if (chapter.id === "time") {
    const hoursStr = formatHoursHero(model.activeAgentSeconds);
    const soloStr = formatDurationShort(model.longestTurnSeconds);
    return (
      <View layout={{ gap: 10, paddingTop: 16, paddingBottom: 16 }}>
        <Text fontSize={60} fontWeight="bold" color={chapter.ink}>
          {hoursStr}
        </Text>
        <Text fontSize={18} color={chapter.dim}>
          {m(msg("worked autonomously."))}
        </Text>
        <View layout={{ flexDirection: "row", gap: 20, paddingTop: 18 }}>
          <View layout={{ gap: 2 }}>
            <Text fontSize={24} fontWeight="bold" color={chapter.ink}>
              {soloStr}
            </Text>
            <Text fontSize={11} color={chapter.dim}>
              {m(msg("LONGEST SOLO"))}
            </Text>
          </View>
          <View layout={{ gap: 2 }}>
            <Text fontSize={24} fontWeight="bold" color={chapter.accent}>
              {`${formatCount(model.interruptedRuns)}×`}
            </Text>
            <Text fontSize={11} color={chapter.dim}>
              {m(msg("STOP PRESSED"))}
            </Text>
          </View>
        </View>
      </View>
    );
  }

  if (chapter.id === "rhythm") {
    const maxHourly = Math.max(1, ...model.hourly);
    return (
      <View layout={{ gap: 12, paddingTop: 16, paddingBottom: 16 }}>
        <Text fontSize={11} fontWeight="semibold" color={chapter.accent}>
          {m(msg("YOUR CODING PERSONALITY"))}
        </Text>
        <Text fontSize={44} fontWeight="bold" color={chapter.ink}>
          {`${timingHeadline(model.timing, m)}.`}
        </Text>
        <Text fontSize={16} fontWeight="semibold" color={chapter.accent}>
          {m(msg`Peak hour · ${{ hour: formatWrappedHour(model.peakHour) }}`)}
        </Text>
        <View
          layout={{
            flexDirection: "row",
            alignItems: "flex-end",
            height: 92,
            gap: 2,
            paddingTop: 16,
          }}
        >
          {HOURS_24.map((hour) => {
            const count = model.hourly[hour] ?? 0;
            const h = Math.max(6, Math.round((count / maxHourly) * 80));
            return (
              <View
                key={`h-${hour}`}
                layout={{ flex: 1, height: h }}
                style={{ background: hourBarColor(hour), cornerRadius: 2 }}
              />
            );
          })}
        </View>
      </View>
    );
  }

  if (chapter.id === "models") {
    if (model.modelTimeline.length >= 2) return <ModelTimeline model={model} />;
    const top = model.horizonModels[0];
    return (
      <View layout={{ gap: 12, paddingTop: 16, paddingBottom: 16 }}>
        <Text fontSize={11} fontWeight="semibold" color={chapter.dim}>
          {m(msg("TOP MODEL"))}
        </Text>
        <Text fontSize={40} fontWeight="bold" color={modelColor(top?.provider ?? null, 0)}>
          {top?.name ?? model.topModelShort ?? "–"}
        </Text>
        <View layout={{ flexDirection: "row", height: 12, gap: 3, paddingTop: 8 }}>
          {model.horizonModels.slice(0, 5).map((entry, idx) => (
            <View
              key={`${entry.provider ?? "other"}-${entry.name}`}
              layout={{ flex: Math.max(4, Math.round(entry.pct)), height: 12 }}
              style={{ background: modelColor(entry.provider, idx), cornerRadius: 4 }}
            />
          ))}
        </View>
        <View layout={{ gap: 8, paddingTop: 12 }}>
          {model.horizonModels.slice(0, 5).map((entry, idx) => (
            <View
              key={`${entry.provider ?? "other"}-${entry.name}`}
              layout={{ flexDirection: "row", justifyContent: "space-between" }}
            >
              <Text fontSize={15} fontWeight="semibold" color={modelColor(entry.provider, idx)}>
                {entry.name}
              </Text>
              <Text fontSize={14} fontWeight="bold" color={chapter.ink}>
                {`${Math.round(entry.pct)}%`}
              </Text>
            </View>
          ))}
        </View>
      </View>
    );
  }

  if (chapter.id === "leverage") {
    const hasPrs = model.mergedPullRequests > 0;
    const showActions = !hasPrs && model.toolCalls > 0;
    const showLines = !hasPrs && !showActions && model.runs === 0;
    return (
      <View layout={{ gap: 10, paddingTop: 16, paddingBottom: 16 }}>
        <Text fontSize={11} fontWeight="semibold" color={chapter.dim}>
          {m(msg("AGENT LEVERAGE"))}
        </Text>
        <Text fontSize={56} fontWeight="bold" color={chapter.ink}>
          {showLines
            ? `+${formatCount(model.linesAdded)} / −${formatCount(model.linesDeleted)}`
            : hasPrs || showActions
              ? formatCount(model.mergedPullRequests || model.toolCalls)
              : `${formatCount(model.runs)}×`}
        </Text>
        <Text fontSize={18} color={chapter.dim}>
          {showLines
            ? m(msg("Lines changed"))
            : showActions
              ? m(msg("agent actions executed."))
              : outputLabel(hasPrs, m)}
        </Text>
        <MonthlyChart model={model} />
      </View>
    );
  }

  // Finale Bento Card
  const topModel = model.horizonModels[0];
  const heroValue =
    model.costUsd > 0 ? formatUsdHero(model.costUsd) : formatTokensCompact(model.totalTokens);

  return (
    <View layout={{ gap: 10, paddingTop: 6, paddingBottom: 20 }}>
      {model.slideIds.includes("value") ? (
        <View
          layout={{ padding: 16, gap: 4 }}
          style={{ background: PALETTE.emerald, cornerRadius: 14 }}
        >
          <Text fontSize={10} fontWeight="semibold" color="rgba(246,241,225,0.72)">
            {model.costUsd > 0 ? m(msg("API-EQUIVALENT VALUE")) : m(msg("TOKENS PROCESSED"))}
          </Text>
          <Text fontSize={40} fontWeight="bold" color={PALETTE.paperCream}>
            {heroValue}
          </Text>
          {model.costUsd > 0 && model.cacheSavingsUsd > 0 ? (
            <Text fontSize={13} fontWeight="semibold" color={PALETTE.mint}>
              {m(msg`${{ amount: formatUsdCompact(model.cacheSavingsUsd) }} saved`)}
            </Text>
          ) : null}
        </View>
      ) : null}

      <View layout={{ flexDirection: "row", gap: 8 }}>
        {model.slideIds.includes("fleet") ? (
          <View
            layout={{ flex: 1, padding: 14, gap: 4 }}
            style={{ background: PALETTE.cobalt, cornerRadius: 14 }}
          >
            <Text fontSize={32} fontWeight="bold" color="#FFFFFF">
              {String(Math.max(1, model.peakConcurrentAgents))}
            </Text>
            <Text fontSize={12} fontWeight="semibold" color="#FFFFFF">
              {m(msg("Peak agents"))}
            </Text>
          </View>
        ) : null}
        {model.slideIds.includes("models") ? (
          <View
            layout={{ flex: 1, padding: 14, gap: 4 }}
            style={{ background: PALETTE.paperCream, cornerRadius: 14 }}
          >
            <Text
              fontSize={20}
              fontWeight="bold"
              color={modelColor(topModel?.provider ?? null, 0)}
              numberOfLines={1}
            >
              {topModel?.name ?? model.topModelShort ?? "–"}
            </Text>
            <Text fontSize={12} color={PALETTE.paperInk}>
              {topModel ? m(msg`${{ pct: Math.round(topModel.pct) }}% of prompts`) : ""}
            </Text>
          </View>
        ) : null}
      </View>

      <View layout={{ flexDirection: "row", gap: 8 }}>
        {model.slideIds.includes("time") ? (
          <View
            layout={{ flex: 1, padding: 14, gap: 4 }}
            style={{ background: PALETTE.slate, cornerRadius: 14 }}
          >
            <Text fontSize={28} fontWeight="bold" color="#FFFFFF">
              {formatHoursHero(model.activeAgentSeconds)}
            </Text>
            <Text fontSize={11} color="rgba(255,255,255,0.72)">
              {`${formatDurationShort(model.longestTurnSeconds)} solo`}
            </Text>
          </View>
        ) : null}
        {model.slideIds.includes("rhythm") ? (
          <View
            layout={{ flex: 1, padding: 14, gap: 4 }}
            style={{ background: PALETTE.golden, cornerRadius: 14 }}
          >
            <Text fontSize={18} fontWeight="bold" color={PALETTE.espresso} numberOfLines={1}>
              {timingHeadline(model.timing, m)}
            </Text>
            <Text fontSize={12} fontWeight="semibold" color={PALETTE.sunset}>
              {formatWrappedHour(model.peakHour)}
            </Text>
          </View>
        ) : null}
      </View>

      <View
        layout={{ flexDirection: "row", justifyContent: "space-between", padding: 14 }}
        style={{ background: PALETTE.bone, cornerRadius: 14 }}
      >
        {model.prompts > 0 ? (
          <Text fontSize={22} fontWeight="bold" color={PALETTE.paperInk}>
            {`${formatCount(model.prompts)} ${m(msg("prompts"))}`}
          </Text>
        ) : null}
        {model.threads > 0 ? (
          <Text fontSize={22} fontWeight="bold" color={PALETTE.paperInk}>
            {`${formatCount(model.threads)} ${m(msg("threads"))}`}
          </Text>
        ) : null}
      </View>

      <Button label={m(msg("Replay"))} tone="primary" onPress={onReplay} />
    </View>
  );
}

function WrappedUsageQuestion({
  playback,
  onContinue,
}: {
  readonly playback: WrappedPlayback;
  readonly onContinue: (playback: WrappedPlayback) => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const [declined, setDeclined] = useState<ReadonlySet<string>>(() => new Set());
  const [saving, setSaving] = useState(false);
  const [failedGrants, setFailedGrants] = useState<ReadonlySet<EnvironmentId> | null>(null);
  const { prompts } = playback;
  const answer = async (allowSelected: boolean | null) => {
    setSaving(true);
    if (allowSelected === null) {
      onContinue(await playback.continueWith(failedGrants ?? new Set()));
      return;
    }
    const { failure, grants } = await saveUsageAccess({
      prompts,
      declined,
      allowSelected,
      onlyUnanswered: true,
      configFor: (environmentId) =>
        appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId)),
      mutate: (target) =>
        runAtomCommand(appAtomRegistry, serverEnvironment.mutateProviderInstance, target, {
          reportFailure: false,
          reportDefect: false,
        }),
    });
    if (failure !== undefined) {
      setSaving(false);
      setFailedGrants(grants);
      return;
    }
    onContinue(await playback.continueWith(grants));
  };
  return (
    <View layout={{ flex: 1, padding: 20 }} style={{ background: theme.screen }}>
      <ScrollPage gap={16}>
        <Text fontSize={24} fontWeight="bold" color={theme.foreground}>
          {m(msg("Show agent usage?"))}
        </Text>
        <Text fontSize={16} color={theme.secondary}>
          {m(wrappedUsageIntro)}
        </Text>
        <Text fontSize={15} color={theme.secondary}>
          {m(msg("T3 Code reads these from each agent, system-wide. Pick which agents to allow."))}
        </Text>
        {prompts.map((prompt) => {
          const key = usagePromptKey(prompt);
          const provider = appAtomRegistry
            .get(serverEnvironment.configValueAtom(prompt.environmentId))
            ?.providers.find((p) => p.instanceId === prompt.instanceId);
          return (
            <ToggleRow
              key={key}
              title={resolveProviderInstanceDisplayName(provider ?? prompt)}
              description={`${prompt.environmentLabel} · ${usageAccessReadsLabel(prompt.driver, m)}`}
              disabled={saving}
              value={!declined.has(key)}
              onChange={(checked) =>
                setDeclined((current) => {
                  const next = new Set(current);
                  if (checked) next.delete(key);
                  else next.add(key);
                  return next;
                })
              }
            />
          );
        })}
        {failedGrants ? (
          <Text fontSize={15} color={theme.danger}>
            {m(msg("Could not save usage access"))}
          </Text>
        ) : null}
        {saving ? <ActivityIndicator /> : null}
        <Button
          label={m(msg("Allow"))}
          fullWidth
          tone="primary"
          disabled={saving || declined.size === prompts.length}
          onPress={() => void answer(true)}
        />
        <Button
          label={m(msg("Don't allow"))}
          fullWidth
          disabled={saving}
          onPress={() => void answer(false)}
        />
        <Button
          label={m(msg("Skip"))}
          fullWidth
          tone="text"
          disabled={saving}
          onPress={() => void answer(null)}
        />
      </ScrollPage>
    </View>
  );
}

function WrappedLoadedRunner({ live }: { readonly live: ReturnType<typeof useWrapped> }) {
  const theme = useTheme();
  const shell = wrappedBookendPalette(theme.appearance);
  const m = useMessages();
  const insets = useSafeArea("left", "right");
  const bottomInset = useBottomInset();
  const [playback, setPlayback] = useState<WrappedPlayback | null>(null);
  const [ignoredOffline, setIgnoredOffline] = useState(false);
  const [index, setIndex] = useState(0);

  const totalCount = live.environments.length;
  const connectedCount = live.environments.filter((env) => env.isConnected).length;
  const failedCount = live.environments.filter((env) => env.isConnected && env.hasError).length;
  const readyCount = connectedCount - failedCount;
  const leftOutCount = totalCount - connectedCount + (readyCount > 0 ? failedCount : 0);
  const anyFailedLeftOut = readyCount > 0 && failedCount > 0;

  if (!playback && !live.isPending && leftOutCount > 0 && !ignoredOffline) {
    const offlineCount = leftOutCount;
    return (
      <View layout={{ flex: 1, padding: 20, gap: 12 }} style={{ background: shell.bg }}>
        <Text fontSize={36} fontWeight="bold" color={shell.ink}>
          {offlineCount === 1 ? m(msg("One machine")) : m(msg`${{ count: offlineCount }} machines`)}
        </Text>
        <Text fontSize={36} fontWeight="bold" color={shell.accent}>
          {anyFailedLeftOut ? m(msg("unavailable.")) : m(msg("offline."))}
        </Text>
        <Text fontSize={16} color={shell.dim}>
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

  if (!playback && !live.playback) {
    if (!live.isPending && totalCount > 0) {
      const deniedDiagnostics = live.environments.every(
        (env) => !env.isConnected || !env.canReadDiagnostics,
      );
      return (
        <View layout={{ flex: 1, padding: 20, gap: 10 }} style={{ background: shell.bg }}>
          <Text fontSize={36} fontWeight="bold" color={shell.ink}>
            {m(msg("Could not load"))}
          </Text>
          <Text fontSize={36} fontWeight="bold" color={shell.accent}>
            {m(msg("Wrapped."))}
          </Text>
          <Text fontSize={16} color={shell.dim}>
            {deniedDiagnostics
              ? m(msg("Diagnostics access is required to view Wrapped."))
              : m(msg("Check your environment connection and try again."))}
          </Text>
        </View>
      );
    }
    return (
      <View
        layout={{ flex: 1, alignItems: "center", gap: 12, paddingTop: 200 }}
        style={{ background: shell.bg }}
      >
        <ActivityIndicator />
        <Text fontSize={15} color={shell.dim}>
          {m(msg("Reading your year..."))}
        </Text>
      </View>
    );
  }

  if (!playback) {
    setPlayback(live.playback);
    return null;
  }
  if (playback.prompts.length > 0) {
    return <WrappedUsageQuestion playback={playback} onContinue={setPlayback} />;
  }
  const model = buildWrappedStoryModel(playback.summary);
  if (model.isEmpty) {
    return (
      <View layout={{ flex: 1, padding: 20, gap: 10 }} style={{ background: shell.bg }}>
        <Text fontSize={36} fontWeight="bold" color={shell.ink}>
          {m(msg("No prompts"))}
        </Text>
        <Text fontSize={36} fontWeight="bold" color={shell.accent}>
          {m(msg("yet."))}
        </Text>
        <Text fontSize={16} color={shell.dim}>
          {m(msg("Start a thread to get going."))}
        </Text>
      </View>
    );
  }

  const chapters = activeChaptersFor(model, theme.appearance);
  const lastIndex = chapters.length - 1;
  const activeIndex = Math.max(0, Math.min(lastIndex, index));
  const chapter = chapters[activeIndex] ?? chapters[0]!;
  return (
    <View
      layout={{
        flex: 1,
        paddingLeft: insets.left + 20,
        paddingRight: insets.right + 20,
        paddingBottom: bottomInset + 16,
        paddingTop: 14,
        gap: 12,
      }}
      style={{ background: chapter.bg }}
    >
      <View
        layout={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}
      >
        <Text fontSize={17} fontWeight="bold" color={chapter.ink}>
          T3 Code
        </Text>
        <Text fontSize={17} fontWeight="semibold" color={chapter.ink}>
          {m(msg`Wrapped ${{ year: WRAPPED_YEAR }}`)}
        </Text>
      </View>

      <View layout={{ flex: 1 }}>
        <ScrollPage paddingTop={0} paddingBottom={20}>
          <ChapterContent chapter={chapter} model={model} onReplay={() => setIndex(0)} />
        </ScrollPage>
      </View>

      <View layout={{ flexDirection: "row", justifyContent: "center", gap: 14 }}>
        <Button
          label="‹"
          tone="secondary"
          disabled={activeIndex === 0}
          onPress={() => setIndex(Math.max(0, activeIndex - 1))}
        />
        <Button
          label={activeIndex === lastIndex ? "↻" : "›"}
          tone="primary"
          onPress={() => {
            if (activeIndex === lastIndex) {
              setIndex(0);
            } else {
              setIndex(Math.min(lastIndex, activeIndex + 1));
            }
          }}
        />
      </View>
    </View>
  );
}

export function WrappedScreen() {
  const theme = useTheme();
  const shell = wrappedBookendPalette(theme.appearance);
  const m = useMessages();
  const insets = useSafeArea("left", "right");
  const bottomInset = useBottomInset();
  const live = useWrapped(WRAPPED_YEAR, resolveLocalTimeZone());
  const seenLabels = new Map<string, (typeof live.environments)[number]>();
  for (const machine of live.environments) {
    const key = machine.label.trim().toLowerCase();
    const existing = seenLabels.get(key);
    const rank = (e: typeof machine) => (e.summary !== null ? 3 : e.isConnected ? 2 : 1);
    if (!existing || rank(machine) > rank(existing)) {
      seenLabels.set(key, machine);
    }
  }
  const machines = Array.from(seenLabels.values()).sort(
    (a, b) => a.label.trim().length - b.label.trim().length || a.label.localeCompare(b.label),
  );
  const [started, setStarted] = useState(false);

  const connected = machines.filter((machine) => machine.isConnected);
  const offline = machines.filter((machine) => !machine.isConnected);

  return (
    <View layout={{ flex: 1 }} style={{ background: shell.bg }}>
      {Platform.OS === "ios" ? (
        <NavigationBar title={{ text: m(msg`Wrapped ${{ year: WRAPPED_YEAR }}`) }} />
      ) : null}

      {started ? (
        <WrappedLoadedRunner live={live} />
      ) : (
        <View
          layout={{
            flex: 1,
            justifyContent: "space-between",
            paddingLeft: insets.left + 24,
            paddingRight: insets.right + 24,
            paddingTop: 28,
            paddingBottom: bottomInset + 24,
          }}
        >
          <View layout={{ gap: 6, paddingTop: 28 }}>
            <Text fontSize={26} fontWeight="semibold" color={shell.ink}>
              {m(msg`Code Wrapped ${{ year: WRAPPED_YEAR }}`)}
            </Text>
            <Text fontSize={84} fontWeight="bold" color={shell.ink}>
              T3
            </Text>
            <View layout={{ height: 2 }} style={{ background: shell.accent }} />
            <View layout={{ gap: 6, paddingTop: 18 }}>
              {machines.map((machine) => (
                <View
                  key={machine.environmentId}
                  layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}
                >
                  <View
                    layout={{ width: 8, height: 8 }}
                    style={{
                      background: machine.isConnected ? "#34D399" : shell.dotOffline,
                      cornerRadius: 4,
                    }}
                  />
                  <Text
                    fontSize={15}
                    color={machine.isConnected ? shell.ink : shell.muted}
                    numberOfLines={1}
                  >
                    {machine.label}
                  </Text>
                </View>
              ))}
            </View>
          </View>

          <View layout={{ gap: 10 }}>
            {offline.length > 0 ? (
              <Button
                label={m(msg("Reconnect"))}
                tone="secondary"
                onPress={() => {
                  for (const machine of offline) {
                    void runAtomCommand(
                      appAtomRegistry,
                      environmentCatalog.retryNow,
                      machine.environmentId,
                    );
                  }
                }}
              />
            ) : null}
            <Button
              label={m(msg("Get my year"))}
              tone="primary"
              disabled={connected.length === 0}
              onPress={() => setStarted(true)}
            />
          </View>
        </View>
      )}
    </View>
  );
}
