import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  canonicalizeJson,
  LocalProviderInstallPointer,
  ProviderInstallPointer,
} from "@t3tools/contracts";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import {
  ProviderPluginSelection,
  ProviderPluginRelease,
  resolveRemoteProviderRelease,
  validateRemoteProviderUrl,
} from "./release.ts";

export const WEB_SELECTION_PATH = "/federation/provider-plugins.json";
export const WEB_INSTALLED_PREFIX = "/federation/installed/";

const MAX_METADATA_BYTES = 8 * 1024 * 1024;
const MAX_ACTIVATION_BYTES = 2 * MAX_METADATA_BYTES + 1024;
const MAX_INSTALLATION_BYTES = 64 * 1024 * 1024;
const MAX_SELECTED_PLUGINS = 128;
const Sha256 = LocalProviderInstallPointer.fields.lockSha256;
const ArtifactPath = Schema.String.check(
  Schema.isMaxLength(512),
  Schema.isPattern(/^[a-zA-Z0-9_@.+/-]+$/),
);
const identityFields = {
  pluginId: ProviderPluginRelease.fields.pluginId,
  releaseId: ProviderPluginRelease.fields.releaseId,
};
const Inventory = Schema.Struct({
  format: Schema.Literal(1),
  ...identityFields,
  platforms: Schema.NonEmptyArray(Schema.Literals(["linux", "darwin", "win32"])),
  architectures: Schema.NonEmptyArray(Schema.Literals(["arm64", "x64"])),
  targets: Schema.Struct({ node: ArtifactPath, web: ArtifactPath }),
  files: Schema.NonEmptyArray(
    Schema.Struct({
      path: ArtifactPath,
      sha256: Sha256,
      size: Schema.Int.check(
        Schema.isGreaterThanOrEqualTo(0),
        Schema.isLessThanOrEqualTo(MAX_INSTALLATION_BYTES),
      ),
      mode: Schema.Literals([0o444, 0o555]),
    }),
  ).check(Schema.isMaxLength(16_384)),
});
type Inventory = typeof Inventory.Type;

const Lock = Schema.Struct({
  format: Schema.Literal(1),
  plugins: Schema.Array(
    Schema.Struct({ ...identityFields, descriptorSha256: Sha256, inventorySha256: Sha256 }),
  ).check(Schema.isMaxLength(128)),
});

const Activation = Schema.Struct({
  format: Schema.Literal(1),
  active: Schema.Unknown,
  previous: Schema.optionalKey(Schema.Unknown),
});

const decodeInventory = Schema.decodeUnknownSync(Inventory);
const decodeLock = Schema.decodeUnknownSync(Lock);
const decodeLocalPointer = Schema.decodeUnknownSync(LocalProviderInstallPointer);
const decodePointer = Schema.decodeUnknownSync(ProviderInstallPointer);
const decodeActivation = Schema.decodeUnknownSync(Activation);
const decodeSelection = Schema.decodeEffect(Schema.fromJsonString(ProviderPluginSelection));
const strict = { onExcessProperty: "error" } as const;
const decoder = new TextDecoder("utf-8", { fatal: true });
const encoder = new TextEncoder();

export class ProviderInstallationError extends Schema.TaggedError<ProviderInstallationError>()(
  "ProviderInstallationError",
  { problem: Schema.String, cause: Schema.optionalKey(Schema.Defect()) },
) {
  override get message(): string {
    return this.problem;
  }
}

export const isProviderInstallationError = Schema.is(ProviderInstallationError);

interface VerifiedRelease {
  readonly digest: string;
  readonly inventoryBytes: Uint8Array;
  readonly files: ReadonlyMap<string, Uint8Array>;
}

export interface ProviderInstallation {
  readonly selection: ProviderPluginSelection;
  readonly webFiles: ReadonlyMap<string, Uint8Array>;
  readonly nodeFiles: ReadonlyMap<string, Uint8Array>;
  readonly unavailable: ReadonlyArray<{ readonly pluginId: string; readonly reason: string }>;
}

const decodeMetadata = <A>(problem: string, parse: () => A) =>
  Effect.try({ try: parse, catch: (cause) => new ProviderInstallationError({ problem, cause }) });

const parseJson = (bytes: Uint8Array): unknown => JSON.parse(decoder.decode(bytes));

function assertArtifactPath(value: string) {
  if (
    !/^[a-zA-Z0-9_@.+/-]{1,512}$/.test(value) ||
    value
      .split("/")
      .some(
        (part) =>
          part.length === 0 ||
          part.endsWith(".") ||
          /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(part),
      )
  ) {
    throw new Error("Artifact paths must be confined relative paths.");
  }
}

const readRegular = Effect.fn("ProviderInstallation.readRegular")(function* (
  filename: string,
  limit: number,
) {
  const fs = yield* FileSystem.FileSystem;
  const found = yield* fs.lstat(filename);
  if (found.type !== "File" || found.size > BigInt(limit)) {
    return yield* new ProviderInstallationError({ problem: "Invalid artifact file type or size." });
  }
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const file = yield* fs.open(filename, { noFollow: !(yield* HostProcess.isWindows) });
      const info = yield* file.stat;
      if (
        info.type !== "File" ||
        info.size !== found.size ||
        (info.nlink._tag === "Some" && info.nlink.value !== 1n) ||
        info.dev !== found.dev ||
        (info.ino._tag === "Some" &&
          found.ino._tag === "Some" &&
          info.ino.value !== found.ino.value)
      ) {
        return yield* new ProviderInstallationError({ problem: "Artifact changed while opening." });
      }
      const size = Number(info.size);
      const bytes = new Uint8Array(size + 1);
      let length = 0;
      while (length < bytes.length) {
        const read = yield* file.read(bytes.subarray(length));
        if (read === 0) break;
        length += read;
      }
      if (length !== size) {
        return yield* new ProviderInstallationError({ problem: "Artifact changed while reading." });
      }
      return bytes.subarray(0, size);
    }),
  );
});

const requireDirectory = Effect.fn("ProviderInstallation.requireDirectory")(function* (
  directory: string,
) {
  const fs = yield* FileSystem.FileSystem;
  if ((yield* fs.lstat(directory)).type !== "Directory") {
    return yield* new ProviderInstallationError({ problem: "Invalid artifact directory." });
  }
});

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function validateManifest(
  bytes: Uint8Array,
  manifest: string,
  expose: string,
  files: ReadonlyMap<string, Uint8Array>,
) {
  const value = object(parseJson(bytes));
  const metadata = object(value?.metaData);
  if (
    !value ||
    !metadata ||
    (metadata.publicPath !== "auto" &&
      metadata.publicPath !== "" &&
      metadata.publicPath !== undefined) ||
    (metadata.ssrPublicPath !== undefined && metadata.ssrPublicPath !== "") ||
    (metadata.getPublicPath !== undefined && metadata.getPublicPath !== "") ||
    (value.remotes !== undefined && (!Array.isArray(value.remotes) || value.remotes.length > 0))
  ) {
    throw new Error("Federation manifests must resolve within the verified artifact tree.");
  }
  const base = manifest.slice(0, manifest.lastIndexOf("/") + 1);
  const checkFile = (asset: unknown) => {
    if (typeof asset !== "string") throw new Error("Invalid federation asset.");
    assertArtifactPath(asset);
    if (!files.has(base + asset)) throw new Error("Federation asset is absent from inventory.");
  };
  const checkEntry = (input: unknown) => {
    const entry = object(input);
    if (!entry || typeof entry.name !== "string" || typeof entry.path !== "string") {
      throw new Error("Federation manifests must declare their entry.");
    }
    const directory = entry.path === "." ? "" : entry.path.replace(/^\.\//, "").replace(/\/$/, "");
    checkFile(directory ? `${directory}/${entry.name}` : entry.name);
  };
  checkEntry(metadata.remoteEntry);
  if (metadata.ssrRemoteEntry !== undefined) checkEntry(metadata.ssrRemoteEntry);
  if (
    !Array.isArray(value.shared) ||
    !Array.isArray(value.exposes) ||
    !value.exposes.some((entry: unknown) => object(entry)?.name === expose.slice(2))
  ) {
    throw new Error("Federation manifest is missing the provider export.");
  }
  const pending: unknown[] = [value.exposes, value.shared];
  while (pending.length) {
    const current = pending.pop();
    if (Array.isArray(current)) {
      for (const item of current) pending.push(item);
      continue;
    }
    const fields = object(current);
    if (!fields) continue;
    for (const [key, nested] of Object.entries(fields)) {
      if (key === "sync" || key === "async") {
        if (!Array.isArray(nested)) throw new Error("Invalid federation asset list.");
        for (const asset of nested) checkFile(asset);
      } else {
        pending.push(nested);
      }
    }
  }
}

export const verifyProviderArtifact = Effect.fn("ProviderInstallation.verifyArtifact")(function* (
  directory: string,
  release: ProviderPluginRelease,
  inventorySha256: string,
  remainingBytes = MAX_INSTALLATION_BYTES,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  const fileRoot = path.join(directory, "files");
  yield* requireDirectory(directory);
  yield* requireDirectory(fileRoot);
  const inventoryBytes = yield* readRegular(
    path.join(directory, "inventory.json"),
    MAX_METADATA_BYTES,
  );
  if ((yield* digest.digestHex(Digest.sha256, inventoryBytes)) !== inventorySha256) {
    return yield* new ProviderInstallationError({
      problem: "Inventory SHA-256 differs from the lock.",
    });
  }
  const platform = yield* HostProcess.Platform;
  const architecture = yield* HostProcess.Architecture;
  const inventory = yield* Effect.try({
    try: () => {
      const result = decodeInventory(parseJson(inventoryBytes), strict);
      if (
        !result.platforms.some((item) => item === platform) ||
        !result.architectures.some((item) => item === architecture)
      ) {
        throw new Error("Provider does not support this platform or architecture.");
      }
      validateInventory(result, release, inventorySha256, remainingBytes - inventoryBytes.length);
      return result;
    },
    catch: (cause) =>
      new ProviderInstallationError({
        problem: "Invalid provider inventory or incompatible target.",
        cause,
      }),
  });

  const expected = new Map(inventory.files.map((file) => [file.path, file]));
  const directories = new Set<string>();
  for (const name of expected.keys()) {
    for (let index = name.lastIndexOf("/"); index >= 0; index = name.lastIndexOf("/", index - 1)) {
      directories.add(name.slice(0, index));
    }
  }
  const files = new Map<string, Uint8Array>();
  const pending = [""];
  while (pending.length) {
    const relative = pending.pop()!;
    const parent = path.join(fileRoot, relative);
    if (relative) yield* requireDirectory(parent);
    for (const entry of yield* fs.readDirectoryEntries(parent)) {
      const name = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.type === "Directory" && directories.has(name)) {
        pending.push(name);
        continue;
      }
      const file = expected.get(name);
      if (entry.type !== "File" || !file) {
        return yield* new ProviderInstallationError({
          problem: "Artifact contains an undeclared entry.",
        });
      }
      const bytes = yield* readRegular(path.join(parent, entry.name), file.size);
      if (
        bytes.length !== file.size ||
        (yield* digest.digestHex(Digest.sha256, bytes)) !== file.sha256
      ) {
        return yield* new ProviderInstallationError({
          problem: "Artifact file size or SHA-256 differs from inventory.",
        });
      }
      files.set(name, bytes);
    }
  }
  if (files.size !== expected.size) {
    return yield* new ProviderInstallationError({ problem: "Artifact is missing declared files." });
  }
  yield* Effect.try({
    try: () => {
      for (const target of ["node", "web"] as const) {
        const entry = inventory.targets[target];
        const bytes = files.get(entry);
        if (!bytes) throw new Error("Artifact is missing its federation manifest.");
        validateManifest(bytes, entry, release.artifacts[target].expose, files);
      }
    },
    catch: (cause) =>
      new ProviderInstallationError({
        problem: "Invalid or unconfined federation manifest.",
        cause,
      }),
  });
  return { digest: inventorySha256, inventoryBytes, files };
});

function validateInventory(
  inventory: Inventory,
  release: ProviderPluginRelease,
  digest: string,
  remainingBytes: number,
) {
  if (
    inventory.pluginId !== release.pluginId ||
    inventory.releaseId !== release.releaseId ||
    inventory.targets.node !== release.artifacts.node.entry ||
    release.artifacts.web.entry !== `${WEB_INSTALLED_PREFIX}${digest}/${inventory.targets.web}`
  ) {
    throw new Error("Provider inventory identity or target differs from the descriptor.");
  }
  for (const target of ["node", "web"] as const) {
    assertArtifactPath(inventory.targets[target]);
    if (!inventory.targets[target].startsWith(`${target}/`)) {
      throw new Error("Provider manifests must be in their own target directories.");
    }
  }
  const paths = new Set<string>();
  let size = 0;
  for (const file of inventory.files) {
    assertArtifactPath(file.path);
    const folded = file.path.toLowerCase();
    if (paths.has(folded) || !(file.path.startsWith("node/") || file.path.startsWith("web/"))) {
      throw new Error("Artifact paths must be unique and belong to a provider target.");
    }
    paths.add(folded);
    size += file.size;
  }
  if (size > remainingBytes) throw new Error("Verified provider artifacts exceed the size limit.");
}

export const providerInstallationRoot = Effect.fn("ProviderInstallation.root")(function* (
  stateDir: string,
) {
  const path = yield* Path.Path;
  return path.join(stateDir, "plugin-artifacts");
});

export const readProviderActivation = Effect.fn("ProviderInstallation.readActivation")(
  function* (root: string, options?: { readonly recoverMalformed: boolean }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const info = yield* fs.lstat(root).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.undefined,
      ),
    );
    if (info === undefined) return undefined;
    if (info.type !== "Directory") {
      return yield* new ProviderInstallationError({
        problem: "Invalid provider installation directory.",
      });
    }
    const bytes = yield* readRegular(path.join(root, "activation.json"), MAX_ACTIVATION_BYTES).pipe(
      Effect.catchIf(
        (error) => error._tag === "PlatformError" && error.reason._tag === "NotFound",
        () => Effect.undefined,
      ),
    );
    if (!bytes) return undefined;
    const decoded = decodeMetadata("Invalid provider activation.", () =>
      decodeActivation(parseJson(bytes), strict),
    );
    return yield* options?.recoverMalformed
      ? decoded.pipe(Effect.orElseSucceed(() => undefined))
      : decoded;
  },
  Effect.mapError(
    (cause) =>
      new ProviderInstallationError({ problem: "Cannot read provider activation.", cause }),
  ),
);

export const readProviderDistribution = Effect.fn("ProviderInstallation.readDistribution")(
  function* (root: string, pin?: string) {
    const path = yield* Path.Path;
    yield* requireDirectory(root);
    const bytes = yield* readRegular(path.join(root, "selection.json"), MAX_METADATA_BYTES);
    const pointer = yield* decodeMetadata("Invalid distribution selection file.", () =>
      decodeLocalPointer(parseJson(bytes), strict),
    );
    if (pin !== undefined && pin !== pointer.lockSha256) {
      return yield* new ProviderInstallationError({
        problem: "Operator pin differs from selection lock SHA-256.",
      });
    }
    return yield* verifyLocalInstallation(root, pointer, "distribution");
  },
  Effect.mapError((cause) =>
    isProviderInstallationError(cause)
      ? cause
      : new ProviderInstallationError({ problem: "Cannot read provider distribution.", cause }),
  ),
);

const verifyLocalInstallation = Effect.fn("ProviderInstallation.verifyLocal")(
  function* (
    root: string,
    pointer: LocalProviderInstallPointer,
    mode: "installed" | "distribution",
  ) {
    const path = yield* Path.Path;
    const digest = yield* Digest.Digest;
    const selection = yield* decodeSelection(
      pointer.environment.T3CODE_PROVIDER_PLUGINS,
      strict,
    ).pipe(
      Effect.mapError(
        (cause) => new ProviderInstallationError({ problem: "Invalid provider selection.", cause }),
      ),
    );
    if (selection.plugins.length > MAX_SELECTED_PLUGINS) {
      return yield* new ProviderInstallationError({
        problem: "Too many selected provider releases.",
      });
    }
    if (mode === "installed") yield* requireDirectory(path.join(root, "locks"));
    const lockPath =
      mode === "installed"
        ? path.join(root, "locks", `${pointer.lockSha256}.json`)
        : path.join(root, "lock.json");
    const lockBytes = yield* readRegular(lockPath, MAX_METADATA_BYTES);
    if ((yield* digest.digestHex(Digest.sha256, lockBytes)) !== pointer.lockSha256) {
      return yield* new ProviderInstallationError({
        problem: "Provider lock SHA-256 differs from the pin.",
      });
    }
    const lock = yield* decodeMetadata("Invalid provider lock.", () =>
      decodeLock(parseJson(lockBytes), strict),
    );
    const locked = new Map(lock.plugins.map((entry) => [entry.pluginId, entry]));
    if (
      locked.size !== lock.plugins.length ||
      locked.size !== selection.plugins.length ||
      new Set(selection.plugins.map(({ release }) => release.pluginId)).size !==
        selection.plugins.length
    ) {
      return yield* new ProviderInstallationError({
        problem: "Duplicate provider identity in selection or lock.",
      });
    }
    const webFiles = new Map<string, Uint8Array>();
    const nodeFiles = new Map<string, Uint8Array>();
    const unavailable: Array<{ pluginId: string; reason: string }> = [];
    const artifacts: Array<VerifiedRelease & { readonly release: ProviderPluginRelease }> = [];
    const plugins: ProviderPluginSelection["plugins"][number][] = [];
    let remainingBytes = MAX_INSTALLATION_BYTES;
    for (const selected of selection.plugins) {
      const { release } = selected;
      const entry = locked.get(release.pluginId);
      const descriptorSha256 = yield* digest.digestHex(
        Digest.sha256,
        encoder.encode(canonicalizeJson(release)),
      );
      if (
        !entry ||
        entry.releaseId !== release.releaseId ||
        entry.descriptorSha256 !== descriptorSha256 ||
        !release.artifacts.web.entry.startsWith(
          `${WEB_INSTALLED_PREFIX}${entry.inventorySha256}/web/`,
        ) ||
        !release.artifacts.node.entry.startsWith("node/")
      ) {
        return yield* new ProviderInstallationError({
          problem: "Provider descriptor differs from the pinned lock.",
        });
      }
      yield* decodeMetadata("Invalid provider artifact path.", () => {
        assertArtifactPath(release.artifacts.node.entry);
        assertArtifactPath(release.artifacts.web.entry.slice(WEB_INSTALLED_PREFIX.length));
      });
      if (!selected.enabled) {
        plugins.push(selected);
        continue;
      }
      const installed = path.join(root, "installed");
      const result = yield* requireDirectory(installed).pipe(
        Effect.andThen(
          verifyProviderArtifact(
            path.join(installed, entry.inventorySha256),
            release,
            entry.inventorySha256,
            remainingBytes,
          ),
        ),
        Effect.mapError((cause) =>
          isProviderInstallationError(cause)
            ? cause
            : new ProviderInstallationError({
                problem: "Cannot read provider artifact files.",
                cause,
              }),
        ),
        Effect.result,
      );
      if (result._tag === "Failure") {
        if (mode === "distribution") return yield* result.failure;
        unavailable.push({ pluginId: release.pluginId, reason: result.failure.message });
        plugins.push({ ...selected, enabled: false });
        continue;
      }
      const artifact = result.success;
      artifacts.push({ ...artifact, release });
      remainingBytes -= artifact.inventoryBytes.length;
      for (const [file, bytes] of artifact.files) {
        const pathname = `${WEB_INSTALLED_PREFIX}${artifact.digest}/${file}`;
        (file.startsWith("web/") ? webFiles : nodeFiles).set(pathname, bytes);
        remainingBytes -= bytes.length;
      }
      plugins.push(selected);
    }
    const installation: ProviderInstallation = {
      selection: { ...selection, plugins },
      webFiles,
      nodeFiles,
      unavailable,
    };
    return { pointer, lockBytes, artifacts, installation, requestedSelection: selection };
  },
  Effect.mapError((cause) =>
    isProviderInstallationError(cause)
      ? cause
      : new ProviderInstallationError({ problem: "Invalid provider selection or lock.", cause }),
  ),
);

/** Verifies a stored pointer offline. Remote releases are the snapshots taken at registration. */
export const verifyProviderInstallation = Effect.fn("ProviderInstallation.verify")(
  function* (root: string, input: unknown) {
    const pointer = yield* decodeMetadata("Invalid provider activation pointer.", () =>
      decodePointer(input, strict),
    );
    const localPointer = pointer.format === 1 ? pointer : pointer.local;
    const local =
      localPointer === undefined
        ? undefined
        : yield* verifyLocalInstallation(root, localPointer, "installed");
    const remotes = yield* decodeMetadata("Invalid remote provider release.", () =>
      (pointer.format === 2 ? pointer.remotes : []).map(({ source, enabled, release }) => {
        const href = validateRemoteProviderUrl(source);
        return { source: href, enabled, release: resolveRemoteProviderRelease(release, href) };
      }),
    );
    const withRemotes = (selection: ProviderPluginSelection | undefined) => ({
      format: 1 as const,
      plugins: [
        ...(selection?.plugins ?? []),
        ...remotes.map(({ enabled, release }) => ({ enabled, release })),
      ],
    });
    const requestedSelection = withRemotes(local?.requestedSelection);
    const pluginIds = new Set(requestedSelection.plugins.map(({ release }) => release.pluginId));
    if (
      pluginIds.size !== requestedSelection.plugins.length ||
      pluginIds.size > MAX_SELECTED_PLUGINS
    ) {
      return yield* new ProviderInstallationError({
        problem: "Duplicate or too many selected provider releases.",
      });
    }
    const installation: ProviderInstallation = {
      selection: withRemotes(local?.installation.selection),
      webFiles: local?.installation.webFiles ?? new Map(),
      nodeFiles: local?.installation.nodeFiles ?? new Map(),
      unavailable: local?.installation.unavailable ?? [],
    };
    return { pointer, local, remotes, installation, requestedSelection };
  },
  Effect.mapError((cause) =>
    isProviderInstallationError(cause)
      ? cause
      : new ProviderInstallationError({ problem: "Invalid provider selection or lock.", cause }),
  ),
);

const encodeActivation = Schema.encodeEffect(Schema.fromJsonString(Activation));

export const encodeProviderActivation = Effect.fn("ProviderInstallation.encodeActivation")(
  function* (active: ProviderInstallPointer, previous: unknown) {
    const contents = yield* encodeActivation({
      format: 1,
      active,
      ...(previous === undefined ? {} : { previous }),
    });
    if (encoder.encode(contents).length > MAX_ACTIVATION_BYTES) {
      return yield* new ProviderInstallationError({ problem: "Provider selection is too large." });
    }
    return contents;
  },
  Effect.mapError((cause) =>
    isProviderInstallationError(cause)
      ? cause
      : new ProviderInstallationError({ problem: "Cannot encode provider activation.", cause }),
  ),
);

export const readProviderPin = Effect.fn("ProviderInstallation.readPin")(function* (
  stateDir: string,
) {
  const activation = yield* readProviderActivation(yield* providerInstallationRoot(stateDir));
  if (!activation) return "none" as const;
  return yield* decodeMetadata("Invalid provider activation pointer.", () =>
    decodePointer(activation.active, strict),
  );
});

export const readProviderInstallation = Effect.fn("ProviderInstallation.read")(function* (
  stateDir: string,
  pin?: ProviderInstallPointer | "none",
) {
  const pointer = pin === undefined ? yield* readProviderPin(stateDir) : pin;
  if (pointer === "none") return undefined;
  const root = yield* providerInstallationRoot(stateDir);
  yield* requireDirectory(root);
  return (yield* verifyProviderInstallation(root, pointer)).installation;
});
