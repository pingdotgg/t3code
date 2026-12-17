import type { UsageProviderKind } from "@t3tools/contracts";
import { formatCount } from "@t3tools/shared/usageFormat";
import {
  formatWrappedHour,
  formatWrappedShortDate,
  type WrappedStoryModel,
} from "@t3tools/shared/wrappedStoryModel";
import { T, useGT, Var } from "gt-react-native";
import { View } from "react-native";
import Svg, { Circle, Defs, G, Line, LinearGradient, Path, Rect, Stop } from "react-native-svg";

import { AppText as Text } from "../../components/ui/AppText";

export const T3_WORDMARK_PATH =
  "M33.4509 93V47.56H15.5309V37H64.3309V47.56H46.4109V93H33.4509ZM86.7253 93.96C82.832 93.96 78.9653 93.4533 75.1253 92.44C71.2853 91.3733 68.032 89.88 65.3653 87.96L70.4053 78.04C72.5386 79.5867 75.0186 80.8133 77.8453 81.72C80.672 82.6267 83.5253 83.08 86.4053 83.08C89.6586 83.08 92.2186 82.44 94.0853 81.16C95.952 79.88 96.8853 78.12 96.8853 75.88C96.8853 73.7467 96.0586 72.0667 94.4053 70.84C92.752 69.6133 90.0853 69 86.4053 69H80.4853V60.44L96.0853 42.76L97.5253 47.4H68.1653V37H107.365V45.4L91.8453 63.08L85.2853 59.32H89.0453C95.9253 59.32 101.125 60.8667 104.645 63.96C108.165 67.0533 109.925 71.0267 109.925 75.88C109.925 79.0267 109.099 81.9867 107.445 84.76C105.792 87.48 103.259 89.6933 99.8453 91.4C96.432 93.1067 92.0586 93.96 86.7253 93.96Z";

export const PALETTE = {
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

type Stops = readonly (readonly [number, string])[];

const DAY_HUE: Stops = [
  [0, "#4C1D95"],
  [0.42, "#5B21B6"],
  [0.6, "#BE123C"],
  [0.715, "#EA580C"],
  [0.775, "#FBBF24"],
  [0.85, "#EA580C"],
  [0.93, "#BE123C"],
  [1, "#4C1D95"],
];

const HOURS_24 = [
  0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23,
] as const;

const VESSEL_TICKS = [1, 2, 3, 4, 5, 6, 7, 8, 9] as const;
const RULER_TICKS = [
  { id: "h0", label: "0H" },
  { id: "h6", label: "6H" },
  { id: "h12", label: "12H" },
  { id: "h18", label: "18H" },
  { id: "h24", label: "24H" },
] as const;
const DAY_TICKS = [
  { id: "d0", label: "12A" },
  { id: "d6", label: "6A" },
  { id: "d12", label: "12P" },
  { id: "d18", label: "6P" },
  { id: "d23", label: "11P" },
] as const;

function clamp(lo: number, v: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

function rgbOf(hex: string): [number, number, number] {
  const v = hex.replace("#", "");
  return [
    Number.parseInt(v.slice(0, 2), 16),
    Number.parseInt(v.slice(2, 4), 16),
    Number.parseInt(v.slice(4, 6), 16),
  ];
}

export function mixDayHue(t: number, alpha = 1): string {
  const x = clamp(0, t, 1);
  let lo = DAY_HUE[0]!;
  let hi = DAY_HUE[DAY_HUE.length - 1]!;
  for (let i = 0; i < DAY_HUE.length - 1; i++) {
    if (x >= DAY_HUE[i]![0] && x <= DAY_HUE[i + 1]![0]) {
      lo = DAY_HUE[i]!;
      hi = DAY_HUE[i + 1]!;
      break;
    }
  }
  const span = hi[0] - lo[0] || 1;
  const f = (x - lo[0]) / span;
  const a = rgbOf(lo[1]);
  const b = rgbOf(hi[1]);
  const r = Math.round(a[0] + (b[0] - a[0]) * f);
  const g = Math.round(a[1] + (b[1] - a[1]) * f);
  const bl = Math.round(a[2] + (b[2] - a[2]) * f);
  return `rgba(${r},${g},${bl},${alpha})`;
}

export function graphicModelInk(
  provider: UsageProviderKind | null,
  rank: number,
): readonly [string, string] {
  if (provider === "claude") {
    return rank === 0 ? [PALETTE.terracotta, PALETTE.terracotta] : ["#E9A07C", "#D4744B"];
  }
  if (provider === "antigravity") return ["#2F5BFF", "#2F5BFF"];
  if (provider === "codex") return ["#0E9F6E", "#0B8A5F"];
  if (provider === "cursor") return ["#7C3AED", "#6D28D9"];
  if (provider === "grok") return ["#D97706", "#B45309"];
  if (provider === "opencode" || provider === "pi" || provider === "muse") {
    return ["#0284C7", "#0369A1"];
  }
  return ["#9A9EA6", "#7B8089"];
}

export function formatCurrencyHero(usd: number): string {
  if (!Number.isFinite(usd) || usd <= 0) return "$0";
  if (usd >= 1_000_000) return `$${(usd / 1_000_000).toFixed(1)}M`;
  if (usd >= 100_000) return `$${Math.round(usd / 1_000)}K`;
  return `$${Math.round(usd).toLocaleString("en-US")}`;
}

export function formatCurrencyCompact(usd: number): string {
  if (!Number.isFinite(usd) || usd <= 0) return "$0";
  if (usd >= 1_000_000) return `$${(usd / 1_000_000).toFixed(1)}M`;
  if (usd >= 1_000) return `$${(usd / 1_000).toFixed(1)}K`;
  return `$${Math.round(usd).toLocaleString("en-US")}`;
}

export function formatTokensCompact(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return "0";
  if (tokens >= 1_000_000_000) return `${(tokens / 1_000_000_000).toFixed(1)}B`;
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}K`;
  return Math.round(tokens).toLocaleString("en-US");
}

export function formatHoursHero(seconds: number): string {
  const safe = Math.max(0, Math.round(seconds));
  if (safe >= 3600) return `${Math.round(safe / 3600).toLocaleString("en-US")}h`;
  if (safe >= 60) return `${Math.max(1, Math.round(safe / 60))}m`;
  return `${safe}s`;
}

export function formatDurationShort(seconds: number): string {
  const safe = Math.max(0, Math.round(seconds));
  const hours = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  if (hours > 0 && mins > 0) return `${hours}h ${mins}m`;
  if (hours > 0) return `${hours}h`;
  if (mins > 0) return `${mins}m`;
  return `${safe}s`;
}

export function formatMinuteLabel(minute: number | null, fallbackHour: number): string {
  const total = minute ?? fallbackHour * 60;
  const h24 = Math.floor((((total % 1440) + 1440) % 1440) / 60);
  const mins = Math.floor(((total % 60) + 60) % 60);
  const suffix = h24 < 12 ? "AM" : "PM";
  const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
  return `${h12}:${String(mins).padStart(2, "0")} ${suffix}`;
}

export function deriveValueMetrics(model: WrappedStoryModel, hideMoney: boolean) {
  const hasMoney = model.costUsd > 0;
  const hasTokens = model.totalTokens > 0;
  const effectiveHideMoney = hideMoney || !hasMoney;
  const costUsd = Math.max(0, model.costUsd);
  const savingsUsd = Math.max(0, model.cacheSavingsUsd);
  const uncachedUsd = costUsd + savingsUsd;
  const cacheHitPct = Math.round(clamp(0, model.cacheHitRate, 1) * 100);

  let labelBilledShare = 1;
  let billedShare = 1;
  if (!effectiveHideMoney && hasMoney && uncachedUsd > 0 && savingsUsd > 0) {
    labelBilledShare = clamp(0, costUsd / uncachedUsd, 1);
    billedShare = clamp(0.06, labelBilledShare, 0.96);
  } else if (model.cacheHitRate > 0) {
    labelBilledShare = clamp(0, 1 - model.cacheHitRate, 1);
    billedShare = clamp(0.06, labelBilledShare, 0.96);
  }
  const billedPct = labelBilledShare * 100;
  const cachedPct = (1 - labelBilledShare) * 100;
  const billedPctStr = billedPct < 10 ? billedPct.toFixed(1) : String(Math.round(billedPct));
  const cachedPctStr = cachedPct > 90 ? cachedPct.toFixed(1) : String(Math.round(cachedPct));

  const heroText = !effectiveHideMoney
    ? formatCurrencyHero(costUsd)
    : hasTokens
      ? formatTokensCompact(model.totalTokens)
      : formatCount(model.prompts);

  return {
    hasMoney,
    hasTokens,
    effectiveHideMoney,
    costStr: formatCurrencyHero(costUsd),
    savingsStr: formatCurrencyCompact(savingsUsd),
    tokensStr: formatTokensCompact(model.totalTokens),
    cacheHitPct,
    billedShare,
    billedPctStr,
    cachedPctStr,
    heroText,
  };
}

interface FleetRow {
  readonly id: string;
  readonly subIds: readonly string[];
}

function buildFleetRows(threads: number, subagents: number, maxThreads = 6): readonly FleetRow[] {
  const t = clamp(1, Math.round(threads), maxThreads);
  const subs = Math.max(0, Math.round(subagents));
  let counts: number[];
  if (t === 6 && subs === 11) {
    counts = [3, 2, 2, 2, 1, 1];
  } else {
    const cappedSubs = Math.min(subs, 14);
    counts = Array.from({ length: t }, () => 0);
    if (cappedSubs > 0) {
      const base = Math.floor(cappedSubs / t);
      let rem = cappedSubs % t;
      for (let i = 0; i < t; i++) {
        counts[i] = base + (rem > 0 ? 1 : 0);
        if (rem > 0) rem -= 1;
      }
    }
  }
  return counts.map((count, rowIndex) => ({
    id: `fleet-row-${rowIndex}`,
    subIds: Array.from({ length: count }, (_, subIndex) => `fleet-sub-${rowIndex}-${subIndex}`),
  }));
}

export function T3HorizonCover({
  year,
  width = 320,
}: {
  readonly year: number;
  readonly width?: number;
}) {
  const markW = Math.min(220, Math.round(width * 0.62));
  const markH = Math.round((markW * 56.96) / 94.3941);
  const reflH = Math.round(markH * 0.82);

  return (
    <View style={{ width: "100%" }}>
      <View style={{ paddingHorizontal: 24, marginBottom: 6 }}>
        <View style={{ flexDirection: "row", alignItems: "baseline", gap: 8 }}>
          <Text
            style={{
              color: "#F4EFE6",
              fontSize: 28,
              fontWeight: "600",
              letterSpacing: -0.6,
            }}
          >
            <T>Code Wrapped</T>
          </Text>
          <Text
            style={{
              color: PALETTE.indigo,
              fontSize: 28,
              fontWeight: "600",
              letterSpacing: -0.6,
            }}
          >
            {year}
          </Text>
        </View>
      </View>

      <View style={{ paddingHorizontal: 24 }}>
        <Svg width={markW} height={markH} viewBox="15.5309 37 94.3941 56.96">
          <Path d={T3_WORDMARK_PATH} fill="#F4EFE6" />
        </Svg>
      </View>

      <View style={{ height: 1.5, backgroundColor: PALETTE.indigo, width: "100%" }} />

      <View style={{ width: "100%", height: reflH + 24, overflow: "hidden" }}>
        <Svg
          width="100%"
          height={reflH + 24}
          viewBox={`0 0 360 ${reflH + 24}`}
          preserveAspectRatio="none"
          style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }}
        >
          <Defs>
            <LinearGradient id="horizonGlow" x1="0" y1="0" x2="0" y2="1">
              <Stop offset="0" stopColor="#4F46E5" stopOpacity="0.46" />
              <Stop offset="0.55" stopColor="#312E81" stopOpacity="0.22" />
              <Stop offset="1" stopColor="#0B0D12" stopOpacity="0" />
            </LinearGradient>
          </Defs>
          <Rect x="0" y="0" width="360" height={reflH + 24} fill="url(#horizonGlow)" />
        </Svg>

        <View style={{ paddingHorizontal: 24, opacity: 0.32 }}>
          <Svg width={markW} height={reflH} viewBox="15.5309 37 94.3941 56.96">
            <Defs>
              <LinearGradient id="t3Refl" x1="0" y1="1" x2="0" y2="0">
                <Stop offset="0" stopColor="#F4EFE6" stopOpacity="0.85" />
                <Stop offset="0.7" stopColor="#818CF8" stopOpacity="0.18" />
                <Stop offset="1" stopColor="#0B0D12" stopOpacity="0" />
              </LinearGradient>
            </Defs>
            <G transform="translate(0, 130.96) scale(1, -1)">
              <Path d={T3_WORDMARK_PATH} fill="url(#t3Refl)" />
            </G>
          </Svg>
        </View>
      </View>
    </View>
  );
}

export function OriginCadenceChart({ bars }: { readonly bars: WrappedStoryModel["dailyBars"] }) {
  const slice = bars.length > 52 ? bars.slice(-52) : bars;
  const maxCount = Math.max(1, ...slice.map((b) => b.count));
  const w = 320;
  const h = 92;
  const step = w / Math.max(1, slice.length);

  return (
    <View style={{ width: "100%" }}>
      <Svg width="100%" height={h} viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none">
        {slice.map((bar, i) => {
          const ratio = bar.count > 0 ? Math.max(0.08, bar.count / maxCount) : 0.03;
          const bh = Math.round(ratio * (h - 8));
          const x = i * step + step * 0.18;
          const bw = Math.max(2, step * 0.64);
          const fill = bar.inStreak
            ? PALETTE.cobalt
            : bar.count > 0
              ? "rgba(14,16,21,0.34)"
              : "rgba(14,16,21,0.10)";
          return <Rect key={bar.day} x={x} y={h - bh} width={bw} height={bh} rx={1} fill={fill} />;
        })}
        <Line
          x1="0"
          y1={h - 0.75}
          x2={w}
          y2={h - 0.75}
          stroke={PALETTE.paperInk}
          strokeWidth="1.5"
        />
      </Svg>
      {slice.length > 0 ? (
        <View style={{ flexDirection: "row", justifyContent: "space-between", marginTop: 8 }}>
          <Text
            style={{
              fontFamily: "monospace",
              fontSize: 10,
              letterSpacing: 1,
              color: "rgba(14,16,21,0.58)",
            }}
          >
            {formatWrappedShortDate(slice[0]?.day ?? null).toUpperCase()}
          </Text>
          <Text
            style={{
              fontFamily: "monospace",
              fontSize: 10,
              letterSpacing: 1,
              color: "rgba(14,16,21,0.58)",
            }}
          >
            {formatWrappedShortDate(slice.at(-1)?.day ?? null).toUpperCase()}
          </Text>
        </View>
      ) : null}
    </View>
  );
}

export function ValueVessel({
  billedShare,
  billedPctStr,
  cachedPctStr,
  savingsLabel,
  pillLabel,
  compact = false,
}: {
  readonly billedShare: number;
  readonly billedPctStr: string;
  readonly cachedPctStr: string;
  readonly savingsLabel: string;
  readonly pillLabel?: string;
  readonly compact?: boolean;
}) {
  const height = compact ? 42 : 76;
  const pct = Math.max(8, Math.min(92, Math.round(billedShare * 100)));

  return (
    <View style={{ width: "100%" }}>
      <View
        style={{
          flexDirection: "row",
          justifyContent: "space-between",
          marginBottom: compact ? 5 : 8,
        }}
      >
        <Text
          style={{
            fontFamily: "monospace",
            fontSize: compact ? 9 : 11,
            letterSpacing: 0.8,
            color: PALETTE.mint,
          }}
        >
          <T>
            <Var>{billedPctStr}</Var>% FRESH
          </T>
        </Text>
        <Text
          style={{
            fontFamily: "monospace",
            fontSize: compact ? 9 : 11,
            letterSpacing: 0.8,
            color: "rgba(246,241,225,0.72)",
          }}
        >
          <T>
            <Var>{cachedPctStr}</Var>% CACHED
          </T>
        </Text>
      </View>

      <View
        style={{
          height,
          borderRadius: compact ? 9 : 12,
          borderWidth: 2,
          borderColor: PALETTE.paperCream,
          overflow: "hidden",
          flexDirection: "row",
          alignItems: "center",
          position: "relative",
        }}
      >
        <View
          style={{
            position: "absolute",
            left: 0,
            top: 0,
            bottom: 0,
            width: `${pct}%`,
            minWidth: compact ? 10 : 14,
            backgroundColor: PALETTE.mint,
          }}
        />
        {!compact ? (
          <View
            style={{
              position: "absolute",
              left: 0,
              right: 0,
              bottom: 0,
              height: 16,
              flexDirection: "row",
              justifyContent: "space-evenly",
              alignItems: "flex-end",
            }}
          >
            {VESSEL_TICKS.map((tick) => (
              <View
                key={`vt-${tick}`}
                style={{
                  width: tick % 2 === 0 ? 1.5 : 1,
                  height: tick % 2 === 0 ? 12 : 6,
                  backgroundColor:
                    tick % 2 === 0 ? "rgba(244,242,236,0.75)" : "rgba(244,242,236,0.35)",
                }}
              />
            ))}
          </View>
        ) : null}
        <View
          style={{
            flex: 1,
            alignItems: "center",
            justifyContent: "center",
            paddingLeft: `${Math.min(pct, 36)}%`,
          }}
        >
          <Text
            style={{
              color: PALETTE.mint,
              fontSize: compact ? 12 : 16,
              fontWeight: "600",
              letterSpacing: -0.2,
            }}
          >
            {savingsLabel}
          </Text>
        </View>
      </View>

      {pillLabel ? (
        <View
          style={{
            marginTop: compact ? 8 : 14,
            backgroundColor: PALETTE.paperCream,
            borderRadius: compact ? 8 : 10,
            paddingVertical: compact ? 6 : 9,
            paddingHorizontal: 10,
            alignItems: "center",
          }}
        >
          <Text
            numberOfLines={1}
            style={{
              fontFamily: "monospace",
              fontSize: compact ? 9 : 11,
              color: PALETTE.emerald,
              fontWeight: "600",
              letterSpacing: 0.4,
            }}
          >
            {pillLabel}
          </Text>
        </View>
      ) : null}
    </View>
  );
}

export function FleetGitGraph({
  threads,
  subagents,
  compact = false,
}: {
  readonly threads: number;
  readonly subagents: number;
  readonly compact?: boolean;
}) {
  const rows = buildFleetRows(threads, subagents, compact ? 5 : 6);
  const w = compact ? 110 : 320;
  const rowGap = compact ? 15 : 28;
  const h = Math.max(compact ? 76 : 156, rows.length * rowGap + (compact ? 14 : 28));
  const trunkX = compact ? 16 : 64;
  const peakX = compact ? 62 : 176;
  const subStep = compact ? 22 : 44;

  return (
    <Svg width={compact ? w : "100%"} height={h} viewBox={`0 0 ${w} ${h}`}>
      {!compact ? (
        <Line
          x1={peakX}
          y1={4}
          x2={peakX}
          y2={h - 4}
          stroke={PALETTE.sky}
          strokeWidth={1.5}
          strokeDasharray="4 4"
          strokeOpacity={0.65}
        />
      ) : null}
      <Line
        x1={trunkX}
        y1={compact ? 10 : 18}
        x2={trunkX}
        y2={(rows.length - 1) * rowGap + (compact ? 10 : 18)}
        stroke="rgba(255,255,255,0.45)"
        strokeWidth={compact ? 1.5 : 2}
      />
      {rows.map((row, idx) => {
        const y = idx * rowGap + (compact ? 10 : 18);
        const endX = trunkX + Math.max(1, row.subIds.length) * subStep;
        return (
          <G key={row.id}>
            {row.subIds.length > 0 ? (
              <Line
                x1={trunkX}
                y1={y}
                x2={Math.min(w - 10, endX)}
                y2={y}
                stroke={PALETTE.sky}
                strokeWidth={compact ? 2 : 2.5}
              />
            ) : null}
            <Circle
              cx={trunkX}
              cy={y}
              r={compact ? 4 : 6.5}
              fill={PALETTE.cobalt}
              stroke="#FFFFFF"
              strokeWidth={compact ? 2 : 2.5}
            />
            {row.subIds.map((subId, sIdx) => {
              const cx = Math.min(w - 8, trunkX + (sIdx + 1) * subStep);
              return <Circle key={subId} cx={cx} cy={y} r={compact ? 3 : 4.5} fill={PALETTE.sky} />;
            })}
          </G>
        );
      })}
    </Svg>
  );
}

export function TimeRuler({ share }: { readonly share: number }) {
  const pct = Math.max(3, Math.min(100, Math.round(share * 100)));
  return (
    <View style={{ width: "100%" }}>
      <View
        style={{
          height: 22,
          borderBottomWidth: 1.5,
          borderBottomColor: "rgba(255,255,255,0.22)",
          justifyContent: "flex-end",
          position: "relative",
        }}
      >
        <View
          style={{
            position: "absolute",
            left: 0,
            bottom: -1,
            width: `${pct}%`,
            height: 4,
            backgroundColor: "#FFFFFF",
          }}
        />
        <View
          style={{
            flexDirection: "row",
            justifyContent: "space-between",
            alignItems: "flex-end",
          }}
        >
          {RULER_TICKS.map((tick) => (
            <View
              key={tick.id}
              style={{
                width: 1.5,
                height: 12,
                backgroundColor: "rgba(255,255,255,0.65)",
              }}
            />
          ))}
        </View>
      </View>
      <View style={{ flexDirection: "row", justifyContent: "space-between", marginTop: 6 }}>
        {RULER_TICKS.map((tick) => (
          <Text
            key={tick.id}
            style={{
              fontFamily: "monospace",
              fontSize: 10,
              color: "rgba(255,255,255,0.55)",
              letterSpacing: 0.6,
            }}
          >
            {tick.label}
          </Text>
        ))}
      </View>
    </View>
  );
}

export function RhythmSpectrumChart({
  hourly,
  compact = false,
}: {
  readonly hourly: readonly number[];
  readonly compact?: boolean;
}) {
  const maxVal = Math.max(1, ...hourly);
  const barHeight = compact ? 54 : 112;

  return (
    <View style={{ width: "100%" }}>
      <View
        style={{
          height: barHeight,
          flexDirection: "row",
          alignItems: "flex-end",
          gap: compact ? 2 : 3,
          borderBottomWidth: 1.5,
          borderBottomColor: PALETTE.espresso,
          paddingBottom: 1,
        }}
      >
        {HOURS_24.map((hr) => {
          const count = hourly[hr] ?? 0;
          const pct = Math.max(8, Math.round((count / maxVal) * 100));
          return (
            <View
              key={`hr-${hr}`}
              style={{
                flex: 1,
                height: `${pct}%`,
                borderTopLeftRadius: 2,
                borderTopRightRadius: 2,
                backgroundColor: mixDayHue(hr / 23),
              }}
            />
          );
        })}
      </View>
      <View style={{ flexDirection: "row", justifyContent: "space-between", marginTop: 5 }}>
        {DAY_TICKS.map((tick) => (
          <Text
            key={tick.id}
            style={{
              fontFamily: "monospace",
              fontSize: compact ? 8 : 10,
              color: "rgba(25,20,18,0.58)",
            }}
          >
            {tick.label}
          </Text>
        ))}
      </View>
    </View>
  );
}

export function ModelsSpectrumBar({
  models,
  height = 12,
}: {
  readonly models: WrappedStoryModel["horizonModels"];
  readonly height?: number;
}) {
  const visible = models.slice(0, 5);
  return (
    <View style={{ flexDirection: "row", height, gap: 3, width: "100%" }}>
      {visible.map((entry, idx) => {
        const [barColor] = graphicModelInk(entry.provider, idx);
        return (
          <View
            key={`${entry.provider ?? "other"}-${entry.name}`}
            style={{
              flex: Math.max(4, Math.round(entry.pct)),
              backgroundColor: barColor,
              borderRadius: height / 3,
            }}
          />
        );
      })}
    </View>
  );
}

export function LeverageAreaBlocks({ actionsPerPrompt }: { readonly actionsPerPrompt: number }) {
  const ratio = Math.max(1, actionsPerPrompt);
  const bigSize = 128;
  const smallSize = Math.max(14, Math.min(48, Math.round(bigSize / Math.sqrt(ratio))));

  return (
    <View style={{ flexDirection: "row", alignItems: "flex-end", gap: 18 }}>
      <View style={{ alignItems: "center", gap: 6 }}>
        <View
          style={{
            width: smallSize,
            height: smallSize,
            borderRadius: 4,
            backgroundColor: PALETTE.vermilionDark,
          }}
        />
        <Text
          style={{
            fontFamily: "monospace",
            fontSize: 10,
            color: "rgba(255,246,236,0.82)",
            letterSpacing: 0.8,
          }}
        >
          <T>1 PROMPT</T>
        </Text>
      </View>

      <View style={{ alignItems: "center", gap: 6 }}>
        <View
          style={{
            width: bigSize,
            height: bigSize,
            borderRadius: 10,
            backgroundColor: PALETTE.vermilionInk,
            justifyContent: "flex-end",
            padding: 12,
          }}
        >
          <Text
            style={{
              color: PALETTE.vermilion,
              fontSize: 28,
              fontWeight: "800",
              letterSpacing: -0.8,
            }}
          >
            {ratio.toFixed(ratio >= 10 ? 0 : 1)}×
          </Text>
        </View>
        <Text
          style={{
            fontFamily: "monospace",
            fontSize: 10,
            color: "rgba(255,246,236,0.82)",
            letterSpacing: 0.8,
          }}
        >
          <T>AGENT ACTIONS</T>
        </Text>
      </View>
    </View>
  );
}

export function GraphicBentoCard({
  model,
  timingTitle,
  eraLabel,
  hideMoney,
  frame,
}: {
  readonly model: WrappedStoryModel;
  readonly timingTitle: string;
  readonly eraLabel: string;
  readonly hideMoney: boolean;
  readonly frame: "dark" | "light";
}) {
  const gt = useGT();
  const val = deriveValueMetrics(model, hideMoney);
  const topModel = model.horizonModels[0];
  const [topModelColor] = graphicModelInk(topModel?.provider ?? null, 0);
  const hoursStr = formatHoursHero(model.activeAgentSeconds);
  const soloStr = formatDurationShort(model.longestTurnSeconds);
  const medianStr = formatMinuteLabel(model.medianPromptMinute, model.peakHour);
  const peakHrStr = formatWrappedHour(model.peakHour);
  const isLight = frame === "light";
  const frameBg = isLight ? "#ECEAE2" : "#0B0D12";
  const frameBorder = isLight ? "rgba(14,16,21,0.12)" : "rgba(255,255,255,0.10)";

  const savingsLabel = val.effectiveHideMoney
    ? gt`${{ pct: val.cacheHitPct }}% cached`
    : gt`${{ amount: val.savingsStr }} saved`;
  const pillLabel = val.effectiveHideMoney
    ? gt`${{ pct: val.cacheHitPct }}% cache · BYO sub`
    : gt`${{ pct: val.cacheHitPct }}% cache · ${{ amount: val.savingsStr }} saved · BYO sub`;

  return (
    <View
      style={{
        backgroundColor: frameBg,
        borderRadius: 20,
        borderWidth: 1,
        borderColor: frameBorder,
        padding: 10,
        gap: 8,
      }}
    >
      <View
        style={{
          backgroundColor: PALETTE.emerald,
          borderRadius: 14,
          padding: 16,
          gap: 6,
        }}
      >
        <Text
          style={{
            fontFamily: "monospace",
            fontSize: 10,
            letterSpacing: 1.2,
            color: "rgba(246,241,225,0.72)",
          }}
        >
          {val.effectiveHideMoney ? <T>TOKENS PROCESSED</T> : <T>API-EQUIVALENT VALUE</T>}
        </Text>
        <Text
          style={{
            color: PALETTE.paperCream,
            fontSize: 44,
            fontWeight: "800",
            letterSpacing: -1.5,
            lineHeight: 48,
          }}
        >
          {val.heroText}
        </Text>
        {val.hasTokens && !val.effectiveHideMoney ? (
          <Text style={{ color: "rgba(246,241,225,0.78)", fontSize: 13, fontWeight: "500" }}>
            <T>
              <Var>{val.tokensStr}</Var> tokens processed
            </T>
          </Text>
        ) : null}
        <View style={{ marginTop: 6 }}>
          <ValueVessel
            compact
            billedShare={val.billedShare}
            billedPctStr={val.billedPctStr}
            cachedPctStr={val.cachedPctStr}
            savingsLabel={savingsLabel}
            pillLabel={pillLabel}
          />
        </View>
      </View>

      <View style={{ flexDirection: "row", gap: 8 }}>
        <View
          style={{
            flex: 1,
            backgroundColor: PALETTE.cobalt,
            borderRadius: 14,
            padding: 14,
            justifyContent: "space-between",
            minHeight: 146,
          }}
        >
          <View
            style={{
              flexDirection: "row",
              justifyContent: "space-between",
              alignItems: "flex-start",
            }}
          >
            <Text
              style={{
                color: "#FFFFFF",
                fontSize: 38,
                fontWeight: "800",
                letterSpacing: -1.2,
                lineHeight: 40,
              }}
            >
              {Math.max(1, model.peakConcurrentAgents)}
            </Text>
            <FleetGitGraph
              compact
              threads={Math.max(1, model.peakConcurrentThreads)}
              subagents={model.peakConcurrentSubagents}
            />
          </View>
          <View style={{ marginTop: 4 }}>
            <Text style={{ color: "#FFFFFF", fontSize: 13, fontWeight: "700" }}>
              <T>Peak agents</T>
            </Text>
            <Text style={{ color: "rgba(255,255,255,0.75)", fontSize: 11, marginTop: 1 }}>
              <T>
                <Var>{Math.max(1, model.peakConcurrentThreads)}</Var> threads ·{" "}
                <Var>{model.peakConcurrentSubagents}</Var> subagents
              </T>
            </Text>
          </View>
        </View>

        <View
          style={{
            flex: 1,
            backgroundColor: PALETTE.paperCream,
            borderRadius: 14,
            padding: 14,
            justifyContent: "space-between",
            minHeight: 146,
          }}
        >
          <View>
            <Text
              numberOfLines={2}
              style={{
                color: topModelColor,
                fontSize: 22,
                fontWeight: "800",
                letterSpacing: -0.6,
                lineHeight: 25,
              }}
            >
              {topModel?.name ?? model.topModelShort ?? "Claude"}
            </Text>
            {topModel ? (
              <Text
                style={{
                  color: PALETTE.paperInk,
                  fontSize: 12,
                  fontWeight: "600",
                  marginTop: 4,
                }}
              >
                <T>
                  <Var>{Math.round(topModel.pct)}</Var>% of prompts
                </T>
              </Text>
            ) : null}
          </View>
          <View style={{ marginTop: 10 }}>
            <ModelsSpectrumBar models={model.horizonModels} height={8} />
          </View>
        </View>
      </View>

      <View style={{ flexDirection: "row", gap: 8 }}>
        <View
          style={{
            flex: 1,
            backgroundColor: PALETTE.ink,
            borderRadius: 14,
            borderWidth: 1,
            borderColor: "rgba(255,255,255,0.12)",
            padding: 14,
            justifyContent: "space-between",
            minHeight: 112,
          }}
        >
          <View style={{ gap: 6 }}>
            <Svg width={42} height={26} viewBox="15.5309 37 94.3941 56.96">
              <Path d={T3_WORDMARK_PATH} fill="#FFFFFF" />
            </Svg>
            <Text
              numberOfLines={1}
              style={{
                fontFamily: "monospace",
                fontSize: 8.5,
                color: "rgba(255,255,255,0.55)",
                letterSpacing: 0.8,
              }}
            >
              {eraLabel.toUpperCase()}
            </Text>
          </View>
          <View style={{ flexDirection: "row", alignItems: "baseline", gap: 4, marginTop: 8 }}>
            <Text
              numberOfLines={1}
              adjustsFontSizeToFit
              style={{ color: "#FFFFFF", fontSize: 10.5, fontWeight: "600" }}
            >
              <T>Code Wrapped</T>
            </Text>
            <Text style={{ color: PALETTE.indigo, fontSize: 10.5, fontWeight: "700" }}>
              {model.year}
            </Text>
          </View>
        </View>

        <View
          style={{
            flex: 1,
            backgroundColor: PALETTE.slate,
            borderRadius: 14,
            borderWidth: 1,
            borderColor: "rgba(255,255,255,0.08)",
            padding: 14,
            justifyContent: "space-between",
            minHeight: 112,
          }}
        >
          <Text
            style={{
              color: "#FFFFFF",
              fontSize: 34,
              fontWeight: "800",
              letterSpacing: -1,
              lineHeight: 38,
            }}
          >
            {hoursStr}
          </Text>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 5, marginTop: 6 }}>
            <Text
              numberOfLines={1}
              style={{ color: "rgba(255,255,255,0.72)", fontSize: 11, fontWeight: "500" }}
            >
              <T>
                <Var>{soloStr}</Var> solo · <Var>{formatCount(model.interruptedRuns)}</Var>×
              </T>
            </Text>
            <View
              style={{
                width: 8,
                height: 8,
                borderRadius: 2,
                backgroundColor: PALETTE.coral,
              }}
            />
          </View>
        </View>
      </View>

      <View
        style={{
          backgroundColor: PALETTE.golden,
          borderRadius: 14,
          padding: 14,
          gap: 10,
        }}
      >
        <View
          style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "baseline" }}
        >
          <Text
            style={{
              color: PALETTE.espresso,
              fontSize: 22,
              fontWeight: "800",
              letterSpacing: -0.6,
            }}
          >
            {timingTitle}
          </Text>
          <Text
            style={{
              color: PALETTE.sunset,
              fontSize: 11,
              fontWeight: "700",
            }}
          >
            {medianStr} · {peakHrStr}
          </Text>
        </View>
        <RhythmSpectrumChart compact hourly={model.hourly} />
      </View>

      <View
        style={{
          backgroundColor: PALETTE.bone,
          borderRadius: 14,
          padding: 14,
          flexDirection: "row",
          justifyContent: "space-between",
          alignItems: "baseline",
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "baseline", gap: 5 }}>
          <Text
            style={{
              color: PALETTE.paperInk,
              fontSize: 28,
              fontWeight: "800",
              letterSpacing: -0.8,
            }}
          >
            {formatCount(model.prompts)}
          </Text>
          <Text style={{ color: "rgba(14,16,21,0.68)", fontSize: 12, fontWeight: "600" }}>
            <T>prompts</T>
          </Text>
        </View>
        <View style={{ flexDirection: "row", alignItems: "baseline", gap: 5 }}>
          <Text
            style={{
              color: PALETTE.paperInk,
              fontSize: 28,
              fontWeight: "800",
              letterSpacing: -0.8,
            }}
          >
            {formatCount(model.threads)}
          </Text>
          <Text style={{ color: "rgba(14,16,21,0.68)", fontSize: 12, fontWeight: "600" }}>
            <T>threads</T>
          </Text>
        </View>
      </View>
    </View>
  );
}
