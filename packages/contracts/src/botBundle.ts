import * as Schema from "effect/Schema";

import { IsoDateTime, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { Bot, BotBrainFileTier, BotId, BotKind, BotToolPolicy, BotWake } from "./bots.ts";
import { BotBehaviours, BotSkillFile, BotSkillName } from "./botSkills.ts";
import { RuntimeMode } from "./providerPolicy.ts";

/**
 * A bot as it moves between hosts: TruSphere's `trucode.bot-bundle` v1 (TSP-431,
 * `apps/api/src/services/bots/contract.ts`), field for field and limit for limit. Nothing secret
 * or host-bound travels: no gateway, credentials, project, brain path, private memory or
 * webhook. A bundle always arrives as a bot that is off until a person turns it on.
 */
export const BOT_BUNDLE_FORMAT = "trucode.bot-bundle";
export const BOT_BUNDLE_VERSION = 1;
/** TruSphere's limit for a whole bundle, as JSON. */
export const BOT_BUNDLE_MAX_BYTES = 8 * 1024 * 1024;

const smallJson = (maxBytes: number) =>
  Schema.makeFilter(
    (value: unknown) =>
      JSON.stringify(value).length <= maxBytes || `must be at most ${maxBytes} bytes of JSON`,
  );

/** Relative, `/`-separated, no `.` or `..`: TruSphere's `BrainFilePath`. */
const BundleBrainFilePath = TrimmedNonEmptyString.check(
  Schema.isMaxLength(300),
  Schema.isPattern(/^(?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]+$/),
  Schema.makeFilter(
    (path: string) =>
      !path.split("/").some((part) => part === "." || part === "..") ||
      "A brain file stays inside the brain folder.",
  ),
);

/**
 * TruSphere needs `provider` and `model`. `instanceId` is TruCode's own routing key; `provider` is
 * that instance's driver, so a bundle a newer host reads still names a known provider.
 */
export const BotBundleModelSelection = Schema.Struct({
  provider: TrimmedNonEmptyString,
  instanceId: Schema.optionalKey(TrimmedNonEmptyString),
  model: TrimmedNonEmptyString,
  options: Schema.optionalKey(Schema.Unknown),
}).check(smallJson(4_000));
export type BotBundleModelSelection = typeof BotBundleModelSelection.Type;

export const BotBundleBot = Schema.Struct({
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(100)),
  kind: BotKind,
  avatar: Bot.fields.avatar,
  avatarColor: Bot.fields.avatarColor,
  avatarCharacter: Bot.fields.avatarCharacter,
  instructions: Bot.fields.instructions,
  modelSelection: BotBundleModelSelection,
  runtimeMode: RuntimeMode,
  toolPolicy: BotToolPolicy,
  wake: BotWake,
  behaviours: Schema.optionalKey(BotBehaviours),
});
export type BotBundleBot = typeof BotBundleBot.Type;

export const BotBundleBrainFile = Schema.Struct({
  path: BundleBrainFilePath,
  tier: BotBrainFileTier,
  alwaysInContext: Schema.Boolean,
  content: Schema.String.check(Schema.isMaxLength(200_000)),
});
export type BotBundleBrainFile = typeof BotBundleBrainFile.Type;

/** A skill's accepted version. */
export const BotBundleSkill = Schema.Struct({
  name: BotSkillName,
  description: TrimmedNonEmptyString.check(Schema.isMaxLength(1_000)),
  body: Schema.String.check(Schema.isMaxLength(50_000)),
  files: Schema.Array(BotSkillFile).check(Schema.isMaxLength(20)),
});
export type BotBundleSkill = typeof BotBundleSkill.Type;

export const BotBundleRoutine = Schema.Struct({
  title: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
  prompt: TrimmedNonEmptyString.check(Schema.isMaxLength(20_000)),
  /** A scheduled task's schedule, as TruCode stores it. */
  schedule: Schema.Record(Schema.String, Schema.Unknown).check(smallJson(4_000)),
  enabled: Schema.Boolean,
  costCapUsd: Schema.optionalKey(
    Schema.NullOr(
      Schema.Number.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(100_000)),
    ),
  ),
  sourceTaskId: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(200))),
});
export type BotBundleRoutine = typeof BotBundleRoutine.Type;

const uniqueBy =
  <A>(key: (item: A) => string, message: string) =>
  (items: ReadonlyArray<A>) =>
    new Set(items.map(key)).size === items.length || message;

export const BotBundle = Schema.Struct({
  format: Schema.Literal(BOT_BUNDLE_FORMAT),
  version: Schema.Literal(BOT_BUNDLE_VERSION),
  exportedAt: Schema.optionalKey(IsoDateTime),
  source: Schema.optionalKey(
    Schema.Struct({
      /** `trusphere`, or the TruCode host that exported it. */
      host: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(200))),
      botId: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(200))),
      rulesRev: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
    }),
  ),
  bot: BotBundleBot,
  brainFiles: Schema.Array(BotBundleBrainFile).check(
    Schema.isMaxLength(500),
    Schema.makeFilter(uniqueBy((file) => file.path, "Brain file paths must be unique.")),
  ),
  skills: Schema.Array(BotBundleSkill).check(
    Schema.isMaxLength(100),
    Schema.makeFilter(uniqueBy((skill) => skill.name, "Skill names must be unique.")),
  ),
  routines: Schema.Array(BotBundleRoutine).check(Schema.isMaxLength(100)),
});
export type BotBundle = typeof BotBundle.Type;

/** Why something stayed behind: the bundle never carries it, or it couldn't be brought in. */
export const BotBundleLeftOutKind = Schema.Literals([
  "secret",
  "private_memory",
  "scratch",
  "too_large",
  "host_bound",
  "not_supported",
]);
export type BotBundleLeftOutKind = typeof BotBundleLeftOutKind.Type;

/** `path` is a location such as `brain:notes/plan.md`, `skill:triage` or `routine:2`. */
export const BotBundleLeftOut = Schema.Struct({ path: Schema.String, kind: BotBundleLeftOutKind });
export type BotBundleLeftOut = typeof BotBundleLeftOut.Type;

export const BotBundleExportInput = Schema.Struct({ botId: BotId });
export type BotBundleExportInput = typeof BotBundleExportInput.Type;

export const BotBundleExportResult = Schema.Struct({
  bundle: BotBundle,
  leftOut: Schema.Array(BotBundleLeftOut),
});
export type BotBundleExportResult = typeof BotBundleExportResult.Type;

export const BotBundleImportInput = Schema.Struct({ bundle: BotBundle });
export type BotBundleImportInput = typeof BotBundleImportInput.Type;

export const BotBundleImportResult = Schema.Struct({
  bot: Bot,
  leftOut: Schema.Array(BotBundleLeftOut),
});
export type BotBundleImportResult = typeof BotBundleImportResult.Type;
