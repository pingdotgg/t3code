import {
  ClaudeSettings,
  CodexSettings,
  PluginInventoryError,
  type PluginProvider,
  type PluginRecord,
  ProviderDriverKind,
  ProviderInstanceId,
  resolveProviderInstanceEnabled,
  type ServerSettings,
} from "@t3tools/contracts";
import { spawnAndCollect } from "@t3tools/provider-core/server/snapshotProbe";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import type { V2PluginInstalledResponse } from "effect-codex-app-server/schema";
import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as Settings from "../serverSettings.ts";
import { resolveCodexLaunchArgs } from "./codexLaunchArgs.ts";
import { codexProcessEnvironment, withCodexAppServerClient } from "./CodexProvider.ts";
import { makeClaudeEnvironment } from "./Drivers/ClaudeHome.ts";
import { readClaudeEnabledPlugins } from "./Drivers/ClaudeSkills.ts";

const InstalledPlugins = Schema.fromJsonString(
  Schema.Struct({ plugins: Schema.Record(Schema.String, Schema.Array(Schema.Unknown)) }),
);
const decodeInstall = Schema.decodeUnknownOption(
  Schema.Struct({
    installPath: Schema.NonEmptyString,
    version: Schema.optional(Schema.String),
  }),
);

/** Claude's installed plugins, from `installed_plugins.json` and the user's switches. */
export const listClaudePlugins = Effect.fn("PluginInventory.listClaudePlugins")(function* (
  config: Pick<ClaudeSettings, "homePath">,
  environment: NodeJS.ProcessEnv,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { configDirPath, enabledPlugins } = yield* readClaudeEnabledPlugins(config, environment);
  const installed = yield* fileSystem
    .readFileString(path.join(configDirPath, "plugins", "installed_plugins.json"))
    .pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(InstalledPlugins)),
      Effect.orElseSucceed(() => undefined),
    );
  const records: PluginRecord[] = [];
  for (const [id, entries] of Object.entries(installed?.plugins ?? {}).toSorted()) {
    const install = entries.flatMap((entry) => Option.toArray(decodeInstall(entry)))[0];
    if (install === undefined) continue;
    const separator = id.lastIndexOf("@");
    const skills = yield* fileSystem
      .readDirectory(path.join(install.installPath, "skills"))
      .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
    records.push({
      provider: "claude",
      id,
      name: separator > 0 ? id.slice(0, separator) : id,
      version: install.version ?? null,
      enabled: enabledPlugins.get(id) === true,
      hasHooks: yield* fileSystem
        .exists(path.join(install.installPath, "hooks", "hooks.json"))
        .pipe(Effect.orElseSucceed(() => false)),
      skills: skills.toSorted(),
    });
  }
  return records;
});

/** Codex's installed plugins from its app-server's `plugin/installed` answer. */
export function codexPluginRecords(response: V2PluginInstalledResponse): PluginRecord[] {
  return response.marketplaces.flatMap((marketplace) =>
    marketplace.plugins
      .filter((plugin) => plugin.installed)
      .map((plugin): PluginRecord => ({
        provider: "codex",
        id: plugin.id,
        name: plugin.name,
        version: plugin.version ?? plugin.localVersion ?? null,
        enabled: plugin.enabled,
        hasHooks: false,
        skills: [],
      })),
  );
}

type RunCli = (
  provider: PluginRecord["provider"],
  args: ReadonlyArray<string>,
) => Effect.Effect<void, PluginInventoryError>;

/**
 * Updates `name` in every agent that has it, then lists again. Codex installs from its
 * marketplace copy, so that copy is refreshed first.
 */
export const updatePluginEverywhere = Effect.fn("PluginInventory.updatePluginEverywhere")(
  function* (
    name: string,
    list: Effect.Effect<ReadonlyArray<PluginRecord>, PluginInventoryError>,
    run: RunCli,
  ) {
    const matches = (yield* list).filter((record) => record.name === name);
    if (matches.length === 0) {
      return yield* new PluginInventoryError({ message: `No installed plugin is named ${name}.` });
    }
    for (const record of matches) {
      if (record.provider === "claude") {
        yield* run("claude", ["plugin", "update", record.id]);
      } else {
        yield* run("codex", ["plugin", "marketplace", "upgrade"]);
        yield* run("codex", ["plugin", "add", record.name]);
      }
    }
    return yield* list;
  },
);

const PLUGIN_PROVIDERS: ReadonlyArray<PluginProvider> = ["claude", "codex"];

/**
 * Each agent's plugin list is loaded on its own and kept until an update or five minutes pass,
 * so asking for Claude alone never waits on, or starts, Codex.
 */
export const makePluginListCache = Effect.fn("PluginInventory.makePluginListCache")(function* (
  load: (
    provider: PluginProvider,
  ) => Effect.Effect<ReadonlyArray<PluginRecord>, PluginInventoryError>,
) {
  const cache = yield* Cache.make({ lookup: load, capacity: 2, timeToLive: "5 minutes" });
  return {
    list: (providers?: ReadonlyArray<PluginProvider>) =>
      Effect.forEach(
        PLUGIN_PROVIDERS.filter(
          (provider) => providers === undefined || providers.includes(provider),
        ),
        (provider) =>
          Cache.get(cache, provider).pipe(Effect.tapError(() => Cache.invalidate(cache, provider))),
        { concurrency: "unbounded" },
      ).pipe(Effect.map((lists) => lists.flat())),
    invalidate: Cache.invalidateAll(cache),
  };
});

/** Runs effects of one plugin name one at a time; other names don't wait. */
export const makeUpdateLock = Effect.sync(() => {
  const locks = new Map<string, Semaphore.Semaphore>();
  return <A, E, R>(name: string, effect: Effect.Effect<A, E, R>) =>
    Effect.suspend(() => {
      const lock = locks.get(name) ?? Semaphore.makeUnsafe(1);
      locks.set(name, lock);
      return lock.withPermits(1)(effect);
    });
});

const decodeClaudeSettings = Schema.decodeUnknownOption(ClaudeSettings);
const decodeCodexSettings = Schema.decodeUnknownOption(CodexSettings);

// shortcut: reads only the default Claude and Codex instances; extra instances of either are skipped.
function defaultInstanceConfigs(settings: ServerSettings) {
  const instance = (id: string, driver: string) => {
    const configured = settings.providerInstances[ProviderInstanceId.make(id)];
    const resolved = configured ?? { driver: ProviderDriverKind.make(driver) };
    return resolveProviderInstanceEnabled(resolved) ? (configured?.config ?? {}) : undefined;
  };
  const claude = instance("claudeAgent", "claudeAgent");
  const codex = instance("codex", "codex");
  return {
    claude: claude === undefined ? undefined : Option.getOrUndefined(decodeClaudeSettings(claude)),
    codex: codex === undefined ? undefined : Option.getOrUndefined(decodeCodexSettings(codex)),
  };
}

export class PluginInventory extends Context.Service<
  PluginInventory,
  {
    readonly list: (
      providers?: ReadonlyArray<PluginProvider>,
    ) => Effect.Effect<ReadonlyArray<PluginRecord>, PluginInventoryError>;
    readonly update: (input: {
      readonly name: string;
    }) => Effect.Effect<ReadonlyArray<PluginRecord>, PluginInventoryError>;
  }
>()("t3/provider/PluginInventory") {}

const make = Effect.gen(function* () {
  const settingsService = yield* Settings.ServerSettingsService;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const environment = yield* HostProcess.Environment;
  const configs = settingsService.getSettings.pipe(
    Effect.map(defaultInstanceConfigs),
    Effect.mapError(
      (cause) => new PluginInventoryError({ message: "Couldn't read settings.", cause }),
    ),
  );

  const listCodex = Effect.fn("PluginInventory.listCodex")(
    function* (codex: CodexSettings) {
      const { client } = yield* withCodexAppServerClient({
        binaryPath: codex.binaryPath,
        homePath: codex.homePath,
        launchArgs: resolveCodexLaunchArgs(codex.launchArgs, environment),
        cwd: process.cwd(),
        environment,
      });
      return codexPluginRecords(yield* client.request("plugin/installed", {}));
    },
    Effect.scoped,
    Effect.timeout("20 seconds"),
    // An older Codex without plugins, or none installed, lists no Codex plugins.
    Effect.tapError((cause) => Effect.logDebug("Codex plugin list failed.", { cause })),
    Effect.orElseSucceed((): PluginRecord[] => []),
  );

  const lists = yield* makePluginListCache((provider) =>
    Effect.gen(function* () {
      const { claude, codex } = yield* configs;
      if (provider === "claude") {
        return claude === undefined ? [] : yield* listClaudePlugins(claude, environment);
      }
      return codex === undefined ? [] : yield* listCodex(codex);
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    ),
  );
  const list = (providers?: ReadonlyArray<PluginProvider>) =>
    lists.list(providers).pipe(Effect.withSpan("PluginInventory.list"));
  const updateLock = yield* makeUpdateLock;

  const run: RunCli = Effect.fn("PluginInventory.run")(
    function* (provider, args) {
      const { claude, codex } = yield* configs;
      const binaryPath =
        provider === "claude" ? (claude?.binaryPath ?? "claude") : (codex?.binaryPath ?? "codex");
      const env =
        provider === "claude"
          ? yield* makeClaudeEnvironment(claude ?? { homePath: "" }, environment)
          : yield* codexProcessEnvironment({ homePath: codex?.homePath, environment });
      const command = yield* resolveSpawnCommand(binaryPath, args, { env });
      // Once started, a half-run update would leave plugins mixed, so the caller leaving can't stop it.
      const result = yield* Effect.uninterruptibleMask((restore) =>
        Effect.forkDetach(
          restore(
            spawnAndCollect(
              binaryPath,
              ChildProcess.make(command.command, command.args, { env, shell: command.shell }),
            ).pipe(Effect.timeout("3 minutes")),
          ),
        ).pipe(Effect.flatMap(Fiber.join)),
      ).pipe(Effect.ensuring(lists.invalidate));
      if (result.code !== 0) {
        const output = (result.stderr || result.stdout).trim().slice(0, 500);
        return yield* new PluginInventoryError({
          message: `${provider} ${args.join(" ")} failed: ${output || `exit ${result.code}`}`,
        });
      }
    },
    Effect.provideService(Path.Path, path),
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    Effect.mapError((cause) =>
      cause._tag === "PluginInventoryError"
        ? cause
        : new PluginInventoryError({ message: "Couldn't run the agent's CLI.", cause }),
    ),
  );

  const update = Effect.fn("PluginInventory.update")(function* (input: { readonly name: string }) {
    return yield* updateLock(input.name, updatePluginEverywhere(input.name, list(), run));
  });

  return PluginInventory.of({ list, update });
});

export const layer = Layer.effect(PluginInventory, make);
