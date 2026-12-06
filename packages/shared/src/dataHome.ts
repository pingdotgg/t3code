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
  code: Schema.Literals([
    "legacy-running",
    "no-legacy-data",
    "destination-exists",
    "copy-failed",
    "choice-in-progress",
  ]),
  detail: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message() {
    return this.detail;
  }
}

const isDataHomeError = Schema.is(DataHomeError);

const STATE_DIR = "userdata";
const DATABASE = "statev2.sqlite";
const LEGACY_DATABASE = "state.sqlite";
const SQLITE_SUFFIXES = ["", "-wal", "-shm"] as const;
/** Sidecars that appear or vanish when a server opens or closes the database. */
const WATCHED_SQLITE_ENTRIES = [DATABASE, LEGACY_DATABASE].flatMap((name) =>
  [...SQLITE_SUFFIXES, "-journal"].map((suffix) => `${name}${suffix}`),
);
const COPIED_FILES = ["settings.json", "keybindings.json", "environment-id"] as const;
const COPIED_DIRECTORIES = ["themes", "attachments", "secrets"] as const;
const IMPORT_PREFIX = ".import-";
/** In `~/.l3` while a copy publishes: `userdata` and `workflows` beside it are not a finished import. */
const IMPORT_INCOMPLETE = ".import-incomplete";
const OWNERSHIP_LOCK = "server-owner.sqlite";
/** In `~/.l3`: held by whichever process is applying a data-home choice. Never deleted. */
const CHOICE_LOCK = ".data-home.lock";
const RUNTIME_STATE = "server-runtime.json";
/** Copied entries that must never stay linked to files outside the upstream `userdata`. */
const SENSITIVE_ENTRIES = new Set<string>([
  ...[DATABASE, LEGACY_DATABASE].flatMap((name) =>
    SQLITE_SUFFIXES.map((suffix) => `${name}${suffix}`),
  ),
  "settings.json",
  "secrets",
]);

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

const isImportIncomplete = (l3Home: string) =>
  NodeFS.existsSync(NodePath.join(l3Home, IMPORT_INCOMPLETE));

/** Removes what an unfinished copy published. Only that copy wrote these folders. */
const discardIncompleteImport = (l3Home: string) => {
  if (!isImportIncomplete(l3Home)) return;
  for (const name of [STATE_DIR, "workflows"]) {
    NodeFS.rmSync(NodePath.join(l3Home, name), { recursive: true, force: true });
  }
  NodeFS.rmSync(NodePath.join(l3Home, IMPORT_INCOMPLETE), { force: true });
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
  // A copy that stopped while publishing is never adopted: the choice is asked again.
  const importIncomplete = isImportIncomplete(l3Home);
  const pointer = readDataSource(input.homeDirectory);
  if (pointer !== undefined) {
    return pointer.mode === "l3"
      ? importIncomplete
        ? { ...ownHome, source: "detected", needsChoice: true }
        : { ...ownHome, source: "pointer" }
      : {
          ...ownHome,
          home: pointer.legacyHome,
          legacyHome: pointer.legacyHome,
          mode: pointer.mode,
          source: "pointer",
        };
  }
  const needsChoice =
    importIncomplete ||
    (!NodeFS.existsSync(NodePath.join(l3Home, STATE_DIR, DATABASE)) && hasLegacyData(legacyHome));
  return { ...ownHome, source: "detected", needsChoice };
};

/**
 * The mode of a server that runs on `baseDir`: in place when that is the upstream home, however
 * it was chosen. Only then does L3 own the upstream app's checkpoint refs and settings keys.
 */
export const dataModeOf = (baseDir: string, input: DataHomeInput): DataMode =>
  canonicalPath(baseDir) === canonicalPath(resolveDataHome(input).legacyHome)
    ? IN_PLACE_MODE
    : "l3";

const canonicalPath = (path: string) => {
  try {
    return NodeFS.realpathSync(path);
  } catch {
    return NodePath.resolve(path);
  }
};

export const writeDataSource = (homeDirectory: string, mode: DataMode, legacyHome: string) => {
  const path = dataSourcePath(homeDirectory);
  NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  NodeFS.writeFileSync(
    temporary,
    `${JSON.stringify({ version: 1, mode, [LEGACY_HOME_FIELD]: legacyHome }, null, 2)}\n`,
  );
  try {
    NodeFS.renameSync(temporary, path);
  } catch (cause) {
    NodeFS.rmSync(temporary, { force: true });
    throw cause;
  }
};

/** How long startup waits for another process's data-home choice before failing. */
const STARTUP_LOCK_WAIT_MS = 1_000;

/**
 * Startup: records L3's own home when there is nothing to choose. Throws `choice-in-progress`
 * when another process still holds the choice lock after a short wait.
 */
export const settleDataHome = (input: DataHomeInput): DataHome => {
  const dataHome = resolveDataHome(input);
  if (dataHome.source !== "detected" || dataHome.needsChoice) return dataHome;
  try {
    return withChoiceLock(
      input.homeDirectory,
      () => {
        // Another process may have recorded a choice since the first look.
        const current = resolveDataHome(input);
        if (current.source === "detected" && !current.needsChoice) {
          writeDataSource(input.homeDirectory, "l3", current.legacyHome);
        }
        return current;
      },
      STARTUP_LOCK_WAIT_MS,
    );
  } catch (error) {
    // The holder may be changing the answer, so the pre-lock decision cannot be trusted.
    if (isDataHomeError(error) && isSqliteBusy(error.cause)) throw error;
    // Best effort otherwise: without a pointer the next start detects the same answer.
    return dataHome;
  }
};

export interface ChoiceOptions {
  /** A first-launch answer: keep a choice another process recorded since the prompt opened. */
  readonly firstLaunch?: boolean;
}

/** Called under the choice lock. */
const alreadyChosen = (input: DataHomeInput, options: ChoiceOptions | undefined) =>
  options?.firstLaunch === true && !resolveDataHome(input).needsChoice;

const isSqliteBusy = (cause: unknown) =>
  cause instanceof Error &&
  (("errcode" in cause && cause.errcode === 5) ||
    ("code" in cause && cause.code === "SQLITE_BUSY"));

const isProcessAlive = (pid: number) => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === "EPERM";
  }
};

/**
 * Servers from before the ownership lock record only their runtime state, without an owner id.
 * Unlike the server's own check this cannot prove PID reuse, so a live PID counts as running.
 */
const isPreLockServerRunning = (legacyHome: string) => {
  let record: unknown;
  try {
    record = JSON.parse(
      NodeFS.readFileSync(NodePath.join(legacyHome, STATE_DIR, RUNTIME_STATE), "utf8"),
    );
  } catch {
    return false;
  }
  if (typeof record !== "object" || record === null || "ownerId" in record) return false;
  return "pid" in record && typeof record.pid === "number" && isProcessAlive(record.pid);
};

/**
 * Whether an upstream server holds its home's ownership lock, or is an older server that runs
 * without one. Same probe as the server's `isServerOwnershipHeld`: a read-only open that never
 * creates or writes the lock file.
 */
export const isLegacyServerRunning = (legacyHome: string) => {
  let db: NodeSqlite.DatabaseSync | undefined;
  try {
    db = new NodeSqlite.DatabaseSync(NodePath.join(legacyHome, STATE_DIR, OWNERSHIP_LOCK), {
      readOnly: true,
      timeout: 0,
    });
    db.prepare("SELECT 1 FROM sqlite_schema").get();
  } catch (cause) {
    if (isSqliteBusy(cause)) return true;
  } finally {
    db?.close();
  }
  return isPreLockServerRunning(legacyHome);
};

/**
 * Runs one data-home choice at a time across processes: an exclusive SQLite transaction on a
 * lock file in `~/.l3`, which the OS releases if the holder dies, so a crash leaves no stale lock.
 */
function withChoiceLock<A>(homeDirectory: string, run: () => A, waitMs = 0): A {
  const l3Home = defaultL3Home(homeDirectory);
  NodeFS.mkdirSync(l3Home, { recursive: true });
  let db: NodeSqlite.DatabaseSync | undefined;
  try {
    db = new NodeSqlite.DatabaseSync(NodePath.join(l3Home, CHOICE_LOCK), { timeout: waitMs });
    db.exec("BEGIN EXCLUSIVE");
  } catch (cause) {
    db?.close();
    throw new DataHomeError({
      code: "choice-in-progress",
      detail: isSqliteBusy(cause)
        ? `Another L3 Code process is changing where L3 Code keeps its data. Wait for it to finish, then retry.`
        : `Could not lock ${l3Home}: ${cause instanceof Error ? cause.message : String(cause)}.`,
      cause,
    });
  }
  const lock = db;
  const release = () => lock.close();
  let result: A;
  try {
    result = run();
  } catch (error) {
    release();
    throw error;
  }
  if (result instanceof Promise) {
    return result.finally(release) as A;
  }
  release();
  return result;
}

const legacyRunningError = (legacyHome: string) =>
  new DataHomeError({
    code: "legacy-running",
    detail: `${LEGACY_PRODUCT_NAME} is running and using ${legacyHome}. Quit ${LEGACY_PRODUCT_NAME}, then retry.`,
  });

/**
 * Keeps an upstream server from starting until the returned release runs: a read transaction on
 * its ownership lock blocks the exclusive one a server takes at startup, and reading never
 * writes the lock file. Without a lock file nothing would stop a server, so the copy refuses.
 */
const holdLegacyHome = (legacyHome: string) => {
  if (isPreLockServerRunning(legacyHome)) throw legacyRunningError(legacyHome);
  const lockPath = NodePath.join(legacyHome, STATE_DIR, OWNERSHIP_LOCK);
  if (!NodeFS.existsSync(lockPath)) {
    throw new DataHomeError({
      code: "copy-failed",
      detail: `${LEGACY_PRODUCT_NAME} in ${legacyHome} has no ${OWNERSHIP_LOCK}, so L3 Code cannot keep it from changing the data during a copy. Update ${LEGACY_PRODUCT_NAME}, start it once and quit it, then retry. Or use its data in place or start fresh. Nothing was copied.`,
    });
  }
  let db: NodeSqlite.DatabaseSync | undefined;
  try {
    db = new NodeSqlite.DatabaseSync(lockPath, { readOnly: true, timeout: 0 });
    db.exec("BEGIN");
    db.prepare("SELECT 1 FROM sqlite_schema").get();
  } catch (cause) {
    db?.close();
    if (isSqliteBusy(cause)) throw legacyRunningError(legacyHome);
    throw new DataHomeError({
      code: "copy-failed",
      detail: `Could not check whether ${LEGACY_PRODUCT_NAME} is running: ${cause instanceof Error ? cause.message : String(cause)}. Nothing was copied.`,
      cause,
    });
  }
  const lock = db;
  return () => lock.close();
};

/** A hot rollback journal means an interrupted write that only opening the database recovers. */
const refuseHotJournal = async (stateDir: string) => {
  for (const name of [DATABASE, LEGACY_DATABASE]) {
    if (await exists(NodePath.join(stateDir, `${name}-journal`))) {
      throw new DataHomeError({
        code: "copy-failed",
        detail: `${NodePath.join(stateDir, name)} has an unfinished write. Start ${LEGACY_PRODUCT_NAME} once and quit it, then retry. Nothing was copied.`,
      });
    }
  }
};

const requireLegacyHome = (legacyHome: string) => {
  if (!hasLegacyData(legacyHome)) {
    throw new DataHomeError({
      code: "no-legacy-data",
      detail: `No ${LEGACY_PRODUCT_NAME} data in ${legacyHome}.`,
    });
  }
  if (isLegacyServerRunning(legacyHome)) throw legacyRunningError(legacyHome);
};

/** Points L3 at the upstream home. The server's ownership lock keeps the two apps apart after this. */
export const useLegacyInPlace = (input: DataHomeInput, options?: ChoiceOptions) =>
  withChoiceLock(input.homeDirectory, () => {
    if (alreadyChosen(input, options)) return;
    const legacyHome = resolveLegacyHome(input);
    requireLegacyHome(legacyHome);
    writeDataSource(input.homeDirectory, IN_PLACE_MODE, legacyHome);
  });

/** Points L3 at its own home, keeping whatever it already holds except an unfinished copy. */
export const useOwnHome = (input: DataHomeInput, options?: ChoiceOptions) =>
  withChoiceLock(input.homeDirectory, () => {
    if (alreadyChosen(input, options)) return;
    // Under the lock an incomplete marker can only be a crashed copy's, never a live one's.
    discardIncompleteImport(defaultL3Home(input.homeDirectory));
    writeDataSource(input.homeDirectory, "l3", resolveLegacyHome(input));
  });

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

interface CopiedFile {
  readonly path: string;
  readonly stat: NodeFS.Stats;
}

const isInside = (root: string, path: string) =>
  path === root || path.startsWith(`${root}${NodePath.sep}`);

/**
 * Copies regular files and folders, following links so the copy shares nothing with the
 * source. A sensitive entry may only link inside `root`; anything else fails the copy.
 */
const copyTree = async (
  source: string,
  destination: string,
  context: {
    readonly root: string;
    readonly sensitive: boolean;
    readonly ancestors: ReadonlyArray<string>;
    readonly copied: Array<CopiedFile>;
  },
): Promise<void> => {
  const link = await NodeFSP.lstat(source);
  const real = await NodeFSP.realpath(source);
  if (link.isSymbolicLink() && context.sensitive && !isInside(context.root, real)) {
    throw new Error(
      `${source} links to ${real}, outside ${context.root}. L3 Code copies secrets, the database and settings only as real files. Replace the link with the files it points to, then retry`,
    );
  }
  const stat = link.isSymbolicLink() ? await NodeFSP.stat(real) : link;
  if (stat.isDirectory()) {
    if (context.ancestors.includes(real)) {
      throw new Error(`${source} links to a folder that contains it`);
    }
    await NodeFSP.mkdir(destination, { mode: 0o700 });
    for (const entry of await NodeFSP.readdir(source)) {
      await copyTree(NodePath.join(source, entry), NodePath.join(destination, entry), {
        ...context,
        ancestors: [...context.ancestors, real],
      });
    }
    return;
  }
  // Sockets, pipes and devices are runtime state, never data.
  if (!stat.isFile()) return;
  await NodeFSP.copyFile(real, destination, NodeFS.constants.COPYFILE_EXCL);
  context.copied.push({ path: real, stat });
};

/** Which database files exist now: a server that opens or closes it adds or removes sidecars. */
const sqliteEntries = async (stateDir: string) => {
  const present: Array<string> = [];
  for (const name of WATCHED_SQLITE_ENTRIES) {
    if (await exists(NodePath.join(stateDir, name))) present.push(name);
  }
  return present.join("\n");
};

/** The source must not change while it is copied, or the copy may mix two states. */
const assertUnchanged = async (copied: ReadonlyArray<CopiedFile>) => {
  for (const { path, stat } of copied) {
    const now = await NodeFSP.stat(path).catch(() => undefined);
    if (
      now === undefined ||
      now.ino !== stat.ino ||
      now.size !== stat.size ||
      now.mtimeMs !== stat.mtimeMs
    ) {
      throw new Error(`${path} changed while it was copied. Quit every app using it, then retry`);
    }
  }
};

// The copy holds secrets and history: owner-only, whatever the source or the umask allowed.
const makePrivate = async (path: string): Promise<void> => {
  const stat = await NodeFSP.lstat(path);
  if (stat.isDirectory()) {
    await NodeFSP.chmod(path, 0o700);
    for (const entry of await NodeFSP.readdir(path)) {
      await makePrivate(NodePath.join(path, entry));
    }
    return;
  }
  await NodeFSP.chmod(path, 0o600);
};

// Opens only the copy: a read-only open of the live WAL database could create -shm beside it.
const settleCopiedDatabase = (databasePath: string) => {
  const db = new NodeSqlite.DatabaseSync(databasePath);
  try {
    const pairingLinks = db
      .prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'auth_pairing_links'")
      .get();
    if (pairingLinks !== undefined) {
      db.exec(
        "PRAGMA secure_delete = ON; DELETE FROM auth_pairing_links WHERE consumed_at IS NULL",
      );
    }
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
 * Copies the upstream home's data into `~/.l3` and records the choice, reading the upstream home
 * only while its server cannot start. Publishes under an incomplete-import marker, so a failed
 * or interrupted copy is never adopted. Skips runtime state and repository-registered worktrees.
 */
export const copyLegacyHome = async (
  input: DataHomeInput,
  options?: ChoiceOptions,
): Promise<void> =>
  withChoiceLock(input.homeDirectory, () =>
    alreadyChosen(input, options) ? undefined : copyLegacyHomeLocked(input),
  );

const copyLegacyHomeLocked = async (input: DataHomeInput) => {
  const legacyHome = resolveLegacyHome(input);
  const l3Home = defaultL3Home(input.homeDirectory);
  if (!hasLegacyData(legacyHome)) {
    throw new DataHomeError({
      code: "no-legacy-data",
      detail: `No ${LEGACY_PRODUCT_NAME} data in ${legacyHome}.`,
    });
  }
  discardIncompleteImport(l3Home);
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
  const release = holdLegacyHome(legacyHome);
  const marker = NodePath.join(l3Home, IMPORT_INCOMPLETE);
  let staging: string | undefined;
  // Only what this copy published is rolled back.
  const published: Array<string> = [];
  try {
    await NodeFSP.mkdir(l3Home, { recursive: true });
    await removeAbandonedImports(l3Home);
    staging = await NodeFSP.mkdtemp(NodePath.join(l3Home, `${IMPORT_PREFIX}${process.pid}-`));
    const source = NodePath.join(legacyHome, STATE_DIR);
    await refuseHotJournal(source);
    const root = await NodeFSP.realpath(source);
    const copied: Array<CopiedFile> = [];
    const entriesBefore = await sqliteEntries(source);
    const stagedState = NodePath.join(staging, STATE_DIR);
    await NodeFSP.mkdir(stagedState, { mode: 0o700 });
    // The server imports a V1 database itself when no V2 database exists.
    const database = (await exists(NodePath.join(source, DATABASE))) ? DATABASE : LEGACY_DATABASE;
    for (const name of [
      ...SQLITE_SUFFIXES.map((suffix) => `${database}${suffix}`),
      ...COPIED_FILES,
      ...COPIED_DIRECTORIES,
    ]) {
      if (!(await exists(NodePath.join(source, name)))) continue;
      await copyTree(NodePath.join(source, name), NodePath.join(stagedState, name), {
        root,
        sensitive: SENSITIVE_ENTRIES.has(name),
        ancestors: [],
        copied,
      });
    }
    const legacyWorkflows = NodePath.join(legacyHome, "workflows");
    const stagedWorkflows = NodePath.join(staging, "workflows");
    const hasWorkflows = await exists(legacyWorkflows);
    if (hasWorkflows) {
      await copyTree(legacyWorkflows, stagedWorkflows, {
        root: await NodeFSP.realpath(legacyWorkflows),
        sensitive: false,
        ancestors: [],
        copied,
      });
    }
    await assertUnchanged(copied);
    if ((await sqliteEntries(source)) !== entriesBefore) {
      throw new Error(
        `The ${LEGACY_PRODUCT_NAME} database in ${source} changed while it was copied. Quit every app using it, then retry`,
      );
    }
    await makePrivate(stagedState);
    if (hasWorkflows) await makePrivate(stagedWorkflows);
    settleCopiedDatabase(NodePath.join(stagedState, database));

    await NodeFSP.writeFile(marker, "", { mode: 0o600, flag: "wx" });
    published.push(marker);
    await NodeFSP.rename(stagedState, stateDestination);
    published.push(stateDestination);
    if (hasWorkflows) {
      await NodeFSP.rename(stagedWorkflows, workflowsDestination);
      published.push(workflowsDestination);
    }
    // From here the data is complete: a crash before the pointer is written adopts the copy.
    await NodeFSP.rm(marker);
    writeDataSource(input.homeDirectory, "l3", legacyHome);
  } catch (cause) {
    // The marker goes last, so a crash mid-rollback still leaves an unadoptable import.
    for (const path of [...published].reverse()) {
      await NodeFSP.rm(path, { recursive: true, force: true });
    }
    throw isDataHomeError(cause)
      ? cause
      : new DataHomeError({
          code: "copy-failed",
          detail: `Could not copy ${LEGACY_PRODUCT_NAME} data: ${cause instanceof Error ? cause.message : String(cause)}. ${legacyHome} was not changed, and L3 Code still has no data in ${stateDestination}.`,
          cause,
        });
  } finally {
    release();
    if (staging !== undefined) await NodeFSP.rm(staging, { recursive: true, force: true });
  }
};
