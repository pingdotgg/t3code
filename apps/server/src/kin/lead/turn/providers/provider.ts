import type { KinCapability } from "@t3tools/contracts";
import type * as Layer from "effect/Layer";

/**
 * Everything a provider contributes to Kin: its driver, its names for the built-ins Kin relies on
 * (one it lacks is left out, and `KIN_PROVIDER_FACTS` says so), and `install`, which tells
 * `KinSessions` whether the model in use can look a tool up and applies its plan to the T3 seam
 * its adapter runs sessions through. All else is shared.
 */
export interface KinProvider<Seam> {
  readonly driver: string;
  /** Deferred tools are found by the provider, by Kin, or not deferred at all (`none`). */
  readonly lookup: "provider" | "kin" | "none";
  /** Whether per-turn context can go in a side channel beside the person's message. */
  readonly turnContextBeside: boolean;
  readonly capabilities: Partial<Readonly<Record<KinCapability, ReadonlyArray<string>>>>;
  readonly install: <E, R>(base: Layer.Layer<Seam, E, R>) => Layer.Layer<Seam, unknown, unknown>;
}

const claudeOpusAndSonnetWeights = {
  input: 1,
  read: 0.05,
  write5m: 1.25,
  write1h: 2,
  output: 5,
} as const;
const claudeHaikuWeights = { ...claudeOpusAndSonnetWeights, read: 0.1 } as const;

/** Relative token prices in units of plain input. Unpriced models have no cost comparison. */
export const cacheWeights = (driver: string, model: string) => {
  if (driver !== "claudeAgent") return undefined;
  switch (model) {
    case "claude-opus-5-5":
    case "claude-sonnet-5-5":
      return claudeOpusAndSonnetWeights;
    case "claude-haiku-5-5":
      return claudeHaikuWeights;
    default:
      return undefined;
  }
};

/** Placement of a stable, cacheable instruction block on a provider's request. */
export type InstructionPlacement = "system" | "leadingBlock";

export const instructionPlacement = (driver: string): InstructionPlacement =>
  driver === "claudeAgent" ? "leadingBlock" : "system";
