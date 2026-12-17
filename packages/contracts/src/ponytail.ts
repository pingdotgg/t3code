import * as Schema from "effect/Schema";

import { NonNegativeInt, ThreadId } from "./baseSchemas.ts";

/** Levels of the ponytail Claude Code plugin (github.com/DietrichGebert/ponytail). */
export const PonytailLevel = Schema.Literals(["off", "lite", "full", "ultra"]);
export type PonytailLevel = typeof PonytailLevel.Type;

export const PonytailBandInput = Schema.Struct({ threadId: ThreadId });
export type PonytailBandInput = typeof PonytailBandInput.Type;

/** What ponytail's own Claude Code band shows for a session, for a Claude thread. */
export const PonytailBand = Schema.Struct({
  /** False when the plugin is not installed or `/ponytail band off` hid the band. */
  shown: Schema.Boolean,
  level: PonytailLevel,
  /** Null when no record could be priced. */
  costUsd: Schema.NullOr(Schema.Number),
  lastTurnCostUsd: Schema.NullOr(Schema.Number),
  tokens: NonNegativeInt,
  turns: NonNegativeInt,
  agentMs: NonNegativeInt,
  reused: NonNegativeInt,
  created: NonNegativeInt,
  /** Null until three definitions were reused or created, as in ponytail. */
  reusePercent: Schema.NullOr(NonNegativeInt),
});
export type PonytailBand = typeof PonytailBand.Type;
