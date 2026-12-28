/**
 * Bot bundles: a bot exported as TruSphere's `trucode.bot-bundle` v1, and a bundle imported as a
 * new bot that stays off. The first half of moving a bot between hosts; see `botBundle.ts`.
 */
import {
  BOT_BUNDLE_FORMAT,
  BOT_BUNDLE_MAX_BYTES,
  BOT_BUNDLE_VERSION,
  BotBundle,
  type BotBundleBrainFile,
  type BotBundleExportInput,
  type BotBundleExportResult,
  type BotBundleImportInput,
  type BotBundleImportResult,
  type BotBundleLeftOut,
  type BotBundleRoutine,
  type BotBundleSkill,
} from "@t3tools/contracts/botBundle";
import { BotError } from "@t3tools/contracts/bots";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ScheduledTaskUpsertSchedule } from "@t3tools/contracts/scheduledTask";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as ServerSettings from "../serverSettings.ts";
import * as BotRoutines from "./BotRoutines.ts";
import * as BotService from "./BotService.ts";
import * as BotSkills from "./BotSkills.ts";
import { removePastedSecrets } from "./pastedSecrets.ts";

/** Each asker's own memory (BotMemoryScope): it belongs to them, never to a copy of the bot. */
const PRIVATE_MEMORY_PREFIX = "askers/";
const SCRATCH_PREFIX = "scratch/";
const BRAIN_FILE_MAX_CHARS = 200_000;
/** Webhook and GitHub triggers carry this host's URL and signing secret. */
const HOST_BOUND_SCHEDULES: ReadonlySet<string> = new Set(["webhook", "github"]);

const holdsSecret = (...texts: ReadonlyArray<string | undefined>) =>
  texts.some((text) => text !== undefined && removePastedSecrets(text).removed > 0);

const invalid = (message: string) => new BotError({ reason: "invalid", message });

/** TruSphere's `provider`: the instance's driver; a default instance's id is its driver. */
const driverOf = (
  instances: Readonly<Record<string, { readonly driver: string } | undefined>>,
  instanceId: string,
) => instances[instanceId]?.driver ?? instanceId;

const decodeBundle = Schema.decodeUnknownEffect(BotBundle);
const encodeBundleJsonString = Schema.encodeEffect(Schema.fromJsonString(BotBundle));
const encodeBundleJson = (bundle: BotBundle) =>
  encodeBundleJsonString(bundle).pipe(
    Effect.mapError(() => invalid("This bot can't be written as a bundle.")),
  );
const decodeModelSelection = Schema.decodeUnknownEffect(ModelSelection);
const decodeSchedule = Schema.decodeUnknownOption(ScheduledTaskUpsertSchedule);

export class BotBundles extends Context.Service<
  BotBundles,
  {
    readonly export: (
      input: BotBundleExportInput,
    ) => Effect.Effect<BotBundleExportResult, BotError>;
    /** Creates a new bot, off; on any failure nothing of it is kept. */
    readonly import: (
      input: BotBundleImportInput,
    ) => Effect.Effect<BotBundleImportResult, BotError>;
  }
>()("t3/bots/BotBundles") {}

const make = Effect.gen(function* () {
  const bots = yield* BotService.BotService;
  const skills = yield* BotSkills.BotSkills;
  const routines = yield* BotRoutines.BotRoutines;
  const settings = yield* ServerSettings.ServerSettingsService;

  const exportBundle: BotBundles["Service"]["export"] = Effect.fn("BotBundles.export")(function* ({
    botId,
  }) {
    const bot = (yield* bots.list()).bots.find((candidate) => candidate.id === botId);
    if (bot === undefined) {
      return yield* new BotError({ reason: "not-found", message: "No such bot.", botId });
    }
    if (holdsSecret(bot.instructions)) {
      return yield* invalid(
        "The bot's instructions hold what looks like a secret. Remove it and rotate it first.",
      );
    }
    const leftOut: Array<BotBundleLeftOut> = [];
    const instances = yield* settings.getSettings.pipe(
      Effect.map((current) => current.providerInstances),
      Effect.orElseSucceed(() => ({})),
    );
    const instanceId = bot.modelSelection.instanceId;
    const { skills: skillSummaries, behaviours } = yield* skills.list({ botId });

    const brainFiles: Array<BotBundleBrainFile> = [];
    const listed = (yield* bots.brainFiles({ botId })).files.toSorted((left, right) =>
      left.path.localeCompare(right.path),
    );
    for (const file of listed) {
      const location = `brain:${file.path}`;
      if (file.path.startsWith(PRIVATE_MEMORY_PREFIX)) {
        leftOut.push({ path: location, kind: "private_memory" });
      } else if (file.path.startsWith(SCRATCH_PREFIX)) {
        leftOut.push({ path: location, kind: "scratch" });
      } else if (file.sizeBytes > BRAIN_FILE_MAX_CHARS) {
        leftOut.push({ path: location, kind: "too_large" });
      } else {
        const { content } = yield* bots.brainFileRead({ botId, path: file.path });
        if (holdsSecret(content)) leftOut.push({ path: location, kind: "secret" });
        else {
          brainFiles.push({
            path: file.path,
            tier: file.tier,
            alwaysInContext: file.alwaysInContext,
            content,
          });
        }
      }
    }

    const bundleSkills: Array<BotBundleSkill> = [];
    for (const summary of skillSummaries) {
      if (summary.acceptedVersion === null) continue;
      const { skill } = yield* skills.get({
        botId,
        name: summary.name,
        version: summary.acceptedVersion,
      });
      const texts = [skill.description, skill.body, ...skill.files.map((file) => file.content)];
      if (holdsSecret(...texts)) {
        leftOut.push({ path: `skill:${skill.name}`, kind: "secret" });
        continue;
      }
      bundleSkills.push({
        name: skill.name,
        description: skill.description,
        body: skill.body,
        files: skill.files,
      });
    }

    const bundleRoutines: Array<BotBundleRoutine> = [];
    for (const routine of yield* routines.botList(botId)) {
      const location = `routine:${routine.title}`;
      if (HOST_BOUND_SCHEDULES.has(routine.schedule.type)) {
        leftOut.push({ path: location, kind: "host_bound" });
      } else if (holdsSecret(routine.title, routine.prompt)) {
        leftOut.push({ path: location, kind: "secret" });
      } else {
        bundleRoutines.push({
          title: routine.title,
          prompt: routine.prompt,
          schedule: { ...routine.schedule },
          enabled: routine.enabled,
          ...(routine.costCapUsd === undefined ? {} : { costCapUsd: routine.costCapUsd }),
          sourceTaskId: routine.id,
        });
      }
    }

    const bundle = yield* decodeBundle({
      format: BOT_BUNDLE_FORMAT,
      version: BOT_BUNDLE_VERSION,
      exportedAt: DateTime.formatIso(yield* DateTime.now),
      source: { host: "trucode", botId, rulesRev: bot.rulesRev },
      bot: {
        name: bot.name,
        kind: bot.kind,
        ...(bot.avatar === undefined ? {} : { avatar: bot.avatar }),
        ...(bot.avatarColor === undefined ? {} : { avatarColor: bot.avatarColor }),
        ...(bot.avatarCharacter === undefined ? {} : { avatarCharacter: bot.avatarCharacter }),
        instructions: bot.instructions,
        modelSelection: {
          provider: driverOf(instances, instanceId),
          instanceId,
          model: bot.modelSelection.model,
          ...(bot.modelSelection.options === undefined
            ? {}
            : { options: bot.modelSelection.options }),
        },
        runtimeMode: bot.runtimeMode,
        toolPolicy: bot.toolPolicy,
        wake: bot.wake,
        behaviours,
      },
      brainFiles,
      skills: bundleSkills,
      routines: bundleRoutines,
    }).pipe(
      Effect.mapError(() =>
        invalid("This bot is too big for a bundle, or holds something a bundle can't carry."),
      ),
    );
    // TruSphere refuses a bigger bundle outright.
    if ((yield* encodeBundleJson(bundle)).length > BOT_BUNDLE_MAX_BYTES) {
      return yield* invalid("This bot's brain and skills are too big to move in one bundle.");
    }
    return { bundle, leftOut };
  });

  const importBundle: BotBundles["Service"]["import"] = Effect.fn("BotBundles.import")(function* ({
    bundle,
  }) {
    const flagged = [
      ...(holdsSecret(bundle.bot.instructions, bundle.bot.behaviours?.proactive.instruction)
        ? ["bot"]
        : []),
      ...bundle.brainFiles
        .filter((file) => holdsSecret(file.content))
        .map((file) => `brain:${file.path}`),
      ...bundle.skills
        .filter((skill) =>
          holdsSecret(skill.description, skill.body, ...skill.files.map((file) => file.content)),
        )
        .map((skill) => `skill:${skill.name}`),
      ...bundle.routines
        .filter((routine) => holdsSecret(routine.title, routine.prompt))
        .map((routine) => `routine:${routine.title}`),
    ];
    if (flagged.length > 0) {
      return yield* invalid(
        `This bundle holds what looks like a secret (${flagged.join(", ")}). Remove it, rotate it, and export again.`,
      );
    }
    const selection = bundle.bot.modelSelection;
    const modelSelection = yield* decodeModelSelection({
      instanceId: selection.instanceId ?? selection.provider,
      model: selection.model,
      ...(selection.options === undefined ? {} : { options: selection.options }),
    }).pipe(
      Effect.mapError(() => invalid("This bundle's model selection isn't one The Hub reads.")),
    );
    const { bot } = yield* bots.upsert({
      name: bundle.bot.name,
      kind: bundle.bot.kind,
      ...(bundle.bot.avatar === undefined ? {} : { avatar: bundle.bot.avatar }),
      ...(bundle.bot.avatarColor === undefined ? {} : { avatarColor: bundle.bot.avatarColor }),
      ...(bundle.bot.avatarCharacter === undefined
        ? {}
        : { avatarCharacter: bundle.bot.avatarCharacter }),
      instructions: bundle.bot.instructions,
      modelSelection,
      runtimeMode: bundle.bot.runtimeMode,
      toolPolicy: bundle.bot.toolPolicy,
      wake: bundle.bot.wake,
      enabled: false,
    });
    const leftOut: Array<BotBundleLeftOut> = [];
    yield* Effect.gen(function* () {
      for (const file of bundle.brainFiles) {
        if (file.path.startsWith(PRIVATE_MEMORY_PREFIX)) {
          leftOut.push({ path: `brain:${file.path}`, kind: "private_memory" });
          continue;
        }
        yield* bots.brainFileWrite({ botId: bot.id, path: file.path, content: file.content });
      }
      for (const skill of bundle.skills) yield* skills.save({ botId: bot.id, ...skill });
      if (bundle.bot.behaviours !== undefined) {
        yield* skills.setBehaviours({ botId: bot.id, behaviours: bundle.bot.behaviours });
      }
      for (const routine of bundle.routines) {
        const location = `routine:${routine.title}`;
        const type = routine.schedule["type"];
        const schedule = decodeSchedule(routine.schedule);
        if (typeof type === "string" && HOST_BOUND_SCHEDULES.has(type)) {
          leftOut.push({ path: location, kind: "host_bound" });
        } else if (Option.isNone(schedule)) {
          leftOut.push({ path: location, kind: "not_supported" });
        } else {
          yield* routines.botSave(bot.id, {
            title: routine.title,
            prompt: routine.prompt,
            schedule: schedule.value,
            enabled: routine.enabled,
            ...(routine.costCapUsd === undefined ? {} : { costCapUsd: routine.costCapUsd }),
          });
        }
      }
    }).pipe(
      Effect.onError(() =>
        bots
          .delete({ id: bot.id })
          .pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("removing a half-imported bot failed", { botId: bot.id, cause }),
            ),
          ),
      ),
    );
    const saved = (yield* bots.list()).bots.find((candidate) => candidate.id === bot.id) ?? bot;
    return { bot: saved, leftOut };
  });

  return BotBundles.of({ export: exportBundle, import: importBundle });
});

export const layer = Layer.effect(BotBundles, make);
