import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { UsageProviderKind } from "@t3tools/contracts";
import { formatCount } from "@t3tools/shared/usageFormat";
import {
  buildWrappedStoryModel,
  formatWrappedHour,
  formatWrappedShortDate,
  formatWrappedStreakSpan,
  type WrappedStoryModel,
  type WrappedTimingVariant,
} from "@t3tools/shared/wrappedStoryModel";
import { msg } from "gt-i18n";
import { Platform } from "nitro-ui-core";
import { useState } from "react";
import { Text, View } from "nitro-ui-renderer";

import { type MessageResolver, useMessages } from "../../i18n/messages.ts";
import { environmentCatalog } from "../../state/environments.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { useWrapped, useWrappedMachines } from "../../state/wrapped.ts";
import { ActivityIndicator } from "../../ui/ActivityIndicator.tsx";
import { Button } from "../../ui/Button.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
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
} as const;

type ChapterId =
  | "origin"
  | "value"
  | "fleet"
  | "time"
  | "rhythm"
  | "models"
  | "leverage"
  | "finale";

interface ChapterSpec {
  readonly id: ChapterId;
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

function activeChaptersFor(model: WrappedStoryModel): readonly ChapterSpec[] {
  if (model.isUsageOnly) {
    return CHAPTERS.filter((c) => c.id === "value" || c.id === "models" || c.id === "finale");
  }
  return CHAPTERS.filter((c) => {
    if (c.id === "models" && model.horizonModels.length === 0) return false;
    if (c.id === "leverage" && model.toolCalls <= 0) return false;
    return true;
  });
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
    const barCount = Math.min(peakAgents, 26);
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
        {fanOut >= 2 ? (
          <Text fontSize={15} color={chapter.accent}>
            {m(msg`1→${{ count: fanOut }} from a single prompt`)}
          </Text>
        ) : null}
        <View
          layout={{
            flexDirection: "row",
            alignItems: "flex-end",
            height: 84,
            gap: 3,
            paddingTop: 16,
          }}
        >
          {Array.from({ length: barCount }, (_, i) => {
            const center = (barCount - 1) / 2;
            const norm = center > 0 ? 1 - Math.abs(i - center) / center : 1;
            const wave = 0.5 + 0.5 * Math.sin((norm * Math.PI) / 2);
            const h = Math.max(18, Math.round(wave * 68));
            return (
              <View
                key={`fleet-${i}`}
                layout={{ flex: 1, height: h }}
                style={{
                  background: i === Math.round(center) ? chapter.accent : chapter.ink,
                  cornerRadius: 3,
                }}
              />
            );
          })}
        </View>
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
    const top = model.horizonModels[0];
    return (
      <View layout={{ gap: 12, paddingTop: 16, paddingBottom: 16 }}>
        <Text fontSize={11} fontWeight="semibold" color={chapter.dim}>
          {m(msg("TOP MODEL"))}
        </Text>
        <Text fontSize={40} fontWeight="bold" color={modelColor(top?.provider ?? null, 0)}>
          {top?.name ?? model.topModelShort ?? "Claude"}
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
    return (
      <View layout={{ gap: 10, paddingTop: 16, paddingBottom: 16 }}>
        <Text fontSize={11} fontWeight="semibold" color={chapter.dim}>
          {m(msg("AGENT LEVERAGE"))}
        </Text>
        <Text fontSize={56} fontWeight="bold" color={chapter.ink}>
          {formatCount(model.toolCalls)}
        </Text>
        <Text fontSize={18} color={chapter.dim}>
          {m(msg("agent actions executed."))}
        </Text>
      </View>
    );
  }

  // Finale Bento Card
  const topModel = model.horizonModels[0];
  const heroValue =
    model.costUsd > 0 ? formatUsdHero(model.costUsd) : formatTokensCompact(model.totalTokens);

  return (
    <View layout={{ gap: 10, paddingTop: 6, paddingBottom: 20 }}>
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

      <View layout={{ flexDirection: "row", gap: 8 }}>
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
            {topModel?.name ?? model.topModelShort ?? "Claude"}
          </Text>
          <Text fontSize={12} color={PALETTE.paperInk}>
            {topModel ? m(msg`${{ pct: Math.round(topModel.pct) }}% of prompts`) : ""}
          </Text>
        </View>
      </View>

      <View layout={{ flexDirection: "row", gap: 8 }}>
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
      </View>

      <View
        layout={{ flexDirection: "row", justifyContent: "space-between", padding: 14 }}
        style={{ background: PALETTE.bone, cornerRadius: 14 }}
      >
        <Text fontSize={22} fontWeight="bold" color={PALETTE.paperInk}>
          {`${formatCount(model.prompts)} ${m(msg("prompts"))}`}
        </Text>
        <Text fontSize={22} fontWeight="bold" color={PALETTE.paperInk}>
          {`${formatCount(model.threads)} ${m(msg("threads"))}`}
        </Text>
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
  const [index, setIndex] = useState(0);

  const totalCount = live.environments.length;
  const connectedCount = live.environments.filter((env) => env.isConnected).length;
  const failedCount = live.environments.filter((env) => env.isConnected && env.hasError).length;
  const readyCount = connectedCount - failedCount;
  const leftOutCount = totalCount - connectedCount + (readyCount > 0 ? failedCount : 0);
  const anyFailedLeftOut = readyCount > 0 && failedCount > 0;

  if (leftOutCount > 0 && !ignoredOffline) {
    const offlineCount = leftOutCount;
    return (
      <View layout={{ flex: 1, padding: 20, gap: 12 }} style={{ background: PALETTE.ink }}>
        <Text fontSize={36} fontWeight="bold" color="#F4EFE6">
          {offlineCount === 1 ? m(msg("One machine")) : m(msg`${{ count: offlineCount }} machines`)}
        </Text>
        <Text fontSize={36} fontWeight="bold" color={PALETTE.indigo}>
          {anyFailedLeftOut ? m(msg("unavailable.")) : m(msg("offline."))}
        </Text>
        <Text fontSize={16} color="rgba(244,239,230,0.66)">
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
        <View layout={{ flex: 1, padding: 20, gap: 10 }} style={{ background: PALETTE.ink }}>
          <Text fontSize={36} fontWeight="bold" color="#F4EFE6">
            {m(msg("Could not load"))}
          </Text>
          <Text fontSize={36} fontWeight="bold" color={PALETTE.indigo}>
            {m(msg("Wrapped."))}
          </Text>
          <Text fontSize={16} color="rgba(244,239,230,0.66)">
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
        style={{ background: PALETTE.ink }}
      >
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
      <View layout={{ flex: 1, padding: 20, gap: 10 }} style={{ background: PALETTE.ink }}>
        <Text fontSize={36} fontWeight="bold" color="#F4EFE6">
          {m(msg("No prompts"))}
        </Text>
        <Text fontSize={36} fontWeight="bold" color={PALETTE.indigo}>
          {m(msg("yet."))}
        </Text>
        <Text fontSize={16} color="rgba(244,239,230,0.66)">
          {m(msg("Start a thread to get going."))}
        </Text>
      </View>
    );
  }

  const chapters = activeChaptersFor(model);
  const lastIndex = chapters.length - 1;
  const activeIndex = Math.max(0, Math.min(lastIndex, index));
  const chapter = chapters[activeIndex] ?? chapters[0]!;
  return (
    <View
      layout={{
        flex: 1,
        paddingLeft: insets.left + 20,
        paddingRight: insets.right + 20,
        paddingBottom: insets.bottom + 16,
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
  const m = useMessages();
  const insets = useSafeArea("left", "right", "bottom");
  const machines = useWrappedMachines();
  const [started, setStarted] = useState(false);

  const connected = machines.filter((machine) => machine.isConnected);
  const offline = machines.filter((machine) => !machine.isConnected);

  return (
    <View layout={{ flex: 1 }} style={{ background: PALETTE.ink }}>
      {Platform.OS === "ios" ? (
        <NavigationBar title={{ text: m(msg`Wrapped ${{ year: WRAPPED_YEAR }}`) }} />
      ) : null}

      {started ? (
        <WrappedLoadedRunner />
      ) : (
        <View
          layout={{
            flex: 1,
            justifyContent: "space-between",
            paddingLeft: insets.left + 24,
            paddingRight: insets.right + 24,
            paddingTop: 28,
            paddingBottom: insets.bottom + 24,
          }}
        >
          <View layout={{ gap: 6, paddingTop: 28 }}>
            <Text fontSize={26} fontWeight="semibold" color="#F4EFE6">
              {m(msg`Code Wrapped ${{ year: WRAPPED_YEAR }}`)}
            </Text>
            <Text fontSize={84} fontWeight="bold" color="#F4EFE6">
              T3
            </Text>
            <View layout={{ height: 2 }} style={{ background: PALETTE.indigo }} />
            <View layout={{ gap: 6, paddingTop: 18 }}>
              {machines.map((machine) => (
                <View
                  key={machine.environmentId}
                  layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}
                >
                  <View
                    layout={{ width: 8, height: 8 }}
                    style={{
                      background: machine.isConnected ? "#34D399" : "rgba(244,239,230,0.32)",
                      cornerRadius: 4,
                    }}
                  />
                  <Text
                    fontSize={15}
                    color={machine.isConnected ? "#F4EFE6" : "rgba(244,239,230,0.48)"}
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
