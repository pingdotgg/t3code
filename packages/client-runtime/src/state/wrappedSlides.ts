import { WrappedFamily } from "@t3tools/contracts/wrapped";
import type { WrappedReport } from "@t3tools/shared/wrappedReport";

/* Which of the Wrapped story's slides a year has, and how each one looks. */

type Shares = NonNullable<NonNullable<WrappedReport["families"]>[number]["shares"]>;

/** The family with the largest share; ties go to the one listed first. */
export const leadingFamily = (shares: Shares): WrappedFamily =>
  WrappedFamily.literals.reduce((a, b) => ((shares[b] ?? 0) > (shares[a] ?? 0) ? b : a));

export type SlideId =
  | "start"
  | "families"
  | "mainModel"
  | "spend"
  | "machines"
  | "launches"
  | "handoffs"
  | "hours"
  | "promptsPerDay"
  | "ranking"
  | "agents"
  | "away"
  | "longestThread"
  | "workday"
  | "title"
  | "finale";

export interface SlideLook {
  readonly id: SlideId;
  readonly dur: number;
  readonly bg: string;
  readonly ink: string;
  readonly dim: string;
  readonly accent: string;
  readonly dark: boolean;
}

export const LOOKS: Record<Exclude<SlideId, "finale">, SlideLook> = {
  start: {
    id: "start",
    dur: 7000,
    bg: "#F3F0E8",
    ink: "#0E1015",
    dim: "rgba(14,16,21,.66)",
    accent: "#153CC6",
    dark: false,
  },
  families: {
    id: "families",
    dur: 8000,
    bg: "#0F1117",
    ink: "#FFFFFF",
    dim: "rgba(255,255,255,.7)",
    accent: "#F08A5D",
    dark: true,
  },
  mainModel: {
    id: "mainModel",
    dur: 8000,
    bg: "#E4E9F7",
    ink: "#10142A",
    dim: "rgba(16,20,42,.68)",
    accent: "#B4461F",
    dark: false,
  },
  spend: {
    id: "spend",
    dur: 9000,
    bg: "#082A20",
    ink: "#F7F3E8",
    dim: "rgba(247,243,232,.72)",
    accent: "#6EE7B7",
    dark: true,
  },
  machines: {
    id: "machines",
    dur: 9000,
    bg: "#FFD02E",
    ink: "#1A1300",
    dim: "rgba(26,19,0,.74)",
    accent: "#1B33D1",
    dark: false,
  },
  launches: {
    id: "launches",
    dur: 8500,
    bg: "#8FD3FF",
    ink: "#05203A",
    dim: "rgba(5,32,58,.76)",
    accent: "#1B33D1",
    dark: false,
  },
  handoffs: {
    id: "handoffs",
    dur: 9000,
    bg: "#04392C",
    ink: "#F6F1E1",
    dim: "rgba(246,241,225,.76)",
    accent: "#7CF3C2",
    dark: true,
  },
  hours: {
    id: "hours",
    dur: 8000,
    bg: "#FFF3E2",
    ink: "#191412",
    dim: "rgba(25,20,18,.68)",
    accent: "#C2410C",
    dark: false,
  },
  promptsPerDay: {
    id: "promptsPerDay",
    dur: 7500,
    bg: "#B81D0C",
    ink: "#FFF6EC",
    dim: "rgba(255,246,236,.84)",
    accent: "#FFD9A0",
    dark: true,
  },
  ranking: {
    id: "ranking",
    dur: 8000,
    bg: "#2B1166",
    ink: "#F7F2FF",
    dim: "rgba(247,242,255,.76)",
    accent: "#F5C2FF",
    dark: true,
  },
  agents: {
    id: "agents",
    dur: 8500,
    bg: "#153CC6",
    ink: "#FFFFFF",
    dim: "rgba(255,255,255,.82)",
    accent: "#7DE3FF",
    dark: true,
  },
  away: {
    id: "away",
    dur: 9000,
    bg: "#BDF5D6",
    ink: "#06281D",
    dim: "rgba(6,40,29,.76)",
    accent: "#0A7A52",
    dark: false,
  },
  longestThread: {
    id: "longestThread",
    dur: 8000,
    bg: "#F2541B",
    ink: "#2A0B02",
    dim: "rgba(42,11,2,.8)",
    accent: "#FFF3E2",
    dark: false,
  },
  workday: {
    id: "workday",
    dur: 8500,
    bg: "#FFB8DA",
    ink: "#2B0A1E",
    dim: "rgba(43,10,30,.74)",
    accent: "#C4005F",
    dark: false,
  },
  title: {
    id: "title",
    dur: 7500,
    bg: "#3D1BA8",
    ink: "#F6F1FF",
    dim: "rgba(246,241,255,.8)",
    accent: "#DDFB4B",
    dark: true,
  },
};

/** The start page and the card. */
export const ENDING: SlideLook = {
  id: "finale",
  dur: 5000,
  bg: "#D5C4FF",
  ink: "#1C1036",
  dim: "rgba(28,16,54,.72)",
  accent: "#3B1A9E",
  dark: false,
};

/**
 * What the machines slide can say: how much of all spend was in T3 Code, or the least it was when
 * other tools could not be counted everywhere. Without them it is the person's place among others,
 * else which machine spent the most, as the spend slide has already told T3 Code's total.
 */
export function machinesStory({
  machines,
  spend,
}: WrappedReport): "share" | "atLeast" | "place" | "most" | null {
  if (!machines || !spend) return null;
  if (machines.isComplete) return "share";
  if (machines.countsOtherTools) return "atLeast";
  if (spend.topPercent !== undefined) return "place";
  return machines.list.length > 1 ? "most" : null;
}

/** Which slides a year has enough history for, in order. */
export function slidesOf(report: WrappedReport): ReadonlyArray<SlideId> {
  const story = report.families ? familyStory(report.families) : null;
  const showAgents = report.peakAgents >= 2 && report.peak && !report.away && !report.workday;
  return [
    "start",
    ...(story ? (["families"] as const) : []),
    ...(report.mainModel ? (["mainModel"] as const) : []),
    ...(report.spend ? (["spend"] as const) : []),
    ...(machinesStory(report) ? (["machines"] as const) : []),
    ...(report.launches ? (["launches"] as const) : []),
    ...(report.handoffs?.length ? (["handoffs"] as const) : []),
    ...(report.hours ? (["hours"] as const) : []),
    ...(report.promptsPerDay ? (["promptsPerDay"] as const) : []),
    ...(bestRanking(report) ? (["ranking"] as const) : []),
    ...(showAgents ? (["agents"] as const) : []),
    ...(report.away ? (["away"] as const) : []),
    ...(report.longestThread ? (["longestThread"] as const) : []),
    ...(report.workday ? (["workday"] as const) : []),
    ...(report.prompts > 0 ? (["title"] as const) : []),
    "finale",
  ];
}

/** Who led each period, and how often that changed. Null when an unnamed lab led. */
export function familyStory(families: NonNullable<WrappedReport["families"]>) {
  const led = families.flatMap(({ start, shares }) =>
    shares ? [{ start, family: leadingFamily(shares) }] : [],
  );
  if (led.length === 0 || led.some(({ family }) => family === "other")) return null;
  const switches = led.filter(
    (entry, index) => index > 0 && entry.family !== led[index - 1]!.family,
  );
  const leaders = WrappedFamily.literals
    .filter((family) => led.some((entry) => entry.family === family))
    .sort(
      (a, b) =>
        led.filter((entry) => entry.family === b).length -
        led.filter((entry) => entry.family === a).length,
    );
  return { first: led[0]!.family, switches, leaders };
}

/** The rarest place without a slide yet: the very rarest is the title's, and agents have theirs. */
export const bestRanking = (report: WrappedReport) =>
  report.rankings.slice(1).find(({ stat }) => stat !== "agentsAtOnce");
