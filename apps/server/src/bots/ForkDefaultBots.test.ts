import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { BotError, type Bot } from "@t3tools/contracts/bots";
import { BotId, ProjectId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_MODEL_BY_PROVIDER } from "@t3tools/contracts/model";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { type ServerProvider } from "@t3tools/contracts/server";
import { type ServerSettings as ServerSettingsContract } from "@t3tools/contracts/settings";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import { makeManualOnlyProviderMaintenanceCapabilities } from "@t3tools/provider-core/server/maintenanceResolver";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as BotChannel from "./BotChannel.ts";
import * as BotGateway from "./BotGateway.ts";
import * as BotService from "./BotService.ts";
import * as BotSkills from "./BotSkills.ts";
import * as BotThreads from "./BotThreads.ts";
import * as BotWorkspace from "./BotWorkspace.ts";
import * as BotWriteWindows from "./BotWriteWindows.ts";
import * as ForkDefaultBots from "./ForkDefaultBots.ts";

const BOTS_PROJECT_ID = ProjectId.make("project-bots");
const CLAUDE_INSTANCE_ID = ProviderInstanceId.make("claudeAgent");
const CODEX_INSTANCE_ID = ProviderInstanceId.make("codex");
const CLAUDE_DRIVER = ProviderDriverKind.make("claudeAgent");
const CODEX_DRIVER = ProviderDriverKind.make("codex");
const DEFAULT_CLAUDE_MODEL = DEFAULT_MODEL_BY_PROVIDER[CLAUDE_DRIVER]!;
const CHECKED_AT = "2026-12-15T00:00:00.000Z";

const makeProviderSnapshot = (
  overrides: Partial<ServerProvider> & Pick<ServerProvider, "instanceId" | "driver">,
): ServerProvider => ({
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: CHECKED_AT,
  models: [],
  slashCommands: [],
  skills: [],
  ...overrides,
});

const claudePending = makeProviderSnapshot({
  instanceId: CLAUDE_INSTANCE_ID,
  driver: CLAUDE_DRIVER,
  status: "warning",
  auth: { status: "unknown" },
});

const claudeUnauthenticated = makeProviderSnapshot({
  instanceId: CLAUDE_INSTANCE_ID,
  driver: CLAUDE_DRIVER,
  status: "error",
  auth: { status: "unauthenticated" },
});

const claudeReady = makeProviderSnapshot({
  instanceId: CLAUDE_INSTANCE_ID,
  driver: CLAUDE_DRIVER,
  status: "ready",
  auth: { status: "authenticated" },
});

const codexReady = makeProviderSnapshot({
  instanceId: CODEX_INSTANCE_ID,
  driver: CODEX_DRIVER,
  status: "ready",
  auth: { status: "authenticated" },
});

const unexpectedCall = (label: string) => () => Effect.die(`Unexpected call: ${label}`);

interface LaunchObservation {
  readonly botId: BotId;
  readonly threadId: ThreadId;
  readonly modelSelection: ThreadLaunchService.ThreadLaunchInput["modelSelection"];
  readonly skillsAtFirstWake: ReadonlyArray<{ readonly name: string; readonly version: number }>;
  readonly txDepth: number;
}

interface ChannelObservation {
  readonly botId: BotId;
  readonly skillsCommitted: ReadonlyArray<{
    readonly name: string;
    readonly accepted_version: number | null;
  }>;
  readonly markersCommitted: ReadonlyArray<string>;
  readonly txDepth: number;
}

interface HarnessOptions {
  readonly botsEnabled?: boolean;
  readonly defaultModelSelection?: ServerSettingsContract["defaultModelSelection"];
  readonly initialProviders?: ReadonlyArray<ServerProvider>;
  readonly failFirstSkillSave?: Deferred.Deferred<BotId>;
  readonly interruptOnBotSaved?: boolean;
}

const makeHarness = Effect.fnUntraced(function* (options: HarnessOptions = {}) {
  const baseSql = yield* SqlClient.SqlClient;
  yield* baseSql`DELETE FROM fork_seeded_default`;
  yield* baseSql`DELETE FROM bot_skill`;
  yield* baseSql`DELETE FROM bot_skill_version`;
  yield* baseSql`DELETE FROM bot_behaviour`;
  yield* baseSql`DELETE FROM bot_conversation`;
  yield* baseSql`DELETE FROM bot_turn`;
  yield* baseSql`DELETE FROM bot_audit`;
  yield* baseSql`DELETE FROM bot`;
  yield* baseSql`DELETE FROM orchestration_v2_projection_threads`;

  const baseDir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({
    prefix: "t3-fork-default-bots-",
  });

  const txDepth = yield* Ref.make(0);
  const providerTxDepths = yield* Ref.make<Array<number>>([]);
  const skillSaveTxDepths = yield* Ref.make<Array<number>>([]);
  const launchObservations = yield* Ref.make<Array<LaunchObservation>>([]);
  const launchQueue = yield* Queue.unbounded<LaunchObservation>();
  const channelObservations = yield* Ref.make<Array<ChannelObservation>>([]);
  const interruptOnBotSaved = yield* Ref.make(options.interruptOnBotSaved ?? false);
  const failFirstSkillSavePending = yield* Ref.make(options.failFirstSkillSave !== undefined);

  const trackedSql = Object.assign(
    ((...args: Parameters<SqlClient.SqlClient>) =>
      (baseSql as (...a: Parameters<SqlClient.SqlClient>) => unknown)(
        ...args,
      )) as SqlClient.SqlClient,
    baseSql,
    {
      withTransaction: <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        baseSql.withTransaction(
          Effect.acquireUseRelease(
            Ref.update(txDepth, (depth) => depth + 1),
            () => effect,
            () => Ref.update(txDepth, (depth) => depth - 1),
          ),
        ),
    },
  );
  Object.assign(trackedSql, { safe: trackedSql });
  const sqlLayer = Layer.succeed(SqlClient.SqlClient, trackedSql);

  const settingsPubSub = yield* PubSub.unbounded<ServerSettingsContract>();
  const baseSettingsLayer = ServerSettings.layerTest({
    botsEnabled: options.botsEnabled ?? true,
    ...(options.defaultModelSelection === undefined
      ? {}
      : { defaultModelSelection: options.defaultModelSelection }),
  });
  const settingsLayer = Layer.effect(
    ServerSettings.ServerSettingsService,
    Effect.gen(function* () {
      const base = yield* ServerSettings.ServerSettingsService;
      return ServerSettings.ServerSettingsService.of({
        ...base,
        updateSettings: (patch) =>
          base
            .updateSettings(patch)
            .pipe(Effect.tap((next) => PubSub.publish(settingsPubSub, next))),
        subscribeChanges: PubSub.subscribe(settingsPubSub).pipe(
          Effect.map((subscription) => Stream.fromSubscription(subscription)),
        ),
        streamChanges: Stream.fromPubSub(settingsPubSub),
      });
    }),
  ).pipe(Layer.provide(baseSettingsLayer));

  const providersRef = yield* Ref.make<ReadonlyArray<ServerProvider>>(
    options.initialProviders ?? [claudeReady],
  );
  const providersPubSub = yield* PubSub.unbounded<ReadonlyArray<ServerProvider>>();
  const recordProviderTxDepth = Ref.get(txDepth).pipe(
    Effect.flatMap((depth) => Ref.update(providerTxDepths, (all) => [...all, depth])),
  );
  const providerRegistryLayer = Layer.succeed(
    ProviderRegistry.ProviderRegistry,
    ProviderRegistry.ProviderRegistry.of({
      getProviders: recordProviderTxDepth.pipe(Effect.andThen(Ref.get(providersRef))),
      refresh: () => recordProviderTxDepth.pipe(Effect.andThen(Ref.get(providersRef))),
      refreshInstance: () => recordProviderTxDepth.pipe(Effect.andThen(Ref.get(providersRef))),
      reloadSecretsAndRefresh: () =>
        recordProviderTxDepth.pipe(Effect.andThen(Ref.get(providersRef))),
      rebuildMissingAndRefresh: recordProviderTxDepth.pipe(Effect.andThen(Ref.get(providersRef))),
      applySecretAndRefresh: () =>
        recordProviderTxDepth.pipe(Effect.andThen(Ref.get(providersRef))),
      prepareUpdate: () => Effect.void,
      refreshAfterUpdate: () => recordProviderTxDepth.pipe(Effect.andThen(Ref.get(providersRef))),
      refreshWorkspaceSnapshot: () =>
        recordProviderTxDepth.pipe(Effect.andThen(Ref.get(providersRef))),
      runtimeModeLimits: () => Effect.succeed([]),
      invalidateModelCaches: () => Effect.void,
      preloadAdapter: () => Effect.void,
      rescanWorkspace: () => Effect.void,
      refreshModelCatalog: Effect.void,
      refreshUsageLimits: () => Effect.void,
      getProviderMaintenanceCapabilitiesForInstance: (_instanceId, provider) =>
        Effect.succeed(
          makeManualOnlyProviderMaintenanceCapabilities({ provider, packageName: null }),
        ),
      setProviderMaintenanceActionState: () => Ref.get(providersRef),
      streamChanges: Stream.fromPubSub(providersPubSub),
    }),
  );

  const serverConfigLayer = ServerConfig.layerTest(baseDir, baseDir).pipe(
    Layer.provide(NodeServices.layer),
  );
  const projectionLayer = ProjectionStore.layer.pipe(
    Layer.provide(Layer.merge(sqlLayer, NodeCrypto.layerDigest)),
  );

  const readMarkers = () =>
    baseSql<{ readonly key: string }>`SELECT key FROM fork_seeded_default ORDER BY key`.pipe(
      Effect.map((rows) => rows.map((row) => row.key)),
    );

  const readBots = () =>
    baseSql<{ readonly bot_id: string; readonly name: string }>`
      SELECT bot_id, name FROM bot ORDER BY rowid
    `;

  const readAcceptedSkills = (botId: BotId) =>
    baseSql<{ readonly name: string; readonly accepted_version: number | null }>`
      SELECT name, accepted_version FROM bot_skill WHERE bot_id = ${botId} ORDER BY name
    `;

  const readSkillVersions = () =>
    baseSql<{ readonly bot_id: string; readonly name: string; readonly version: number }>`
      SELECT bot_id, name, version FROM bot_skill_version ORDER BY rowid
    `;

  const baseSkillsLayer = BotSkills.layer.pipe(
    Layer.provide(Layer.mergeAll(sqlLayer, settingsLayer, serverConfigLayer, NodeServices.layer)),
  );

  const skillsLayer = Layer.effect(
    BotSkills.BotSkills,
    Effect.gen(function* () {
      const realSkills = yield* BotSkills.BotSkills;
      return BotSkills.BotSkills.of({
        ...realSkills,
        save: (input) =>
          Effect.gen(function* () {
            const depth = yield* Ref.get(txDepth);
            yield* Ref.update(skillSaveTxDepths, (all) => [...all, depth]);
            const shouldFail = yield* Ref.modify(failFirstSkillSavePending, (pending) => [
              pending,
              false,
            ]);
            if (shouldFail && options.failFirstSkillSave !== undefined) {
              yield* Deferred.succeed(options.failFirstSkillSave, input.botId);
              return yield* new BotError({
                reason: "failed",
                botId: input.botId,
                message: "Simulated failure saving create-bot skill.",
              });
            }
            return yield* realSkills.save(input);
          }),
      });
    }),
  ).pipe(Layer.provide(baseSkillsLayer));

  const botThreadsLayer = BotThreads.layer.pipe(
    Layer.provide(Layer.merge(sqlLayer, projectionLayer)),
  );

  const botChannelsLayer = Layer.sync(BotChannel.BotChannels, () =>
    BotChannel.makeRegistry([
      {
        id: "test-channel",
        reply: () => Effect.void,
        askApproval: () => Effect.void,
        linkToThread: (threadId) => `/env/${threadId}`,
        botChanged: (change) =>
          Effect.gen(function* () {
            if (change._tag !== "saved") return;
            const depth = yield* Ref.get(txDepth);
            const skillsCommitted = yield* readAcceptedSkills(change.bot.id).pipe(Effect.orDie);
            const markersCommitted = yield* readMarkers().pipe(Effect.orDie);
            yield* Ref.update(channelObservations, (all) => [
              ...all,
              {
                botId: change.bot.id,
                skillsCommitted,
                markersCommitted,
                txDepth: depth,
              },
            ]);
            if (yield* Ref.get(interruptOnBotSaved)) {
              return yield* Effect.interrupt;
            }
          }),
      },
    ]),
  );

  const threadLauncherLayer = Layer.effect(
    ThreadLaunchService.ThreadLaunchService,
    Effect.gen(function* () {
      const skills = yield* BotSkills.BotSkills;
      return ThreadLaunchService.ThreadLaunchService.of({
        launch: (input) =>
          Effect.gen(function* () {
            const depth = yield* Ref.get(txDepth);
            yield* Ref.update(providerTxDepths, (all) => [...all, depth]);
            const threadId = input.threadId!;
            const convRows = yield* baseSql<{ readonly bot_id: string }>`
              SELECT bot_id FROM bot_conversation WHERE thread_id = ${threadId} LIMIT 1
            `.pipe(Effect.orDie);
            const botId = BotId.make(convRows[0]!.bot_id);
            const turnSkills = yield* skills.forTurn({ botId }).pipe(Effect.orDie);
            const observation: LaunchObservation = {
              botId,
              threadId,
              modelSelection: input.modelSelection,
              skillsAtFirstWake: turnSkills?.skills ?? [],
              txDepth: depth,
            };
            yield* Ref.update(launchObservations, (all) => [...all, observation]);
            yield* Queue.offer(launchQueue, observation);
            return {
              threadId,
              projection: {} as never,
              resumed: false,
            };
          }),
        checkWorktreeBase: unexpectedCall("ThreadLaunchService.checkWorktreeBase"),
        isNonGitProject: unexpectedCall("ThreadLaunchService.isNonGitProject"),
        childWorktreeRepositories: unexpectedCall("ThreadLaunchService.childWorktreeRepositories"),
        resolveClientWorkspaceStrategy: unexpectedCall(
          "ThreadLaunchService.resolveClientWorkspaceStrategy",
        ),
        retryPreparation: unexpectedCall("ThreadLaunchService.retryPreparation"),
        prepareRun: unexpectedCall("ThreadLaunchService.prepareRun"),
      });
    }),
  ).pipe(Layer.provide(skillsLayer));

  const projectServiceLayer = Layer.succeed(
    ProjectService.ProjectService,
    ProjectService.ProjectService.of({
      bootstrap: () =>
        Effect.succeed({ project: { id: BOTS_PROJECT_ID } as never, created: false }),
      create: unexpectedCall("ProjectService.create"),
      update: unexpectedCall("ProjectService.update"),
      finishClone: unexpectedCall("ProjectService.finishClone"),
      delete: unexpectedCall("ProjectService.delete"),
      getById: unexpectedCall("ProjectService.getById"),
      getByWorkspaceRoot: unexpectedCall("ProjectService.getByWorkspaceRoot"),
      workspaceScanDirectory: unexpectedCall("ProjectService.workspaceScanDirectory"),
      snapshot: Effect.die("Unexpected call: ProjectService.snapshot"),
      listPage: unexpectedCall("ProjectService.listPage"),
      getShell: unexpectedCall("ProjectService.getShell"),
      listShells: unexpectedCall("ProjectService.listShells"),
      topologyRevision: Effect.die("Unexpected call: ProjectService.topologyRevision"),
    }),
  );

  const botWorkspaceLayer = BotWorkspace.layer.pipe(
    Layer.provide(
      Layer.mergeAll(serverConfigLayer, NodeServices.layer, NodeCrypto.layer, projectServiceLayer),
    ),
  );

  const secretStoreLayer = ServerSecretStore.layer.pipe(
    Layer.provide(Layer.mergeAll(serverConfigLayer, NodeServices.layer, NodeCrypto.layer)),
  );

  const botGatewayLayer = BotGateway.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        sqlLayer,
        botThreadsLayer,
        McpProviderSessions.layer,
        Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make(() => Effect.die("no requests")),
        ),
        secretStoreLayer,
      ),
    ),
  );

  const orchestratorLayer = Layer.succeed(
    Orchestrator.OrchestratorV2,
    Orchestrator.OrchestratorV2.of(
      new Proxy(
        {
          dispatch: () => Effect.succeed({ sequence: 1 } as never),
          streamDomainEvents: Stream.empty,
        } as unknown as Orchestrator.OrchestratorV2["Service"],
        {
          get(target, prop, receiver) {
            if (prop in target) return Reflect.get(target, prop, receiver);
            return unexpectedCall(`OrchestratorV2.${String(prop)}`);
          },
        },
      ),
    ),
  );

  const providerAdaptersLayer = Layer.succeed(
    ProviderAdapterRegistry.ProviderAdapterRegistryV2,
    ProviderAdapterRegistry.ProviderAdapterRegistryV2.of({
      get: (instanceId) =>
        recordProviderTxDepth.pipe(
          Effect.as({
            getCapabilities: () =>
              recordProviderTxDepth.pipe(
                Effect.as({
                  toolPolicy: {
                    enforcement: instanceId === CLAUDE_INSTANCE_ID ? "native" : "none",
                  },
                } as never),
              ),
          } as never),
        ),
      list: () => Effect.succeed([CLAUDE_INSTANCE_ID, CODEX_INSTANCE_ID]),
    }),
  );

  const botServiceLayer = BotService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        sqlLayer,
        settingsLayer,
        serverConfigLayer,
        botWorkspaceLayer,
        botThreadsLayer,
        botChannelsLayer,
        threadLauncherLayer,
        projectionLayer,
        botGatewayLayer,
        orchestratorLayer,
        providerAdaptersLayer,
        BotWriteWindows.layer,
        NodeServices.layer,
        NodeCrypto.layer,
      ),
    ),
  );

  const layer = Layer.mergeAll(
    sqlLayer,
    settingsLayer,
    providerRegistryLayer,
    botServiceLayer,
    skillsLayer,
  );

  const publishProviders = (providers: ReadonlyArray<ServerProvider>) =>
    Ref.set(providersRef, providers).pipe(
      Effect.andThen(PubSub.publish(providersPubSub, providers)),
      Effect.asVoid,
    );

  const insertBotRow = Effect.fnUntraced(function* (input: {
    readonly botId: BotId;
    readonly name: string;
    readonly kind?: Bot["kind"];
    readonly avatar?: Bot["avatar"];
    readonly instructions: string;
    readonly runtimeMode?: Bot["runtimeMode"];
  }) {
    const now = DateTime.formatIso(yield* DateTime.now);
    const kind = input.kind ?? "personal";
    const runtimeMode = input.runtimeMode ?? "full-access";
    const modelSelection = { instanceId: CLAUDE_INSTANCE_ID, model: DEFAULT_CLAUDE_MODEL };
    yield* baseSql`
      INSERT INTO bot (bot_id, name, kind, avatar, owner, instructions, rules_rev,
        model_selection_json, runtime_mode, project_id, workspace_strategy_json, tool_policy_json,
        wake_json, enabled, created_at, updated_at)
      VALUES (${input.botId}, ${input.name}, ${kind}, ${input.avatar ?? null}, 'owner',
        ${input.instructions}, 1, ${JSON.stringify(modelSelection)}, ${runtimeMode},
        ${BOTS_PROJECT_ID}, ${JSON.stringify({ type: "root" })},
        ${JSON.stringify({ mcpServers: [], allow: [], deny: [] })},
        ${JSON.stringify({ mentions: true, directMessages: true, routines: true })},
        1, ${now}, ${now})
    `;
  });

  return {
    layer,
    providerTxDepths,
    skillSaveTxDepths,
    launchObservations,
    launchQueue,
    channelObservations,
    interruptOnBotSaved,
    insertBotRow,
    publishProviders,
    readMarkers,
    readBots,
    readAcceptedSkills,
    readSkillVersions,
  };
});

it.layer(SqlitePersistence.layerMemory)("ForkDefaultBots", (it) => {
  it.effect(
    "waits for an authenticated ready Claude provider, exposes create-bot on the first wake, and runs no provider work under SQL transactions",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          initialProviders: [claudePending, codexReady],
          defaultModelSelection: {
            instanceId: CLAUDE_INSTANCE_ID,
            model: "claude-sonnet-4-5",
          },
        });

        const fiber = yield* ForkDefaultBots.seedChiefOfStaff.pipe(
          Effect.provide(harness.layer),
          Effect.forkScoped({ startImmediately: true }),
        );

        // Pending probe -> unauthenticated -> 2 hours pass without burning a greeting or hitting a 30m cutoff.
        yield* harness.publishProviders([claudeUnauthenticated, codexReady]);
        yield* TestClock.adjust("2 hours");
        assert.lengthOf(yield* harness.readBots(), 0);
        assert.lengthOf(yield* Ref.get(harness.launchObservations), 0);
        assert.lengthOf(yield* Ref.get(harness.channelObservations), 0);
        assert.deepStrictEqual(yield* harness.readMarkers(), []);

        // User signs into Claude 2 hours later: seeds immediately on provider change.
        yield* harness.publishProviders([claudeReady, codexReady]);
        yield* Fiber.join(fiber);

        const bots = yield* harness.readBots();
        assert.lengthOf(bots, 1);
        const seededId = BotId.make(bots[0]!.bot_id);
        assert.strictEqual(bots[0]?.name, "Chief of Staff");
        assert.deepStrictEqual(yield* harness.readAcceptedSkills(seededId), [
          { name: "create-bot", accepted_version: 1 },
        ]);
        assert.deepStrictEqual(yield* harness.readMarkers(), ["chief-of-staff"]);

        // First wake and channel notification already see the committed skill & marker, outside SQL.
        const launches = yield* Ref.get(harness.launchObservations);
        assert.lengthOf(launches, 1);
        assert.strictEqual(launches[0]?.botId, seededId);
        assert.deepStrictEqual(launches[0]?.modelSelection, {
          instanceId: CLAUDE_INSTANCE_ID,
          model: "claude-sonnet-4-5",
        });
        assert.deepStrictEqual(launches[0]?.skillsAtFirstWake, [
          { name: "create-bot", version: 1 },
        ]);
        assert.strictEqual(launches[0]?.txDepth, 0);

        const channels = yield* Ref.get(harness.channelObservations);
        assert.lengthOf(channels, 1);
        assert.strictEqual(channels[0]?.botId, seededId);
        assert.strictEqual(channels[0]?.txDepth, 0);
        assert.deepStrictEqual(channels[0]?.skillsCommitted, [
          { name: "create-bot", accepted_version: 1 },
        ]);
        assert.deepStrictEqual(channels[0]?.markersCommitted, ["chief-of-staff"]);

        // BotSkills.save ran inside BotService.upsert's transaction; every provider call ran outside SQL.
        const skillDepths = yield* Ref.get(harness.skillSaveTxDepths);
        assert.isAbove(skillDepths.length, 0);
        assert.isTrue(skillDepths.every((depth) => depth >= 1));
        const providerDepths = yield* Ref.get(harness.providerTxDepths);
        assert.isAbove(providerDepths.length, 0);
        assert.isTrue(providerDepths.every((depth) => depth === 0));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "rolls back cleanly on skill save failure with no duplicates or spurious wake, then succeeds on retry",
    () =>
      Effect.gen(function* () {
        const firstSkillSaveFailed = yield* Deferred.make<BotId>();
        const harness = yield* makeHarness({
          initialProviders: [claudeReady],
          failFirstSkillSave: firstSkillSaveFailed,
        });

        const fiber = yield* ForkDefaultBots.seedChiefOfStaff.pipe(
          Effect.provide(harness.layer),
          Effect.forkScoped({ startImmediately: true }),
        );

        const rolledBackBotId = yield* Deferred.await(firstSkillSaveFailed);
        // Entire transaction rolled back: no bot, no skill, no marker, no channel notify, no wake.
        assert.lengthOf(yield* harness.readBots(), 0);
        assert.lengthOf(yield* harness.readSkillVersions(), 0);
        assert.deepStrictEqual(yield* harness.readAcceptedSkills(rolledBackBotId), []);
        assert.deepStrictEqual(yield* harness.readMarkers(), []);
        assert.lengthOf(yield* Ref.get(harness.channelObservations), 0);
        assert.lengthOf(yield* Ref.get(harness.launchObservations), 0);

        // Next recheck retries cleanly and commits one bot with create-bot visible on first wake.
        yield* TestClock.adjust("1 minute");
        yield* Fiber.join(fiber);

        const bots = yield* harness.readBots();
        assert.lengthOf(bots, 1);
        const seededId = BotId.make(bots[0]!.bot_id);
        assert.notStrictEqual(seededId, rolledBackBotId);
        assert.deepStrictEqual(yield* harness.readAcceptedSkills(seededId), [
          { name: "create-bot", accepted_version: 1 },
        ]);
        assert.deepStrictEqual(yield* harness.readMarkers(), ["chief-of-staff"]);

        const launches = yield* Ref.get(harness.launchObservations);
        assert.lengthOf(launches, 1);
        assert.strictEqual(launches[0]?.botId, seededId);
        assert.deepStrictEqual(launches[0]?.skillsAtFirstWake, [
          { name: "create-bot", version: 1 },
        ]);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "preserves pending-onboarding crash recovery after commit without creating a duplicate bot",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          initialProviders: [claudeReady],
          interruptOnBotSaved: true,
        });

        // Crash right after SQL commit (during tellChannels, before first wake).
        const firstBoot = yield* ForkDefaultBots.seedChiefOfStaff.pipe(
          Effect.provide(harness.layer),
          Effect.exit,
        );
        assert.isTrue(Exit.isFailure(firstBoot) && Cause.hasInterruptsOnly(firstBoot.cause));

        const bots = yield* harness.readBots();
        assert.lengthOf(bots, 1);
        const seededId = BotId.make(bots[0]!.bot_id);
        assert.deepStrictEqual(yield* harness.readAcceptedSkills(seededId), [
          { name: "create-bot", accepted_version: 1 },
        ]);
        assert.deepStrictEqual(yield* harness.readMarkers(), ["chief-of-staff"]);
        assert.lengthOf(yield* Ref.get(harness.launchObservations), 0);

        // Restart: ForkDefaultBots sees the marker and skips; BotService.start recovers onboarding once
        // with create-bot already present.
        yield* Ref.set(harness.interruptOnBotSaved, false);
        yield* ForkDefaultBots.seedChiefOfStaff.pipe(Effect.provide(harness.layer));
        assert.lengthOf(yield* harness.readBots(), 1);

        yield* Effect.gen(function* () {
          const botService = yield* BotService.BotService;
          yield* botService.start();
          const recovered = yield* Queue.take(harness.launchQueue);
          assert.strictEqual(recovered.botId, seededId);
          assert.deepStrictEqual(recovered.skillsAtFirstWake, [{ name: "create-bot", version: 1 }]);
        }).pipe(Effect.scoped, Effect.provide(harness.layer));

        assert.lengthOf(yield* Ref.get(harness.launchObservations), 1);
        assert.lengthOf(yield* harness.readBots(), 1);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "rolls back a racing seed when the unique fork_seeded_default marker is already claimed",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const harness = yield* makeHarness({
          initialProviders: [claudeReady],
        });

        // Simulate a concurrent seed claiming the unique marker after isSeeded() returned false
        // and before BotService.upsert opens its SQL transaction.
        const racedOnce = yield* Ref.make(false);
        const racingProviderLayer = Layer.effect(
          ProviderRegistry.ProviderRegistry,
          Effect.gen(function* () {
            const base = yield* ProviderRegistry.ProviderRegistry;
            return ProviderRegistry.ProviderRegistry.of({
              ...base,
              getProviders: Effect.gen(function* () {
                const providers = yield* base.getProviders;
                const shouldInsert = yield* Ref.modify(racedOnce, (done) => [!done, true]);
                if (shouldInsert) {
                  yield* sql`
                    INSERT INTO fork_seeded_default (key, seeded_at)
                    VALUES ('chief-of-staff', ${CHECKED_AT})
                  `.pipe(Effect.orDie);
                }
                return providers;
              }),
            });
          }),
        );

        const racedLayer = Layer.merge(
          harness.layer,
          racingProviderLayer.pipe(Layer.provide(harness.layer)),
        );
        yield* ForkDefaultBots.seedChiefOfStaff.pipe(Effect.provide(racedLayer));

        // Unique marker conflict rolled back the losing seed: zero duplicate bots, zero skills, zero wakes.
        assert.isTrue(yield* Ref.get(racedOnce));
        assert.lengthOf(yield* harness.readBots(), 0);
        assert.lengthOf(yield* harness.readSkillVersions(), 0);
        assert.lengthOf(yield* Ref.get(harness.channelObservations), 0);
        assert.lengthOf(yield* Ref.get(harness.launchObservations), 0);
        assert.deepStrictEqual(yield* harness.readMarkers(), ["chief-of-staff"]);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "never auto-claims a similar custom bot and keeps a deleted seeded Chief of Staff deleted",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          initialProviders: [claudeReady],
        });

        // Existing custom bot with matching name, avatar, and full-access personal setup.
        const customBotId = BotId.make("bot:custom-cos");
        yield* harness.insertBotRow({
          botId: customBotId,
          name: "Chief of Staff",
          avatar: "nova",
          instructions: "Owner's unrelated custom Chief of Staff bot.",
        });

        yield* ForkDefaultBots.seedChiefOfStaff.pipe(Effect.provide(harness.layer));

        const botsAfterSeed = yield* harness.readBots();
        assert.lengthOf(botsAfterSeed, 2);
        const seededId = BotId.make(
          botsAfterSeed.find((entry) => entry.bot_id !== customBotId)!.bot_id,
        );
        assert.deepStrictEqual(yield* harness.readAcceptedSkills(seededId), [
          { name: "create-bot", accepted_version: 1 },
        ]);
        assert.deepStrictEqual(yield* harness.readAcceptedSkills(customBotId), []);
        assert.deepStrictEqual(yield* harness.readMarkers(), ["chief-of-staff"]);
        assert.lengthOf(yield* Ref.get(harness.launchObservations), 1);

        // Delete the seeded Chief of Staff; restarts keep it deleted and leave the custom bot untouched.
        yield* Effect.gen(function* () {
          const bots = yield* BotService.BotService;
          yield* bots.delete({ id: seededId });
        }).pipe(Effect.provide(harness.layer));

        yield* ForkDefaultBots.seedChiefOfStaff.pipe(Effect.provide(harness.layer));
        assert.deepStrictEqual(
          (yield* harness.readBots()).map((entry) => entry.bot_id),
          [customBotId],
        );
        assert.deepStrictEqual(yield* harness.readAcceptedSkills(customBotId), []);
        assert.deepStrictEqual(yield* harness.readMarkers(), ["chief-of-staff"]);
        assert.lengthOf(yield* Ref.get(harness.launchObservations), 1);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("seeds when bots are turned on later via settings changes", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        botsEnabled: false,
        initialProviders: [claudeReady],
      });

      yield* Effect.gen(function* () {
        const settings = yield* ServerSettings.ServerSettingsService;
        const fiber = yield* ForkDefaultBots.seedChiefOfStaff.pipe(
          Effect.forkScoped({ startImmediately: true }),
        );

        yield* TestClock.adjust("5 minutes");
        assert.lengthOf(yield* harness.readBots(), 0);
        assert.lengthOf(yield* Ref.get(harness.launchObservations), 0);

        yield* settings.updateSettings({ botsEnabled: true });
        yield* Fiber.join(fiber);
      }).pipe(Effect.provide(harness.layer));

      const bots = yield* harness.readBots();
      assert.lengthOf(bots, 1);
      const seededId = BotId.make(bots[0]!.bot_id);
      assert.deepStrictEqual(yield* harness.readAcceptedSkills(seededId), [
        { name: "create-bot", accepted_version: 1 },
      ]);
      assert.deepStrictEqual(yield* harness.readMarkers(), ["chief-of-staff"]);
      const launches = yield* Ref.get(harness.launchObservations);
      assert.lengthOf(launches, 1);
      assert.deepStrictEqual(launches[0]?.skillsAtFirstWake, [{ name: "create-bot", version: 1 }]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
