import {
  canonicalizeJson,
  type LocalProviderInstallPointer,
  type ProviderInstallPointer,
  type ProviderPluginManagementInput,
  type ProviderPluginManagementResult,
} from "@t3tools/contracts";
import {
  ProviderInstallationError,
  encodeProviderActivation,
  isProviderInstallationError,
  providerInstallationRoot,
  readProviderActivation,
  readProviderDistribution,
  verifyProviderArtifact,
  verifyProviderInstallation,
} from "@t3tools/plugin-api/installation";
import {
  ProviderPluginSelection,
  validateProviderReleaseCompatibility,
} from "@t3tools/plugin-api/release";
import { providerHostCompatibility } from "@t3tools/plugin-api/sharing";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { acquireServiceSelectionLock } from "../cloud/serviceSelectionLock.ts";
import { validateProviderOwnership } from "./providerOwnership.ts";
import { fetchRemoteRelease } from "./remoteProviderRelease.ts";

const encodeSelection = Schema.encodeEffect(Schema.fromJsonString(ProviderPluginSelection));

type Verified = Effect.Success<ReturnType<typeof verifyProviderInstallation>>;

const describe = (verified: Verified, canRollback: boolean) => ({
  canRollback,
  lockSha256: verified.local?.pointer.lockSha256,
  plugins: verified.installation.selection.plugins,
  unavailable: verified.installation.unavailable,
  remotes: verified.remotes.map(({ source, release }) => ({ source, pluginId: release.pluginId })),
});
type Status = ReturnType<typeof describe>;

const toClientPlugins = (status: Status | undefined) =>
  (status?.plugins ?? []).map(({ enabled, release }) => {
    const { pluginId, releaseId, title, description } = release;
    const remote = status?.remotes.find((entry) => entry.pluginId === pluginId);
    const unavailable = status?.unavailable.find((entry) => entry.pluginId === pluginId);
    return {
      pluginId,
      releaseId,
      enabled,
      ...(title !== undefined ? { title } : {}),
      ...(description !== undefined ? { description } : {}),
      ...(remote ? { origin: new URL(remote.source).origin } : {}),
      ...(unavailable ? { unavailable: unavailable.reason } : {}),
    };
  });

// `C:\store` parses as a URL, so only an explicit `scheme://` selects a publisher.
const isUrl = (source: string) => /^[a-z][a-z\d+.-]*:\/\//i.test(source);

export class ProviderPluginInstaller extends Context.Service<
  ProviderPluginInstaller,
  {
    readonly install: (
      source: string,
      pin?: string,
    ) => Effect.Effect<Status, ProviderInstallationError>;
    readonly add: (url: string) => Effect.Effect<Status, ProviderInstallationError>;
    readonly status: () => Effect.Effect<Status | undefined, ProviderInstallationError>;
    readonly disable: () => Effect.Effect<Status, ProviderInstallationError>;
    readonly rollback: () => Effect.Effect<Status, ProviderInstallationError>;
    readonly manage: (
      input: ProviderPluginManagementInput,
    ) => Effect.Effect<ProviderPluginManagementResult, ProviderInstallationError>;
  }
>()("t3/plugins/ProviderPluginInstaller") {}

const make = Effect.fn("ProviderPluginInstaller.make")(function* (stateDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  const platform = yield* HostProcess.Platform;
  const root = yield* providerInstallationRoot(stateDir);
  const activationPath = path.join(root, "activation.json");
  const context = Context.make(FileSystem.FileSystem, fs).pipe(
    Context.add(Path.Path, path),
    Context.add(Digest.Digest, digest),
    Context.add(HostProcess.Platform, platform),
  );

  const ensureDirectory = Effect.fn("ProviderPluginInstaller.ensureDirectory")(function* (
    directory: string,
  ) {
    yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 });
    if ((yield* fs.lstat(directory)).type !== "Directory") {
      return yield* new ProviderInstallationError({
        problem: "Invalid provider installation directory.",
      });
    }
  });

  const exclusive = <A, E, R>(operation: string, body: Effect.Effect<A, E, R>) =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* ensureDirectory(root);
        yield* Effect.acquireRelease(
          Effect.tryPromise({
            try: () => acquireServiceSelectionLock(activationPath),
            catch: (cause) =>
              new ProviderInstallationError({ problem: "Cannot lock provider activation.", cause }),
          }),
          (release) =>
            Effect.sync(release).pipe(Effect.catchDefect((cause) => Effect.logWarning(cause))),
        );
        return yield* body;
      }),
    ).pipe(
      Effect.mapError((cause) =>
        isProviderInstallationError(cause)
          ? cause
          : new ProviderInstallationError({
              problem: `Cannot ${operation} provider installation.`,
              cause,
            }),
      ),
    );

  const activate = Effect.fn("ProviderPluginInstaller.activate")(function* (
    active: ProviderInstallPointer,
    previous: unknown,
  ) {
    const contents = yield* encodeProviderActivation(active, previous);
    yield* writeFileStringAtomically({ filePath: activationPath, contents, mode: 0o600 });
  });

  const inspect = (pointer: unknown) => verifyProviderInstallation(root, pointer);
  const requireComplete = Effect.fn("ProviderPluginInstaller.requireComplete")(function* (
    verified: Pick<Verified, "installation">,
  ) {
    const unavailable = verified.installation.unavailable[0];
    if (unavailable) {
      return yield* new ProviderInstallationError({ problem: unavailable.reason });
    }
    yield* validateProviderOwnership(stateDir, verified.installation.selection);
    yield* Effect.try({
      try: () => {
        for (const { enabled, release } of verified.installation.selection.plugins) {
          if (enabled) validateProviderReleaseCompatibility(release, providerHostCompatibility);
        }
      },
      catch: (cause) =>
        new ProviderInstallationError({
          problem: "Provider release requires a different host API or Effect version.",
          cause,
        }),
    });
  });

  const replaceWith = Effect.fn("ProviderPluginInstaller.replaceWith")(function* (
    pointer: ProviderInstallPointer,
    activation: Effect.Success<ReturnType<typeof readProviderActivation>>,
  ) {
    const verified = yield* inspect(pointer);
    yield* requireComplete(verified);
    if (activation && canonicalizeJson(activation.active) === canonicalizeJson(pointer)) {
      return describe(verified, activation.previous !== undefined);
    }
    yield* activate(pointer, activation?.active);
    return describe(verified, activation !== undefined);
  });

  const installRemote = Effect.fn("ProviderPluginInstaller.installRemote")(function* (url: string) {
    const { source, release } = yield* fetchRemoteRelease(url);
    return yield* exclusive(
      "install",
      Effect.gen(function* () {
        const activation = yield* readProviderActivation(root, { recoverMalformed: true });
        return yield* replaceWith(
          { format: 2, remotes: [{ source, enabled: true, release }] },
          activation,
        );
      }),
    );
  });

  const install = Effect.fn("ProviderPluginInstaller.install")(function* (
    source: string,
    pin?: string,
  ) {
    if (isUrl(source)) {
      if (pin !== undefined) {
        return yield* new ProviderInstallationError({
          problem: "A lock SHA-256 pin applies only to a local distribution.",
        });
      }
      return yield* installRemote(source);
    }
    const distribution = yield* readProviderDistribution(path.resolve(source), pin);
    return yield* exclusive(
      "install",
      Effect.gen(function* () {
        yield* requireComplete(distribution);
        const activation = yield* readProviderActivation(root, { recoverMalformed: true });
        const installedDir = path.join(root, "installed");
        const locksDir = path.join(root, "locks");
        yield* ensureDirectory(installedDir);
        yield* ensureDirectory(locksDir);

        for (const artifact of distribution.artifacts) {
          const destination = path.join(installedDir, artifact.digest);
          const exists = yield* fs.exists(destination);
          if (
            exists &&
            (yield* verifyProviderArtifact(destination, artifact.release, artifact.digest).pipe(
              Effect.isSuccess,
            ))
          )
            continue;
          yield* Effect.scoped(
            Effect.gen(function* () {
              const stage = yield* fs.makeTempDirectoryScoped({
                directory: installedDir,
                prefix: ".install-",
              });
              yield* fs.writeFile(path.join(stage, "inventory.json"), artifact.inventoryBytes, {
                mode: 0o444,
              });
              for (const [relative, bytes] of artifact.files) {
                const file = path.join(stage, "files", relative);
                yield* fs.makeDirectory(path.dirname(file), { recursive: true });
                yield* fs.writeFile(file, bytes, { mode: 0o444 });
              }
              yield* verifyProviderArtifact(stage, artifact.release, artifact.digest);
              if (exists) {
                const quarantine = yield* fs.makeTempDirectory({
                  directory: installedDir,
                  prefix: ".damaged-",
                });
                yield* fs.rename(destination, path.join(quarantine, artifact.digest));
              }
              yield* fs.rename(stage, destination);
            }),
          );
        }

        const lockPath = path.join(locksDir, `${distribution.pointer.lockSha256}.json`);
        yield* Effect.scoped(
          Effect.gen(function* () {
            const stage = yield* fs.makeTempDirectoryScoped({
              directory: locksDir,
              prefix: ".lock-",
            });
            const lockFile = path.join(stage, "lock.json");
            yield* fs.writeFile(lockFile, distribution.lockBytes, { mode: 0o600 });
            yield* fs.rename(lockFile, lockPath);
          }),
        );

        return yield* replaceWith(distribution.pointer, activation);
      }),
    );
  }, Effect.provide(context));

  const add = Effect.fn("ProviderPluginInstaller.add")(function* (url: string) {
    if (!isUrl(url)) {
      return yield* new ProviderInstallationError({
        problem: "Add takes a publisher URL. Use install for a local distribution.",
      });
    }
    const { source, release } = yield* fetchRemoteRelease(url);
    const remote = { source, enabled: true, release };
    const { pluginId } = remote.release;
    return yield* exclusive(
      "add",
      Effect.gen(function* () {
        const activation = yield* readProviderActivation(root);
        const current = activation && (yield* inspect(activation.active));
        if (
          current?.local?.requestedSelection.plugins.some((p) => p.release.pluginId === pluginId)
        ) {
          return yield* new ProviderInstallationError({
            problem: `Plugin '${pluginId}' comes from a local distribution. Use install to replace the selection.`,
          });
        }
        const remotes = current?.remotes ?? [];
        const index = remotes.findIndex(({ release }) => release.pluginId === pluginId);
        return yield* replaceWith(
          {
            format: 2,
            ...(current?.local ? { local: current.local.pointer } : {}),
            remotes:
              index < 0
                ? [...remotes, remote]
                : remotes.map((entry, at) => (at === index ? remote : entry)),
          },
          activation,
        );
      }),
    );
  }, Effect.provide(context));

  const status = Effect.fn("ProviderPluginInstaller.status")(function* () {
    const activation = yield* readProviderActivation(root);
    return (
      activation && describe(yield* inspect(activation.active), activation.previous !== undefined)
    );
  }, Effect.provide(context));

  const disable = Effect.fn("ProviderPluginInstaller.disable")(function* () {
    return yield* exclusive(
      "disable",
      Effect.gen(function* () {
        const activation = yield* readProviderActivation(root);
        if (!activation)
          return yield* new ProviderInstallationError({
            problem: "No provider installation to disable.",
          });
        const current = yield* inspect(activation.active);
        if (!current.requestedSelection.plugins.some(({ enabled }) => enabled))
          return describe(current, activation.previous !== undefined);
        const local: LocalProviderInstallPointer | undefined = current.local && {
          ...current.local.pointer,
          environment: {
            T3CODE_PROVIDER_PLUGINS: yield* encodeSelection({
              ...current.local.installation.selection,
              plugins: current.local.installation.selection.plugins.map((plugin) => ({
                ...plugin,
                enabled: false,
              })),
            }),
          },
        };
        const pointer: ProviderInstallPointer =
          current.pointer.format === 1 && local
            ? local
            : {
                format: 2,
                ...(local ? { local } : {}),
                remotes: current.remotes.map((remote) => ({ ...remote, enabled: false })),
              };
        const disabled = yield* inspect(pointer);
        yield* activate(pointer, current.pointer);
        return describe(disabled, true);
      }),
    );
  }, Effect.provide(context));

  const rollback = Effect.fn("ProviderPluginInstaller.rollback")(function* () {
    return yield* exclusive(
      "roll back",
      Effect.gen(function* () {
        const activation = yield* readProviderActivation(root);
        if (activation?.previous === undefined) {
          return yield* new ProviderInstallationError({
            problem: "No previous provider installation to restore.",
          });
        }
        const previous = yield* inspect(activation.previous);
        yield* requireComplete(previous);
        yield* activate(previous.pointer, activation.active);
        return describe(previous, true);
      }),
    );
  }, Effect.provide(context));

  const manage = Effect.fn("ProviderPluginInstaller.manage")(function* (
    input: ProviderPluginManagementInput,
  ) {
    yield* Effect.annotateCurrentSpan({ "provider_plugins.action": input.action });
    const operation =
      input.action === "add" ? add(input.url) : { status, disable, rollback }[input.action]();
    const saved = yield* operation;
    return {
      plugins: toClientPlugins(saved),
      canRollback: saved?.canRollback ?? false,
      overridden: (yield* HostProcess.Environment).T3CODE_PROVIDER_PLUGINS !== undefined,
    };
  });

  return ProviderPluginInstaller.of({ install, add, status, disable, rollback, manage });
});

export const layer = (stateDir: string) => Layer.effect(ProviderPluginInstaller, make(stateDir));
