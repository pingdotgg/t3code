import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { managedRuntimeModeDenial } from "@t3tools/contracts/managedPolicy";
import {
  type WorktreeArtifactEntry,
  type WorktreeArtifactReviewResult,
  type WorktreeDependencyInstallResult,
  type WorktreeDependencyManager,
  WorktreeMcpFailure,
} from "@t3tools/contracts/worktreeMcp";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { parse as parseYaml } from "yaml";

import * as ServerConfig from "../config.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { projectCommandsForAgent } from "./TaskFolders.ts";

const INSTALL_TIMEOUT = "10 minutes";
const MAX_OUTPUT_BYTES = 512 * 1024;
const OUTPUT_TAIL_MAX_LENGTH = 2_000;
const MAX_SCAN_ENTRIES = 100_000;
const STATUS_MAX_OUTPUT_BYTES = 64 * 1024;
const STATUS_REASON_MAX_FILES = 6;

const SKIP_SCAN_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  ".next",
  "out",
  "coverage",
  "target",
  ".turbo",
  ".vite-plus",
  ".cache",
  "tmp",
]);
const PATCH_SKIP_DIRS = new Set(["node_modules", ".git"]);
const WORKSPACE_CONFIG_FILES = [
  "pnpm-workspace.yaml",
  ".yarnrc.yml",
  ".yarnrc",
  ".npmrc",
  ".bunfig.toml",
  "bunfig.toml",
  "lerna.json",
  "nx.json",
  "turbo.json",
] as const;
const LOCKFILES: ReadonlyArray<{
  readonly file: string;
  readonly manager: WorktreeDependencyManager;
}> = [
  { file: "bun.lock", manager: "bun" },
  { file: "bun.lockb", manager: "bun" },
  { file: "pnpm-lock.yaml", manager: "pnpm" },
  { file: "yarn.lock", manager: "yarn" },
  { file: "package-lock.json", manager: "npm" },
];
const LOCKS_FOR_MANAGER: Readonly<Record<WorktreeDependencyManager, ReadonlyArray<string>>> = {
  bun: ["bun.lock", "bun.lockb"],
  pnpm: ["pnpm-lock.yaml"],
  yarn: ["yarn.lock"],
  npm: ["package-lock.json"],
};
const ARTIFACT_DIRS: ReadonlyArray<{
  readonly name: string;
  readonly kind: WorktreeArtifactEntry["kind"];
}> = [
  { name: "node_modules", kind: "dependencies" },
  { name: "dist", kind: "build" },
  { name: "build", kind: "build" },
  { name: ".next", kind: "build" },
  { name: "out", kind: "build" },
  { name: "coverage", kind: "build" },
  { name: "target", kind: "build" },
  { name: ".turbo", kind: "build" },
  { name: ".vite-plus", kind: "build" },
];
const MANAGERS: ReadonlySet<string> = new Set(["bun", "pnpm", "yarn", "npm"]);

const InstallMarkerSchema = Schema.Struct({
  version: Schema.Literal(1),
  workspaceRoot: Schema.String,
  fingerprint: Schema.String,
  manager: Schema.Literals(["bun", "pnpm", "yarn", "npm"]),
  managerSource: Schema.String,
  installedAt: Schema.String,
});
const decodeInstallMarker = Schema.decodeUnknownOption(Schema.fromJsonString(InstallMarkerSchema));
const encodeInstallMarker = Schema.encodeSync(Schema.fromJsonString(InstallMarkerSchema));
const ManagerFingerprintSchema = Schema.Struct({
  manager: Schema.Literals(["bun", "pnpm", "yarn", "npm"]),
  managerSource: Schema.String,
  pin: Schema.NullOr(Schema.String),
  frozenLock: Schema.Boolean,
  installArgs: Schema.Array(Schema.String),
});
const encodeManagerFingerprint = Schema.encodeSync(Schema.fromJsonString(ManagerFingerprintSchema));
const decodePackageJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);

interface ScannedManifest {
  readonly relativePath: string;
  readonly raw: string;
  readonly parsed: Record<string, unknown> | null;
}

interface WorkspaceInfo {
  readonly root: string;
  readonly manager: WorktreeDependencyManager;
  readonly managerSource: string;
  readonly pin: string | null;
  readonly frozenLock: boolean;
  readonly installArgs: ReadonlyArray<string>;
  readonly manifests: ReadonlyArray<ScannedManifest>;
  readonly dependencyCount: number;
  readonly fingerprint: string;
  readonly sourceFingerprint: string;
  readonly lockDigest: string | null;
}

const parseJsonRecord = (text: string): Record<string, unknown> | null => {
  const decoded = decodePackageJson(text);
  return Option.isSome(decoded) ? decoded.value : null;
};

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

const failure = (code: WorktreeMcpFailure["code"], message: string) =>
  new WorktreeMcpFailure({ code, message });

const stripVerbatim = (value: string, windows: boolean) => {
  if (!windows || !value.startsWith("\\\\?\\")) return value;
  const rest = value.slice(4);
  return /^UNC\\/i.test(rest) ? `\\\\${rest.slice(4)}` : rest;
};

const outputTail = (texts: ReadonlyArray<string>) => {
  const text = texts
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
    .join("\n");
  return text.length <= OUTPUT_TAIL_MAX_LENGTH
    ? text
    : text.slice(text.length - OUTPUT_TAIL_MAX_LENGTH);
};

const dependencyNames = (manifest: Record<string, unknown>) => {
  const names = new Set<string>();
  for (const field of ["dependencies", "devDependencies"]) {
    const value = manifest[field];
    if (typeof value !== "object" || value === null || Array.isArray(value)) continue;
    for (const name of Object.keys(value)) {
      if (
        name.length === 0 ||
        name.includes("\\") ||
        name.startsWith("/") ||
        name.split("/").includes("..")
      )
        continue;
      names.add(name);
    }
  }
  return [...names].sort();
};

const concatBytes = (parts: ReadonlyArray<Uint8Array>) => {
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    combined.set(part, offset);
    offset += part.byteLength;
  }
  return combined;
};

const relativeTo = (pathService: Path.Path, root: string, target: string) =>
  pathService.relative(root, target).split(pathService.sep).join("/");

const normalizeRelativePath = (value: string) =>
  value
    .replaceAll("\\", "/")
    .replace(/^\.\/+/, "")
    .replace(/\/+$/, "");

export class WorktreeDependencies extends Context.Service<
  WorktreeDependencies,
  {
    readonly installForThread: (
      threadId: ThreadId,
    ) => Effect.Effect<WorktreeDependencyInstallResult, WorktreeMcpFailure>;
    readonly reviewArtifactsForThread: (
      threadId: ThreadId,
    ) => Effect.Effect<WorktreeArtifactReviewResult, WorktreeMcpFailure>;
  }
>()("t3/workspace/WorktreeDependencies") {}

export const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  const config = yield* ServerConfig.ServerConfig;
  const runner = yield* ProcessRunner.ProcessRunner;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const settings = yield* ServerSettings.ServerSettingsService;
  const hostEnvironment = yield* HostProcess.Environment;
  const platform = yield* HostProcess.Platform;
  const windows = platform === "win32";
  const locks = yield* KeyedLock.make<string>();
  const encoder = new TextEncoder();
  const markersDirectory = path.join(config.stateDir, "worktree-dependencies");

  const pathKey = (target: string) => {
    const resolved = path.resolve(target);
    return windows ? resolved.toLowerCase() : resolved;
  };

  const physicalPath = Effect.fnUntraced(function* (target: string) {
    return stripVerbatim(
      yield* fileSystem
        .realPath(target)
        .pipe(
          Effect.mapError((cause) =>
            failure("operation_failed", `Unable to resolve '${target}': ${errorMessage(cause)}`),
          ),
        ),
      windows,
    );
  });

  const statIfPresent = (target: string) =>
    fileSystem.stat(target).pipe(
      Effect.option,
      Effect.orElseSucceed(() => Option.none()),
    );

  const isFile = (target: string) =>
    statIfPresent(target).pipe(Effect.map((info) => Option.exists(info, (s) => s.type === "File")));

  const isDirectory = (target: string) =>
    statIfPresent(target).pipe(
      Effect.map((info) => Option.exists(info, (s) => s.type === "Directory")),
    );

  const readBytes = (target: string) =>
    fileSystem
      .readFile(target)
      .pipe(
        Effect.mapError((cause) =>
          failure("operation_failed", `Unable to read '${target}': ${errorMessage(cause)}`),
        ),
      );

  const readText = (target: string) =>
    fileSystem
      .readFileString(target)
      .pipe(
        Effect.mapError((cause) =>
          failure("operation_failed", `Unable to read '${target}': ${errorMessage(cause)}`),
        ),
      );

  const loadThread = Effect.fn("WorktreeDependencies.loadThread")(function* (threadId: ThreadId) {
    const projection = yield* threads
      .getThreadRecords(threadId, [])
      .pipe(
        Effect.mapError((error) =>
          error._tag === "OrchestratorProjectionError"
            ? failure("thread_not_found", `Thread '${threadId}' was not found.`)
            : failure(
                "operation_failed",
                `Unable to read thread ${threadId}: ${errorMessage(error)}`,
              ),
        ),
      );
    if (projection.thread.deletedAt !== null) {
      return yield* failure("thread_not_found", `Thread '${threadId}' was not found.`);
    }
    return projection.thread;
  });

  const resolveThreadWorktree = Effect.fn("WorktreeDependencies.resolveThreadWorktree")(function* (
    threadId: ThreadId,
  ) {
    const thread = yield* loadThread(threadId);
    if (thread.worktreePath === null) {
      return yield* failure(
        "invalid_request",
        `Thread '${threadId}' is not attached to a worktree. Worktree dependency tools only act on the calling thread's bound worktree.`,
      );
    }
    const realRoot = yield* physicalPath(thread.worktreePath);
    const exists = yield* isDirectory(realRoot);
    if (!exists) {
      return yield* failure(
        "operation_failed",
        `The worktree '${realRoot}' of thread '${threadId}' is missing.`,
      );
    }
    return { thread, worktreeRoot: realRoot };
  });

  const walkFiles = Effect.fnUntraced(function* (
    root: string,
    startRelative: string | null,
    skipDirs: ReadonlySet<string>,
  ) {
    const start = startRelative === null ? root : path.join(root, startRelative);
    if (!(yield* isDirectory(start))) return [] as Array<string>;
    const pending = [start];
    const files: Array<string> = [];
    let entries = 0;
    while (pending.length > 0) {
      const directory = pending.pop()!;
      const names = (yield* fileSystem
        .readDirectory(directory)
        .pipe(
          Effect.mapError((cause) =>
            failure("operation_failed", `Unable to read '${directory}': ${errorMessage(cause)}`),
          ),
        )).sort();
      for (const name of names) {
        entries += 1;
        if (entries > MAX_SCAN_ENTRIES) {
          return yield* failure(
            "operation_failed",
            `Workspace '${root}' has too many entries to inspect safely.`,
          );
        }
        const fullPath = path.join(directory, name);
        const info = yield* fileSystem.lstat(fullPath).pipe(Effect.option);
        if (Option.isNone(info)) continue;
        if (info.value.type === "Directory") {
          if (!skipDirs.has(name)) pending.push(fullPath);
        } else if (info.value.type === "File") {
          files.push(fullPath);
        }
      }
    }
    return files.sort();
  });

  const normalizeWorkspacePattern = (raw: string) => {
    let value = raw.trim().replaceAll("\\", "/");
    const excluded = value.startsWith("!");
    if (excluded) value = value.slice(1);
    value = value.replace(/^\.\/+/, "").replace(/\/+$/, "");
    if (
      value === "" ||
      value === "." ||
      value.startsWith("/") ||
      /^[A-Za-z]:\//.test(value) ||
      value.split("/").includes("..")
    ) {
      return null;
    }
    return { value, excluded };
  };

  const readWorkspacePatterns = Effect.fnUntraced(function* (
    worktreeRoot: string,
    rootManifest: Record<string, unknown>,
    rootManifestPath: string,
  ) {
    const pnpmWorkspacePath = path.join(worktreeRoot, "pnpm-workspace.yaml");
    if (yield* isFile(pnpmWorkspacePath)) {
      const text = yield* readText(pnpmWorkspacePath);
      const document = yield* Effect.try({
        try: () => parseYaml(text),
        catch: (cause) =>
          failure(
            "operation_failed",
            `Invalid pnpm-workspace.yaml at '${pnpmWorkspacePath}': ${errorMessage(cause)}`,
          ),
      });
      const packages =
        typeof document === "object" && document !== null && !Array.isArray(document)
          ? (document as Record<string, unknown>).packages
          : undefined;
      if (packages === undefined) return [] as Array<string>;
      if (!Array.isArray(packages) || packages.some((entry) => typeof entry !== "string")) {
        return yield* failure(
          "operation_failed",
          `packages in '${pnpmWorkspacePath}' must be an array of strings.`,
        );
      }
      return packages as Array<string>;
    }

    const rawWorkspaces = rootManifest.workspaces;
    if (rawWorkspaces === undefined) return [] as Array<string>;
    const workspaces = Array.isArray(rawWorkspaces)
      ? rawWorkspaces
      : typeof rawWorkspaces === "object" &&
          rawWorkspaces !== null &&
          Array.isArray((rawWorkspaces as Record<string, unknown>).packages)
        ? ((rawWorkspaces as Record<string, unknown>).packages as Array<unknown>)
        : null;
    if (workspaces === null || workspaces.some((entry) => typeof entry !== "string")) {
      return yield* failure(
        "operation_failed",
        `workspaces in '${rootManifestPath}' must be an array of strings or an object with packages.`,
      );
    }
    return workspaces as Array<string>;
  });

  const scanManifests = Effect.fn("WorktreeDependencies.scanManifests")(function* (
    root: string,
    patterns: ReadonlyArray<string>,
    rootRaw: string,
  ) {
    const rawByPath = new Map<string, string>([["package.json", rootRaw]]);
    const normalized = patterns.flatMap((pattern) => {
      const result = normalizeWorkspacePattern(pattern);
      return result === null ? [] : [result];
    });
    const included = normalized
      .filter((pattern) => !pattern.excluded)
      .map((pattern) => `${pattern.value}/package.json`);
    const excluded: Array<string> = [];
    for (const pattern of normalized) {
      if (!pattern.excluded) continue;
      excluded.push(`!${pattern.value}/package.json`);
      if (pattern.value.endsWith("/**")) {
        excluded.push(`!${pattern.value.slice(0, -3)}/package.json`);
      }
    }
    if (included.length > 0) {
      const matched = yield* fileSystem
        .glob([...included, ...excluded], { root })
        .pipe(
          Effect.mapError((cause) =>
            failure(
              "operation_failed",
              `Unable to resolve workspace manifests in '${root}': ${errorMessage(cause)}`,
            ),
          ),
        );
      for (const match of matched) {
        const relativePath = normalizeRelativePath(match);
        if (path.basename(relativePath) !== "package.json") continue;
        const fullPath = path.join(root, relativePath);
        if (!(yield* isFile(fullPath))) continue;
        if (!rawByPath.has(relativePath)) {
          rawByPath.set(relativePath, yield* readText(fullPath));
        }
      }
    }
    return [...rawByPath.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([relativePath, raw]) => ({
        relativePath,
        raw,
        parsed: parseJsonRecord(raw),
      }));
  });

  const readInstallArgs = (
    manager: WorktreeDependencyManager,
    frozenLock: boolean,
    manifests: ReadonlyArray<ScannedManifest>,
  ): ReadonlyArray<string> => {
    if (!frozenLock) return ["install"];
    switch (manager) {
      case "bun":
      case "pnpm":
        return ["install", "--frozen-lockfile"];
      case "yarn": {
        const rootManifest = manifests.find((manifest) => manifest.relativePath === "package.json");
        const packageManager = rootManifest?.parsed?.["packageManager"];
        const pin = typeof packageManager === "string" ? packageManager : "";
        return pin.startsWith("yarn@") && !pin.startsWith("yarn@1.")
          ? ["install", "--immutable"]
          : ["install", "--frozen-lockfile"];
      }
      case "npm":
        return ["ci"];
    }
  };

  const readWorkspaceInfo = Effect.fn("WorktreeDependencies.readWorkspaceInfo")(function* (
    worktreeRoot: string,
  ) {
    const rootManifestPath = path.join(worktreeRoot, "package.json");
    if (!(yield* isFile(rootManifestPath))) return null;
    const rootRaw = yield* readText(rootManifestPath);
    const rootManifest = parseJsonRecord(rootRaw);
    if (rootManifest === null) {
      return yield* failure("operation_failed", `Invalid package.json at '${rootManifestPath}'.`);
    }

    let manager: WorktreeDependencyManager | null = null;
    let managerSource = "";
    let pin: string | null = null;
    const rawPackageManager = rootManifest.packageManager;
    if (rawPackageManager !== undefined && rawPackageManager !== null) {
      if (typeof rawPackageManager !== "string" || rawPackageManager.trim().length === 0) {
        return yield* failure(
          "operation_failed",
          `packageManager in '${rootManifestPath}' must be a non-empty string.`,
        );
      }
      pin = rawPackageManager.trim();
      const name = pin.split("@")[0]?.trim() ?? "";
      if (!MANAGERS.has(name)) {
        return yield* failure(
          "operation_failed",
          `Unsupported packageManager '${pin}' in '${rootManifestPath}'.`,
        );
      }
      manager = name as WorktreeDependencyManager;
      managerSource = `packageManager ${pin}`;
    } else {
      for (const lockfile of LOCKFILES) {
        if (yield* isFile(path.join(worktreeRoot, lockfile.file))) {
          manager = lockfile.manager;
          managerSource = `lockfile ${lockfile.file}`;
          break;
        }
      }
      if (manager === null) {
        manager = "bun";
        managerSource = "default";
      }
    }

    let frozenLock = false;
    for (const lockfile of LOCKS_FOR_MANAGER[manager]) {
      if (yield* isFile(path.join(worktreeRoot, lockfile))) {
        frozenLock = true;
        break;
      }
    }

    const workspacePatterns = yield* readWorkspacePatterns(
      worktreeRoot,
      rootManifest,
      rootManifestPath,
    );
    const manifests = yield* scanManifests(worktreeRoot, workspacePatterns, rootRaw);
    let dependencyCount = 0;
    for (const manifest of manifests) {
      if (manifest.parsed === null) continue;
      dependencyCount += dependencyNames(manifest.parsed).length;
    }
    const installArgs = readInstallArgs(manager, frozenLock, manifests);

    const tagged = (label: string, bytes: Uint8Array) => [
      encoder.encode(`${label}\0${bytes.byteLength}\0`),
      bytes,
    ];
    const configChunks: Array<Uint8Array> = [];
    for (const configFile of WORKSPACE_CONFIG_FILES) {
      const file = path.join(worktreeRoot, configFile);
      if (yield* isFile(file)) {
        configChunks.push(...tagged(`config:${configFile}`, yield* readBytes(file)));
      }
    }
    const manifestChunks: Array<Uint8Array> = [];
    for (const manifest of manifests) {
      manifestChunks.push(
        ...tagged(`manifest:${manifest.relativePath}`, encoder.encode(manifest.raw)),
      );
    }
    const lockChunks: Array<Uint8Array> = [];
    for (const lockfile of [...LOCKFILES].sort((left, right) =>
      left.file.localeCompare(right.file),
    )) {
      const file = path.join(worktreeRoot, lockfile.file);
      if (yield* isFile(file)) {
        lockChunks.push(...tagged(`lock:${lockfile.file}`, yield* readBytes(file)));
      }
    }
    const patchFiles = new Set<string>();
    for (const patchDirectory of ["patches", ".yarn/patches"]) {
      for (const file of yield* walkFiles(worktreeRoot, patchDirectory, PATCH_SKIP_DIRS)) {
        patchFiles.add(relativeTo(path, worktreeRoot, file));
      }
    }
    const rootEntries = yield* fileSystem
      .readDirectory(worktreeRoot)
      .pipe(Effect.orElseSucceed(() => [] as Array<string>));
    for (const name of rootEntries) {
      if (name.endsWith(".patch") && (yield* isFile(path.join(worktreeRoot, name)))) {
        patchFiles.add(name);
      }
    }
    const patchChunks: Array<Uint8Array> = [];
    for (const relativePath of [...patchFiles].sort()) {
      patchChunks.push(
        ...tagged(`patch:${relativePath}`, yield* readBytes(path.join(worktreeRoot, relativePath))),
      );
    }

    const hash = (chunks: ReadonlyArray<Uint8Array>) =>
      digest
        .digestHex(Digest.sha256, concatBytes(chunks))
        .pipe(
          Effect.mapError((cause) =>
            failure(
              "operation_failed",
              `Unable to fingerprint workspace '${worktreeRoot}': ${errorMessage(cause)}`,
            ),
          ),
        );
    const managerFingerprint = encodeManagerFingerprint({
      manager,
      managerSource,
      pin,
      frozenLock,
      installArgs,
    });
    const fingerprint = yield* hash([
      ...tagged("manager", encoder.encode(managerFingerprint)),
      ...configChunks,
      ...manifestChunks,
      ...lockChunks,
      ...patchChunks,
    ]);
    const sourceFingerprint = yield* hash([
      ...tagged("manager-source", encoder.encode(`${manager}\0${pin ?? ""}`)),
      ...configChunks,
      ...manifestChunks,
      ...patchChunks,
    ]);
    const lockDigest = lockChunks.length === 0 ? null : yield* hash(lockChunks);

    return {
      root: worktreeRoot,
      manager: manager ?? "bun",
      managerSource,
      pin,
      frozenLock,
      installArgs,
      manifests,
      dependencyCount,
      fingerprint,
      sourceFingerprint,
      lockDigest,
    } satisfies WorkspaceInfo;
  });

  const missingModules = Effect.fn("WorktreeDependencies.missingModules")(function* (
    workspace: WorkspaceInfo,
  ) {
    if (workspace.dependencyCount === 0) return [] as Array<string>;
    const checks: Array<{ readonly directory: string; readonly dependency: string }> = [];
    for (const manifest of workspace.manifests) {
      if (manifest.parsed === null) continue;
      const manifestDirectory = path.dirname(path.join(workspace.root, manifest.relativePath));
      for (const dependency of dependencyNames(manifest.parsed)) {
        checks.push({ directory: manifestDirectory, dependency });
      }
    }
    const missing = yield* Effect.forEach(
      checks,
      ({ directory, dependency }) => {
        const rootCandidate = path.join(workspace.root, "node_modules", dependency);
        const localCandidate = path.join(directory, "node_modules", dependency);
        return Effect.all([
          statIfPresent(rootCandidate),
          directory === workspace.root ? Effect.succeedNone : statIfPresent(localCandidate),
        ]).pipe(
          Effect.map(([rootInfo, localInfo]) =>
            Option.isSome(rootInfo) || Option.isSome(localInfo) ? null : dependency,
          ),
        );
      },
      { concurrency: 32 },
    );
    return [...new Set(missing.filter((entry): entry is string => entry !== null))].sort();
  });

  const linkedNodeModulesDirectory = Effect.fnUntraced(function* (workspace: WorkspaceInfo) {
    const directories = new Set<string>([workspace.root]);
    for (const manifest of workspace.manifests) {
      directories.add(path.dirname(path.join(workspace.root, manifest.relativePath)));
    }
    for (const directory of [...directories].sort()) {
      const candidate = path.join(directory, "node_modules");
      const info = yield* fileSystem.lstat(candidate).pipe(Effect.option);
      if (Option.isSome(info) && info.value.type === "SymbolicLink") {
        return relativeTo(path, workspace.root, candidate);
      }
    }
    return null;
  });

  const markerPathFor = (workspaceRoot: string) =>
    digest.digestHex(Digest.sha256, encoder.encode(pathKey(workspaceRoot))).pipe(
      Effect.map((hash) => path.join(markersDirectory, `${hash}.json`)),
      Effect.mapError((cause) =>
        failure("operation_failed", `Unable to compute state path: ${errorMessage(cause)}`),
      ),
    );

  const readMarker = (markerPath: string) =>
    fileSystem.readFileString(markerPath).pipe(
      Effect.option,
      Effect.map((text) => (Option.isSome(text) ? decodeInstallMarker(text.value) : Option.none())),
      Effect.orElseSucceed(() => Option.none()),
    );

  const pkgRoutePath = Effect.fnUntraced(function* () {
    if (!windows) return null;
    const localAppData = Object.entries(hostEnvironment).find(
      ([key]) => key.toUpperCase() === "LOCALAPPDATA",
    )?.[1];
    if (localAppData === undefined || localAppData.trim().length === 0) return null;
    const candidate = path.join(localAppData.trim(), "pkg-route", "pkg-route.exe");
    return (yield* isFile(candidate)) ? candidate : null;
  });

  const installForThread: WorktreeDependencies["Service"]["installForThread"] = Effect.fn(
    "WorktreeDependencies.installForThread",
  )(function* (threadId) {
    let worktreeRoot = (yield* resolveThreadWorktree(threadId)).worktreeRoot;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const lockedRoot = worktreeRoot;
      const outcome = yield* locks.withLock(
        pathKey(lockedRoot),
        Effect.gen(function* () {
          const { thread, worktreeRoot: currentRoot } = yield* resolveThreadWorktree(threadId);
          if (pathKey(currentRoot) !== pathKey(lockedRoot)) {
            return { rebound: currentRoot } as const;
          }
          const fullAccessOff = managedRuntimeModeDenial(settings.managedPolicy, "full-access");
          const policy = projectCommandsForAgent(
            thread.linkOrigin,
            thread,
            settings.managedPolicy?.limits?.maxRuntimeMode,
          );
          if (policy !== "permitted") {
            return yield* failure(
              "capability_denied",
              policy === "agent-below-full-access"
                ? `Dependency installation runs the project's own package manager scripts and requires a live thread in Full access.${fullAccessOff === undefined ? "" : ` ${fullAccessOff}`}`
                : "This linked request is not permitted to run the project's package manager scripts.",
            );
          }

          const workspace = yield* readWorkspaceInfo(currentRoot);
          const route = yield* pkgRoutePath();
          const cacheRoute = route === null ? ("direct" as const) : ("pkg-route" as const);
          if (workspace === null || workspace.dependencyCount === 0) {
            return {
              result: {
                status: "no-dependencies" as const,
                worktreePath: currentRoot,
                workspaceRoot: workspace?.root ?? currentRoot,
                manager: workspace?.manager ?? null,
                managerSource: workspace?.managerSource ?? "none",
                cacheRoute,
                frozenLock: workspace?.frozenLock ?? false,
                durationMs: 0,
                exitCode: null,
                detail:
                  workspace === null
                    ? "No package.json at the worktree root; nothing to install."
                    : "No direct package dependencies declared; skipped install.",
              } satisfies WorktreeDependencyInstallResult,
            } as const;
          }

          const markerPath = yield* markerPathFor(workspace.root);
          const marker = yield* readMarker(markerPath);
          const missing = yield* missingModules(workspace);
          const markerMatches =
            Option.isSome(marker) &&
            marker.value.fingerprint === workspace.fingerprint &&
            pathKey(marker.value.workspaceRoot) === pathKey(workspace.root) &&
            marker.value.manager === workspace.manager;
          if (markerMatches && missing.length === 0) {
            return {
              result: {
                status: "reused" as const,
                worktreePath: currentRoot,
                workspaceRoot: workspace.root,
                manager: workspace.manager,
                managerSource: workspace.managerSource,
                cacheRoute,
                frozenLock: workspace.frozenLock,
                durationMs: 0,
                exitCode: null,
                detail: "Installed inputs and modules match; skipped install.",
              } satisfies WorktreeDependencyInstallResult,
            } as const;
          }

          const missingReason =
            missing.length === 0
              ? null
              : `missing modules: ${missing.slice(0, STATUS_REASON_MAX_FILES).join(", ")}${missing.length > STATUS_REASON_MAX_FILES ? `, … (${missing.length} total)` : ""}`;
          const inputsReason = Option.isNone(marker)
            ? "no matching install marker"
            : markerMatches
              ? null
              : "workspace inputs changed";
          const installReason = [inputsReason, missingReason]
            .filter((part): part is string => part !== null)
            .join("; ");

          const linkedModules = yield* linkedNodeModulesDirectory(workspace);
          if (linkedModules !== null) {
            return {
              result: {
                status: "failed" as const,
                worktreePath: currentRoot,
                workspaceRoot: workspace.root,
                manager: workspace.manager,
                managerSource: workspace.managerSource,
                cacheRoute,
                frozenLock: workspace.frozenLock,
                durationMs: 0,
                exitCode: null,
                detail: `Refusing to install dependencies because '${linkedModules}' is a symbolic link or junction that may point to another checkout.`,
              } satisfies WorktreeDependencyInstallResult,
            } as const;
          }

          // Remove any prior success record first, so an interrupted or failed install retries next time.
          const removeError = yield* fileSystem.remove(markerPath, { force: true }).pipe(
            Effect.as(null),
            Effect.catch((cause) => Effect.succeed(cause)),
          );
          if (removeError !== null) {
            return {
              result: {
                status: "failed" as const,
                worktreePath: currentRoot,
                workspaceRoot: workspace.root,
                manager: workspace.manager,
                managerSource: workspace.managerSource,
                cacheRoute,
                frozenLock: workspace.frozenLock,
                durationMs: 0,
                exitCode: null,
                detail: `Unable to clear the previous dependency install marker: ${errorMessage(removeError)}`,
              } satisfies WorktreeDependencyInstallResult,
            } as const;
          }

          const command = route ?? workspace.manager;
          const args =
            route === null
              ? [...workspace.installArgs]
              : ["run", workspace.manager, ...workspace.installArgs];
          const startedAtMs = yield* Clock.currentTimeMillis;
          const run = yield* runner
            .run({
              command,
              args,
              cwd: workspace.root,
              timeout: INSTALL_TIMEOUT,
              maxOutputBytes: MAX_OUTPUT_BYTES,
              outputMode: "truncate",
              truncatedMarker: "\n[output truncated]",
              timeoutBehavior: "timedOutResult",
            })
            .pipe(
              Effect.map((output) => ({ output, runError: undefined as unknown })),
              Effect.catch((error) => Effect.succeed({ output: null, runError: error })),
            );
          const durationMs = Math.max(0, (yield* Clock.currentTimeMillis) - startedAtMs);
          if (run.runError !== undefined || run.output === null) {
            return {
              result: {
                status: "failed" as const,
                worktreePath: currentRoot,
                workspaceRoot: workspace.root,
                manager: workspace.manager,
                managerSource: workspace.managerSource,
                cacheRoute,
                frozenLock: workspace.frozenLock,
                durationMs,
                exitCode: null,
                detail: `Dependency install could not run: ${errorMessage(run.runError)}`,
              } satisfies WorktreeDependencyInstallResult,
            } as const;
          }

          const tail = outputTail([run.output.stdout, run.output.stderr]);
          const exitCode = run.output.code;
          if (run.output.timedOut || exitCode !== 0) {
            return {
              result: {
                status: "failed" as const,
                worktreePath: currentRoot,
                workspaceRoot: workspace.root,
                manager: workspace.manager,
                managerSource: workspace.managerSource,
                cacheRoute,
                frozenLock: workspace.frozenLock,
                durationMs,
                exitCode: exitCode === null ? null : Number(exitCode),
                detail: run.output.timedOut
                  ? `Dependency install timed out after ${INSTALL_TIMEOUT}.`
                  : `Dependency install exited with code ${exitCode ?? "unknown"}.`,
                ...(tail.length === 0 ? {} : { outputTail: tail }),
              } satisfies WorktreeDependencyInstallResult,
            } as const;
          }

          const post = yield* readWorkspaceInfo(workspace.root);
          const canRecord =
            post !== null &&
            post.sourceFingerprint === workspace.sourceFingerprint &&
            (workspace.lockDigest === null || post.lockDigest === workspace.lockDigest);
          let markerRecorded = false;
          if (canRecord) {
            const installedAt = DateTime.formatIso(yield* DateTime.now);
            markerRecorded = yield* writeFileStringAtomically({
              filePath: markerPath,
              contents: `${encodeInstallMarker({
                version: 1,
                workspaceRoot: post.root,
                fingerprint: post.fingerprint,
                manager: post.manager,
                managerSource: post.managerSource,
                installedAt,
              })}\n`,
            }).pipe(
              Effect.provideService(FileSystem.FileSystem, fileSystem),
              Effect.provideService(Path.Path, path),
              Effect.as(true),
              Effect.catch((cause) =>
                Effect.logWarning("failed to record worktree dependency install state", {
                  workspaceRoot: post.root,
                  cause,
                }).pipe(Effect.as(false)),
              ),
            );
          } else {
            yield* Effect.logWarning(
              "worktree dependency inputs changed during install; install state was not recorded for reuse",
              { workspaceRoot: workspace.root },
            );
          }
          const stateNote = canRecord
            ? markerRecorded
              ? ""
              : " Install state could not be recorded for reuse."
            : " Workspace inputs changed during install; install state was not recorded for reuse.";
          return {
            result: {
              status: "installed" as const,
              worktreePath: currentRoot,
              workspaceRoot: workspace.root,
              manager: workspace.manager,
              managerSource: workspace.managerSource,
              cacheRoute,
              frozenLock: workspace.frozenLock,
              durationMs,
              exitCode: Number(exitCode),
              detail: `Installed dependencies with ${workspace.manager} at the workspace root (${installReason}).${stateNote}`,
              ...(tail.length === 0 ? {} : { outputTail: tail }),
            } satisfies WorktreeDependencyInstallResult,
          } as const;
        }),
      );
      if ("rebound" in outcome) {
        worktreeRoot = outcome.rebound;
        continue;
      }
      return outcome.result;
    }
    return yield* failure(
      "operation_failed",
      `Thread '${threadId}' worktree binding kept changing while waiting to install dependencies.`,
    );
  });

  const findArtifacts = Effect.fn("WorktreeDependencies.findArtifacts")(function* (
    worktreeRoot: string,
  ) {
    const manifestFiles = (yield* walkFiles(worktreeRoot, null, SKIP_SCAN_DIRS)).filter(
      (file) => path.basename(file) === "package.json",
    );
    const directories = new Set<string>([worktreeRoot]);
    for (const manifestFile of manifestFiles) directories.add(path.dirname(manifestFile));
    const artifacts: Array<WorktreeArtifactEntry> = [];
    for (const directory of [...directories].sort()) {
      for (const artifact of ARTIFACT_DIRS) {
        const candidate = path.join(directory, artifact.name);
        const info = yield* fileSystem.lstat(candidate).pipe(Effect.option);
        if (
          Option.isNone(info) ||
          (info.value.type !== "Directory" && info.value.type !== "SymbolicLink")
        )
          continue;
        artifacts.push({
          kind: artifact.kind,
          path: relativeTo(path, worktreeRoot, candidate),
        });
      }
    }
    return artifacts.sort((left, right) => left.path.localeCompare(right.path));
  });

  const checkWorkPreservation = Effect.fn("WorktreeDependencies.checkWorkPreservation")(function* (
    worktreeRoot: string,
  ) {
    const result = yield* git
      .execute({
        operation: "WorktreeDependencies.reviewArtifacts",
        cwd: worktreeRoot,
        args: [
          "status",
          "--porcelain",
          "-z",
          "--untracked-files=normal",
          "--ignore-submodules=none",
        ],
        allowNonZeroExit: true,
        maxOutputBytes: STATUS_MAX_OUTPUT_BYTES,
        appendTruncationMarker: true,
      })
      .pipe(
        Effect.map((output) => ({ output, error: undefined as unknown })),
        Effect.catch((error) => Effect.succeed({ output: null, error })),
      );
    if (result.error !== undefined || result.output === null) {
      return {
        checked: false,
        preserved: false,
        reasons: [`Git status could not be checked: ${errorMessage(result.error)}`],
      };
    }
    if (result.output.exitCode !== 0) {
      const detail = result.output.stderr.trim().split(/\r?\n/)[0] ?? "git status failed";
      return {
        checked: false,
        preserved: false,
        reasons: [`Git status could not be checked: ${detail}`],
      };
    }
    if (result.output.stdoutTruncated) {
      return {
        checked: false,
        preserved: false,
        reasons: ["Git status output was truncated; work preservation could not be verified."],
      };
    }
    const records = result.output.stdout.split("\0");
    const risky: Array<{ readonly code: string; readonly path: string }> = [];
    for (let index = 0; index < records.length; index++) {
      const record = records[index]!;
      if (record.length < 4) continue;
      const code = record.slice(0, 2);
      const filePath = normalizeRelativePath(record.slice(3));
      if (code.includes("R") || code.includes("C")) index += 1;
      risky.push({ code, path: filePath });
    }
    if (risky.length === 0) {
      return { checked: true, preserved: true, reasons: [] as Array<string> };
    }
    const sample = risky
      .slice(0, STATUS_REASON_MAX_FILES)
      .map((entry) => `${entry.code.trim() || "?"} ${entry.path}`)
      .join(", ");
    return {
      checked: true,
      preserved: false,
      reasons: [
        `Worktree has uncommitted or untracked files (${risky.length}): ${sample}${risky.length > STATUS_REASON_MAX_FILES ? ", …" : ""}`,
      ],
    };
  });

  const reviewArtifactsForThread: WorktreeDependencies["Service"]["reviewArtifactsForThread"] =
    Effect.fn("WorktreeDependencies.reviewArtifactsForThread")(function* (threadId) {
      const thread = yield* loadThread(threadId);
      if (thread.worktreePath === null) {
        return {
          attached: false,
          worktreePath: null,
          artifacts: [],
          workPreservation: { checked: true, preserved: true, reasons: [] },
          reviewOffered: false,
          note: `Thread '${threadId}' is not attached to a worktree.`,
        } satisfies WorktreeArtifactReviewResult;
      }
      const worktreeRoot = yield* physicalPath(thread.worktreePath);
      if (!(yield* isDirectory(worktreeRoot))) {
        return {
          attached: true,
          worktreePath: worktreeRoot,
          artifacts: [],
          workPreservation: {
            checked: false,
            preserved: false,
            reasons: [`Worktree '${worktreeRoot}' is missing.`],
          },
          reviewOffered: false,
          note: "The worktree is missing; no artifacts could be inspected.",
        } satisfies WorktreeArtifactReviewResult;
      }
      const artifacts = yield* findArtifacts(worktreeRoot);
      const workPreservation = yield* checkWorkPreservation(worktreeRoot);
      const reviewOffered = artifacts.length > 0;
      const note =
        artifacts.length === 0
          ? "No generated dependency or build artifacts found in this worktree."
          : workPreservation.preserved
            ? "Generated dependency or build artifacts found. Review them in T3 before any cleanup; nothing was deleted automatically."
            : "Generated dependency or build artifacts found, but preserve or review the local work above before any cleanup; nothing was deleted automatically.";
      return {
        attached: true,
        worktreePath: worktreeRoot,
        artifacts,
        workPreservation,
        reviewOffered,
        note,
      } satisfies WorktreeArtifactReviewResult;
    });

  return WorktreeDependencies.of({ installForThread, reviewArtifactsForThread });
});

export const layer = Layer.effect(WorktreeDependencies, make);
