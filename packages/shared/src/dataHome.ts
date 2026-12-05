// @effect-diagnostics nodeBuiltinImport:off - Electron resolves this before ready, with no Effect runtime; the copy needs native SQLite.
/**
 * Where L3 keeps server data, and the first-launch choice for the upstream app's data
 * (scripts/rebrand/DECISIONS.md #3). `~/.l3/data-source.json` records the choice; the server,
 * the CLI and the desktop app all resolve through here.
 */
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
  LEGACY_HOME_DIR_NAME,
  LEGACY_HOME_ENV,
  LEGACY_HOME_FIELD,
  LEGACY_IN_PLACE_MODE,
  LEGACY_PRODUCT_NAME,
} from "./legacyT3.ts";

export type DataMode = "l3" | typeof LEGACY_IN_PLACE_MODE;
export const IN_PLACE_MODE: DataMode = LEGACY_IN_PLACE_MODE;

export interface DataHomeInput {
  /** `L3CODE_HOME` and the upstream app's home variable. */
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly homeDirectory: string;
  /** Dev servers keep their state under `~/.l3/dev`, never prompt and never write the pointer. */
  readonly development?: boolean;
}

export interface DataHome {
  /** The server home to use now. */
  readonly home: string;
  /** L3's own home: `$L3CODE_HOME`, else `~/.l3`. Desktop-owned files always live here. */
  readonly l3Home: string;
  /** The upstream app's home, used in place or copied from. */
  readonly legacyHome: string;
  readonly mode: DataMode;
  readonly source: "env" | "pointer" | "detected" | "development";
  /** Upstream data exists and no choice is recorded; until one is, `home` is L3's own. */
  readonly needsChoice: boolean;
}

export class DataHomeError extends Schema.TaggedError<DataHomeError>()("DataHomeError", {
  code: Schema.Literals(["legacy-running", "no-legacy-data", "destination-exists", "copy-failed"]),
  detail: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message() {
    return this.detail;
  }
}

const STATE_DIR = "userdata";
const DATABASE = "statev2.sqlite";
const LEGACY_DATABASE = "state.sqlite";
const SQLITE_SUFFIXES = ["", "-wal", "-shm"] as const;
const COPIED_FILES = ["settings.json", "keybindings.json", "environment-id"] as const;
const COPIED_DIRECTORIES = ["themes", "attachments", "secrets"] as const;
const IMPORT_PREFIX = ".import-";

const DataSourceJson = Schema.fromJsonString(
  Schema.Struct({
    version: Schema.Literal(1),
    mode: Schema.Literals(["l3", LEGACY_IN_PLACE_MODE]),
    [LEGACY_HOME_FIELD]: Schema.String,
  }),
);
const decodeDataSource = Schema.decodeUnknownOption(DataSourceJson);

const nonEmpty = (value: string | undefined) => {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
};

const expandHome = (raw: string, homeDirectory: string) =>
  raw === "~"
    ? homeDirectory
    : /^~[/\\]/.test(raw)
      ? NodePath.join(homeDirectory, raw.slice(2))
      : NodePath.resolve(raw);

const defaultL3Home = (homeDirectory: string) => NodePath.join(homeDirectory, ".l3");

export const dataSourcePath = (homeDirectory: string) =>
  NodePath.join(defaultL3Home(homeDirectory), "data-source.json");

const resolveLegacyHome = (input: DataHomeInput) => {
  const configured = nonEmpty(input.env[LEGACY_HOME_ENV]);
  return configured === undefined
    ? NodePath.join(input.homeDirectory, LEGACY_HOME_DIR_NAME)
    : expandHome(configured, input.homeDirectory);
};

/** Whether the upstream home holds a database worth offering. */
export const hasLegacyData = (legacyHome: string) =>
  [DATABASE, LEGACY_DATABASE].some((name) =>
    NodeFS.existsSync(NodePath.join(legacyHome, STATE_DIR, name)),
  );

const readDataSource = (homeDirectory: string) => {
  let raw: string;
  try {
    raw = NodeFS.readFileSync(dataSourcePath(homeDirectory), "utf8");
  } catch {
    return undefined;
  }
  // An unreadable pointer is treated as missing, so the choice is offered again.
  return Option.getOrUndefined(
    Option.map(decodeDataSource(raw), (source) => ({
      mode: source.mode,
      legacyHome: source[LEGACY_HOME_FIELD],
    })),
  );
};

/** Read-only: never writes the pointer. */
export const resolveDataHome = (input: DataHomeInput): DataHome => {
  const legacyHome = resolveLegacyHome(input);
  const explicit = nonEmpty(input.env.L3CODE_HOME);
  if (explicit !== undefined) {
    const home = expandHome(explicit, input.homeDirectory);
    return { home, l3Home: home, legacyHome, mode: "l3", source: "env", needsChoice: false };
  }
  const l3Home = defaultL3Home(input.homeDirectory);
  const ownHome = { home: l3Home, l3Home, legacyHome, mode: "l3", needsChoice: false } as const;
  if (input.development) return { ...ownHome, source: "development" };
  const pointer = readDataSource(input.homeDirectory);
  if (pointer !== undefined) {
    return pointer.mode === "l3"
      ? { ...ownHome, source: "pointer" }
      : {
          ...ownHome,
          home: pointer.legacyHome,
          legacyHome: pointer.legacyHome,
          mode: pointer.mode,
          source: "pointer",
        };
  }
  const needsChoice =
    !NodeFS.existsSync(NodePath.join(l3Home, STATE_DIR, DATABASE)) && hasLegacyData(legacyHome);
  return { ...ownHome, source: "detected", needsChoice };
};

export const writeDataSource = (homeDirectory: string, mode: DataMode, legacyHome: string) => {
  const path = dataSourcePath(homeDirectory);
  NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  NodeFS.writeFileSync(
    temporary,
    `${JSON.stringify({ version: 1, mode, [LEGACY_HOME_FIELD]: legacyHome }, null, 2)}\n`,
  );
  NodeFS.renameSync(temporary, path);
};

/** Startup: records L3's own home when there is nothing to choose. */
export const settleDataHome = (input: DataHomeInput): DataHome => {
  const dataHome = resolveDataHome(input);
  if (dataHome.source === "detected" && !dataHome.needsChoice) {
    try {
      writeDataSource(input.homeDirectory, "l3", dataHome.legacyHome);
    } catch {
      // Best effort: without a pointer the next start detects the same answer.
    }
  }
  return dataHome;
};

/**
 * Whether an upstream server holds its home's ownership lock. Same probe as the server's
 * `isServerOwnershipHeld`: a read-only open that never creates or writes the lock file.
 */
export const isLegacyServerRunning = (legacyHome: string) => {
  let db: NodeSqlite.DatabaseSync | undefined;
  try {
    db = new NodeSqlite.DatabaseSync(NodePath.join(legacyHome, STATE_DIR, "server-owner.sqlite"), {
      readOnly: true,
      timeout: 0,
    });
    db.prepare("SELECT 1 FROM sqlite_schema").get();
    return false;
  } catch (cause) {
    return (
      cause instanceof Error &&
      (("errcode" in cause && cause.errcode === 5) ||
        ("code" in cause && cause.code === "SQLITE_BUSY"))
    );
  } finally {
    db?.close();
  }
};

const requireLegacyHome = (legacyHome: string) => {
  if (!hasLegacyData(legacyHome)) {
    throw new DataHomeError({
      code: "no-legacy-data",
      detail: `No ${LEGACY_PRODUCT_NAME} data in ${legacyHome}.`,
    });
  }
  if (isLegacyServerRunning(legacyHome)) {
    throw new DataHomeError({
      code: "legacy-running",
      detail: `${LEGACY_PRODUCT_NAME} is running and using ${legacyHome}. Quit ${LEGACY_PRODUCT_NAME}, then retry.`,
    });
  }
};

/** Points L3 at the upstream home. The server's ownership lock keeps the two apps apart after this. */
export const useLegacyInPlace = (input: DataHomeInput) => {
  const legacyHome = resolveLegacyHome(input);
  requireLegacyHome(legacyHome);
  writeDataSource(input.homeDirectory, IN_PLACE_MODE, legacyHome);
};

/** Points L3 at its own home, keeping whatever it already holds. */
export const useOwnHome = (input: DataHomeInput) =>
  writeDataSource(input.homeDirectory, "l3", resolveLegacyHome(input));

const isProcessAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === "EPERM";
  }
};

const removeAbandonedImports = async (l3Home: string) => {
  const entries = await NodeFSP.readdir(l3Home).catch(() => []);
  for (const entry of entries) {
    const match = /^\.import-(\d+)-[A-Za-z0-9]{6}$/.exec(entry);
    if (match === null || isProcessAlive(Number(match[1]))) continue;
    await NodeFSP.rm(NodePath.join(l3Home, entry), { recursive: true, force: true });
  }
};

const exists = (path: string) =>
  NodeFSP.lstat(path).then(
    () => true,
    () => false,
  );

// Copies keep the source's mode bits; a read-only source must still give a writable home.
const makeOwnerWritable = async (path: string): Promise<void> => {
  const stat = await NodeFSP.lstat(path);
  if (stat.isSymbolicLink()) return;
  if (stat.isDirectory()) {
    await NodeFSP.chmod(path, stat.mode | 0o700);
    for (const entry of await NodeFSP.readdir(path)) {
      await makeOwnerWritable(NodePath.join(path, entry));
    }
    return;
  }
  await NodeFSP.chmod(path, stat.mode | 0o600);
};

// Opens only the copy: a read-only open of the live WAL database could create -shm beside it.
const settleCopiedDatabase = (databasePath: string) => {
  const db = new NodeSqlite.DatabaseSync(databasePath);
  try {
    const checkpoint = db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
    if (checkpoint?.busy !== 0) throw new Error(`Could not checkpoint ${databasePath}.`);
    const rows = db.prepare("PRAGMA integrity_check").all();
    const result = rows.map((row) => String(row.integrity_check)).join("; ");
    if (result !== "ok") throw new Error(`The copied database failed integrity_check: ${result}`);
  } finally {
    db.close();
  }
};

/**
 * Copies the upstream home's data into `~/.l3`, then records the choice. Reads the upstream
 * home only; stages in `~/.l3/.import-<pid>-XXXXXX/` and renames into place, so a failure
 * leaves no `~/.l3/userdata` and no pointer. Skips runtime state and git worktrees, which
 * are registered inside each repository.
 */
export const copyLegacyHome = async (input: DataHomeInput) => {
  const legacyHome = resolveLegacyHome(input);
  const l3Home = defaultL3Home(input.homeDirectory);
  requireLegacyHome(legacyHome);
  const stateDestination = NodePath.join(l3Home, STATE_DIR);
  const workflowsDestination = NodePath.join(l3Home, "workflows");
  for (const destination of [stateDestination, workflowsDestination]) {
    if (await exists(destination)) {
      throw new DataHomeError({
        code: "destination-exists",
        detail: `${destination} already exists. Move it aside, then retry. Nothing was copied.`,
      });
    }
  }
  await NodeFSP.mkdir(l3Home, { recursive: true });
  await removeAbandonedImports(l3Home);
  const staging = await NodeFSP.mkdtemp(NodePath.join(l3Home, `${IMPORT_PREFIX}${process.pid}-`));
  let movedWorkflows = false;
  try {
    const source = NodePath.join(legacyHome, STATE_DIR);
    const stagedState = NodePath.join(staging, STATE_DIR);
    await NodeFSP.mkdir(stagedState);
    // The server imports a V1 database itself when no V2 database exists.
    const database = (await exists(NodePath.join(source, DATABASE))) ? DATABASE : LEGACY_DATABASE;
    for (const name of [
      ...SQLITE_SUFFIXES.map((suffix) => `${database}${suffix}`),
      ...COPIED_FILES,
    ]) {
      if (!(await exists(NodePath.join(source, name)))) continue;
      await NodeFSP.copyFile(
        NodePath.join(source, name),
        NodePath.join(stagedState, name),
        NodeFS.constants.COPYFILE_EXCL,
      );
    }
    for (const name of COPIED_DIRECTORIES) {
      if (!(await exists(NodePath.join(source, name)))) continue;
      await NodeFSP.cp(NodePath.join(source, name), NodePath.join(stagedState, name), {
        recursive: true,
        errorOnExist: true,
        force: false,
        preserveTimestamps: true,
      });
    }
    const legacyWorkflows = NodePath.join(legacyHome, "workflows");
    const stagedWorkflows = NodePath.join(staging, "workflows");
    const hasWorkflows = await exists(legacyWorkflows);
    if (hasWorkflows) {
      await NodeFSP.cp(legacyWorkflows, stagedWorkflows, {
        recursive: true,
        errorOnExist: true,
        force: false,
        preserveTimestamps: true,
      });
    }
    await makeOwnerWritable(staging);
    settleCopiedDatabase(NodePath.join(stagedState, database));
    if (hasWorkflows) {
      await NodeFSP.rename(stagedWorkflows, workflowsDestination);
      movedWorkflows = true;
    }
    await NodeFSP.rename(stagedState, stateDestination);
  } catch (cause) {
    if (movedWorkflows) {
      await NodeFSP.rm(workflowsDestination, { recursive: true, force: true });
    }
    await NodeFSP.rm(staging, { recursive: true, force: true });
    throw new DataHomeError({
      code: "copy-failed",
      detail: `Could not copy ${LEGACY_PRODUCT_NAME} data: ${cause instanceof Error ? cause.message : String(cause)}. ${legacyHome} was not changed, and L3 Code still has no data in ${stateDestination}.`,
      cause,
    });
  }
  await NodeFSP.rm(staging, { recursive: true, force: true });
  writeDataSource(input.homeDirectory, "l3", legacyHome);
};
