import { assert, it } from "@effect/vitest";
import { type Bot, BotError } from "@t3tools/contracts/bots";
import { BotBundle, type BotBundleImportInput } from "@t3tools/contracts/botBundle";
import { BotId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { type BotSkillSaveInput } from "@t3tools/contracts/botSkills";
import { type ScheduledTask } from "@t3tools/contracts/scheduledTask";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as ServerSettings from "../serverSettings.ts";
import * as BotBundles from "./BotBundles.ts";
import type { BotRoutineSave } from "./BotRoutines.ts";
import * as BotRoutines from "./BotRoutines.ts";
import * as BotService from "./BotService.ts";
import * as BotSkills from "./BotSkills.ts";

const SOURCE = BotId.make("bot:helper");
const NOW = "2026-12-11T00:00:00.000Z";
const SECRET = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";

const helper: Bot = {
  id: SOURCE,
  name: "Helper",
  kind: "team",
  avatar: "moss",
  avatarColor: "sky",
  avatarCharacter: "sprout",
  owner: "owner",
  instructions: "Answer IT questions.",
  rulesRev: 3,
  modelSelection: { instanceId: "claude-work" as never, model: "claude-haiku-4-5" },
  runtimeMode: "approval-required",
  projectId: ProjectId.make("project-1"),
  workspaceStrategy: { type: "root" } as never,
  toolPolicy: { mcpServers: ["local-dev"], allow: ["mcp__ops__*"], deny: [] },
  gateway: {
    name: "ops",
    mcpUrl: "https://gateway.example.test/mcp",
    tokenUrl: "https://gateway.example.test/oauth/token",
    clientId: "client",
    subjectTokenType: "urn:example:asker-email",
    extraParams: [],
    clientSecretSet: true,
  },
  wake: { mentions: true, directMessages: true, routines: true },
  enabled: true,
  brainPath: "/home/owner/.t3/bots/helper",
  createdAt: NOW,
  updatedAt: NOW,
};

const task = (id: string, title: string, schedule: unknown, extra: object = {}) =>
  ({
    id,
    title,
    prompt: `Run ${title}.`,
    enabled: true,
    schedule,
    botId: SOURCE,
    ...extra,
  }) as unknown as ScheduledTask;

interface Store {
  readonly bots: Map<string, Bot>;
  readonly brains: Map<string, Map<string, string>>;
  readonly skills: Map<string, Array<Omit<BotSkillSaveInput, "botId">>>;
  readonly behaviours: Map<string, unknown>;
  readonly routines: Map<string, Array<BotRoutineSave>>;
  readonly tasks: Map<string, ReadonlyArray<ScheduledTask>>;
  failSkillSave: boolean;
}

const newStore = (): Store => ({
  bots: new Map([[SOURCE, helper]]),
  brains: new Map([
    [
      SOURCE,
      new Map([
        ["AGENTS.md", "# Helper"],
        ["MEMORY.md", "Prefers short answers."],
        ["notes/plan.md", "Roll out laptops."],
        ["notes/keys.md", `deploy token ${SECRET}`],
        ["askers/0a1b2c/MEMORY.md", "Pat's own notes."],
        ["scratch/tmp.md", "draft"],
      ]),
    ],
  ]),
  skills: new Map([
    [
      SOURCE,
      [
        { name: "triage", description: "Sort tickets.", body: "Read the queue.", files: [] },
        {
          name: "deploy",
          description: "Ship it.",
          body: "Push.",
          files: [{ path: "token.txt", content: SECRET }],
        },
      ],
    ],
  ]),
  behaviours: new Map(),
  routines: new Map(),
  tasks: new Map([
    [
      SOURCE,
      [
        task(
          "task-1",
          "Daily digest",
          { type: "fixed_time", timeOfDay: "09:00" },
          {
            costCapUsd: 2,
          },
        ),
        task("task-2", "On deploy", { type: "webhook", signature: null }),
      ],
    ],
  ]),
  failSkillSave: false,
});

const tierOf = (path: string) =>
  path.startsWith("notes/") ? "notes" : path.startsWith("scratch/") ? "scratch" : "core";

const failure = (message: string) => new BotError({ reason: "invalid", message });

/** The methods a stand-in needs, typed by the real service. */
const asService = <S>(methods: Partial<S>) => methods as S;

const decodeBundle = Schema.decodeSync(BotBundle);

const botErrorOf = (error: unknown) => {
  assert.instanceOf(error, BotError);
  return error as BotError;
};

/** Stand-ins holding each service's state in `store`. */
const layer = (store: Store) =>
  BotBundles.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        ServerSettings.layerTest({
          providerInstances: { "claude-work": { driver: "claudeAgent" } } as never,
        }),
        Layer.succeed(
          BotService.BotService,
          asService<BotService.BotService["Service"]>({
            list: () => Effect.sync(() => ({ bots: [...store.bots.values()] })),
            upsert: (input) =>
              Effect.sync(() => {
                const id = BotId.make(`bot:new-${store.bots.size}`);
                const {
                  gateway: _gateway,
                  projectId: _projectId,
                  workspaceStrategy: _workspaceStrategy,
                  id: _id,
                  avatarColor,
                  avatarCharacter,
                  fallbackModelSelections,
                  ...fields
                } = input;
                const {
                  gateway: _helperGateway,
                  avatarColor: _color,
                  avatarCharacter: _character,
                  ...base
                } = helper;
                const bot: Bot = {
                  ...base,
                  ...fields,
                  ...(avatarColor == null ? {} : { avatarColor }),
                  ...(avatarCharacter == null ? {} : { avatarCharacter }),
                  ...(fallbackModelSelections == null ? {} : { fallbackModelSelections }),
                  id,
                  rulesRev: 1,
                };
                store.bots.set(id, bot);
                store.brains.set(id, new Map());
                return { bot };
              }),
            delete: (input) =>
              Effect.sync(() => {
                store.bots.delete(input.id);
                return { id: input.id };
              }),
            brainFiles: (input) =>
              Effect.sync(() => ({
                botId: input.botId,
                brainPath: "/brain",
                coreMemoryMaxBytes: 8_000,
                files: [...(store.brains.get(input.botId) ?? new Map()).entries()].map(
                  ([path, content]) => ({
                    path,
                    tier: tierOf(path),
                    alwaysInContext: path === "MEMORY.md",
                    sizeBytes: content.length,
                    updatedAt: NOW,
                  }),
                ),
              })),
            brainFileRead: (input) =>
              Effect.sync(() => {
                const content = store.brains.get(input.botId)!.get(input.path)!;
                return {
                  botId: input.botId,
                  path: input.path,
                  tier: tierOf(input.path),
                  alwaysInContext: input.path === "MEMORY.md",
                  content,
                  sizeBytes: content.length,
                  updatedAt: NOW,
                };
              }),
            brainFileWrite: (input) =>
              Effect.sync(() => {
                store.brains.get(input.botId)!.set(input.path, input.content);
                return {
                  botId: input.botId,
                  path: input.path,
                  sizeBytes: input.content.length,
                  updatedAt: NOW,
                };
              }),
          }),
        ),
        Layer.succeed(
          BotSkills.BotSkills,
          asService<BotSkills.BotSkills["Service"]>({
            list: (input) =>
              Effect.sync(() => ({
                skills: (store.skills.get(input.botId) ?? []).map((skill) => ({
                  name: skill.name,
                  acceptedVersion: 1,
                  versions: [],
                })),
                behaviours: (store.behaviours.get(input.botId) ?? {
                  proactive: { enabled: true, intervalMinutes: 60, instruction: "Check in." },
                  intro: { enabled: false },
                  checkIn: { enabled: false, afterDays: 7 },
                }) as never,
              })),
            get: (input) =>
              Effect.sync(() => {
                const skill = store.skills.get(input.botId)!.find((s) => s.name === input.name)!;
                return { skill: { ...skill, version: 1, status: "accepted" } as never };
              }),
            save: ({ botId, ...skill }) =>
              store.failSkillSave
                ? Effect.fail(failure("Skill store is full."))
                : Effect.sync(() => {
                    store.skills.set(botId, [...(store.skills.get(botId) ?? []), skill]);
                    return { skills: [], behaviours: {} as never };
                  }),
            setBehaviours: (input) =>
              Effect.sync(() => {
                store.behaviours.set(input.botId, input.behaviours);
                return { skills: [], behaviours: input.behaviours };
              }),
          }),
        ),
        Layer.succeed(
          BotRoutines.BotRoutines,
          asService<BotRoutines.BotRoutines["Service"]>({
            botList: (botId: BotId) => Effect.sync(() => store.tasks.get(botId) ?? []),
            botSave: (botId: BotId, input: BotRoutineSave) =>
              Effect.sync(() => {
                store.routines.set(botId, [...(store.routines.get(botId) ?? []), input]);
                return {} as ScheduledTask;
              }),
          }),
        ),
      ),
    ),
  );

const exportOf = (store: Store) =>
  Effect.flatMap(BotBundles.BotBundles, (bundles) => bundles.export({ botId: SOURCE })).pipe(
    Effect.provide(layer(store)),
  );
const importOf = (store: Store, bundle: BotBundleImportInput["bundle"]) =>
  Effect.flatMap(BotBundles.BotBundles, (bundles) => bundles.import({ bundle })).pipe(
    Effect.provide(layer(store)),
  );

it.effect(
  "exports TruSphere's bundle: settings, brain and skills, nothing secret or host-bound",
  () =>
    Effect.gen(function* () {
      const { bundle, leftOut } = yield* exportOf(newStore());
      // What leaves is exactly a valid bundle, and TruSphere's required `provider` is the driver.
      assert.deepStrictEqual(decodeBundle(bundle), bundle);
      assert.strictEqual(bundle.format, "trucode.bot-bundle");
      assert.strictEqual(bundle.version, 1);
      assert.deepStrictEqual(bundle.source, { host: "trucode", botId: SOURCE, rulesRev: 3 });
      assert.deepStrictEqual(bundle.bot.modelSelection, {
        provider: "claudeAgent",
        instanceId: "claude-work",
        model: "claude-haiku-4-5",
      });
      assert.deepStrictEqual(Object.keys(bundle.bot).toSorted(), [
        "avatar",
        "avatarCharacter",
        "avatarColor",
        "behaviours",
        "instructions",
        "kind",
        "modelSelection",
        "name",
        "runtimeMode",
        "toolPolicy",
        "wake",
      ]);
      assert.deepStrictEqual(
        bundle.brainFiles.map((file) => [file.path, file.tier, file.alwaysInContext]),
        [
          ["AGENTS.md", "core", false],
          ["MEMORY.md", "core", true],
          ["notes/plan.md", "notes", false],
        ],
      );
      assert.deepStrictEqual(
        bundle.skills.map((skill) => skill.name),
        ["triage"],
      );
      assert.deepStrictEqual(bundle.routines, [
        {
          title: "Daily digest",
          prompt: "Run Daily digest.",
          schedule: { type: "fixed_time", timeOfDay: "09:00" },
          enabled: true,
          costCapUsd: 2,
          sourceTaskId: "task-1",
        },
      ]);
      assert.deepStrictEqual(leftOut, [
        { path: "brain:askers/0a1b2c/MEMORY.md", kind: "private_memory" },
        { path: "brain:notes/keys.md", kind: "secret" },
        { path: "brain:scratch/tmp.md", kind: "scratch" },
        { path: "skill:deploy", kind: "secret" },
        { path: "routine:On deploy", kind: "host_bound" },
      ]);
      assert.notInclude(JSON.stringify(bundle), SECRET);
      assert.notInclude(JSON.stringify(bundle), "gateway.example.test");
      assert.notInclude(JSON.stringify(bundle), "/home/owner");
    }),
);

it.effect("refuses to export a bot whose instructions hold a secret", () =>
  Effect.gen(function* () {
    const store = newStore();
    store.bots.set(SOURCE, { ...helper, instructions: `Use ${SECRET} to deploy.` });
    const error = botErrorOf(yield* Effect.flip(exportOf(store)));
    assert.strictEqual(error.reason, "invalid");
    assert.notInclude(error.message, SECRET);
  }),
);

it.effect("imports a bundle as a new bot that stays off, with its brain, skills and routines", () =>
  Effect.gen(function* () {
    const { bundle } = yield* exportOf(newStore());
    const target = newStore();
    target.bots.clear();
    const withExtras = {
      ...bundle,
      brainFiles: [
        ...bundle.brainFiles,
        // Someone's private memory never lands, whoever made the bundle.
        { path: "askers/ff/MEMORY.md", tier: "notes", alwaysInContext: false, content: "x" },
      ],
      routines: [
        ...bundle.routines,
        { title: "Unknown", prompt: "Do it.", schedule: { type: "quantum" }, enabled: true },
      ],
    } as typeof bundle;
    const { bot, leftOut } = yield* importOf(target, withExtras);
    assert.isFalse(bot.enabled);
    assert.strictEqual(bot.name, "Helper");
    assert.strictEqual(bot.avatarColor, "sky");
    assert.strictEqual(bot.avatarCharacter, "sprout");
    assert.deepStrictEqual(bot.modelSelection, {
      instanceId: "claude-work",
      model: "claude-haiku-4-5",
    } as never);
    assert.deepStrictEqual(
      [...target.brains.get(bot.id)!.keys()],
      ["AGENTS.md", "MEMORY.md", "notes/plan.md"],
    );
    assert.deepStrictEqual(
      target.skills.get(bot.id)?.map((skill) => skill.name),
      ["triage"],
    );
    assert.deepStrictEqual((target.behaviours.get(bot.id) as { proactive: unknown }).proactive, {
      enabled: true,
      intervalMinutes: 60,
      instruction: "Check in.",
    });
    assert.deepStrictEqual(target.routines.get(bot.id), [
      {
        title: "Daily digest",
        prompt: "Run Daily digest.",
        schedule: { type: "fixed_time", timeOfDay: "09:00" } as never,
        enabled: true,
        costCapUsd: 2,
      },
    ]);
    assert.deepStrictEqual(leftOut, [
      { path: "brain:askers/ff/MEMORY.md", kind: "private_memory" },
      { path: "routine:Unknown", kind: "not_supported" },
    ]);
  }),
);

it.effect("imports an older bundle made before bots had a color or character", () =>
  Effect.gen(function* () {
    const { bundle } = yield* exportOf(newStore());
    const { avatarColor: _color, avatarCharacter: _character, ...olderBot } = bundle.bot;
    const older = decodeBundle({ ...bundle, bot: olderBot });
    const target = newStore();
    target.bots.clear();
    const { bot } = yield* importOf(target, older);
    assert.strictEqual(bot.avatar, "moss");
    assert.isUndefined(bot.avatarColor);
    assert.isUndefined(bot.avatarCharacter);
  }),
);

it.effect("leaves no half-made bot behind when an import fails part way", () =>
  Effect.gen(function* () {
    const { bundle } = yield* exportOf(newStore());
    const target = newStore();
    target.bots.clear();
    target.failSkillSave = true;
    const error = yield* Effect.flip(importOf(target, bundle));
    assert.include(error.message, "Skill store is full.");
    assert.strictEqual(target.bots.size, 0);
  }),
);

it.effect("refuses a bundle carrying a secret before creating anything", () =>
  Effect.gen(function* () {
    const { bundle } = yield* exportOf(newStore());
    const target = newStore();
    target.bots.clear();
    const error = botErrorOf(
      yield* Effect.flip(
        importOf(target, {
          ...bundle,
          skills: [{ name: "leaky", description: "Oops.", body: `token ${SECRET}`, files: [] }],
        }),
      ),
    );
    assert.strictEqual(error.reason, "invalid");
    assert.include(error.message, "skill:leaky");
    assert.notInclude(error.message, SECRET);
    assert.strictEqual(target.bots.size, 0);
  }),
);
