// oxlint-disable effecttsgo/node-builtin-import -- guarded manifest reads and realpath symlink bounds require node:fs flags and realpathSync.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  BUILT_IN_EDITOR_IDS,
  PLUGIN_MANIFEST_FILENAME,
  PLUGIN_MANIFEST_MAX_BYTES,
  SAFE_PLUGIN_COMMAND_PATTERN,
  type PluginDescriptor,
  type PluginDiagnostic,
  type PluginEditorDescriptor,
  type PluginId,
  type PluginPanelDescriptor,
  type ServerPluginsCatalog,
  type ServerSetPluginEnabledInput,
  type ServerSetPluginEnabledResult,
  type ServerSettingsError,
} from "@t3tools/contracts";
import {
  manifestToPluginDescriptor,
  parsePluginManifestJson,
} from "@t3tools/shared/pluginManifest";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ServerConfig from "./config.ts";
import * as ServerSettings from "./serverSettings.ts";
import { watchDirectoryPath } from "./watchDirectoryReplacements.ts";

const MAX_PLUGIN_DIRECTORIES = 64;

interface PublishedPlugins {
  readonly seq: number;
  readonly catalog: ServerPluginsCatalog;
}

export class EnvironmentPluginsService extends Context.Service<
  EnvironmentPluginsService,
  {
    readonly current: Effect.Effect<ServerPluginsCatalog>;
    readonly streamChanges: Stream.Stream<ServerPluginsCatalog>;
    readonly subscribeChanges: Effect.Effect<
      Stream.Stream<ServerPluginsCatalog>,
      never,
      Scope.Scope
    >;
    readonly setPluginEnabled: (
      input: ServerSetPluginEnabledInput,
    ) => Effect.Effect<ServerSetPluginEnabledResult, ServerSettingsError>;
  }
>()("t3/environmentPlugins/EnvironmentPluginsService") {}

type GuardedManifestRead =
  | { readonly kind: "ok"; readonly text: string }
  | { readonly kind: "missing" }
  | { readonly kind: "error"; readonly message: string };

const readPluginManifestGuarded = (
  filePath: string,
  maxBytes: number,
  onMissing?: () => void,
): GuardedManifestRead => {
  let fd: number;
  try {
    if (NodeFS.constants.O_NOFOLLOW === undefined && NodeFS.lstatSync(filePath).isSymbolicLink()) {
      return { kind: "error", message: "Plugin manifest must be a regular non-symlink file." };
    }
    fd = NodeFS.openSync(
      filePath,
      NodeFS.constants.O_RDONLY |
        (NodeFS.constants.O_NOFOLLOW ?? 0) |
        (NodeFS.constants.O_NONBLOCK ?? 0),
    );
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      onMissing?.();
      return { kind: "missing" };
    }
    if (code === "ELOOP") {
      return { kind: "error", message: "Plugin manifest must be a regular non-symlink file." };
    }
    return { kind: "error", message: "Failed to open plugin manifest." };
  }
  try {
    const info = NodeFS.fstatSync(fd);
    if (!info.isFile()) {
      return { kind: "error", message: "Plugin manifest must be a regular file." };
    }
    if (info.size > maxBytes) {
      return {
        kind: "error",
        message: `Plugin manifest exceeds the ${maxBytes}-byte size limit (${info.size} bytes).`,
      };
    }
    const contents = Buffer.alloc(info.size);
    let offset = 0;
    while (offset < contents.length) {
      const read = NodeFS.readSync(fd, contents, offset, contents.length - offset, offset);
      if (read <= 0) break;
      offset += read;
    }
    return { kind: "ok", text: new TextDecoder().decode(contents.subarray(0, offset)) };
  } catch {
    return { kind: "error", message: "Failed to read plugin manifest." };
  } finally {
    NodeFS.closeSync(fd);
  }
};

function isPathWithinDirectory(rootRealPath: string, targetRealPath: string): boolean {
  const relative = NodePath.relative(rootRealPath, targetRealPath);
  return (
    relative !== "" &&
    relative !== ".." &&
    !relative.startsWith(`..${NodePath.sep}`) &&
    !NodePath.isAbsolute(relative)
  );
}

type AssetCheckResult =
  | { readonly kind: "ok"; readonly realPath: string }
  | { readonly kind: "missing" }
  | { readonly kind: "outside" }
  | { readonly kind: "not-file" };

const verifyPluginRelativeAsset = (
  pluginRealDir: string,
  relativePath: string,
): AssetCheckResult => {
  const candidate = NodePath.resolve(pluginRealDir, relativePath);
  let targetRealPath: string;
  try {
    targetRealPath = NodeFS.realpathSync(candidate);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { kind: "missing" };
    }
    return { kind: "outside" };
  }
  if (!isPathWithinDirectory(pluginRealDir, targetRealPath)) {
    return { kind: "outside" };
  }
  try {
    if (!NodeFS.statSync(targetRealPath).isFile()) {
      return { kind: "not-file" };
    }
  } catch {
    return { kind: "missing" };
  }
  return { kind: "ok", realPath: targetRealPath };
};

const makeDiagnostic = (input: {
  readonly pluginId?: PluginId | undefined;
  readonly directoryName: string;
  readonly filePath?: string | undefined;
  readonly severity: PluginDiagnostic["severity"];
  readonly phase: PluginDiagnostic["phase"];
  readonly message: string;
}): PluginDiagnostic => ({
  ...(input.pluginId !== undefined ? { pluginId: input.pluginId } : {}),
  directoryName: input.directoryName,
  ...(input.filePath !== undefined ? { filePath: input.filePath } : {}),
  severity: input.severity,
  phase: input.phase,
  message: input.message,
});

const statDirectory = (
  filePath: string,
):
  | { readonly kind: "dir" }
  | { readonly kind: "not-dir" }
  | { readonly kind: "missing" }
  | { readonly kind: "error" } => {
  try {
    return NodeFS.statSync(filePath).isDirectory() ? { kind: "dir" } : { kind: "not-dir" };
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? { kind: "missing" }
      : { kind: "error" };
  }
};

const realPathSyncOrNull = (filePath: string): string | null => {
  try {
    return NodeFS.realpathSync(filePath);
  } catch {
    return null;
  }
};

const readDiscoveredPlugins = Effect.fn("EnvironmentPlugins.readDiscoveredPlugins")(function* (
  pluginsDir: string,
  disabledPluginIds: ReadonlySet<string>,
  onPathMissing: Effect.Effect<void> = Effect.void,
) {
  const fs = yield* FileSystem.FileSystem;
  const entries = yield* Effect.catch(fs.readDirectory(pluginsDir), (error) =>
    Effect.as(error.reason._tag === "NotFound" ? onPathMissing : Effect.void, []),
  );

  let listedEntryMissing = false;
  const markListedEntryMissing = () => {
    listedEntryMissing = true;
  };

  const plugins: Array<PluginDescriptor> = [];
  const pluginEditors: Array<PluginEditorDescriptor> = [];
  const diagnostics: Array<PluginDiagnostic> = [];
  const seenPluginIds = new Set<string>();
  const claimedEditorIds = new Set<string>(BUILT_IN_EDITOR_IDS);

  let examinedDirectories = 0;
  for (const entry of entries.toSorted()) {
    if (entry.startsWith(".")) continue;
    const pluginDirPath = NodePath.join(pluginsDir, entry);
    const dirStatus = statDirectory(pluginDirPath);
    if (dirStatus.kind === "missing") {
      markListedEntryMissing();
      continue;
    }
    if (dirStatus.kind !== "dir") continue;

    examinedDirectories += 1;
    if (examinedDirectories > MAX_PLUGIN_DIRECTORIES) {
      diagnostics.push(
        makeDiagnostic({
          directoryName: entry,
          severity: "warning",
          phase: "discovery",
          message: `Ignored plugins past the ${MAX_PLUGIN_DIRECTORIES}-directory limit.`,
        }),
      );
      break;
    }

    const manifestPath = NodePath.join(pluginDirPath, PLUGIN_MANIFEST_FILENAME);
    const manifestRead = readPluginManifestGuarded(
      manifestPath,
      PLUGIN_MANIFEST_MAX_BYTES,
      markListedEntryMissing,
    );
    if (manifestRead.kind === "missing") {
      continue;
    }
    if (manifestRead.kind === "error") {
      diagnostics.push(
        makeDiagnostic({
          directoryName: entry,
          filePath: manifestPath,
          severity: "error",
          phase: "manifest",
          message: manifestRead.message,
        }),
      );
      continue;
    }

    const parsed = parsePluginManifestJson(manifestRead.text, {
      expectedPluginId: entry,
      directoryName: entry,
      filePath: manifestPath,
    });
    if (!parsed.ok) {
      diagnostics.push(...parsed.diagnostics);
      continue;
    }

    const pluginRealDir = realPathSyncOrNull(pluginDirPath);
    if (pluginRealDir === null) {
      diagnostics.push(
        makeDiagnostic({
          pluginId: parsed.manifest.id,
          directoryName: entry,
          filePath: manifestPath,
          severity: "error",
          phase: "discovery",
          message: "Failed to resolve canonical plugin directory path.",
        }),
      );
      continue;
    }

    const descriptor = manifestToPluginDescriptor(parsed.manifest, {
      enabled: !disabledPluginIds.has(parsed.manifest.id),
      directoryPath: pluginDirPath,
    });

    if (seenPluginIds.has(descriptor.id)) {
      diagnostics.push(
        makeDiagnostic({
          pluginId: descriptor.id,
          directoryName: entry,
          filePath: manifestPath,
          severity: "error",
          phase: "conflict",
          message: `Duplicate plugin id '${descriptor.id}'.`,
        }),
      );
      continue;
    }
    seenPluginIds.add(descriptor.id);

    let hasEscapingAsset = false;
    const validEditors: Array<PluginEditorDescriptor> = [];
    for (const editor of descriptor.editors) {
      let iconRelativePath = editor.iconRelativePath;
      if (iconRelativePath !== undefined) {
        const check = verifyPluginRelativeAsset(pluginRealDir, iconRelativePath);
        if (check.kind === "outside") {
          hasEscapingAsset = true;
          diagnostics.push(
            makeDiagnostic({
              pluginId: descriptor.id,
              directoryName: entry,
              filePath: manifestPath,
              severity: "error",
              phase: "manifest",
              message: `Editor '${editor.id}' icon '${iconRelativePath}' resolves outside the plugin directory.`,
            }),
          );
          break;
        }
        if (check.kind !== "ok") {
          diagnostics.push(
            makeDiagnostic({
              pluginId: descriptor.id,
              directoryName: entry,
              filePath: manifestPath,
              severity: "warning",
              phase: "activation",
              message: `Editor '${editor.id}' icon '${iconRelativePath}' is missing or not a file.`,
            }),
          );
          iconRelativePath = undefined;
        }
      }
      const normalizedEditor: PluginEditorDescriptor =
        iconRelativePath === editor.iconRelativePath
          ? editor
          : {
              pluginId: editor.pluginId,
              id: editor.id,
              label: editor.label,
              commands: editor.commands,
              ...(editor.baseArgs !== undefined ? { baseArgs: editor.baseArgs } : {}),
              ...(editor.installNames !== undefined ? { installNames: editor.installNames } : {}),
              launchStyle: editor.launchStyle,
              ...(editor.remoteScheme !== undefined ? { remoteScheme: editor.remoteScheme } : {}),
              ...(editor.jetbrainsProductCode !== undefined
                ? { jetbrainsProductCode: editor.jetbrainsProductCode }
                : {}),
            };
      if (descriptor.enabled && claimedEditorIds.has(normalizedEditor.id)) {
        diagnostics.push(
          makeDiagnostic({
            pluginId: descriptor.id,
            directoryName: entry,
            filePath: manifestPath,
            severity: "error",
            phase: "conflict",
            message: `Editor id '${normalizedEditor.id}' conflicts with an already-active editor.`,
          }),
        );
        continue;
      }
      if (descriptor.enabled) {
        claimedEditorIds.add(normalizedEditor.id);
      }
      const unsafeCommands = normalizedEditor.commands.filter(
        (command) => !SAFE_PLUGIN_COMMAND_PATTERN.test(command),
      );
      if (unsafeCommands.length > 0) {
        diagnostics.push(
          makeDiagnostic({
            pluginId: descriptor.id,
            directoryName: entry,
            filePath: manifestPath,
            severity: "warning",
            phase: "activation",
            message:
              unsafeCommands.length === normalizedEditor.commands.length
                ? `Editor '${normalizedEditor.id}' has no valid command name and cannot be launched.`
                : `Editor '${normalizedEditor.id}' ignored unsafe command(s): ${unsafeCommands.join(", ")}.`,
          }),
        );
      }
      validEditors.push(normalizedEditor);
    }

    if (hasEscapingAsset) continue;

    const validPanels: Array<PluginPanelDescriptor> = [];
    for (const panel of descriptor.panels) {
      const entryCheck = verifyPluginRelativeAsset(pluginRealDir, panel.entry);
      if (entryCheck.kind === "outside") {
        hasEscapingAsset = true;
        diagnostics.push(
          makeDiagnostic({
            pluginId: descriptor.id,
            directoryName: entry,
            filePath: manifestPath,
            severity: "error",
            phase: "manifest",
            message: `Panel '${panel.id}' entry '${panel.entry}' resolves outside the plugin directory.`,
          }),
        );
        break;
      }
      if (entryCheck.kind !== "ok") {
        diagnostics.push(
          makeDiagnostic({
            pluginId: descriptor.id,
            directoryName: entry,
            filePath: manifestPath,
            severity: "error",
            phase: "activation",
            message: `Panel '${panel.id}' entry '${panel.entry}' does not exist or is not a file.`,
          }),
        );
        continue;
      }
      let iconRelativePath = panel.iconRelativePath;
      if (iconRelativePath !== undefined) {
        const iconCheck = verifyPluginRelativeAsset(pluginRealDir, iconRelativePath);
        if (iconCheck.kind === "outside") {
          hasEscapingAsset = true;
          diagnostics.push(
            makeDiagnostic({
              pluginId: descriptor.id,
              directoryName: entry,
              filePath: manifestPath,
              severity: "error",
              phase: "manifest",
              message: `Panel '${panel.id}' icon '${iconRelativePath}' resolves outside the plugin directory.`,
            }),
          );
          break;
        }
        if (iconCheck.kind !== "ok") {
          diagnostics.push(
            makeDiagnostic({
              pluginId: descriptor.id,
              directoryName: entry,
              filePath: manifestPath,
              severity: "warning",
              phase: "activation",
              message: `Panel '${panel.id}' icon '${iconRelativePath}' is missing or not a file.`,
            }),
          );
          iconRelativePath = undefined;
        }
      }
      validPanels.push(
        iconRelativePath === panel.iconRelativePath
          ? panel
          : {
              pluginId: panel.pluginId,
              id: panel.id,
              title: panel.title,
              location: panel.location,
              entry: panel.entry,
              ...(panel.description !== undefined ? { description: panel.description } : {}),
            },
      );
    }

    if (hasEscapingAsset) continue;

    const resolvedDescriptor: PluginDescriptor = {
      ...descriptor,
      editors: validEditors,
      panels: validPanels,
    };
    plugins.push(resolvedDescriptor);
    if (resolvedDescriptor.enabled) {
      pluginEditors.push(...validEditors);
    }
  }

  if (listedEntryMissing) yield* onPathMissing;
  return {
    plugins,
    pluginEditors,
    diagnostics,
    pluginsDirectoryPath: pluginsDir,
  } satisfies ServerPluginsCatalog;
});

const make = Effect.gen(function* () {
  const { pluginsDir } = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const settings = yield* ServerSettings.ServerSettingsService;
  const changes = yield* PubSub.sliding<PublishedPlugins>(1);
  const published = yield* Ref.make<PublishedPlugins>({
    seq: 0,
    catalog: {
      plugins: [],
      pluginEditors: [],
      diagnostics: [],
      pluginsDirectoryPath: pluginsDir,
    },
  });
  const pathMissing = yield* Ref.make(false);
  const refreshSemaphore = yield* Semaphore.make(1);
  const toggleSemaphore = yield* Semaphore.make(1);
  const watcherScope = yield* Scope.make("sequential");
  yield* Effect.addFinalizer(() => Scope.close(watcherScope, Exit.void));

  let lastDisabledIds: ReadonlySet<string> = new Set();
  const refresh = refreshSemaphore.withPermits(1)(
    Effect.gen(function* () {
      const currentSettings = yield* settings.getSettings.pipe(
        Effect.tapError((error) =>
          Effect.logWarning("Failed to read server settings during plugin refresh", { error }),
        ),
        Effect.orElseSucceed(() => null),
      );
      if (currentSettings !== null) {
        lastDisabledIds = new Set<string>(currentSettings.disabledPluginIds);
      }
      const catalog = yield* readDiscoveredPlugins(
        pluginsDir,
        lastDisabledIds,
        Ref.set(pathMissing, true),
      ).pipe(Effect.provideService(FileSystem.FileSystem, fs));
      const [changed, next] = yield* Ref.modify(
        published,
        (previous): readonly [readonly [boolean, PublishedPlugins], PublishedPlugins] => {
          if (Equal.equals(previous.catalog, catalog)) return [[false, previous], previous];
          const updated: PublishedPlugins = { seq: previous.seq + 1, catalog };
          return [[true, updated], updated];
        },
      );
      if (changed) {
        yield* PubSub.publish(changes, next).pipe(Effect.asVoid);
      }
      return next;
    }),
  );

  yield* fs.makeDirectory(pluginsDir, { recursive: true }).pipe(Effect.ignoreCause({ log: true }));

  const watchDirectory = (directory: string) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const ready = yield* Deferred.make<void>();
        const markReady = () => Deferred.doneUnsafe(ready, Exit.void);
        const events = fs.watch(directory, { onReady: markReady, recursive: true }).pipe(
          Stream.as(undefined),
          Stream.catchIf(
            (error) => error.reason._tag === "NotFound",
            () => Stream.empty,
          ),
          Stream.ignoreCause({ log: true }),
          Stream.ensuring(Effect.sync(markReady)),
        );
        return Stream.merge(events, Stream.fromEffect(Deferred.await(ready)));
      }),
    );

  const watchEvents = watchDirectoryPath(
    pluginsDir,
    watchDirectory(pluginsDir),
    Ref.getAndSet(pathMissing, false),
  ).pipe(Stream.debounce(Duration.millis(100)));

  yield* refresh;
  yield* Stream.runForEach(watchEvents, () => refresh.pipe(Effect.ignoreCause({ log: true }))).pipe(
    Effect.ignoreCause({ log: true }),
    Effect.forkIn(watcherScope),
    Effect.asVoid,
  );

  const settingsChanges = yield* settings.subscribeChanges.pipe(
    Effect.provideService(Scope.Scope, watcherScope),
  );
  yield* Stream.runForEach(settingsChanges, () =>
    refresh.pipe(Effect.ignoreCause({ log: true })),
  ).pipe(
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.void
        : Effect.logWarning("Failed while watching server settings for plugin updates", {
            cause: Cause.pretty(cause),
          }),
    ),
    Effect.forkIn(watcherScope),
    Effect.asVoid,
  );

  const setPluginEnabled: EnvironmentPluginsService["Service"]["setPluginEnabled"] = Effect.fn(
    "EnvironmentPluginsService.setPluginEnabled",
  )(function* (input) {
    return yield* toggleSemaphore.withPermits(1)(
      Effect.gen(function* () {
        const currentSettings = yield* settings.getSettings;
        const currentDisabled = currentSettings.disabledPluginIds;
        const nextDisabled = input.enabled
          ? currentDisabled.filter((id) => id !== input.pluginId)
          : currentDisabled.includes(input.pluginId)
            ? currentDisabled
            : [...currentDisabled, input.pluginId];
        if (!Equal.equals(currentDisabled, nextDisabled)) {
          yield* settings.updateSettings({ disabledPluginIds: nextDisabled });
        }
        yield* refresh;
        return {
          pluginId: input.pluginId,
          enabled: input.enabled,
        } satisfies ServerSetPluginEnabledResult;
      }),
    );
  });

  const makeSubscribedChanges = Effect.fn("EnvironmentPluginsService.subscribeChanges")(
    function* () {
      const subscription = yield* PubSub.subscribe(changes);
      const snapshot = yield* refresh;
      return Stream.concat(
        Stream.make(snapshot.catalog),
        Stream.fromSubscription(subscription).pipe(
          Stream.filter((update) => update.seq > snapshot.seq),
          Stream.map((update) => update.catalog),
        ),
      );
    },
  );

  return {
    current: Effect.map(refresh, (state) => state.catalog),
    setPluginEnabled,
    get streamChanges() {
      return Stream.unwrap(makeSubscribedChanges());
    },
    get subscribeChanges() {
      return makeSubscribedChanges();
    },
  } satisfies EnvironmentPluginsService["Service"];
});

export const layer = Layer.effect(EnvironmentPluginsService, make);
