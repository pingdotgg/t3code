// oxlint-disable effecttsgo/node-builtin-import -- uses atomic fs helpers for cross-volume directory copy and symlink inspection
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import {
  type MigrationTrack,
  type ServerMigrateTrackInput,
  ServerMigrationError,
  type ServerMigrationStatus,
  type ServerMoveDataDirectoryInput,
  type ServerMoveDataDirectoryResult,
} from "@t3tools/contracts/migration";
import {
  readSavedDataDirPointer,
  resolveEffectiveBaseDir,
  writeSavedDataDirPointer,
} from "@t3tools/shared/dataDirPointer";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import { ServerConfig } from "../config.ts";

const MIGRATION_RECORD_FILE = "akcode-migration.json";
const SERVICE_ENV_FILE = "service.env";
const SERVICE_ENV_BACKUP_FILE = "service.env.t3code.bak";

const SKIPPED_USERDATA_ENTRIES = new Set([
  "logs",
  "server-runtime.json",
  "server-owner.sqlite",
  "server-owner.sqlite-journal",
  "server-owner.sqlite-wal",
  "server-owner.sqlite-shm",
  "statev2.sqlite-wal",
  "statev2.sqlite-shm",
  "opencode-servers",
  "provider-processes",
  "browser-artifacts",
  "server-browser",
]);

interface MigrationRecord {
  readonly activeTrack: MigrationTrack;
  readonly migratedAt: string;
  readonly akcodeCliLinkedByUs?: boolean;
}

export interface MigrationServiceShape {
  readonly getStatus: Effect.Effect<ServerMigrationStatus, ServerMigrationError>;
  readonly migrateTrack: (
    input: ServerMigrateTrackInput,
  ) => Effect.Effect<ServerMigrationStatus, ServerMigrationError>;
  readonly moveDataDirectory: (
    input: ServerMoveDataDirectoryInput,
  ) => Effect.Effect<ServerMoveDataDirectoryResult, ServerMigrationError>;
}

export class MigrationService extends Context.Service<MigrationService, MigrationServiceShape>()(
  "t3/migration/MigrationService",
) {}

function readMigrationRecord(baseDir: string): MigrationRecord | null {
  try {
    const raw = NodeFS.readFileSync(NodePath.join(baseDir, MIGRATION_RECORD_FILE), "utf8");
    const parsed = JSON.parse(raw) as Partial<MigrationRecord>;
    if (parsed.activeTrack !== "akcode" && parsed.activeTrack !== "t3code") return null;
    if (typeof parsed.migratedAt !== "string") return null;
    return {
      activeTrack: parsed.activeTrack,
      migratedAt: parsed.migratedAt,
      ...(typeof parsed.akcodeCliLinkedByUs === "boolean"
        ? { akcodeCliLinkedByUs: parsed.akcodeCliLinkedByUs }
        : {}),
    };
  } catch {
    return null;
  }
}

function writeMigrationRecord(baseDir: string, record: MigrationRecord): void {
  NodeFS.mkdirSync(baseDir, { recursive: true, mode: 0o700 });
  const target = NodePath.join(baseDir, MIGRATION_RECORD_FILE);
  const tmp = `${target}.${process.pid}.tmp`;
  NodeFS.writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  NodeFS.renameSync(tmp, target);
}

function updateServiceEnvLines(
  existing: string,
  updates: Record<string, string | undefined>,
): string {
  const lines = existing.length > 0 ? existing.split(/\r?\n/) : [];
  const remaining = new Map(Object.entries(updates));
  const out: Array<string> = [];
  for (const line of lines) {
    const match = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line);
    if (match && remaining.has(match[1]!)) {
      const value = remaining.get(match[1]!);
      remaining.delete(match[1]!);
      if (value !== undefined) {
        out.push(`${match[1]}=${value}`);
      }
      continue;
    }
    if (line.length > 0 || out.length > 0) {
      out.push(line);
    }
  }
  while (out.length > 0 && out[out.length - 1] === "") {
    out.pop();
  }
  for (const [key, value] of remaining) {
    if (value !== undefined) {
      out.push(`${key}=${value}`);
    }
  }
  return out.length > 0 ? `${out.join("\n")}\n` : "";
}

function isAkcodeSymlinkLinked(homeDir: string, platform: NodeJS.Platform): boolean {
  if (platform === "win32") return false;
  const akcodeBin = NodePath.join(homeDir, ".local", "bin", "akcode");
  try {
    return NodeFS.lstatSync(akcodeBin).isSymbolicLink();
  } catch {
    return false;
  }
}

function ensureAkcodeCliSymlink(homeDir: string, platform: NodeJS.Platform): boolean {
  if (platform === "win32") return false;
  const binDir = NodePath.join(homeDir, ".local", "bin");
  const t3Bin = NodePath.join(binDir, "t3");
  const akcodeBin = NodePath.join(binDir, "akcode");
  try {
    if (!NodeFS.existsSync(t3Bin)) return false;
    try {
      const stat = NodeFS.lstatSync(akcodeBin);
      if (stat.isSymbolicLink()) return true;
      // Never overwrite a non-symlink binary the user installed manually.
      return false;
    } catch {
      NodeFS.symlinkSync(t3Bin, akcodeBin);
      return true;
    }
  } catch {
    return false;
  }
}

function removeAkcodeCliSymlinkIfOwned(
  homeDir: string,
  platform: NodeJS.Platform,
  ownedByUs: boolean,
): void {
  if (!ownedByUs || platform === "win32") return;
  const akcodeBin = NodePath.join(homeDir, ".local", "bin", "akcode");
  try {
    if (NodeFS.lstatSync(akcodeBin).isSymbolicLink()) {
      NodeFS.unlinkSync(akcodeBin);
    }
  } catch {
    // Ignore cleanup errors.
  }
}

function isPathInside(candidate: string, parent: string): boolean {
  const rel = NodePath.relative(parent, candidate);
  return rel === "" || (!rel.startsWith("..") && !NodePath.isAbsolute(rel));
}

async function copyUserdataDirectory(
  sourceStateDir: string,
  destinationStateDir: string,
): Promise<number> {
  await NodeFSP.mkdir(destinationStateDir, { recursive: true, mode: 0o700 });
  if (!NodeFS.existsSync(sourceStateDir)) return 0;
  const entries = await NodeFSP.readdir(sourceStateDir, { withFileTypes: true });
  let copied = 0;
  for (const entry of entries) {
    if (SKIPPED_USERDATA_ENTRIES.has(entry.name)) continue;
    const src = NodePath.join(sourceStateDir, entry.name);
    const dst = NodePath.join(destinationStateDir, entry.name);
    if (entry.isSymbolicLink()) continue;
    await NodeFSP.cp(src, dst, { recursive: true, force: true, errorOnExist: false });
    copied += 1;
  }
  return copied;
}

export const makeMigrationService = Effect.fn("MigrationService.make")(function* () {
  const config = yield* ServerConfig;
  const homeDir = yield* HostProcess.HomeDirectory;
  const env = yield* HostProcess.Environment;
  const platform = yield* HostProcess.Platform;
  const sqlOption = yield* Effect.serviceOption(SqlClient.SqlClient);

  const readStatus = (): ServerMigrationStatus => {
    const resolved = resolveEffectiveBaseDir({
      homeDirectory: homeDir,
      envT3Home: env.T3CODE_HOME,
    });
    const record = readMigrationRecord(config.baseDir);
    const serviceEnvPath = NodePath.join(config.baseDir, SERVICE_ENV_FILE);
    const serviceEnvExists = NodeFS.existsSync(serviceEnvPath);
    const defaultTrack: MigrationTrack =
      record?.activeTrack ?? (env.T3CODE_BRAND === "akcode" ? "akcode" : "t3code");
    const pointerBaseDir = readSavedDataDirPointer(homeDir);
    const activeBaseDir = NodePath.resolve(config.baseDir);
    const expectedBaseDir = pointerBaseDir ?? resolved.defaultBaseDir;
    const envOverrideActive = Boolean(env.T3CODE_HOME?.trim());
    const dataDirSource =
      envOverrideActive && activeBaseDir !== resolved.defaultBaseDir
        ? "env"
        : pointerBaseDir !== null && activeBaseDir === pointerBaseDir
          ? "pointer"
          : activeBaseDir === resolved.defaultBaseDir
            ? "default"
            : "flag";

    return {
      activeTrack: defaultTrack,
      migratedAt: record?.migratedAt ?? null,
      baseDir: activeBaseDir,
      stateDir: NodePath.resolve(config.stateDir),
      defaultBaseDir: resolved.defaultBaseDir,
      dataDirSource,
      pointerBaseDir,
      envOverrideActive,
      serviceEnvExists,
      akcodeCliLinked: isAkcodeSymlinkLinked(homeDir, platform),
      restartRecommended: !envOverrideActive && activeBaseDir !== expectedBaseDir,
    };
  };

  const getStatus = Effect.try({
    try: () => readStatus(),
    catch: (cause) =>
      new ServerMigrationError({
        operation: "status",
        detail: cause instanceof Error ? cause.message : String(cause),
      }),
  });

  const migrateTrack = Effect.fn("MigrationService.migrateTrack")(function* (
    input: ServerMigrateTrackInput,
  ) {
    const now = DateTime.formatIso(yield* DateTime.now);
    return yield* Effect.try({
      try: () => {
        const previous = readMigrationRecord(config.baseDir);
        const serviceEnvPath = NodePath.join(config.baseDir, SERVICE_ENV_FILE);
        const backupPath = NodePath.join(config.baseDir, SERVICE_ENV_BACKUP_FILE);

        if (input.track === "akcode") {
          NodeFS.mkdirSync(config.baseDir, { recursive: true, mode: 0o700 });
          const existingEnv = NodeFS.existsSync(serviceEnvPath)
            ? NodeFS.readFileSync(serviceEnvPath, "utf8")
            : "";
          if (existingEnv.length > 0 && !NodeFS.existsSync(backupPath)) {
            NodeFS.writeFileSync(backupPath, existingEnv, { encoding: "utf8", mode: 0o600 });
          }
          const updatedEnv = updateServiceEnvLines(existingEnv, {
            T3CODE_DISABLE_AUTO_UPDATE: "true",
            T3CODE_BRAND: "akcode",
          });
          NodeFS.writeFileSync(serviceEnvPath, updatedEnv, { encoding: "utf8", mode: 0o600 });
          const linked = ensureAkcodeCliSymlink(homeDir, platform);
          writeMigrationRecord(config.baseDir, {
            activeTrack: "akcode",
            migratedAt: now,
            akcodeCliLinkedByUs: previous?.akcodeCliLinkedByUs || linked,
          });
        } else {
          if (NodeFS.existsSync(backupPath)) {
            const restored = NodeFS.readFileSync(backupPath, "utf8");
            NodeFS.writeFileSync(serviceEnvPath, restored, { encoding: "utf8", mode: 0o600 });
            NodeFS.rmSync(backupPath, { force: true });
          } else if (NodeFS.existsSync(serviceEnvPath)) {
            const existingEnv = NodeFS.readFileSync(serviceEnvPath, "utf8");
            const cleaned = updateServiceEnvLines(existingEnv, {
              T3CODE_DISABLE_AUTO_UPDATE: undefined,
              T3CODE_BRAND: undefined,
            });
            NodeFS.writeFileSync(serviceEnvPath, cleaned, { encoding: "utf8", mode: 0o600 });
          }
          removeAkcodeCliSymlinkIfOwned(homeDir, platform, previous?.akcodeCliLinkedByUs === true);
          writeMigrationRecord(config.baseDir, {
            activeTrack: "t3code",
            migratedAt: now,
            akcodeCliLinkedByUs: false,
          });
        }
        return readStatus();
      },
      catch: (cause) =>
        new ServerMigrationError({
          operation: "migrate-track",
          detail: cause instanceof Error ? cause.message : String(cause),
        }),
    });
  });

  const moveDataDirectory = Effect.fn("MigrationService.moveDataDirectory")(function* (
    input: ServerMoveDataDirectoryInput,
  ) {
    const defaultBaseDir = NodePath.resolve(NodePath.join(homeDir, ".t3"));
    const currentBaseDir = NodePath.resolve(config.baseDir);

    if (input.resetToDefault === true) {
      return yield* Effect.try({
        try: () => {
          writeSavedDataDirPointer(homeDir, null);
          const status = readStatus();
          return {
            status,
            destinationBaseDir: defaultBaseDir,
            createdDirectory: false,
            copiedEntries: 0,
            usedExistingData: NodeFS.existsSync(NodePath.join(defaultBaseDir, "userdata")),
            restartRequired: currentBaseDir !== defaultBaseDir,
          };
        },
        catch: (cause) =>
          new ServerMigrationError({
            operation: "move-data-dir",
            detail: cause instanceof Error ? cause.message : String(cause),
          }),
      });
    }

    const rawTarget = input.targetBaseDir?.trim() ?? "";
    if (rawTarget.length === 0) {
      return yield* new ServerMigrationError({
        operation: "move-data-dir",
        detail: "Enter a destination folder path.",
      });
    }

    const expanded =
      rawTarget === "~"
        ? homeDir
        : rawTarget.startsWith("~/") || rawTarget.startsWith("~\\")
          ? NodePath.join(homeDir, rawTarget.slice(2))
          : rawTarget;

    if (!NodePath.isAbsolute(expanded)) {
      return yield* new ServerMigrationError({
        operation: "move-data-dir",
        detail: "Destination data directory must be an absolute path (or start with ~/).",
      });
    }

    const destinationBaseDir = NodePath.resolve(expanded);
    if (destinationBaseDir === currentBaseDir) {
      return yield* new ServerMigrationError({
        operation: "move-data-dir",
        detail: "The selected folder is already the active data directory.",
      });
    }
    if (isPathInside(destinationBaseDir, currentBaseDir)) {
      return yield* new ServerMigrationError({
        operation: "move-data-dir",
        detail: "Cannot move the data directory inside itself.",
      });
    }

    // Flush WAL frames into statev2.sqlite before copying so the target copy is consistent.
    if (sqlOption._tag === "Some") {
      yield* sqlOption.value.unsafe("PRAGMA wal_checkpoint(TRUNCATE)").pipe(Effect.ignore);
    }

    return yield* Effect.tryPromise({
      try: async () => {
        const existedBefore = NodeFS.existsSync(destinationBaseDir);
        await NodeFSP.mkdir(destinationBaseDir, { recursive: true, mode: 0o700 });
        const destinationStateDir = NodePath.join(destinationBaseDir, "userdata");
        const destinationHasDb = NodeFS.existsSync(
          NodePath.join(destinationStateDir, "statev2.sqlite"),
        );

        let copiedEntries = 0;
        if (input.copyExisting !== false && !destinationHasDb) {
          copiedEntries = await copyUserdataDirectory(config.stateDir, destinationStateDir);
          for (const rootFile of [
            SERVICE_ENV_FILE,
            SERVICE_ENV_BACKUP_FILE,
            MIGRATION_RECORD_FILE,
          ]) {
            const src = NodePath.join(currentBaseDir, rootFile);
            if (NodeFS.existsSync(src)) {
              await NodeFSP.copyFile(src, NodePath.join(destinationBaseDir, rootFile));
              copiedEntries += 1;
            }
          }
        } else {
          await NodeFSP.mkdir(destinationStateDir, { recursive: true, mode: 0o700 });
        }

        writeSavedDataDirPointer(homeDir, destinationBaseDir);
        const status = readStatus();
        return {
          status,
          destinationBaseDir,
          createdDirectory: !existedBefore,
          copiedEntries,
          usedExistingData: destinationHasDb,
          restartRequired: true,
        };
      },
      catch: (cause) =>
        new ServerMigrationError({
          operation: "move-data-dir",
          detail: cause instanceof Error ? cause.message : String(cause),
        }),
    });
  });

  return {
    getStatus,
    migrateTrack,
    moveDataDirectory,
  } satisfies MigrationServiceShape;
});

export const layer = Layer.effect(MigrationService, makeMigrationService());
