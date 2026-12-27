// oxlint-disable effecttsgo/node-builtin-import -- Synchronous fingerprint and session identifiers.
import * as NodeCrypto from "node:crypto";

import type { McpStdioTransport } from "@t3tools/contracts/agentTools";
import type { McpProviderSessionConfig } from "@t3tools/provider-core/server/mcpSession";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import { Catalog, type Connect, makeStdioRoute, type StdioServer } from "./StdioMcp.ts";

const stringify = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const decodeCatalog = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      time: Schema.Number,
      revision: Schema.optionalKey(Schema.String),
      catalog: Catalog,
    }),
  ),
);

// Claude Code’s MCP_DISCOVERY_CACHE_MAX_STALE_S default.
export const catalogMaxAgeMs = 4 * 60 * 60_000;
// Claude Code's MCP_DISCOVERY_CACHE_TTL_S default.
const refreshMs = 15 * 60_000;
const catalogWrites = Semaphore.makeUnsafe(1);

function catalogTtl(catalog: typeof Catalog.Type) {
  const results = [catalog.handshake, ...Object.values(catalog.pages).map((page) => page.result)];
  const hints = results.flatMap((result) =>
    Predicate.isReadonlyObject(result) && typeof result.ttlMs === "number" ? [result.ttlMs] : [],
  );
  return hints.length ? Math.max(refreshMs, Math.min(...hints)) : refreshMs;
}

const credentialUrl = /^[a-z][\w+.-]*:\/\/[^/]*@/i;
const trivialEnvValue = /^(?:0|1|true|false|trace|debug|info|warn|error|off)$/i;
const credentialName =
  /(?:TOKEN|KEY|PASSWORD|SECRET|AUTH|AUTHORIZATION|AUTH_CONFIG|DATABASE_URL|CONNECTION_STRING|DSN)$/i;
const volatileName =
  /^(?:PWD|OLDPWD|SHLVL|_|JOURNAL_STREAM|INVOCATION_ID|SYSTEMD_EXEC_PID|T3CODE_(?:THREAD_ID|PROVIDER_SESSION_ID|CLAUDE_CLI)|CLAUDE_PROJECT_DIR|CLAUDE_CODE_(?:SESSION_ID|TASK_LIST_ID|PROMPT_CACHE_TTL|RESUME_REASON|RESUME_INTERRUPTED_TURN)|MCP_CONNECTION_NONBLOCKING)$/i;

/** The variables a server's tools can depend on, for a key that threads with equal ones share. */
export const lastingVariables = (environment: NodeJS.ProcessEnv) =>
  Object.keys(environment)
    .filter((key) => !volatileName.test(key) && environment[key] !== undefined)
    .sort()
    .map((key) => [key, environment[key]]);

export const digest = (value: unknown) =>
  NodeCrypto.createHash("sha256").update(stringify(value)).digest("hex");

/** A route that answers from the tool list an earlier session saved, and saves what this one learns. */
export const openCatalogRoute = Effect.fn("StdioCatalog.openCatalogRoute")(function* (input: {
  readonly server: StdioServer;
  readonly session: McpProviderSessionConfig;
  readonly directory: string;
  readonly environment: NodeJS.ProcessEnv;
  /** What else the list depends on, such as the provider instance and the project. */
  readonly key: ReadonlyArray<string | undefined>;
  readonly connect: Connect;
  readonly startupMs?: number;
}) {
  const { server, session, directory, environment, connect } = input;
  const { name, transport } = server;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const now = yield* Clock.currentTimeMillis;
  const runFork = Effect.runForkWith(yield* Effect.context<never>());
  const ensureDirectory = fs.makeDirectory(directory, { recursive: true, mode: 0o700 });
  // Account, backend and tool selection can depend on arbitrary inherited variables.
  const hash = digest([...input.key, lastingVariables(environment), name, transport]);
  const file = path.join(directory, hash);
  const stale = file + ".stale";
  const readMarker = fs.readFileString(stale).pipe(Effect.orElseSucceed(() => undefined));
  let marker = yield* readMarker;
  const readCatalog = fs.readFileString(file).pipe(
    Effect.flatMap(decodeCatalog),
    Effect.orElseSucceed(() => undefined),
  );
  const saved = yield* readCatalog;
  const age = saved ? now - saved.time : Infinity;
  const catalog =
    marker === undefined &&
    age < catalogMaxAgeMs &&
    !Object.values(saved?.catalog.pages ?? {}).some(
      ({ result }) =>
        Predicate.isReadonlyObject(result) &&
        (result.nextCursor || (Array.isArray(result.tools) && !result.tools.length)),
    )
      ? saved?.catalog
      : undefined;
  let revision = saved?.revision;
  // A newer session can save a change and clear its marker before our reply arrives.
  const current = Effect.fn("StdioCatalog.current")(function* (expected: string | undefined) {
    return (yield* readMarker) === expected && (yield* readCatalog)?.revision === revision;
  });
  const forget = Effect.gen(function* () {
    if (yield* current(marker)) {
      yield* fs.remove(file);
      revision = undefined;
    }
  }).pipe(catalogWrites.withPermits(1), Effect.ignore);
  let savedTime = saved?.time;
  const save = Effect.fn("StdioCatalog.save")(function* (
    catalog: typeof Catalog.Type,
    expected: string | undefined,
    complete: boolean,
  ) {
    if (!(yield* current(expected))) return yield* Effect.fail("superseded catalog");
    const time = complete || savedTime === undefined ? yield* Clock.currentTimeMillis : savedTime;
    const next = NodeCrypto.randomUUID();
    const text = stringify({ time, revision: next, catalog });
    if (exposesSecret(text, transport, environment, session)) {
      yield* fs.remove(file, { force: true });
      revision = undefined;
      return yield* Effect.fail("sensitive catalog");
    }
    yield* ensureDirectory;
    const temp = file + "." + next;
    yield* fs.writeFileString(temp, text, { mode: 0o600, flag: "wx" });
    yield* fs.rename(temp, file);
    savedTime = time;
    revision = next;
    if (expected !== undefined && (yield* readMarker) === expected) {
      yield* fs.remove(stale, { force: true });
      if (marker === expected) marker = undefined;
    }
  }, catalogWrites.withPermits(1));
  return yield* makeStdioRoute(
    server,
    (push) =>
      connect((event) => {
        if (event.method?.endsWith("/list_changed")) {
          marker = NodeCrypto.randomUUID();
          runFork(
            ensureDirectory.pipe(
              Effect.andThen(fs.writeFileString(stale, marker, { mode: 0o600 })),
              catalogWrites.withPermits(1),
              Effect.ignore,
            ),
          );
        }
        push(event);
      }),
    catalog,
    () => NodeCrypto.randomUUID(),
    forget,
    input.startupMs,
    (value, complete) => save(value, marker, complete),
    !catalog || age >= catalogTtl(catalog),
  );
});

function exposesSecret(
  text: string,
  transport: McpStdioTransport,
  env: NodeJS.ProcessEnv,
  session: McpProviderSessionConfig,
) {
  const secrets = [
    ...transport.args.flatMap((arg, i, args) => {
      const header =
        arg === "--header" ? args[i + 1] : arg.startsWith("--header=") ? arg.slice(9) : undefined;
      if (header) {
        const value = header.replace(/^[^:]*:\s*/, "");
        return [value, value.replace(/^Bearer /i, "")];
      }
      const value = arg.replace(/^--?[^=]+=/, "");
      const assignment = /^([A-Za-z_][A-Za-z_0-9]*)=(.+)$/.exec(value);
      if (assignment && credentialName.test(assignment[1]!)) return [assignment[2]];
      const flag =
        /^--?(?:[^=]*(?:key|token|password|secret|auth|authorization|bearer|pat)|k)(?:=(.*))?$/i.exec(
          arg,
        );
      return flag ? [flag[1] ?? args[i + 1]] : credentialUrl.test(value) ? [value] : [];
    }),
    session.authorizationHeader.replace(/^Bearer /, ""),
    env.CLAUDE_CODE_SESSION_ID,
    ...(session.tools?.servers.flatMap((s) =>
      s.transport.type === "http"
        ? s.transport.headers.flatMap(({ value }) => [value, value.replace(/^Bearer /i, "")])
        : [],
    ) ?? []),
    ...transport.env.flatMap(({ value, sensitive }) =>
      trivialEnvValue.test(value) || (!sensitive && /^[a-z]{1,12}$/i.test(value)) ? [] : [value],
    ),
    ...Object.entries(env).flatMap(([key, s]) =>
      s && !trivialEnvValue.test(s) && (credentialName.test(key) || credentialUrl.test(s))
        ? [s]
        : [],
    ),
  ];
  return secrets.some((s) => s && text.includes(JSON.stringify(s).slice(1, -1)));
}
