// oxlint-disable effecttsgo/node-builtin-import -- uses atomic fs helpers for cross-volume directory copy, Linux launcher install, and profile markers
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  type MigrationTrack,
  type ServerHeadlessRuntimeInput,
  type ServerHeadlessRuntimeResult,
  type ServerLinuxDesktopLauncherInput,
  type ServerLinuxDesktopLauncherResult,
  type ServerMigrateTrackInput,
  ServerMigrationError,
  type ServerMigrationStatus,
  type ServerMoveDataDirectoryInput,
  type ServerMoveDataDirectoryResult,
  type ServerShellProgressInput,
  type ServerShellProgressResult,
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
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import { ServerConfig } from "../config.ts";
import { recordedMigrations } from "../persistence/databaseMigrationHead.ts";
import { checkMigrationHistory } from "../persistence/Migrations.ts";

const MIGRATION_RECORD_FILE = "akcode-migration.json";
const SERVICE_ENV_FILE = "service.env";
const SERVICE_ENV_BACKUP_FILE = "service.env.t3code.bak";
const AKCODE_GITHUB_REPO = "akshaynexus/akcode";

const SHELL_PROGRESS_START = "# >>> akcode-progress >>>";
const SHELL_PROGRESS_END = "# <<< akcode-progress <<<";

const POSIX_SHELL_PROGRESS_BLOCK = [
  SHELL_PROGRESS_START,
  "# Added by AK Code so CLI tools and builds report live progress & ETA automatically.",
  'export AKCODE_PROGRESS="${AKCODE_PROGRESS:-1}"',
  'if [ -d "$HOME/.local/bin" ]; then case ":$PATH:" in *":$HOME/.local/bin:"*) ;; *) export PATH="$HOME/.local/bin:$PATH" ;; esac; fi',
  SHELL_PROGRESS_END,
].join("\n");

const FISH_SHELL_PROGRESS_CONTENT = [
  SHELL_PROGRESS_START,
  "# Added by AK Code so CLI tools and builds report live progress & ETA automatically.",
  "if not set -q AKCODE_PROGRESS",
  "    set -gx AKCODE_PROGRESS 1",
  "end",
  "if test -d $HOME/.local/bin",
  "    fish_add_path -g $HOME/.local/bin",
  "end",
  SHELL_PROGRESS_END,
  "",
].join("\n");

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
  readonly installLinuxDesktopLauncher: (
    input: ServerLinuxDesktopLauncherInput,
  ) => Effect.Effect<ServerLinuxDesktopLauncherResult, ServerMigrationError>;
  readonly installHeadlessRuntime: (
    input: ServerHeadlessRuntimeInput,
  ) => Effect.Effect<ServerHeadlessRuntimeResult, ServerMigrationError>;
  readonly configureShellProgress: (
    input: ServerShellProgressInput,
  ) => Effect.Effect<ServerShellProgressResult, ServerMigrationError>;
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
  const managedKeys = new Set(Object.keys(updates));
  const remaining = new Map(Object.entries(updates));
  const out: Array<string> = [];
  for (const line of lines) {
    const match = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line);
    const key = match?.[1];
    if (key && managedKeys.has(key)) {
      if (remaining.has(key)) {
        const value = remaining.get(key);
        remaining.delete(key);
        if (value !== undefined) {
          out.push(`${key}=${value}`);
        }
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

function isAkcodeBinAvailable(homeDir: string, platform: NodeJS.Platform): boolean {
  if (platform === "win32") return false;
  const localBin = NodePath.join(homeDir, ".local", "bin", "akcode");
  return NodeFS.existsSync(localBin) || NodeFS.existsSync("/usr/bin/akcode");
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

function detectArchLinux(platform: NodeJS.Platform): {
  readonly isArchLinux: boolean;
  readonly aurHelper: "yay" | "paru" | null;
} {
  if (platform !== "linux") return { isArchLinux: false, aurHelper: null };
  let isArchLinux = NodeFS.existsSync("/usr/bin/pacman");
  if (!isArchLinux) {
    try {
      const osRelease = NodeFS.readFileSync("/etc/os-release", "utf8");
      isArchLinux = /(?:^|\n)ID(?:_LIKE)?=.*arch/i.test(osRelease);
    } catch {
      isArchLinux = false;
    }
  }
  if (!isArchLinux) return { isArchLinux: false, aurHelper: null };
  const aurHelper: "yay" | "paru" | null = NodeFS.existsSync("/usr/bin/paru")
    ? "paru"
    : NodeFS.existsSync("/usr/bin/yay")
      ? "yay"
      : null;
  return { isArchLinux, aurHelper };
}

function linuxDataHome(homeDir: string, env: NodeJS.ProcessEnv): string {
  const xdg = env.XDG_DATA_HOME?.trim();
  return xdg && NodePath.isAbsolute(xdg) ? xdg : NodePath.join(homeDir, ".local", "share");
}

function linuxConfigHome(homeDir: string, env: NodeJS.ProcessEnv): string {
  const xdg = env.XDG_CONFIG_HOME?.trim();
  return xdg && NodePath.isAbsolute(xdg) ? xdg : NodePath.join(homeDir, ".config");
}

function linuxDesktopEntryPath(homeDir: string, env: NodeJS.ProcessEnv): string {
  return NodePath.join(linuxDataHome(homeDir, env), "applications", "ak-code.desktop");
}

function linuxInstalledAppImagePath(homeDir: string, env: NodeJS.ProcessEnv): string {
  return NodePath.join(linuxDataHome(homeDir, env), "akcode", "AK-Code.AppImage");
}

function linuxDesktopIconPath(homeDir: string, env: NodeJS.ProcessEnv): string {
  return NodePath.join(
    linuxDataHome(homeDir, env),
    "icons",
    "hicolor",
    "512x512",
    "apps",
    "ak-code.png",
  );
}

function resolveAkCodeIconSource(): string | null {
  const candidates = [
    NodePath.resolve(import.meta.dirname, "../../../../assets/prod/t3-black-web-icon-512x512.png"),
    NodePath.resolve(import.meta.dirname, "../../client/t3-black-web-icon-512x512.png"),
    "/usr/share/icons/hicolor/512x512/apps/ak-code.png",
  ];
  for (const candidate of candidates) {
    if (NodeFS.existsSync(candidate)) return candidate;
  }
  return null;
}

function renderGnomeDesktopEntry(execPath: string, iconPath: string | null): string {
  return [
    "[Desktop Entry]",
    "Type=Application",
    "Name=AK Code",
    "Comment=Unofficial personal fork of T3 Code for coding agents",
    `Exec="${execPath.replaceAll('"', '\\"')}" %U`,
    `Icon=${iconPath ?? "ak-code"}`,
    "Terminal=false",
    "Categories=Development;IDE;",
    "StartupNotify=true",
    "StartupWMClass=AK Code",
    "MimeType=x-scheme-handler/t3;",
    "",
  ].join("\n");
}

function tryExecQuiet(cmd: string, args: readonly string[]): boolean {
  try {
    NodeChildProcess.execFileSync(cmd, args, { stdio: "ignore", timeout: 10_000 });
    return true;
  } catch {
    return false;
  }
}

function detectShellProgressFiles(homeDir: string, env: NodeJS.ProcessEnv): Array<string> {
  const installed: Array<string> = [];
  for (const rc of [".bashrc", ".zshrc"]) {
    const filePath = NodePath.join(homeDir, rc);
    try {
      if (NodeFS.readFileSync(filePath, "utf8").includes(SHELL_PROGRESS_START)) {
        installed.push(filePath);
      }
    } catch {
      // Ignore missing rc files.
    }
  }
  const fishFile = NodePath.join(
    linuxConfigHome(homeDir, env),
    "fish",
    "conf.d",
    "akcode-progress.fish",
  );
  if (NodeFS.existsSync(fishFile)) {
    installed.push(fishFile);
  }
  return installed;
}

function upsertManagedBlock(existing: string, block: string): string {
  const pattern = new RegExp(
    `\\n?${SHELL_PROGRESS_START.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[\\s\\S]*?${SHELL_PROGRESS_END.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\n?`,
    "g",
  );
  const cleaned = existing.replace(pattern, "\n").trimEnd();
  return cleaned.length > 0 ? `${cleaned}\n\n${block}\n` : `${block}\n`;
}

function removeManagedBlock(existing: string): string {
  const pattern = new RegExp(
    `\\n?${SHELL_PROGRESS_START.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[\\s\\S]*?${SHELL_PROGRESS_END.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\n?`,
    "g",
  );
  const cleaned = existing
    .replace(pattern, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trimEnd();
  return cleaned.length > 0 ? `${cleaned}\n` : "";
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
  const hostArch = yield* HostProcess.Architecture;
  const httpClient = yield* HttpClient.HttpClient;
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

    const arch = detectArchLinux(platform);
    const desktopEntry = platform === "linux" ? linuxDesktopEntryPath(homeDir, env) : null;
    const installedAppImage =
      platform === "linux" ? linuxInstalledAppImagePath(homeDir, env) : null;
    const detectedAppImage =
      platform === "linux"
        ? env.APPIMAGE?.trim() ||
          (installedAppImage && NodeFS.existsSync(installedAppImage) ? installedAppImage : null)
        : null;
    const systemdUserDir = NodePath.join(linuxConfigHome(homeDir, env), "systemd", "user");
    const headlessServiceDetected =
      platform === "linux" &&
      (NodeFS.existsSync(NodePath.join(systemdUserDir, "t3code.service")) ||
        NodeFS.existsSync(NodePath.join(systemdUserDir, "akcode.service")) ||
        NodeFS.existsSync("/usr/lib/systemd/user/akcode.service"));
    const headlessRuntimeDir = NodePath.join(
      linuxDataHome(homeDir, env),
      "akcode",
      "runtime",
      "t3",
    );
    const headlessRuntimeInstalled =
      platform === "linux" &&
      (NodeFS.existsSync(headlessRuntimeDir) || NodeFS.existsSync("/opt/akcode-cli/t3"));
    const shellProgressFiles = platform === "win32" ? [] : detectShellProgressFiles(homeDir, env);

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
      akcodeCliLinked: isAkcodeBinAvailable(homeDir, platform),
      restartRecommended: !envOverrideActive && activeBaseDir !== expectedBaseDir,
      platform,
      isArchLinux: arch.isArchLinux,
      aurHelper: arch.aurHelper,
      desktopLauncherInstalled: desktopEntry !== null && NodeFS.existsSync(desktopEntry),
      desktopLauncherPath: desktopEntry,
      appImagePath: detectedAppImage,
      headlessRuntimeInstalled,
      headlessServiceDetected,
      shellProgressInstalled: shellProgressFiles.length > 0,
      shellProgressFiles,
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
          if (
            previous?.activeTrack !== "akcode" &&
            existingEnv.length > 0 &&
            !NodeFS.existsSync(backupPath)
          ) {
            NodeFS.writeFileSync(backupPath, existingEnv, { encoding: "utf8", mode: 0o600 });
          }
          const updatedEnv = updateServiceEnvLines(existingEnv, {
            T3CODE_DISABLE_AUTO_UPDATE: undefined,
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
          const recorded = recordedMigrations(config.dbPath);
          if (recorded === null || "message" in recorded) {
            throw new Error(
              "Cannot verify database history. Keep AK Code active until the database is readable.",
            );
          }
          const check = checkMigrationHistory(recorded);
          if (check.reason) throw new Error(check.reason);
          if (check.legacyAk || check.preview) {
            throw new Error(
              "Start the updated AK Code server once to finish database migration before switching to T3 Code.",
            );
          }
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

  const installLinuxDesktopLauncher = Effect.fn("MigrationService.installLinuxDesktopLauncher")(
    function* (input: ServerLinuxDesktopLauncherInput) {
      if (platform !== "linux") {
        return yield* new ServerMigrationError({
          operation: "linux-desktop-launcher",
          detail: "GNOME/AppImage desktop launcher setup is only supported on Linux.",
        });
      }

      return yield* Effect.tryPromise({
        try: async () => {
          const entryPath = linuxDesktopEntryPath(homeDir, env);
          const appsDir = NodePath.dirname(entryPath);
          const iconDest = linuxDesktopIconPath(homeDir, env);
          const targetAppImage = linuxInstalledAppImagePath(homeDir, env);
          const hicolorDir = NodePath.join(linuxDataHome(homeDir, env), "icons", "hicolor");

          if (input.action === "uninstall") {
            NodeFS.rmSync(entryPath, { force: true });
            NodeFS.rmSync(iconDest, { force: true });
            tryExecQuiet("update-desktop-database", [appsDir]);
            tryExecQuiet("gtk-update-icon-cache", ["-f", "-t", hicolorDir]);
            return {
              status: readStatus(),
              installed: false,
              desktopEntryPath: entryPath,
              installedAppImagePath: null,
              iconPath: null,
            };
          }

          const rawSource = input.appImagePath?.trim() || env.APPIMAGE?.trim() || "";
          let execPath = "/usr/bin/akcode-desktop";
          let installedAppImagePath: string | null = null;

          if (rawSource.length > 0) {
            const expanded = rawSource.startsWith("~/")
              ? NodePath.join(homeDir, rawSource.slice(2))
              : rawSource;
            const resolvedSource = NodePath.resolve(expanded);
            if (!NodeFS.existsSync(resolvedSource)) {
              throw new Error(`AppImage not found at ${resolvedSource}`);
            }
            await NodeFSP.mkdir(NodePath.dirname(targetAppImage), { recursive: true, mode: 0o755 });
            if (resolvedSource !== targetAppImage) {
              const tmp = `${targetAppImage}.${process.pid}.tmp`;
              await NodeFSP.copyFile(resolvedSource, tmp);
              await NodeFSP.chmod(tmp, 0o755);
              await NodeFSP.rename(tmp, targetAppImage);
            } else {
              await NodeFSP.chmod(targetAppImage, 0o755);
            }
            execPath = targetAppImage;
            installedAppImagePath = targetAppImage;
          } else if (NodeFS.existsSync(targetAppImage)) {
            execPath = targetAppImage;
            installedAppImagePath = targetAppImage;
          } else if (!NodeFS.existsSync(execPath)) {
            throw new Error(
              "No running AppImage detected. Pass the path to AK-Code-*.AppImage or install akcode-bin from AUR.",
            );
          }

          let installedIcon: string | null = null;
          const iconSrc = resolveAkCodeIconSource();
          if (iconSrc) {
            await NodeFSP.mkdir(NodePath.dirname(iconDest), { recursive: true, mode: 0o755 });
            await NodeFSP.copyFile(iconSrc, iconDest);
            installedIcon = iconDest;
          }

          await NodeFSP.mkdir(appsDir, { recursive: true, mode: 0o755 });
          const desktopContent = renderGnomeDesktopEntry(execPath, installedIcon);
          const tmpEntry = `${entryPath}.${process.pid}.tmp`;
          await NodeFSP.writeFile(tmpEntry, desktopContent, { encoding: "utf8", mode: 0o644 });
          await NodeFSP.rename(tmpEntry, entryPath);

          tryExecQuiet("update-desktop-database", [appsDir]);
          tryExecQuiet("gtk-update-icon-cache", ["-f", "-t", hicolorDir]);

          return {
            status: readStatus(),
            installed: true,
            desktopEntryPath: entryPath,
            installedAppImagePath,
            iconPath: installedIcon,
          };
        },
        catch: (cause) =>
          new ServerMigrationError({
            operation: "linux-desktop-launcher",
            detail: cause instanceof Error ? cause.message : String(cause),
          }),
      });
    },
  );

  const installHeadlessRuntime = Effect.fn("MigrationService.installHeadlessRuntime")(function* (
    input: ServerHeadlessRuntimeInput,
  ) {
    if (platform !== "linux") {
      return yield* new ServerMigrationError({
        operation: "headless-runtime",
        detail: "Headless Linux runtime installation is only supported on Linux hosts.",
      });
    }

    const now = DateTime.formatIso(yield* DateTime.now);
    const arch = detectArchLinux(platform);
    const aurCommand = arch.isArchLinux ? `${arch.aurHelper ?? "yay"} -S akcode-cli-bin` : null;

    const rawTag = input.version?.trim()
      ? input.version.trim().startsWith("personal-")
        ? input.version.trim()
        : `personal-${input.version.trim()}`
      : "";
    const apiUrl = rawTag
      ? `https://api.github.com/repos/${AKCODE_GITHUB_REPO}/releases/tags/${encodeURIComponent(rawTag)}`
      : `https://api.github.com/repos/${AKCODE_GITHUB_REPO}/releases/latest`;

    const okHttp = HttpClient.filterStatusOk(httpClient);
    const meta = yield* okHttp
      .execute(
        HttpClientRequest.get(apiUrl).pipe(
          HttpClientRequest.setHeader("Accept", "application/vnd.github+json"),
          HttpClientRequest.setHeader("User-Agent", "akcode-migrator"),
        ),
      )
      .pipe(
        Effect.flatMap((resp) => resp.json),
        Effect.mapError(
          (cause) =>
            new ServerMigrationError({
              operation: "headless-runtime",
              detail: cause instanceof Error ? cause.message : String(cause),
            }),
        ),
      );

    const parsedMeta = meta as {
      readonly tag_name?: string;
      readonly assets?: ReadonlyArray<{
        readonly name?: string;
        readonly browser_download_url?: string;
      }>;
    };
    const tag = parsedMeta.tag_name ?? rawTag;
    const releaseVersion = tag.replace(/^personal-/, "");
    const targetArch = hostArch === "arm64" ? "linux-arm64" : "linux-x64";
    const assetPattern = new RegExp(`^t3-.*-${targetArch}\\.tar\\.gz$`);
    const asset = (parsedMeta.assets ?? []).find(
      (a) => typeof a.name === "string" && assetPattern.test(a.name),
    );
    if (!asset?.browser_download_url) {
      return yield* new ServerMigrationError({
        operation: "headless-runtime",
        detail: `Release ${tag} does not include a ${targetArch} CLI archive.`,
      });
    }
    const tarballUrl = asset.browser_download_url;

    const tarballBytes = yield* okHttp
      .execute(
        HttpClientRequest.get(tarballUrl).pipe(
          HttpClientRequest.setHeader("User-Agent", "akcode-migrator"),
        ),
      )
      .pipe(
        Effect.flatMap((resp) => resp.arrayBuffer),
        Effect.map((ab) => Buffer.from(new Uint8Array(ab))),
        Effect.mapError(
          (cause) =>
            new ServerMigrationError({
              operation: "headless-runtime",
              detail: cause instanceof Error ? cause.message : String(cause),
            }),
        ),
      );

    return yield* Effect.tryPromise({
      try: async () => {
        const tmpDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "akcode-headless-"));
        try {
          const tarPath = NodePath.join(tmpDir, "akcode-cli.tar.gz");
          await NodeFSP.writeFile(tarPath, tarballBytes);

          const extractDir = NodePath.join(tmpDir, "extract");
          await NodeFSP.mkdir(extractDir, { recursive: true });
          NodeChildProcess.execFileSync("tar", ["-xzf", tarPath, "-C", extractDir], {
            stdio: "ignore",
            timeout: 120_000,
          });
          const extractedRoot = NodePath.join(extractDir, `t3-${targetArch}`);
          if (!NodeFS.existsSync(NodePath.join(extractedRoot, "t3"))) {
            throw new Error(`Downloaded archive did not contain t3-${targetArch}/t3.`);
          }

          const runtimeParent = NodePath.join(linuxDataHome(homeDir, env), "akcode");
          const runtimeDir = NodePath.join(runtimeParent, "runtime");
          const stagingDir = NodePath.join(runtimeParent, `runtime.${process.pid}.new`);
          const oldDir = NodePath.join(runtimeParent, `runtime.${process.pid}.old`);
          await NodeFSP.mkdir(runtimeParent, { recursive: true, mode: 0o755 });
          NodeFS.rmSync(stagingDir, { recursive: true, force: true });
          await NodeFSP.cp(extractedRoot, stagingDir, { recursive: true });
          if (NodeFS.existsSync(runtimeDir)) {
            NodeFS.renameSync(runtimeDir, oldDir);
          }
          NodeFS.renameSync(stagingDir, runtimeDir);
          NodeFS.rmSync(oldDir, { recursive: true, force: true });

          const localBinDir = NodePath.join(homeDir, ".local", "bin");
          await NodeFSP.mkdir(localBinDir, { recursive: true, mode: 0o755 });
          const akcodeBinPath = NodePath.join(localBinDir, "akcode");
          const wrapper = [
            "#!/usr/bin/env sh",
            "export T3CODE_BRAND=akcode",
            `exec "${NodePath.join(runtimeDir, "t3").replaceAll('"', '\\"')}" "$@"`,
            "",
          ].join("\n");
          const tmpBin = `${akcodeBinPath}.${process.pid}.tmp`;
          await NodeFSP.writeFile(tmpBin, wrapper, { encoding: "utf8", mode: 0o755 });
          await NodeFSP.rename(tmpBin, akcodeBinPath);

          // Update shared service.env + migration record cleanly
          NodeFS.mkdirSync(config.baseDir, { recursive: true, mode: 0o700 });
          const previous = readMigrationRecord(config.baseDir);
          const serviceEnvPath = NodePath.join(config.baseDir, SERVICE_ENV_FILE);
          const backupPath = NodePath.join(config.baseDir, SERVICE_ENV_BACKUP_FILE);
          const existingEnv = NodeFS.existsSync(serviceEnvPath)
            ? NodeFS.readFileSync(serviceEnvPath, "utf8")
            : "";
          if (
            previous?.activeTrack !== "akcode" &&
            existingEnv.length > 0 &&
            !NodeFS.existsSync(backupPath)
          ) {
            NodeFS.writeFileSync(backupPath, existingEnv, { encoding: "utf8", mode: 0o600 });
          }
          const updatedEnv = updateServiceEnvLines(existingEnv, {
            T3CODE_DISABLE_AUTO_UPDATE: undefined,
            T3CODE_BRAND: "akcode",
          });
          NodeFS.writeFileSync(serviceEnvPath, updatedEnv, { encoding: "utf8", mode: 0o600 });
          writeMigrationRecord(config.baseDir, {
            activeTrack: "akcode",
            migratedAt: now,
            akcodeCliLinkedByUs: false,
          });

          // Write user systemd unit ~/.config/systemd/user/akcode.service
          const systemdDir = NodePath.join(linuxConfigHome(homeDir, env), "systemd", "user");
          await NodeFSP.mkdir(systemdDir, { recursive: true, mode: 0o755 });
          const serviceUnitPath = NodePath.join(systemdDir, "akcode.service");
          const unitContent = [
            "[Unit]",
            "Description=AK Code Background Agent Server",
            "After=network-online.target",
            "Wants=network-online.target",
            "",
            "[Service]",
            "Type=simple",
            "Environment=T3CODE_BRAND=akcode",
            "EnvironmentFile=-%h/.t3/service.env",
            `ExecStart="${akcodeBinPath.replaceAll('"', '\\"')}" serve`,
            "Restart=on-failure",
            "RestartSec=3",
            "",
            "[Install]",
            "WantedBy=default.target",
            "",
          ].join("\n");
          await NodeFSP.writeFile(serviceUnitPath, unitContent, { encoding: "utf8", mode: 0o644 });
          tryExecQuiet("systemctl", ["--user", "daemon-reload"]);

          let serviceRestarted = false;
          if (input.restartService === true) {
            serviceRestarted = tryExecQuiet("systemctl", [
              "--user",
              "enable",
              "--now",
              "akcode.service",
            ]);
          }

          return {
            status: readStatus(),
            version: releaseVersion || "latest",
            akcodeBinPath,
            serviceUnitPath,
            serviceRestarted,
            aurCommand,
          };
        } finally {
          NodeFS.rmSync(tmpDir, { recursive: true, force: true });
        }
      },
      catch: (cause) =>
        new ServerMigrationError({
          operation: "headless-runtime",
          detail: cause instanceof Error ? cause.message : String(cause),
        }),
    });
  });

  const configureShellProgress = Effect.fn("MigrationService.configureShellProgress")(function* (
    input: ServerShellProgressInput,
  ) {
    if (platform === "win32") {
      return yield* new ServerMigrationError({
        operation: "shell-progress",
        detail: "Shell profile integration for bash/zsh/fish is only needed on macOS and Linux.",
      });
    }

    return yield* Effect.try({
      try: () => {
        const updatedFiles: Array<string> = [];
        const targets = [".bashrc", ".zshrc"];
        for (const name of targets) {
          const filePath = NodePath.join(homeDir, name);
          const exists = NodeFS.existsSync(filePath);
          if (input.action === "install") {
            if (!exists && name !== ".bashrc") continue;
            const current = exists ? NodeFS.readFileSync(filePath, "utf8") : "";
            const next = upsertManagedBlock(current, POSIX_SHELL_PROGRESS_BLOCK);
            if (next !== current) {
              NodeFS.writeFileSync(filePath, next, { encoding: "utf8", mode: 0o644 });
              updatedFiles.push(filePath);
            }
          } else if (exists) {
            const current = NodeFS.readFileSync(filePath, "utf8");
            if (current.includes(SHELL_PROGRESS_START)) {
              const next = removeManagedBlock(current);
              NodeFS.writeFileSync(filePath, next, { encoding: "utf8", mode: 0o644 });
              updatedFiles.push(filePath);
            }
          }
        }

        const fishDir = NodePath.join(linuxConfigHome(homeDir, env), "fish", "conf.d");
        const fishFile = NodePath.join(fishDir, "akcode-progress.fish");
        if (input.action === "install") {
          if (NodeFS.existsSync(NodePath.dirname(fishDir))) {
            NodeFS.mkdirSync(fishDir, { recursive: true, mode: 0o755 });
            NodeFS.writeFileSync(fishFile, FISH_SHELL_PROGRESS_CONTENT, {
              encoding: "utf8",
              mode: 0o644,
            });
            updatedFiles.push(fishFile);
          }
        } else if (NodeFS.existsSync(fishFile)) {
          NodeFS.rmSync(fishFile, { force: true });
          updatedFiles.push(fishFile);
        }

        return {
          status: readStatus(),
          installed: input.action === "install",
          updatedFiles,
        };
      },
      catch: (cause) =>
        new ServerMigrationError({
          operation: "shell-progress",
          detail: cause instanceof Error ? cause.message : String(cause),
        }),
    });
  });

  return {
    getStatus,
    migrateTrack,
    moveDataDirectory,
    installLinuxDesktopLauncher,
    installHeadlessRuntime,
    configureShellProgress,
  } satisfies MigrationServiceShape;
});

export const layer = Layer.effect(MigrationService, makeMigrationService()).pipe(
  Layer.provide(FetchHttpClient.layer),
);
