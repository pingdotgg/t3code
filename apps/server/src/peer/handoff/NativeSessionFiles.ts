import {
  ClaudeSettings,
  CodexSettings,
  type OrchestratorMcpNativeSession,
  ProviderDriverKind,
  type ProviderInstanceId,
  type ThreadId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Encoding from "effect/encoding/Base64";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as NodeSqlite from "node:sqlite";

import * as ServerConfig from "../../config.ts";
import { resolveAntigravityInstanceDirectories } from "../../provider/antigravityAuthSupport.ts";
import { resolveClaudeHomePath } from "../../provider/Drivers/ClaudeHome.ts";
import { resolveCodexHomeLayout } from "../../provider/Drivers/CodexHomeLayout.ts";
import * as ServerSettings from "../../serverSettings.ts";

/** A provider's own session files could not be read here or written there. */
export class NativeSessionFilesError extends Schema.TaggedError<NativeSessionFilesError>()(
  "NativeSessionFilesError",
  { message: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {}

const decodeClaudeSettings = Schema.decodeEffect(ClaudeSettings);
const decodeCodexSettings = Schema.decodeEffect(CodexSettings);

const CLAUDE = ProviderDriverKind.make("claudeAgent");
const CODEX = ProviderDriverKind.make("codex");
const ANTIGRAVITY = ProviderDriverKind.make("antigravity");

/** The folders under a provider's home that a moved session may write to. */
const SESSION_ROOTS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  [CLAUDE, new Set(["projects", "tasks"])],
  [CODEX, new Set(["sessions"])],
  [ANTIGRAVITY, new Set(["conversations", "annotations", "brain"])],
]);

// Claude Code's own rule for a project folder: non-alphanumerics become "-", and a name past 200
// characters is cut there and suffixed with a 32-bit string hash of the path in base 36.
const claudeProjectFolder = (cwd: string) => {
  const sanitized = cwd.replace(/[^a-zA-Z0-9]/g, "-");
  if (sanitized.length <= 200) return sanitized;
  let hash = 0;
  for (let index = 0; index < cwd.length; index++) {
    hash = ((hash << 5) - hash + cwd.charCodeAt(index)) | 0;
  }
  return `${sanitized.slice(0, 200)}-${Math.abs(hash).toString(36)}`;
};

/** Every string in a JSON value that names `from` or a path under it, moved to `to`. */
const movePaths = (value: unknown, from: string, to: string): unknown => {
  if (typeof value === "string") {
    if (value === from) return to;
    return value.startsWith(`${from}/`) ? `${to}${value.slice(from.length)}` : value;
  }
  if (Array.isArray(value)) return value.map((entry) => movePaths(entry, from, to));
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, movePaths(entry, from, to)]),
    );
  }
  return value;
};

const moveJsonLines = (text: string, from: string, to: string) =>
  text
    .split("\n")
    .map((line) =>
      line.trim() === "" ? line : JSON.stringify(movePaths(JSON.parse(line), from, to)),
    )
    .join("\n");

/**
 * Reads and writes the files a provider keeps for one session, so a moved thread resumes that
 * session instead of starting one from its history. Claude Code, Codex and Antigravity keep
 * them in their home folder; other providers keep none this can move.
 */
export class NativeSessionFiles extends Context.Service<
  NativeSessionFiles,
  {
    /**
     * The session's files, or undefined when the instance's provider keeps none this can move
     * or no longer has this session. Either way the thread continues there from its history.
     */
    readonly collectOrUndefined: (input: {
      readonly providerInstanceId: ProviderInstanceId;
      readonly nativeId: string;
      readonly cwd: string;
      readonly threadId: ThreadId;
    }) => Effect.Effect<OrchestratorMcpNativeSession | undefined, NativeSessionFilesError>;
    /** Writes the session into this instance's home, for `threadId` working in `cwd`. */
    readonly install: (input: {
      readonly providerInstanceId: ProviderInstanceId;
      readonly session: OrchestratorMcpNativeSession;
      readonly cwd: string;
      readonly threadId: ThreadId;
    }) => Effect.Effect<void, NativeSessionFilesError>;
  }
>()("t3/peer/handoff/NativeSessionFiles") {}

const make = Effect.gen(function* () {
  const settings = yield* ServerSettings.ServerSettingsService;
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;

  const failed = (message: string) => (cause: unknown) =>
    new NativeSessionFilesError({ message, cause });

  /** The instance's driver and the home folder its sessions live under. */
  const homeOf = Effect.fn("NativeSessionFiles.homeOf")(function* (instanceId: ProviderInstanceId) {
    const current = yield* settings.getSettings.pipe(
      Effect.mapError(failed("Server settings could not be read.")),
    );
    // A default instance has no entry: its id names its driver.
    const instance = current.providerInstances[instanceId] ?? {
      driver: ProviderDriverKind.make(instanceId),
    };
    const hostEnvironment = yield* HostProcess.Environment;
    const environmentHome = (name: "CLAUDE_CONFIG_DIR" | "CODEX_HOME") => {
      const configured = instance.environment?.findLast(
        (variable) => variable.name === name,
      )?.value;
      return typeof configured === "string" ? configured : hostEnvironment[name];
    };
    const unreadable = failed(`The ${instanceId} provider's settings could not be read.`);
    switch (instance.driver) {
      case CLAUDE: {
        const claude = yield* decodeClaudeSettings(instance.config ?? {}).pipe(
          Effect.mapError(unreadable),
        );
        const configDir = environmentHome("CLAUDE_CONFIG_DIR");
        return {
          driver: instance.driver,
          home: yield* resolveClaudeHomePath(
            claude,
            configDir === undefined ? {} : { CLAUDE_CONFIG_DIR: configDir },
          ).pipe(Effect.provideService(Path.Path, path)),
        };
      }
      case CODEX: {
        const codex = yield* decodeCodexSettings(instance.config ?? {}).pipe(
          Effect.mapError(unreadable),
        );
        const codexHome = environmentHome("CODEX_HOME");
        const layout = yield* resolveCodexHomeLayout(
          codex.homePath.trim() === "" && codex.shadowHomePath.trim() === "" && codexHome?.trim()
            ? { ...codex, homePath: codexHome }
            : codex,
        ).pipe(Effect.provideService(Path.Path, path));
        return { driver: instance.driver, home: layout.sharedHomePath };
      }
      case ANTIGRAVITY: {
        const directories = yield* resolveAntigravityInstanceDirectories(
          config.stateDir,
          instanceId,
        ).pipe(
          Effect.provideService(Digest.Digest, digest),
          Effect.provideService(Path.Path, path),
        );
        return { driver: instance.driver, home: path.join(directories.profile, "antigravity-acp") };
      }
      default:
        return { driver: instance.driver, home: undefined };
    }
  });

  /** Every file under `directory`, as paths relative to `home`. */
  const filesUnder = (home: string, directory: string) =>
    fileSystem.exists(path.join(home, directory)).pipe(
      Effect.flatMap((exists) =>
        exists
          ? fileSystem.readDirectory(path.join(home, directory), { recursive: true }).pipe(
              Effect.flatMap((entries) =>
                Effect.filter(entries, (entry) =>
                  fileSystem
                    .stat(path.join(home, directory, entry))
                    .pipe(Effect.map((info) => info.type === "File")),
                ),
              ),
              Effect.map((entries) => entries.map((entry) => path.join(directory, entry))),
            )
          : Effect.succeed([]),
      ),
    );

  const read = (home: string, relative: string) =>
    fileSystem.readFile(path.join(home, relative)).pipe(
      Effect.map((bytes) => ({
        path: relative.split(path.sep).join("/"),
        contentBase64: Encoding.encode(bytes),
      })),
    );

  /** A consistent copy of a SQLite database the provider may hold open, WAL included. */
  const snapshotDatabase = (home: string, relative: string) =>
    Effect.scoped(
      Effect.gen(function* () {
        const temp = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-session-" });
        const copy = path.join(temp, "copy.db");
        yield* Effect.tryPromise({
          try: () => {
            const source = new NodeSqlite.DatabaseSync(path.join(home, relative), {
              readOnly: true,
            });
            return NodeSqlite.backup(source, copy).finally(() => source.close());
          },
          catch: failed(`The session database ${relative} could not be copied.`),
        });
        const bytes = yield* fileSystem.readFile(copy);
        return { path: relative.split(path.sep).join("/"), contentBase64: Encoding.encode(bytes) };
      }),
    );

  const collectOrUndefined: NativeSessionFiles["Service"]["collectOrUndefined"] = Effect.fn(
    "NativeSessionFiles.collect",
  )(function* (input) {
    const { driver, home } = yield* homeOf(input.providerInstanceId);
    if (home === undefined) return undefined;
    const collect = Effect.gen(function* () {
      switch (driver) {
        case CLAUDE: {
          // Claude finds a session by id in any project folder; it is named after the session's cwd.
          const folders = yield* fileSystem
            .readDirectory(path.join(home, "projects"))
            .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
          const folder = yield* Effect.findFirst(folders, (candidate) =>
            fileSystem.exists(path.join(home, "projects", candidate, `${input.nativeId}.jsonl`)),
          );
          if (folder._tag === "None") return undefined;
          const project = path.join("projects", folder.value);
          return [
            path.join(project, `${input.nativeId}.jsonl`),
            // Its subagents' transcripts and saved tool output, and T3's task list for the thread.
            ...(yield* filesUnder(home, path.join(project, input.nativeId))),
            ...(yield* filesUnder(home, path.join("tasks", input.threadId))),
          ];
        }
        case CODEX: {
          const sessions = yield* filesUnder(home, "sessions");
          const rollout = sessions.find((file) => {
            const name = path.basename(file);
            return (
              name.startsWith("rollout-") &&
              (name.endsWith(`${input.nativeId}.jsonl`) ||
                name.endsWith(`${input.nativeId}.jsonl.zst`))
            );
          });
          return rollout === undefined ? undefined : [rollout];
        }
        case ANTIGRAVITY: {
          const database = path.join("conversations", `${input.nativeId}.db`);
          if (!(yield* fileSystem.exists(path.join(home, database)))) return undefined;
          const annotation = path.join("annotations", `${input.nativeId}.pbtxt`);
          return [
            database,
            ...((yield* fileSystem.exists(path.join(home, annotation))) ? [annotation] : []),
            ...(yield* filesUnder(home, path.join("brain", input.nativeId))),
          ];
        }
        default:
          return undefined;
      }
    });
    const relatives = yield* collect.pipe(
      Effect.mapError(failed(`The thread's ${driver} session could not be read.`)),
    );
    if (relatives === undefined) return undefined;
    const files = yield* Effect.forEach(relatives, (relative) =>
      relative.endsWith(".db") && driver === ANTIGRAVITY
        ? snapshotDatabase(home, relative)
        : read(home, relative),
    ).pipe(Effect.mapError(failed(`The thread's ${driver} session could not be read.`)));
    return { driver, nativeId: input.nativeId, cwd: input.cwd, files };
  });

  const install: NativeSessionFiles["Service"]["install"] = Effect.fn("NativeSessionFiles.install")(
    function* (input) {
      const { driver, home } = yield* homeOf(input.providerInstanceId);
      const { session } = input;
      if (home === undefined || driver !== session.driver) {
        return yield* new NativeSessionFilesError({
          message: `The thread's ${session.driver} session cannot continue in ${input.providerInstanceId} here, which runs ${driver}.`,
        });
      }
      const roots = SESSION_ROOTS.get(driver)!;
      for (const file of session.files) {
        const segments = file.path.split("/");
        // A linked peer names these paths; keep every write inside the provider's own folders.
        if (
          !roots.has(segments[0]!) ||
          segments.length < 2 ||
          segments.some((segment) => segment === "" || segment === "." || segment === "..")
        ) {
          return yield* new NativeSessionFilesError({
            message: `The moved session names a file outside its provider's folders: ${file.path}`,
          });
        }
        if (driver === CLAUDE) {
          // The project folder is named after the cwd, and T3's task list after the thread.
          segments[1] =
            segments[0] === "projects" ? claudeProjectFolder(input.cwd) : String(input.threadId);
        }
        const bytes = yield* Effect.fromResult(Encoding.decode(file.contentBase64)).pipe(
          Effect.mapError(failed(`The moved session's file ${file.path} is not valid base64.`)),
        );
        const contents =
          driver === CLAUDE && file.path.endsWith(".jsonl")
            ? yield* Effect.try({
                try: () =>
                  new TextEncoder().encode(
                    moveJsonLines(new TextDecoder().decode(bytes), session.cwd, input.cwd),
                  ),
                catch: failed(`The moved session's transcript ${file.path} is not JSON lines.`),
              })
            : bytes;
        const target = path.join(home, ...segments);
        yield* fileSystem
          .makeDirectory(path.dirname(target), { recursive: true })
          .pipe(
            Effect.andThen(fileSystem.writeFile(target, contents)),
            Effect.mapError(failed(`The moved session could not be written to ${target}.`)),
          );
      }
    },
  );

  return NativeSessionFiles.of({ collectOrUndefined, install });
});

export const layer = Layer.effect(NativeSessionFiles, make);
