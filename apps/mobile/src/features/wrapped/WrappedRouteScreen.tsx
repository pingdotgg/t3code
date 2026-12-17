import { useNavigation } from "@react-navigation/native";
import { formatCount } from "@t3tools/shared/usageFormat";
import {
  buildWrappedStoryModel,
  formatWrappedHour,
  formatWrappedShortDate,
  formatWrappedStreakSpan,
  type WrappedStoryModel,
  type WrappedTimingVariant,
} from "@t3tools/shared/wrappedStoryModel";
import { T, useGT, Var } from "gt-react-native";
import { useEffect, useState } from "react";
import { Pressable, ScrollView, Share, StatusBar, useWindowDimensions, View } from "react-native";
import Animated, {
  cancelAnimation,
  Easing,
  FadeIn,
  FadeInDown,
  FadeInUp,
  useAnimatedProps,
  useSharedValue,
  withTiming,
  ZoomIn,
} from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import Svg, { Circle } from "react-native-svg";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { environmentCatalog } from "../../connection/catalog";
import { useAtomCommand } from "../../state/use-atom-command";
import { useWrapped, useWrappedMachines } from "../../state/wrapped";
import {
  deriveValueMetrics,
  FleetGitGraph,
  formatDurationShort,
  formatHoursHero,
  formatMinuteLabel,
  GraphicBentoCard,
  graphicModelInk,
  LeverageAreaBlocks,
  ModelsSpectrumBar,
  OriginCadenceChart,
  PALETTE,
  RhythmSpectrumChart,
  T3HorizonCover,
  TimeRuler,
  ValueVessel,
} from "./WrappedHorizonVisuals";

const WRAPPED_YEAR = 2026;
const CHAPTER_DUR_MS = 3800;
const GABRIEL_EASE = Easing.bezier(0.22, 1, 0.36, 1);
const AnimatedCircle = Animated.createAnimatedComponent(Circle);
const RING_RADIUS = 22;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

function TransportProgressRing({
  playing,
  accent,
}: {
  readonly playing: boolean;
  readonly accent: string;
}) {
  const dashOffset = useSharedValue(RING_CIRCUMFERENCE);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- drives native UI-thread ring animation synced to chapter playback
  useEffect(() => {
    dashOffset.value = RING_CIRCUMFERENCE;
    if (playing) {
      dashOffset.value = withTiming(0, {
        duration: CHAPTER_DUR_MS,
        easing: Easing.linear,
      });
    }
    return () => {
      cancelAnimation(dashOffset);
    };
  }, [playing, dashOffset]);

  const animatedProps = useAnimatedProps(() => ({
    strokeDashoffset: dashOffset.value,
  }));

  return (
    <Svg
      width={46}
      height={46}
      viewBox="0 0 46 46"
      style={{ position: "absolute", top: -1, left: -1, transform: [{ rotate: "-90deg" }] }}
      pointerEvents="none"
    >
      <AnimatedCircle
        cx={23}
        cy={23}
        r={RING_RADIUS}
        stroke={accent}
        strokeWidth={2}
        fill="none"
        strokeDasharray={`${RING_CIRCUMFERENCE} ${RING_CIRCUMFERENCE}`}
        animatedProps={animatedProps}
      />
    </Svg>
  );
}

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

function eraShortLabel(era: WrappedStoryModel["era"], gt: ReturnType<typeof useGT>): string {
  if (era === "before-alpha") return gt`Before Alpha`;
  if (era === "beta") return gt`Class of Beta`;
  return gt`Class of Alpha`;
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

function ChapterBody({
  chapter,
  model,
  hideMoney,
  frame,
  onToggleMoney,
  onToggleFrame,
  onReplay,
  onShare,
}: {
  readonly chapter: ChapterSpec;
  readonly model: WrappedStoryModel;
  readonly hideMoney: boolean;
  readonly frame: "dark" | "light";
  readonly onToggleMoney: () => void;
  readonly onToggleFrame: () => void;
  readonly onReplay: () => void;
  readonly onShare: () => void;
}) {
  const gt = useGT();

  if (chapter.id === "origin") {
    const line1 = model.era === "before-alpha" ? gt`Before` : gt`Class of`;
    const line2 =
      model.era === "before-alpha" ? gt`alpha.` : model.era === "beta" ? gt`Beta.` : gt`Alpha.`;
    return (
      <View style={{ flex: 1, justifyContent: "space-between", paddingVertical: 16 }}>
        <View style={{ gap: 6, marginTop: 12 }}>
          <Text
            style={{
              fontFamily: "monospace",
              fontSize: 11,
              fontWeight: "600",
              letterSpacing: 1.4,
              color: chapter.accent,
            }}
          >
            <T>YOUR T3 ERA</T>
          </Text>
          <Text
            style={{
              color: chapter.ink,
              fontSize: 52,
              fontWeight: "800",
              letterSpacing: -1.8,
              lineHeight: 54,
            }}
          >
            {line1}
          </Text>
          <Text
            style={{
              color: chapter.accent,
              fontSize: 52,
              fontWeight: "800",
              letterSpacing: -1.8,
              lineHeight: 54,
            }}
          >
            {line2}
          </Text>

          {model.firstDay ? (
            <Text style={{ color: chapter.ink, fontSize: 16, fontWeight: "600", marginTop: 14 }}>
              <T>
                First saved thread · <Var>{formatWrappedShortDate(model.firstDay)}</Var>
              </T>
            </Text>
          ) : null}

          <Text style={{ color: chapter.dim, fontSize: 15, marginTop: 2 }}>
            <T>
              <Var>{formatCount(model.prompts)}</Var> prompts ·{" "}
              <Var>{formatCount(model.threads)}</Var> threads ·{" "}
              <Var>{formatCount(model.activeDays)}</Var> active days
            </T>
          </Text>

          {model.streak ? (
            <Text
              style={{
                fontFamily: "monospace",
                fontSize: 11,
                color: chapter.accent,
                marginTop: 4,
                fontWeight: "600",
              }}
            >
              <T>
                <Var>{model.streak.length}</Var>-day streak ·{" "}
                <Var>{formatWrappedStreakSpan(model.streak.start, model.streak.end)}</Var>
              </T>
            </Text>
          ) : null}
        </View>

        <Animated.View
          entering={FadeInUp.duration(700).delay(240).easing(GABRIEL_EASE)}
          style={{ marginBottom: 8 }}
        >
          <OriginCadenceChart bars={model.dailyBars} />
        </Animated.View>
      </View>
    );
  }

  if (chapter.id === "value") {
    const val = deriveValueMetrics(model, hideMoney);
    const savingsLabel = val.effectiveHideMoney
      ? gt`${{ pct: val.cacheHitPct }}% cached`
      : gt`${{ amount: val.savingsStr }} saved`;
    const pillLabel = val.effectiveHideMoney
      ? gt`${{ pct: val.cacheHitPct }}% cache · BYO sub`
      : gt`${{ pct: val.cacheHitPct }}% cache · ${{ amount: val.savingsStr }} saved · BYO sub`;
    return (
      <View style={{ flex: 1, justifyContent: "space-between", paddingVertical: 16 }}>
        <View style={{ gap: 6, marginTop: 12 }}>
          <Text
            style={{
              fontFamily: "monospace",
              fontSize: 11,
              fontWeight: "600",
              letterSpacing: 1.4,
              color: chapter.dim,
            }}
          >
            {val.effectiveHideMoney ? <T>TOKENS PROCESSED</T> : <T>API-EQUIVALENT VALUE</T>}
          </Text>
          <Text
            adjustsFontSizeToFit
            numberOfLines={1}
            style={{
              color: chapter.ink,
              fontSize: 68,
              fontWeight: "800",
              letterSpacing: -2.4,
              lineHeight: 74,
            }}
          >
            {val.heroText}
          </Text>
          {val.hasTokens && !val.effectiveHideMoney ? (
            <Text style={{ color: chapter.dim, fontSize: 18, fontWeight: "500" }}>
              <T>
                <Var>{val.tokensStr}</Var> tokens processed
              </T>
            </Text>
          ) : null}
        </View>

        <Animated.View
          entering={FadeInUp.duration(720).delay(240).easing(GABRIEL_EASE)}
          style={{ marginBottom: 8 }}
        >
          <ValueVessel
            billedShare={val.billedShare}
            billedPctStr={val.billedPctStr}
            cachedPctStr={val.cachedPctStr}
            savingsLabel={savingsLabel}
            pillLabel={pillLabel}
          />
        </Animated.View>
      </View>
    );
  }

  if (chapter.id === "fleet") {
    const peakAgents = Math.max(1, model.peakConcurrentAgents);
    const peakThreads = Math.max(1, model.peakConcurrentThreads);
    return (
      <View style={{ flex: 1, justifyContent: "space-between", paddingVertical: 16 }}>
        <View style={{ gap: 4, marginTop: 12 }}>
          <Text
            style={{
              fontFamily: "monospace",
              fontSize: 11,
              fontWeight: "600",
              letterSpacing: 1.4,
              color: chapter.accent,
            }}
          >
            <T>PEAK CONCURRENCY</T>
          </Text>
          <Text
            style={{
              color: chapter.ink,
              fontSize: 80,
              fontWeight: "800",
              letterSpacing: -3,
              lineHeight: 84,
            }}
          >
            {peakAgents}
          </Text>
          <Text
            style={{ color: chapter.ink, fontSize: 24, fontWeight: "700", letterSpacing: -0.5 }}
          >
            <T>Peak agents at once.</T>
          </Text>
          <Text style={{ color: chapter.dim, fontSize: 16, marginTop: 4 }}>
            <T>
              <Var>{peakThreads}</Var> threads · <Var>{model.peakConcurrentSubagents}</Var>{" "}
              subagents
            </T>
          </Text>
        </View>

        <Animated.View
          entering={FadeInUp.duration(720).delay(240).easing(GABRIEL_EASE)}
          style={{ marginBottom: 8 }}
        >
          <FleetGitGraph threads={peakThreads} subagents={model.peakConcurrentSubagents} />
        </Animated.View>
      </View>
    );
  }

  if (chapter.id === "time") {
    const hoursHero = formatHoursHero(model.activeAgentSeconds);
    const days = (model.activeAgentSeconds / 86_400).toFixed(1);
    const weeks = (model.activeAgentSeconds / (40 * 3600)).toFixed(1);
    const soloStr = formatDurationShort(model.longestTurnSeconds);
    const soloShare = Math.min(1, model.longestTurnSeconds / 86_400);
    const soloPct = (soloShare * 100).toFixed(1);

    return (
      <View style={{ flex: 1, justifyContent: "space-between", paddingVertical: 16 }}>
        <View style={{ gap: 6, marginTop: 12 }}>
          <Text
            style={{
              color: chapter.ink,
              fontSize: 72,
              fontWeight: "800",
              letterSpacing: -2.4,
              lineHeight: 76,
            }}
          >
            {hoursHero}
          </Text>
          <Text style={{ color: chapter.dim, fontSize: 20, fontWeight: "500" }}>
            <T>worked autonomously.</T>
          </Text>

          <View style={{ flexDirection: "row", gap: 28, marginTop: 22 }}>
            <View>
              <Text
                style={{
                  color: chapter.ink,
                  fontSize: 28,
                  fontWeight: "800",
                  letterSpacing: -0.6,
                }}
              >
                {days}d
              </Text>
              <Text
                style={{
                  fontFamily: "monospace",
                  fontSize: 10,
                  color: chapter.dim,
                  letterSpacing: 1,
                  marginTop: 2,
                }}
              >
                <T>24-HOUR DAYS</T>
              </Text>
            </View>
            <View>
              <Text
                style={{
                  color: chapter.ink,
                  fontSize: 28,
                  fontWeight: "800",
                  letterSpacing: -0.6,
                }}
              >
                {weeks}w
              </Text>
              <Text
                style={{
                  fontFamily: "monospace",
                  fontSize: 10,
                  color: chapter.dim,
                  letterSpacing: 1,
                  marginTop: 2,
                }}
              >
                <T>40-HOUR WORKWEEKS</T>
              </Text>
            </View>
          </View>
        </View>

        <View style={{ gap: 12, marginBottom: 8 }}>
          <View
            style={{
              flexDirection: "row",
              justifyContent: "space-between",
              alignItems: "baseline",
              gap: 12,
            }}
          >
            <View style={{ flex: 1 }}>
              <Text
                style={{
                  color: chapter.ink,
                  fontSize: 26,
                  fontWeight: "800",
                  letterSpacing: -0.5,
                }}
              >
                {soloStr}
              </Text>
              <Text
                numberOfLines={1}
                adjustsFontSizeToFit
                style={{
                  fontFamily: "monospace",
                  fontSize: 9,
                  color: chapter.dim,
                  letterSpacing: 0.4,
                }}
              >
                <T>
                  LONGEST SOLO · <Var>{soloPct}</Var>% OF A DAY
                </T>
              </Text>
            </View>
            <View style={{ alignItems: "flex-end" }}>
              <Text
                style={{
                  color: chapter.accent,
                  fontSize: 26,
                  fontWeight: "800",
                  letterSpacing: -0.5,
                }}
              >
                {formatCount(model.interruptedRuns)}×
              </Text>
              <Text
                style={{
                  fontFamily: "monospace",
                  fontSize: 9,
                  color: chapter.dim,
                  letterSpacing: 0.4,
                }}
              >
                <T>STOP PRESSED</T>
              </Text>
            </View>
          </View>
          <TimeRuler share={soloShare} />
        </View>
      </View>
    );
  }

  if (chapter.id === "rhythm") {
    const title = timingHeadline(model.timing, gt);
    const medianStr = formatMinuteLabel(model.medianPromptMinute, model.peakHour);
    const peakStr = formatWrappedHour(model.peakHour);
    return (
      <View style={{ flex: 1, justifyContent: "space-between", paddingVertical: 16 }}>
        <View style={{ gap: 8, marginTop: 12 }}>
          <Text
            style={{
              fontFamily: "monospace",
              fontSize: 11,
              fontWeight: "600",
              letterSpacing: 1.4,
              color: chapter.accent,
            }}
          >
            <T>YOUR CODING PERSONALITY</T>
          </Text>
          <Text
            style={{
              color: chapter.ink,
              fontSize: 52,
              fontWeight: "800",
              letterSpacing: -1.8,
              lineHeight: 54,
            }}
          >
            {title}.
          </Text>
          <Text style={{ color: chapter.accent, fontSize: 17, fontWeight: "700", marginTop: 4 }}>
            <T>
              <Var>{medianStr}</Var> · <Var>{peakStr}</Var> peak
            </T>
          </Text>
        </View>

        <Animated.View
          entering={FadeInUp.duration(720).delay(240).easing(GABRIEL_EASE)}
          style={{ marginBottom: 8 }}
        >
          <RhythmSpectrumChart hourly={model.hourly} />
        </Animated.View>
      </View>
    );
  }

  if (chapter.id === "models") {
    const top = model.horizonModels[0];
    const [topColor] = graphicModelInk(top?.provider ?? null, 0);
    return (
      <View style={{ flex: 1, justifyContent: "space-between", paddingVertical: 16 }}>
        <View style={{ gap: 6, marginTop: 12 }}>
          <Text
            style={{
              fontFamily: "monospace",
              fontSize: 11,
              fontWeight: "600",
              letterSpacing: 1.4,
              color: chapter.dim,
            }}
          >
            <T>TOP MODEL</T>
          </Text>
          <Text
            adjustsFontSizeToFit
            numberOfLines={2}
            style={{
              color: topColor,
              fontSize: 48,
              fontWeight: "800",
              letterSpacing: -1.6,
              lineHeight: 52,
            }}
          >
            {top?.name ?? model.topModelShort ?? "Claude"}
          </Text>
          {top ? (
            <Text style={{ color: chapter.ink, fontSize: 18, fontWeight: "600" }}>
              <T>
                <Var>{Math.round(top.pct)}</Var>% of prompts
              </T>
            </Text>
          ) : null}
        </View>

        <View style={{ gap: 16, marginBottom: 8 }}>
          <ModelsSpectrumBar models={model.horizonModels} height={14} />
          <View style={{ gap: 12 }}>
            {model.horizonModels.slice(0, 5).map((entry, idx) => {
              const [labelColor] = graphicModelInk(entry.provider, idx);
              return (
                <View
                  key={`${entry.provider ?? "other"}-${entry.name}`}
                  style={{
                    flexDirection: "row",
                    justifyContent: "space-between",
                    alignItems: "baseline",
                  }}
                >
                  <Text
                    numberOfLines={1}
                    style={{
                      flex: 1,
                      color: labelColor,
                      fontSize: 16,
                      fontWeight: "700",
                    }}
                  >
                    {entry.name}
                  </Text>
                  <Text
                    style={{
                      fontFamily: "monospace",
                      color: chapter.ink,
                      fontSize: 15,
                      fontWeight: "700",
                    }}
                  >
                    {Math.round(entry.pct)}%
                  </Text>
                </View>
              );
            })}
          </View>
        </View>
      </View>
    );
  }

  if (chapter.id === "leverage") {
    const actionsPerPrompt = model.prompts > 0 ? model.toolCalls / model.prompts : model.toolCalls;
    return (
      <View style={{ flex: 1, justifyContent: "space-between", paddingVertical: 16 }}>
        <View style={{ gap: 6, marginTop: 12 }}>
          <Text
            style={{
              fontFamily: "monospace",
              fontSize: 11,
              fontWeight: "600",
              letterSpacing: 1.4,
              color: chapter.dim,
            }}
          >
            <T>AGENT LEVERAGE</T>
          </Text>
          <Text
            adjustsFontSizeToFit
            numberOfLines={1}
            style={{
              color: chapter.ink,
              fontSize: 64,
              fontWeight: "800",
              letterSpacing: -2.2,
              lineHeight: 68,
            }}
          >
            {formatCount(model.toolCalls)}
          </Text>
          <Text style={{ color: chapter.dim, fontSize: 19, fontWeight: "500" }}>
            <T>agent actions executed.</T>
          </Text>
          {model.linkedPullRequests > 0 ? (
            <View
              style={{
                alignSelf: "flex-start",
                marginTop: 10,
                backgroundColor: chapter.accent,
                borderRadius: 999,
                paddingHorizontal: 14,
                paddingVertical: 6,
              }}
            >
              <Text
                style={{
                  fontFamily: "monospace",
                  fontSize: 11,
                  fontWeight: "700",
                  color: chapter.ink,
                  letterSpacing: 0.8,
                }}
              >
                <T>
                  <Var>{formatCount(model.linkedPullRequests)}</Var> LINKED PRS
                </T>
              </Text>
            </View>
          ) : null}
        </View>

        <Animated.View
          entering={ZoomIn.duration(640).delay(240).easing(GABRIEL_EASE)}
          style={{ marginBottom: 8 }}
        >
          <LeverageAreaBlocks actionsPerPrompt={actionsPerPrompt} />
        </Animated.View>
      </View>
    );
  }

  const timingTitle = model.isShortHistory
    ? gt`My ${{ year: model.year }}`
    : timingHeadline(model.timing, gt);

  return (
    <ScrollView
      showsVerticalScrollIndicator={false}
      contentContainerStyle={{ paddingTop: 4, paddingBottom: 16, gap: 14 }}
    >
      <Animated.View entering={FadeInUp.duration(760).delay(100).easing(GABRIEL_EASE)}>
        <GraphicBentoCard
          model={model}
          timingTitle={timingTitle}
          eraLabel={eraShortLabel(model.era, gt)}
          hideMoney={hideMoney}
          frame={frame}
        />
      </Animated.View>

      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, justifyContent: "center" }}>
        <Pressable
          accessibilityRole="button"
          onPress={onToggleMoney}
          style={{
            paddingHorizontal: 14,
            paddingVertical: 9,
            borderRadius: 10,
            backgroundColor: "rgba(255,255,255,0.08)",
            borderWidth: 1,
            borderColor: "rgba(255,255,255,0.14)",
          }}
        >
          <Text style={{ color: "#F5F6F8", fontSize: 13, fontWeight: "600" }}>
            {hideMoney ? <T>Show $</T> : <T>Hide $</T>}
          </Text>
        </Pressable>

        <Pressable
          accessibilityRole="button"
          onPress={onToggleFrame}
          style={{
            paddingHorizontal: 14,
            paddingVertical: 9,
            borderRadius: 10,
            backgroundColor: "rgba(255,255,255,0.08)",
            borderWidth: 1,
            borderColor: "rgba(255,255,255,0.14)",
          }}
        >
          <Text style={{ color: "#F5F6F8", fontSize: 13, fontWeight: "600" }}>
            {frame === "dark" ? <T>Dark</T> : <T>Light</T>}
          </Text>
        </Pressable>

        <Pressable
          accessibilityRole="button"
          onPress={onShare}
          style={{
            paddingHorizontal: 16,
            paddingVertical: 9,
            borderRadius: 10,
            backgroundColor: PALETTE.indigo,
          }}
        >
          <Text style={{ color: "#0B0D12", fontSize: 13, fontWeight: "700" }}>
            <T>Share</T>
          </Text>
        </Pressable>

        <Pressable
          accessibilityRole="button"
          onPress={onReplay}
          style={{
            paddingHorizontal: 14,
            paddingVertical: 9,
            borderRadius: 10,
            backgroundColor: "rgba(255,255,255,0.08)",
            borderWidth: 1,
            borderColor: "rgba(255,255,255,0.14)",
          }}
        >
          <Text style={{ color: "#F5F6F8", fontSize: 13, fontWeight: "600" }}>
            <T>Replay</T>
          </Text>
        </Pressable>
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
  const [index, setIndex] = useState(0);
  const [playing, setPlaying] = useState(true);
  const [hideMoney, setHideMoney] = useState(false);
  const [frame, setFrame] = useState<"dark" | "light">("dark");

  const totalCount = live.environments.length;
  const connectedCount = live.environments.filter((env) => env.isConnected).length;
  const failedCount = live.environments.filter((env) => env.isConnected && env.hasError).length;
  const readyCount = connectedCount - failedCount;
  const leftOutCount = totalCount - connectedCount + (readyCount > 0 ? failedCount : 0);
  const anyFailedLeftOut = readyCount > 0 && failedCount > 0;
  const storyModel =
    (leftOutCount === 0 || ignoredOffline) && !live.isPending && live.merged !== null
      ? buildWrappedStoryModel(live.merged)
      : null;
  const chaptersCount =
    storyModel && !storyModel.isEmpty ? activeChaptersFor(storyModel).length : 0;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- auto-advance story playback timer
  useEffect(() => {
    if (!playing || chaptersCount <= 1 || index >= chaptersCount - 1) return;
    const timer = setTimeout(() => {
      setIndex((prev) => Math.min(chaptersCount - 1, prev + 1));
    }, CHAPTER_DUR_MS);
    return () => clearTimeout(timer);
  }, [playing, chaptersCount, index]);

  if (leftOutCount > 0 && !ignoredOffline) {
    const offlineCount = leftOutCount;
    return (
      <View
        style={{
          flex: 1,
          justifyContent: "space-between",
          backgroundColor: PALETTE.ink,
          paddingHorizontal: 24,
          paddingTop: insets.top + 16,
          paddingBottom: insets.bottom + 24,
        }}
      >
        <StatusBar barStyle="light-content" />
        <View
          style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}
        >
          <Text style={{ color: "#F4EFE6", fontSize: 15, fontWeight: "700" }}>T3 Code</Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt`Close Wrapped`}
            onPress={onClose}
            hitSlop={12}
          >
            <Text style={{ color: "rgba(244,239,230,0.72)", fontSize: 15, fontWeight: "600" }}>
              <T>Back</T>
            </Text>
          </Pressable>
        </View>
        <View style={{ gap: 10 }}>
          <Text style={{ color: "#F4EFE6", fontSize: 38, fontWeight: "800", letterSpacing: -1 }}>
            {offlineCount === 1 ? (
              <T>One machine</T>
            ) : (
              <T>
                <Var>{offlineCount}</Var> machines
              </T>
            )}
          </Text>
          <Text
            style={{ color: PALETTE.indigo, fontSize: 38, fontWeight: "800", letterSpacing: -1 }}
          >
            {anyFailedLeftOut ? <T>unavailable.</T> : <T>offline.</T>}
          </Text>
          <Text style={{ color: "rgba(244,239,230,0.66)", fontSize: 16 }}>
            <T>
              <Var>{readyCount}</Var> of <Var>{totalCount}</Var> machines ready.
            </T>
          </Text>
          <View style={{ marginTop: 16, flexDirection: "row", flexWrap: "wrap", gap: 12 }}>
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
          style={{
            flex: 1,
            justifyContent: "space-between",
            backgroundColor: PALETTE.ink,
            paddingHorizontal: 24,
            paddingTop: insets.top + 16,
            paddingBottom: insets.bottom + 24,
          }}
        >
          <StatusBar barStyle="light-content" />
          <View
            style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}
          >
            <Text style={{ color: "#F4EFE6", fontSize: 15, fontWeight: "700" }}>T3 Code</Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt`Close Wrapped`}
              onPress={onClose}
              hitSlop={12}
            >
              <Text style={{ color: "rgba(244,239,230,0.72)", fontSize: 15, fontWeight: "600" }}>
                <T>Back</T>
              </Text>
            </Pressable>
          </View>
          <View style={{ gap: 8 }}>
            <Text style={{ color: "#F4EFE6", fontSize: 38, fontWeight: "800" }}>
              <T>Could not load</T>
            </Text>
            <Text style={{ color: PALETTE.indigo, fontSize: 38, fontWeight: "800" }}>
              <T>Wrapped.</T>
            </Text>
            <Text style={{ color: "rgba(244,239,230,0.66)", fontSize: 16, marginTop: 8 }}>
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
        style={{
          flex: 1,
          alignItems: "center",
          justifyContent: "center",
          gap: 16,
          backgroundColor: PALETTE.ink,
          paddingHorizontal: 24,
          paddingTop: insets.top,
          paddingBottom: insets.bottom,
        }}
      >
        <StatusBar barStyle="light-content" />
        <AppActivityIndicator />
        <Text style={{ color: "rgba(244,239,230,0.72)", fontSize: 15, fontWeight: "500" }}>
          <T>Reading your year...</T>
        </Text>
      </View>
    );
  }

  const model = buildWrappedStoryModel(live.merged);
  if (model.isEmpty) {
    return (
      <View
        style={{
          flex: 1,
          justifyContent: "space-between",
          backgroundColor: PALETTE.ink,
          paddingHorizontal: 24,
          paddingTop: insets.top + 16,
          paddingBottom: insets.bottom + 24,
        }}
      >
        <StatusBar barStyle="light-content" />
        <View
          style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}
        >
          <Text style={{ color: "#F4EFE6", fontSize: 15, fontWeight: "700" }}>T3 Code</Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt`Close Wrapped`}
            onPress={onClose}
            hitSlop={12}
          >
            <Text style={{ color: "rgba(244,239,230,0.72)", fontSize: 15, fontWeight: "600" }}>
              <T>Back</T>
            </Text>
          </Pressable>
        </View>
        <View style={{ gap: 6 }}>
          <Text style={{ color: "#F4EFE6", fontSize: 40, fontWeight: "800" }}>
            <T>No prompts</T>
          </Text>
          <Text style={{ color: PALETTE.indigo, fontSize: 40, fontWeight: "800" }}>
            <T>yet.</T>
          </Text>
          <Text style={{ color: "rgba(244,239,230,0.66)", fontSize: 16, marginTop: 8 }}>
            <T>Start a thread to get going.</T>
          </Text>
        </View>
        <View />
      </View>
    );
  }

  const chapters = activeChaptersFor(model);
  const lastIndex = chapters.length - 1;
  const activeIndex = Math.max(0, Math.min(lastIndex, index));
  const chapter = chapters[activeIndex] ?? chapters[0]!;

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

  const transportBg = chapter.dark ? "rgba(19,20,24,0.56)" : "rgba(14,16,21,0.08)";
  const transportBorder = chapter.dark ? "rgba(255,255,255,0.12)" : "rgba(14,16,21,0.12)";

  return (
    <View
      style={{
        flex: 1,
        backgroundColor: chapter.bg,
        paddingHorizontal: 22,
        paddingTop: insets.top + 14,
        paddingBottom: insets.bottom + 18,
      }}
    >
      <StatusBar barStyle={chapter.dark ? "light-content" : "dark-content"} />

      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          paddingBottom: 12,
        }}
      >
        <Text style={{ color: chapter.ink, fontSize: 18, fontWeight: "700", letterSpacing: -0.3 }}>
          T3 Code
        </Text>
        <Text style={{ color: chapter.ink, fontSize: 18, fontWeight: "600", letterSpacing: -0.3 }}>
          <T>
            Wrapped <Var>{WRAPPED_YEAR}</Var>
          </T>
        </Text>
      </View>

      <Animated.View
        key={chapter.id}
        entering={FadeInDown.duration(560).easing(GABRIEL_EASE)}
        style={{ flex: 1 }}
      >
        <ChapterBody
          chapter={chapter}
          model={model}
          hideMoney={hideMoney}
          frame={frame}
          onToggleMoney={() => setHideMoney((prev) => !prev)}
          onToggleFrame={() => setFrame((prev) => (prev === "dark" ? "light" : "dark"))}
          onReplay={() => {
            setIndex(0);
            setPlaying(true);
          }}
          onShare={handleShare}
        />
      </Animated.View>

      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "center",
          gap: 14,
          paddingTop: 12,
        }}
      >
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`Back`}
          disabled={activeIndex === 0}
          onPress={() => setIndex(Math.max(0, activeIndex - 1))}
          style={{
            width: 46,
            height: 46,
            borderRadius: 23,
            backgroundColor: transportBg,
            borderWidth: 1,
            borderColor: transportBorder,
            alignItems: "center",
            justifyContent: "center",
            opacity: activeIndex === 0 ? 0.35 : 1,
          }}
        >
          <Text style={{ color: chapter.ink, fontSize: 22, fontWeight: "500", lineHeight: 24 }}>
            ‹
          </Text>
        </Pressable>

        <Pressable
          accessibilityRole="button"
          accessibilityLabel={activeIndex === lastIndex ? gt`Replay` : gt`Next`}
          onPress={() => {
            if (activeIndex === lastIndex) {
              setIndex(0);
              setPlaying(true);
            } else {
              setPlaying((prev) => !prev);
            }
          }}
          style={{
            width: 46,
            height: 46,
            borderRadius: 23,
            backgroundColor: transportBg,
            borderWidth: 1,
            borderColor: transportBorder,
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          {activeIndex < lastIndex ? (
            <TransportProgressRing
              key={`${chapter.id}-${activeIndex}`}
              playing={playing}
              accent={chapter.accent}
            />
          ) : null}
          <Text style={{ color: chapter.ink, fontSize: 16, fontWeight: "700", lineHeight: 18 }}>
            {activeIndex === lastIndex ? "↻" : playing ? "❚❚" : "▶"}
          </Text>
        </Pressable>

        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`Next`}
          disabled={activeIndex === lastIndex}
          onPress={() => setIndex(Math.min(lastIndex, activeIndex + 1))}
          style={{
            width: 46,
            height: 46,
            borderRadius: 23,
            backgroundColor: transportBg,
            borderWidth: 1,
            borderColor: transportBorder,
            alignItems: "center",
            justifyContent: "center",
            opacity: activeIndex === lastIndex ? 0.35 : 1,
          }}
        >
          <Text style={{ color: chapter.ink, fontSize: 22, fontWeight: "500", lineHeight: 24 }}>
            ›
          </Text>
        </Pressable>
      </View>
    </View>
  );
}

export function WrappedRouteScreen() {
  const gt = useGT();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const { width } = useWindowDimensions();
  const machines = useWrappedMachines();
  const retryNow = useAtomCommand(environmentCatalog.retryNow, "environment retry");
  const [started, setStarted] = useState(false);

  const connected = machines.filter((machine) => machine.isConnected);
  const offline = machines.filter((machine) => !machine.isConnected);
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
      style={{
        flex: 1,
        justifyContent: "space-between",
        backgroundColor: PALETTE.ink,
        paddingTop: insets.top + 14,
        paddingBottom: insets.bottom + 24,
      }}
    >
      <StatusBar barStyle="light-content" />

      <View />

      <Animated.View entering={FadeIn.duration(650).easing(GABRIEL_EASE)}>
        <T3HorizonCover year={WRAPPED_YEAR} width={width} />

        <View style={{ paddingHorizontal: 24, marginTop: 8, gap: 4, alignItems: "flex-end" }}>
          {machines.map((machine) => (
            <Text
              key={machine.environmentId}
              numberOfLines={1}
              style={{
                color: machine.isConnected ? "rgba(244,239,230,0.88)" : "rgba(244,239,230,0.42)",
                fontSize: 14,
                fontWeight: "500",
              }}
            >
              {machine.label}
            </Text>
          ))}
        </View>
      </Animated.View>

      <View
        style={{
          paddingHorizontal: 24,
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 12,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 16 }}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt`Close Wrapped`}
            onPress={handleClose}
            hitSlop={10}
          >
            <Text style={{ color: "rgba(244,239,230,0.72)", fontSize: 15, fontWeight: "600" }}>
              <T>Back</T>
            </Text>
          </Pressable>

          {offline.length > 0 ? (
            <Pressable
              accessibilityRole="button"
              onPress={() => {
                for (const machine of offline) {
                  void retryNow(machine.environmentId);
                }
              }}
              hitSlop={10}
            >
              <Text style={{ color: PALETTE.indigo, fontSize: 15, fontWeight: "600" }}>
                <T>Reconnect</T>
              </Text>
            </Pressable>
          ) : null}
        </View>

        <Pressable
          accessibilityRole="button"
          disabled={connected.length === 0}
          onPress={() => setStarted(true)}
          style={{
            paddingHorizontal: 22,
            paddingVertical: 13,
            borderRadius: 12,
            backgroundColor: connected.length > 0 ? PALETTE.indigo : "rgba(129,140,248,0.3)",
          }}
        >
          <Text style={{ color: "#0B0D12", fontSize: 15, fontWeight: "700" }}>
            <T>Get my year</T>
          </Text>
        </Pressable>
      </View>
    </View>
  );
}
