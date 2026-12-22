import type {
  WrappedBehaviorArchetype,
  WrappedStoryModel,
} from "@t3tools/shared/wrappedStoryModel";
import { part, plural, useGT, useLocale } from "gt-react";

type GT = ReturnType<typeof useGT>;

const fmt = (value: number) => value.toLocaleString("en-US");

/* Every string the story and the share card draw. The card is painted on a canvas by plain
   functions, so they take this object instead of calling hooks. */
function buildWrappedCopy(gt: GT, locale: string) {
  const days = (count: number) =>
    gt`${plural(
      { count },
      {
        one: part`${{ formatted: fmt(count) }} day`,
        other: part`${{ formatted: fmt(count) }} days`,
      },
    )}`;
  const threads = (count: number) =>
    gt`${plural(
      { count },
      {
        one: part`${{ formatted: fmt(count) }} thread`,
        other: part`${{ formatted: fmt(count) }} threads`,
      },
    )}`;
  const subagents = (count: number) =>
    gt`${plural(
      { count },
      {
        one: part`${{ formatted: fmt(count) }} subagent`,
        other: part`${{ formatted: fmt(count) }} subagents`,
      },
    )}`;
  const prompts = (count: number) =>
    gt`${plural(
      { count },
      {
        one: part`${{ formatted: fmt(count) }} prompt`,
        other: part`${{ formatted: fmt(count) }} prompts`,
      },
    )}`;

  return {
    /** Dates are drawn by the same plain functions, so the language travels with the strings. */
    locale,

    /* ── Titles ── */
    eraLine1: (era: WrappedStoryModel["era"]) =>
      era === "before-alpha" ? gt`Before` : gt`Class of`,
    eraLine2: (era: WrappedStoryModel["era"], year: number) =>
      era === "beta" ? gt`Beta.` : era === null ? `${year}.` : gt`Alpha.`,
    timingTitle: (timing: WrappedStoryModel["timing"]) => {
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
    },
    archetypeTitle: (archetype: WrappedBehaviorArchetype) => {
      switch (archetype) {
        case "orchestrator":
          return gt`The Orchestrator`;
        case "mobile-commander":
          return gt`The Mobile Commander`;
        case "polyglot":
          return gt`The Polyglot`;
        case "solo-shipper":
          return gt`The Solo Shipper`;
        case "night-owl":
          return gt`The Night Owl`;
        case "early-bird":
          return gt`The Early Bird`;
        case "sunset-shipper":
          return gt`The Sunset Shipper`;
        case "builder":
          return gt`The Builder`;
      }
    },
    archetypeTagline: (archetype: WrappedBehaviorArchetype) => {
      switch (archetype) {
        case "orchestrator":
          return gt`You don't prompt one agent. You run a fleet.`;
        case "mobile-commander":
          return gt`You ship and steer from your phone like it's a cockpit.`;
        case "polyglot":
          return gt`Right model for every job, handed off cleanly.`;
        case "solo-shipper":
          return gt`Focused threads, fast merges, zero wasted motion.`;
        case "night-owl":
          return gt`Your best code ships while everyone else sleeps.`;
        case "early-bird":
          return gt`Up before standup, PRs already waiting.`;
        case "sunset-shipper":
          return gt`Golden hour is your shipping hour.`;
        case "builder":
          return gt`Steady, relentless progress all year.`;
      }
    },
    titleStop: gt({ context: "full stop that closes a two-word title, such as “Night Owl.”" })`.`,
    freeSpiritReason: gt`No favorite hour. You prompt around the clock.`,

    /* ── Counts, number included ── */
    days,
    threads,
    subagents,
    prompts,
    agents: (count: number) =>
      gt`${plural(
        { count },
        {
          one: part`${{ formatted: fmt(count) }} agent`,
          other: part`${{ formatted: fmt(count) }} agents`,
        },
      )}`,
    pullRequests: (count: number) =>
      gt`${plural(
        { count },
        {
          one: part`${{ formatted: fmt(count) }} pull request`,
          other: part`${{ formatted: fmt(count) }} pull requests`,
        },
      )}`,
    commands: (count: number) =>
      gt`${plural(
        { count },
        {
          one: part`${{ formatted: fmt(count) }} command`,
          other: part`${{ formatted: fmt(count) }} commands`,
        },
      )}`,
    edits: (count: number) =>
      gt`${plural(
        { count },
        {
          one: part`${{ formatted: fmt(count) }} edit`,
          other: part`${{ formatted: fmt(count) }} edits`,
        },
      )}`,
    searches: (count: number) =>
      gt`${plural(
        { count },
        {
          one: part`${{ formatted: fmt(count) }} search`,
          other: part`${{ formatted: fmt(count) }} searches`,
        },
      )}`,
    tools: (count: number) =>
      gt`${plural(
        { count },
        {
          one: part`${{ formatted: fmt(count) }} tool`,
          other: part`${{ formatted: fmt(count) }} tools`,
        },
      )}`,
    runs: (count: number) =>
      gt`${plural(
        { count },
        {
          one: part`${{ formatted: fmt(count) }} run`,
          other: part`${{ formatted: fmt(count) }} runs`,
        },
      )}`,
    threadsAtOnce: (count: number) =>
      gt`${plural(
        { count },
        {
          one: part`${{ formatted: fmt(count) }} thread at once`,
          other: part`${{ formatted: fmt(count) }} threads at once`,
        },
      )}`,
    handoffs: (count: number) =>
      gt`${plural(
        { count },
        {
          one: part`${{ formatted: fmt(count) }}× handoff`,
          other: part`${{ formatted: fmt(count) }}× handoffs`,
        },
      )}`,

    /* ── Unit words; the figure is drawn on its own, in bold ── */
    threadsUnit: (count: number) => gt`${plural({ count }, { one: "thread", other: "threads" })}`,
    promptsUnit: (count: number) => gt`${plural({ count }, { one: "prompt", other: "prompts" })}`,
    prsMergedUnit: (count: number) =>
      gt`${plural({ count }, { one: "PR merged", other: "PRs merged" })}`,
    linesUnit: gt`lines`,
    daysUnit: (count: number) => gt`${plural({ count }, { one: "day", other: "days" })}`,
    providerHandoffsUnit: (count: number) =>
      gt`${plural({ count }, { one: "provider handoff", other: "provider handoffs" })}`,
    agentsAtOnce: (count: number) =>
      gt`${plural({ count }, { one: "agent at a time.", other: "agents at once." })}`,
    peakAgents: (count: number) =>
      gt`${plural({ count }, { one: "Peak agent", other: "Peak agents" })}`,

    /* ── Story labels ── */
    apiValue: (cost: string) => gt`${{ cost }} API value`,
    freshTokens: gt`Fresh tokens`,
    uncachedFootprint: (amount: string) => gt`${{ amount }} uncached footprint`,
    fullTokenFootprint: gt`Full token footprint`,
    byoSubscription: gt`BYO subscription`,
    workedAutonomously: gt`worked autonomously.`,
    fullDays: gt`24-hour days`,
    workWeeks: gt`40-hour workweeks`,
    longestSoloRun: gt`Longest solo run`,
    uninterrupted: gt`Uninterrupted`,
    stopPressed: gt`Stop pressed`,
    peakWord: gt`Peak`,
    peakAt: (label: string) => gt`Peak · ${{ label }}`,
    noModelData: gt`No model data.`,
    others: gt`Others`,
    providerHandoffs: gt`Provider handoffs`,
    actionsTaken: gt`actions taken by your agents.`,
    onePrompt: gt`1 prompt`,
    mergeRateLeverage: (pct: number, ratio: string) =>
      gt`${{ pct }}% merge rate · ${{ ratio }}× actions/prompt`,
    switchedIn: (month: string) => gt`Switched ${{ month }}`,
    peakShare: (month: string, pct: number) => gt`Peak ${{ month }} ${{ pct }}%`,
    fromPhone: (count: number) => gt`${{ formatted: fmt(count) }} from phone`,
    liveSteers: (count: number) =>
      gt`${plural(
        { count },
        {
          one: part`${{ formatted: fmt(count) }} live steer`,
          other: part`${{ formatted: fmt(count) }} live steers`,
        },
      )}`,
    peakAgentsStat: (count: number) =>
      gt`${plural(
        { count },
        {
          one: part`${{ formatted: fmt(count) }} peak agent`,
          other: part`${{ formatted: fmt(count) }} peak agents`,
        },
      )}`,
    prs: (count: number) =>
      gt`${plural(
        { count },
        {
          one: part`${{ formatted: fmt(count) }} PR`,
          other: part`${{ formatted: fmt(count) }} PRs`,
        },
      )}`,
    mergeRateOnly: (pct: number) => gt`${{ pct }}% merge rate`,
    actionsPerPromptPill: (ratio: string) => gt`${{ ratio }}× actions/prompt`,

    /* ── Controls ── */
    previous: gt`Previous`,
    next: gt`Next`,
    play: gt`Play`,
    pause: gt`Pause`,
    replay: gt`Replay`,
    hideMoney: gt`Hide $`,
    copyShort: gt({ context: "button, copies the share card" })`Copy`,
    copyImage: gt`Copy Image`,
    copied: gt`Copied`,
    saveShort: gt({ context: "button, saves the share card" })`Save`,
    savePng: gt`Save PNG`,
    saved: gt`Saved`,
    share: gt`Share`,
    failed: gt`Failed`,
    cardFrame: gt`Card frame`,
    frameDark: gt({ context: "share card colour" })`Dark`,
    frameLight: gt({ context: "share card colour" })`Light`,
    shareCard: (year: number) => gt`T3 Code Wrapped ${{ year }} share card`,

    /* ── Share card ── */
    cardApiValue: gt`API-EQUIVALENT VALUE`,
    cardWhatShipped: gt`WHAT YOU SHIPPED`,
    cardTopProject: (name: string) => gt`Top project · ${{ name }}`,
    cardCachedShort: (saved: string) => gt`${{ saved }} cached`,
    cardByoValue: gt`BYO value`,
    cardCachedUnit: gt({ context: "unit after an amount of money or a percentage" })`cached`,
    cardProjects: (count: number) =>
      gt`${plural(
        { count },
        {
          one: part`${{ formatted: fmt(count) }} project`,
          other: part`${{ formatted: fmt(count) }} projects`,
        },
      )}`,
    cardNetDeleting: (count: number) => gt`${{ formatted: fmt(count) }} net-deleting`,
    cardMobile: (count: number) => gt`${{ formatted: fmt(count) }} mobile`,
    cardActiveDays: (count: number) =>
      gt`${plural(
        { count },
        {
          one: part`${{ formatted: fmt(count) }} active day`,
          other: part`${{ formatted: fmt(count) }} active days`,
        },
      )}`,
    peakMonthPill: (month: string, detail: string) => gt`${{ month }} peak · ${{ detail }}`,
    cardTokensProcessed: gt`TOKENS PROCESSED`,
    cardPromptsSent: gt`PROMPTS SENT`,
    cardFresh: (pct: string) => gt`${{ pct }}% FRESH`,
    cardCached: (pct: string) => gt`${{ pct }}% CACHED`,
    cardThreads: (count: string) => gt`${{ count }} THREADS`,
    cardRuns: (count: string) => gt`${{ count }} RUNS`,
    threadsStarted: (count: string) => gt`${{ count }} threads started`,
    tokensProcessed: (tokens: string) => gt`${{ tokens }} tokens processed`,
    tokensProcessedBare: gt`tokens processed`,
    amountSaved: (amount: string) => gt`${{ amount }} saved`,
    cacheSavedByo: (pct: number, amount: string) =>
      gt`${{ pct }}% cache · ${{ amount }} saved · BYO sub`,
    costPerPrByo: (perPr: string, amount: string) =>
      gt`${{ perPr }}/PR · ${{ amount }} saved · BYO`,
    costPerPromptByo: (perPrompt: string, amount: string) =>
      gt`${{ perPrompt }}/prompt · ${{ amount }} saved · BYO`,
    tokensByo: (tokens: string) => gt`${{ tokens }} tokens · BYO sub`,
    cacheHitRateByo: (pct: number) => gt`${{ pct }}% prompt cache hit rate · BYO sub`,
    byoDays: (count: number) =>
      gt`${plural(
        { count },
        {
          one: part`BYO subscription · ${{ formatted: fmt(count) }} day`,
          other: part`BYO subscription · ${{ formatted: fmt(count) }} days`,
        },
      )}`,
    shareOfTokens: (pct: number) => gt`${{ pct }}% of tokens`,
    shareOfPrompts: (pct: number) => gt`${{ pct }}% of prompts`,
    soloWithStops: (duration: string, stops: string) => gt`${{ duration }} solo · ${{ stops }}×`,
    longestSolo: (duration: string) => gt`${{ duration }} longest solo`,
    peakHourWithStops: (duration: string, stops: string) =>
      gt`${{ duration }} peak hr · ${{ stops }}×`,
    peakHourParallel: (duration: string, ratio: string) =>
      gt`${{ duration }} peak hr · ${{ ratio }}× parallel`,
    peakTail: (peak: string) => gt`· ${{ peak }} peak`,
  } as const;
}

export type WrappedCopy = ReturnType<typeof buildWrappedCopy>;

export function useWrappedCopy(): WrappedCopy {
  const gt = useGT();
  const locale = useLocale();
  return buildWrappedCopy(gt, locale);
}
