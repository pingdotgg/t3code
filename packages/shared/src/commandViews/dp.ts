import type { OrchestrationV2CommandSummaryChip } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { positionalArgs } from "./commandLine.ts";
import type {
  CommandInvocation,
  CommandViewDefinition,
  DpInitiativeView,
  DpPairDigestView,
} from "./types.ts";

// Every dp flag on these subcommands is a switch, so nothing after a flag is its value.
const NO_VALUE_FLAGS: ReadonlySet<string> = new Set();

// dp prints spend only inside the digest's human-readable spend line, e.g. "spend: $187.29 / $920.00".
const SPEND_LINE = /\$([\d,]+(?:\.\d+)?)\s*\/\s*\$([\d,]+(?:\.\d+)?)/;

const Lines = Schema.optional(Schema.NullOr(Schema.Array(Schema.String)));

const PairDigestJson = Schema.Struct({
  type: Schema.Literal("pair-digest"),
  state: Schema.optional(Schema.NullOr(Schema.String)),
  mode: Schema.optional(Schema.NullOr(Schema.String)),
  flags: Lines,
  sections: Schema.optional(
    Schema.NullOr(Schema.Record(Schema.String, Schema.NullOr(Schema.Array(Schema.String)))),
  ),
});

const InitiativeJson = Schema.Struct({
  initiative: Schema.Struct({ slug: Schema.String, title: Schema.String }),
  closed: Schema.optional(Schema.NullOr(Schema.Boolean)),
  parts: Schema.optional(
    Schema.NullOr(
      Schema.Array(
        Schema.Struct({
          id: Schema.String,
          title: Schema.String,
          wave: Schema.Int,
          status: Schema.String,
        }),
      ),
    ),
  ),
  waves: Schema.optional(
    Schema.NullOr(Schema.Array(Schema.Struct({ number: Schema.Int, closed: Schema.Boolean }))),
  ),
});

const decodePairDigest = Schema.decodeUnknownOption(PairDigestJson);
const decodeInitiative = Schema.decodeUnknownOption(InitiativeJson);

function subcommandArgs(invocation: CommandInvocation, group: string, action: string) {
  const positionals = positionalArgs(invocation.args, NO_VALUE_FLAGS);
  return positionals[0] === group && positionals[1] === action ? positionals.slice(2) : null;
}

const dollars = (text: string) => Number(text.replaceAll(",", ""));

function readSpend(lines: ReadonlyArray<string> | null | undefined): DpPairDigestView["spend"] {
  const match = lines?.[0] === undefined ? null : SPEND_LINE.exec(lines[0]);
  if (match === null) return undefined;
  const spentUsd = dollars(match[1]!);
  const ceilingUsd = dollars(match[2]!);
  return Number.isFinite(spentUsd) && Number.isFinite(ceilingUsd)
    ? { spentUsd, ceilingUsd }
    : undefined;
}

const pairDigestView: CommandViewDefinition<DpPairDigestView> = {
  program: "dp",
  match(invocation) {
    const rest = subcommandArgs(invocation, "pair", "digest");
    if (rest === null) return null;
    return rest[0] === undefined
      ? { view: "dp.pair.digest" }
      : { view: "dp.pair.digest", subject: rest[0] };
  },
  decode(json) {
    return Option.getOrUndefined(
      Option.map(decodePairDigest(json), (digest) => {
        const sections = Object.entries(digest.sections ?? {}).flatMap(([name, lines]) =>
          lines === null ? [] : [{ name, lines }],
        );
        return {
          view: "dp.pair.digest" as const,
          state: digest.state ?? undefined,
          mode: digest.mode ?? undefined,
          flags: digest.flags ?? [],
          spend: readSpend(digest.sections?.spend),
          sections,
        };
      }),
    );
  },
  chips(view) {
    const chips: OrchestrationV2CommandSummaryChip[] = [];
    if (view.spend !== undefined) {
      chips.push({
        fact: "spendUsd",
        count: Math.round(view.spend.spentUsd),
        total: Math.round(view.spend.ceilingUsd),
      });
    }
    const flag = view.flags[0];
    if (flag !== undefined) chips.push({ fact: "flag", value: flag, tone: "warning" });
    return chips;
  },
};

const initiativeView: CommandViewDefinition<DpInitiativeView> = {
  program: "dp",
  match(invocation) {
    const rest = subcommandArgs(invocation, "initiative", "show");
    if (rest === null) return null;
    return rest[0] === undefined
      ? { view: "dp.initiative.show" }
      : { view: "dp.initiative.show", subject: rest[0] };
  },
  decode(json) {
    return Option.getOrUndefined(
      Option.map(decodeInitiative(json), (initiative) => {
        const parts = initiative.parts ?? [];
        const waves = initiative.waves ?? [];
        return {
          view: "dp.initiative.show" as const,
          slug: initiative.initiative.slug,
          title: initiative.initiative.title,
          closed: initiative.closed ?? false,
          parts,
          partCount: parts.length,
          mergedPartCount: parts.filter((part) => part.status === "merged").length,
          waveCount: waves.length,
          currentWave: (waves.find((wave) => !wave.closed) ?? waves.at(-1))?.number,
        };
      }),
    );
  },
  chips(view) {
    const chips: OrchestrationV2CommandSummaryChip[] = [];
    if (view.currentWave !== undefined) {
      chips.push({ fact: "wave", count: view.currentWave, total: view.waveCount });
    }
    if (view.partCount > 0) {
      chips.push({ fact: "mergedParts", count: view.mergedPartCount, total: view.partCount });
    }
    return chips;
  },
  subject: (view) => view.slug,
};

export const dpDefinitions: ReadonlyArray<CommandViewDefinition> = [pairDigestView, initiativeView];
