import * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";

import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { protoFields } from "./AntigravityConfig.ts";
import { antigravityManagedPath, antigravityProfileRoot } from "./AntigravityProfilePaths.ts";

const isNativeSessionId = Schema.is(Schema.String.check(Schema.isUUID(4)));
const decodeSessionMetadata = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Struct({ cwd: Schema.String })),
);

// Field numbers from the runtime's TrajectoryMetadata proto in trajectory_metadata_blob.
const TRAJECTORY_WORKSPACES = 1;
const WORKSPACE_URI = 1;
const TRAJECTORY_AGENT = 4;
const AGENT_NAME = 1;
const TRAJECTORY_SESSION_ID = 6;
const TRAJECTORY_WORKSPACE_URIS = 7;
const MAX_METADATA_BLOB_BYTES = 1024 * 1024;
const SQLITE_BUSY = 5;
const SQLITE_LOCKED = 6;
const SESSION_AGENT_LOCK_RETRY_ATTEMPTS = 4;
const SESSION_AGENT_LOCK_RETRY_DELAY_MS = 50;

const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

function isSqliteBusyError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  if ("errcode" in error && typeof error.errcode === "number") {
    const primary = error.errcode & 0xff;
    if (primary === SQLITE_BUSY || primary === SQLITE_LOCKED) return true;
  }
  const detail =
    ("errstr" in error && typeof error.errstr === "string" ? error.errstr : "") +
    " " +
    ("message" in error && typeof error.message === "string" ? error.message : "");
  return /database (?:table )?is (?:locked|busy)/i.test(detail);
}

interface DecodedTrajectoryMetadata {
  readonly sessionId: string | undefined;
  readonly workspaceUris: ReadonlyArray<string>;
  readonly agentName: string | null;
}

function decodeTrajectoryMetadata(blob: Uint8Array): DecodedTrajectoryMetadata | undefined {
  try {
    let sessionId: string | undefined;
    let agentName: string | null = null;
    const workspaceUris: Array<string> = [];
    for (const [field, value] of protoFields(blob)) {
      if (field === TRAJECTORY_SESSION_ID && sessionId === undefined) {
        const decoded = utf8Decoder.decode(value).trim();
        if (decoded.length > 0) sessionId = decoded;
      } else if (field === TRAJECTORY_AGENT && agentName === null) {
        for (const [nestedField, nestedValue] of protoFields(value)) {
          if (nestedField !== AGENT_NAME) continue;
          const decoded = utf8Decoder.decode(nestedValue).trim();
          if (decoded.length > 0) {
            agentName = decoded;
            break;
          }
        }
      } else if (field === TRAJECTORY_WORKSPACES) {
        for (const [nestedField, nestedValue] of protoFields(value)) {
          if (nestedField !== WORKSPACE_URI) continue;
          const uri = utf8Decoder.decode(nestedValue).trim();
          if (uri.length > 0) workspaceUris.push(uri);
        }
      } else if (field === TRAJECTORY_WORKSPACE_URIS) {
        const uri = utf8Decoder.decode(value).trim();
        if (uri.length > 0) workspaceUris.push(uri);
      }
    }
    return { sessionId, workspaceUris, agentName };
  } catch {
    return undefined;
  }
}

type ReadDatabaseMetadataResult =
  | { readonly status: "missing" }
  | { readonly status: "locked" }
  | { readonly status: "unreadable" }
  | { readonly status: "found"; readonly metadata: DecodedTrajectoryMetadata };

async function readDatabaseMetadata(
  profileDirectory: string,
  sessionId: string,
): Promise<ReadDatabaseMetadataResult> {
  const profileRoot = await antigravityProfileRoot(profileDirectory);
  if (profileRoot === undefined) return { status: "missing" };
  const databasePath = (
    await antigravityManagedPath(
      profileRoot,
      ["antigravity-acp", "conversations", `${sessionId}.db`],
      "file",
    )
  )?.path;
  if (databasePath === undefined) return { status: "missing" };

  let database: NodeSqlite.DatabaseSync | undefined;
  try {
    database = new NodeSqlite.DatabaseSync(databasePath, { readOnly: true });
    database.exec("PRAGMA busy_timeout = 100");
    const rows = database
      .prepare("SELECT data FROM trajectory_metadata_blob WHERE length(data) <= ? LIMIT 2")
      .all(MAX_METADATA_BLOB_BYTES);
    if (rows.length !== 1) return { status: "unreadable" };
    const row = rows[0];
    if (
      row === null ||
      typeof row !== "object" ||
      !("data" in row) ||
      !(row.data instanceof Uint8Array)
    ) {
      return { status: "unreadable" };
    }
    const metadata = decodeTrajectoryMetadata(row.data);
    if (
      metadata === undefined ||
      (metadata.sessionId !== undefined && metadata.sessionId !== sessionId)
    ) {
      return { status: "unreadable" };
    }
    return { status: "found", metadata };
  } catch (error) {
    return isSqliteBusyError(error) ? { status: "locked" } : { status: "unreadable" };
  } finally {
    database?.close();
  }
}

async function readDatabaseWorkspacePaths(
  profileDirectory: string,
  sessionId: string,
): Promise<ReadonlyArray<string> | undefined> {
  const result = await readDatabaseMetadata(profileDirectory, sessionId);
  if (result.status !== "found" || result.metadata.workspaceUris.length === 0) return undefined;
  try {
    return result.metadata.workspaceUris.map((uri) => NodeURL.fileURLToPath(uri));
  } catch {
    return undefined;
  }
}

export type AntigravitySessionAgentRecord =
  | { readonly status: "found"; readonly agentName: string | null }
  | { readonly status: "unreadable" }
  | { readonly status: "missing" };

/**
 * Reads the custom agent bound to a stored Antigravity session (`null` when the session uses
 * agy's default agent). `session/resume` ignores `--agent`, so role changes need this check.
 */
export const readAntigravitySessionAgent = Effect.fn("readAntigravitySessionAgent")(
  function* (input: {
    readonly profileDirectory: string;
    readonly sessionId: string;
  }): Effect.fn.Return<AntigravitySessionAgentRecord, never, FileSystem.FileSystem | Path.Path> {
    if (!isNativeSessionId(input.sessionId)) return { status: "missing" };
    let result = yield* Effect.promise(() =>
      readDatabaseMetadata(input.profileDirectory, input.sessionId),
    );
    for (
      let attempt = 0;
      attempt < SESSION_AGENT_LOCK_RETRY_ATTEMPTS && result.status === "locked";
      attempt += 1
    ) {
      yield* Effect.sleep(`${SESSION_AGENT_LOCK_RETRY_DELAY_MS} millis`);
      result = yield* Effect.promise(() =>
        readDatabaseMetadata(input.profileDirectory, input.sessionId),
      );
    }
    if (result.status === "found") {
      return { status: "found", agentName: result.metadata.agentName };
    }
    if (result.status === "unreadable" || result.status === "locked") {
      return { status: "unreadable" };
    }
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const legacyMeta = path.join(
      input.profileDirectory,
      "antigravity-acp",
      "conversations",
      `${input.sessionId}.meta`,
    );
    return (yield* fs.exists(legacyMeta).pipe(Effect.orElseSucceed(() => false)))
      ? { status: "found", agentName: null }
      : { status: "missing" };
  },
);

// The runtime may store the resolved path (macOS `/var` -> `/private/var`) or another drive-letter case.
const pathKey = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  target: string,
) {
  const resolved = yield* fs
    .realPath(target)
    .pipe(Effect.orElseSucceed(() => path.resolve(target)));
  return path.sep === "\\" ? resolved.toLowerCase() : resolved;
});

/**
 * Whether `cwd` is every (or, with `some`, one) workspace the runtime recorded for the native
 * session; `undefined` when it recorded none we can read.
 */
const sessionWorkspaceMatches = Effect.fnUntraced(function* (input: {
  readonly profileDirectory: string;
  readonly sessionId: string;
  readonly cwd: string;
  readonly some?: boolean;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const base = path.join(
    input.profileDirectory,
    "antigravity-acp",
    "conversations",
    input.sessionId,
  );
  if (yield* fs.exists(`${base}.meta`)) {
    const metadata = yield* fs
      .readFileString(`${base}.meta`)
      .pipe(Effect.flatMap(decodeSessionMetadata));
    return metadata.cwd === input.cwd;
  }
  // Antigravity CLI 1.5+ writes no `.meta` sidecar; workspace URIs live in the session DB.
  const workspacePaths = yield* Effect.promise(() =>
    readDatabaseWorkspacePaths(input.profileDirectory, input.sessionId),
  );
  if (workspacePaths === undefined || workspacePaths.length === 0) return undefined;
  const cwdKey = yield* pathKey(fs, path, input.cwd);
  for (const workspacePath of workspacePaths) {
    const matches = (yield* pathKey(fs, path, workspacePath)) === cwdKey;
    if (matches === (input.some === true)) return matches;
  }
  return input.some !== true;
});

/**
 * The runtime binds a session's workspace at session/new and ignores the cwd sent with
 * session/resume, so a session recorded for another workspace cannot be resumed in `cwd`.
 */
export const antigravitySessionBelongsToOtherWorkspace = (input: {
  readonly profileDirectory: string;
  readonly sessionId: string;
  readonly cwd: string;
}) =>
  isNativeSessionId(input.sessionId)
    ? sessionWorkspaceMatches({ ...input, some: true }).pipe(
        Effect.map((matches) => matches === false),
        Effect.orElseSucceed(() => false),
      )
    : Effect.succeed(false);

/** Call after the process closes. The unique temporary cwd proves which session we own. */
export const removeAntigravitySessionFiles = Effect.fn("removeAntigravitySessionFiles")(
  function* (input: {
    readonly profileDirectory: string;
    readonly sessionId: string | undefined;
    readonly cwd: string;
  }) {
    const { sessionId } = input;
    if (sessionId === undefined || !isNativeSessionId(sessionId)) {
      return;
    }
    if ((yield* sessionWorkspaceMatches({ ...input, sessionId })) !== true) {
      return;
    }
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const acpDirectory = path.join(input.profileDirectory, "antigravity-acp");
    const base = path.join(acpDirectory, "conversations", sessionId);

    for (const suffix of [".db", ".db-wal", ".db-shm", ".db-journal", ".meta"]) {
      yield* fs.remove(`${base}${suffix}`, { force: true });
    }
    yield* fs.remove(path.join(acpDirectory, "brain", sessionId), {
      recursive: true,
      force: true,
    });
    yield* fs.remove(path.join(acpDirectory, "annotations", `${sessionId}.pbtxt`), {
      force: true,
    });
  },
  Effect.catch(() => Effect.logWarning("Could not remove temporary Antigravity session files.")),
);

const warnRuntimeTempLeftovers = Effect.logWarning(
  "Could not remove leftover Antigravity runtime temp files.",
);

/**
 * Sweep only private runtimes before launch; Windows does not protect live extracted data files from deletion.
 * Moves leftovers aside and returns their slow deletion (seconds on Windows) to run off the startup path.
 */
export const retireAntigravityRuntimeTempDirs = Effect.fn("retireAntigravityRuntimeTempDirs")(
  function* (tempDirectory: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const parent = path.dirname(tempDirectory);
    const prefix = `${path.basename(tempDirectory)}.old-`;
    if (yield* fs.exists(tempDirectory)) {
      yield* fs.makeTempDirectory({ directory: parent, prefix }).pipe(
        Effect.flatMap((retired) => fs.rename(tempDirectory, path.join(retired, "runtime"))),
        Effect.catch(() => fs.remove(tempDirectory, { recursive: true, force: true })),
      );
    }
    const entries = yield* fs.readDirectory(parent).pipe(Effect.orElseSucceed(() => []));
    return Effect.forEach(
      entries.filter((entry) => entry.startsWith(prefix)),
      (entry) =>
        fs
          .remove(path.join(parent, entry), { recursive: true, force: true })
          .pipe(Effect.catch(() => warnRuntimeTempLeftovers)),
      { discard: true },
    );
  },
  Effect.catch(() => warnRuntimeTempLeftovers.pipe(Effect.as(Effect.void))),
);
