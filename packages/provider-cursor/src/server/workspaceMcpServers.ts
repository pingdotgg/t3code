// The SDK leaves editor variables literal; agent-level stdio clients take precedence.
import type { McpServerConfig } from "@cursor/sdk";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";
import { spawnAndCollect } from "@t3tools/provider-core/server/snapshotProbe";
import { parse as parseJsonc, type ParseError } from "jsonc-parser";
import * as HostProcess from "@t3tools/shared/HostProcess";

// The SDK's own placeholder grammar: `${env:NAME}`, `${NAME}` and `${NAME:-default}`.
const PLACEHOLDER_PATTERN = /\$\{(?:env:([A-Za-z_][A-Za-z0-9_]*)|([^:}]+)(?::-([^}]*))?)\}/g;
const WORKSPACE_VARIABLE_PATTERN =
  /\$\{(?:workspaceFolder|workspaceFolderBasename|userHome|pathSeparator|\/)\}/;
const WORKSPACE_PATH_PATTERN = /^\$\{(?:workspaceFolder|userHome)\}[\\/]/;
// These exit when their script argument is missing; other arguments may be labels a server ignores.
const SCRIPT_INTERPRETERS = new Set(["node", "bun", "tsx", "python", "python3"]);

const StringRecord = Schema.Record(Schema.String, Schema.String);
const CursorMcpFile = Schema.Struct({
  mcpServers: Schema.Record(
    Schema.String,
    Schema.Union([
      Schema.Struct({
        type: Schema.optional(Schema.Literal("stdio")),
        command: Schema.String,
        args: Schema.optional(Schema.Array(Schema.String)),
        env: Schema.optional(StringRecord),
        cwd: Schema.optional(Schema.String),
        startupTimeoutSec: Schema.optional(Schema.Number),
        skills: Schema.optional(Schema.Literals(["approve", "auto", "disabled"])),
      }),
      Schema.Struct({
        type: Schema.optional(Schema.Literals(["http", "sse"])),
        url: Schema.String,
      }),
    ]),
  ),
});
const decodeCursorMcpFile = Schema.decodeUnknownOption(CursorMcpFile);
const decodeDisabledServers = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Array(Schema.String)),
);

function expand<A>(value: A, resolve: (text: string) => string): A {
  if (typeof value === "string") return resolve(value) as A;
  if (Array.isArray(value)) return value.map((item: unknown) => expand(item, resolve)) as A;
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, expand(item, resolve)]),
    ) as A;
  }
  return value;
}

/**
 * What a stdio MCP server needs to tie its calls to the T3 thread that made them. The SDK starts
 * these servers with a handful of inherited variables, so the worker's own are not enough.
 */
export function cursorMcpThreadEnvironment(
  threadId: string,
  environment: NodeJS.ProcessEnv,
): Record<string, string> {
  const cliPath = environment.T3CODE_CLI_PATH;
  return {
    ...(cliPath ? { T3CODE_CLI_PATH: cliPath } : {}),
    // PortScanner.AGENT_THREAD_ENV, as a literal because this package cannot reach apps/server.
    T3CODE_THREAD_ID: threadId,
  };
}

// An inline config has no envFile or enabledTools, so these servers stay with the SDK.
function inlineDropsFields(server: unknown): boolean {
  return (
    typeof server === "object" &&
    server !== null &&
    ("envFile" in server || "enabledTools" in server)
  );
}

// Servers whose literal copy cannot start. Every other server keeps the SDK's own expansion.
function needsWorkspaceExpansion(server: unknown): boolean {
  if (typeof server !== "object" || server === null) return false;
  const { command, cwd, args } = server as Record<string, unknown>;
  return (
    [command, cwd].some(
      (text) => typeof text === "string" && WORKSPACE_VARIABLE_PATTERN.test(text),
    ) ||
    (typeof command === "string" &&
      SCRIPT_INTERPRETERS.has(command.replace(/^.*[\\/]/, "").replace(/\.exe$/i, "")) &&
      Array.isArray(args) &&
      typeof args[0] === "string" &&
      WORKSPACE_PATH_PATTERN.test(args[0]))
  );
}

/** Cursor's project slug, as `~/.cursor/projects/<slug>` names it. */
function cursorProjectSlug(projectRoot: string): string {
  return projectRoot
    .replace(/[^a-zA-Z0-9]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/**
 * The stdio servers of Cursor's `mcp.json` files, as inline servers of one thread. The SDK shares
 * the copy it starts itself between every agent in a folder, so that copy cannot carry a thread's
 * id; an inline server of the same name takes its place and is started for each run.
 */
export const cursorWorkspaceMcpServers = Effect.fn("cursorWorkspaceMcpServers")(function* (
  cwd: string,
  environment: NodeJS.ProcessEnv,
  options: {
    // The project file is the checkout's own; a restricted turn must not start its commands, nor
    // start a user's server inside the checkout, where a relative command would run its files.
    readonly includeProject: boolean;
    readonly threadId: string;
  },
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const readJsonc = (file: string) =>
    fileSystem.readFileString(file).pipe(
      Effect.map((contents): unknown => {
        const errors: ParseError[] = [];
        const value: unknown = parseJsonc(contents, errors, { allowTrailingComma: true });
        return errors.length === 0 ? value : null;
      }),
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.void,
      ),
    );

  const hostEnvironment = yield* HostProcess.Environment;
  const root = yield* spawnAndCollect(
    "git",
    ChildProcess.make("git", ["rev-parse", "--show-toplevel"], { cwd }),
  ).pipe(Effect.option);
  const projectRoot =
    Option.isSome(root) && root.value.code === 0 ? root.value.stdout.replace(/\n$/, "") : cwd;
  const userHome = yield* HostProcess.HomeDirectory;
  const cursorDataDirectory = hostEnvironment.CURSOR_DATA_DIR || path.join(userHome, ".cursor");
  const loadDisabled = fileSystem
    .readFileString(
      path.join(
        cursorDataDirectory,
        "projects",
        cursorProjectSlug(projectRoot),
        "mcp-disabled.json",
      ),
    )
    .pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed("[]"),
      ),
      Effect.flatMap(decodeDisabledServers),
      Effect.map((names) => new Set(names)),
    );
  let disabled: Set<string> | undefined;
  const variables = new Map([
    ["workspaceFolder", projectRoot],
    ["workspaceFolderBasename", path.basename(projectRoot)],
    ["userHome", userHome],
    ["pathSeparator", path.sep],
    ["/", path.sep],
  ]);
  // Without `workspace` this is the SDK's own expansion, which leaves editor variables literal.
  const resolveWith = (workspace: boolean) => (text: string) =>
    text.replace(
      PLACEHOLDER_PATTERN,
      (match, envName: string | undefined, name: string, fallback: string | undefined) =>
        (envName === undefined
          ? ((workspace ? variables.get(name) : undefined) ?? environment[name] ?? fallback)
          : (environment[envName] ?? (workspace ? "" : undefined))) ?? match,
    );
  const threadEnvironment = cursorMcpThreadEnvironment(options.threadId, environment);

  const seen = new Set<string>();
  const servers: Record<string, McpServerConfig> = {};
  for (const file of [
    ...(options.includeProject ? [path.join(projectRoot, ".cursor", "mcp.json")] : []),
    path.join(userHome, ".cursor", "mcp.json"),
  ]) {
    const contents = yield* readJsonc(file);
    // Like the SDK, expand before validating, so `"type": "${env:TYPE}"` is valid.
    const config = decodeCursorMcpFile(expand(contents, resolveWith(true)));
    if (Option.isNone(config)) continue;
    const literal = Option.getOrUndefined(
      decodeCursorMcpFile(expand(contents, resolveWith(false))),
    );
    const rawServers = (
      contents as {
        readonly mcpServers: Record<string, unknown>;
      }
    ).mcpServers;
    for (const name of Object.keys(config.value.mcpServers)) {
      if (seen.has(name)) continue;
      seen.add(name);
      // Plugin definitions take precedence in the SDK, which can see enabled plugins.
      if (name.startsWith("plugin-") || inlineDropsFields(rawServers[name])) continue;
      const workspace = needsWorkspaceExpansion(rawServers[name]);
      const server = (workspace ? config.value : literal)?.mcpServers[name];
      if (server === undefined || !("command" in server)) continue;
      disabled ??= yield* loadDisabled;
      if (disabled.has(name)) continue;
      const serverCwd =
        server.cwd ?? (workspace ? projectRoot : options.includeProject ? cwd : undefined);
      servers[name] = {
        ...server,
        env: { ...server.env, ...threadEnvironment },
        ...(serverCwd === undefined ? {} : { cwd: serverCwd }),
      } as McpServerConfig;
    }
  }
  return servers;
});
