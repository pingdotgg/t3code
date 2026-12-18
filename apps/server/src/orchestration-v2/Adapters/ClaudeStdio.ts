// oxlint-disable effecttsgo/node-builtin-import -- Synchronous fingerprint and session identifiers at the SDK boundary.
import * as NodeCrypto from "node:crypto";

import {
  resolveSettings,
  type McpServerConfig,
  type Settings,
} from "@anthropic-ai/claude-agent-sdk";
import { mcpServerVariableRecord, type McpStdioTransport } from "@t3tools/contracts";
import type { McpProviderSessionConfig } from "@t3tools/provider-core/server/mcpSession";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import {
  Catalog,
  connectStdio,
  discoverStdio,
  makeStdioRoute,
  type StdioRoutes,
  type StdioServer,
} from "../../mcp/StdioMcp.ts";
import { expandEnvironmentReferences } from "../../mcp/mcpEnvironmentReferences.ts";
import * as LaunchedChild from "../../process/launchedChild.ts";
import * as SpawnWorker from "../../process/SpawnWorker.ts";
import { claudeLocalSettingsDirectory } from "../../provider/Drivers/ClaudeHome.ts";
import { claudeManagedSettingsPaths } from "../../provider/Drivers/ClaudeSkills.ts";
import type { ClaudeAgentSdkQueryOptions } from "./ClaudeAdapterSupport.ts";

const UserServer = Schema.Struct({
  type: Schema.optionalKey(Schema.Literal("stdio")),
  command: Schema.String,
  args: Schema.optionalKey(Schema.Array(Schema.String)),
  env: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
});
const Config = Schema.Struct({
  mcpServers: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  disabledMcpServers: Schema.optionalKey(Schema.Array(Schema.String)),
});
const isUserServer = Schema.is(UserServer);
const decodeSettings = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.StructWithRest(
      Schema.Struct({
        env: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
      }),
      [Schema.Record(Schema.String, Schema.Unknown)],
    ),
  ),
);
const decodeConfig = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      ...Config.fields,
      projects: Schema.optionalKey(Schema.Record(Schema.String, Config)),
    }),
  ),
);
const stringify = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const decodeCatalog = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ time: Schema.Number, catalog: Schema.NullOr(Catalog) })),
);

// Claude Code's MCP_DISCOVERY_CACHE_TTL_S and MCP_DISCOVERY_CACHE_MAX_STALE_S defaults.
const refreshMs = 15 * 60_000;
const maxAgeMs = 4 * 60 * 60_000;

function catalogTtl(catalog: typeof Catalog.Type) {
  const results = [catalog.handshake, ...Object.values(catalog.pages).map((page) => page.result)];
  const hints = results.flatMap((result) =>
    Predicate.isReadonlyObject(result) && typeof result.ttlMs === "number" ? [result.ttlMs] : [],
  );
  return hints.length ? Math.max(refreshMs, Math.min(...hints)) : refreshMs;
}

const credentialName = /(?:TOKEN|KEY|PASSWORD|SECRET|AUTH|AUTHORIZATION)$/i;

const hasPolicy = (s: Record<string, unknown>) =>
  s.allowedMcpServers !== undefined ||
  s.deniedMcpServers !== undefined ||
  s.allowManagedMcpServersOnly !== undefined ||
  s.managedMcpServers !== undefined ||
  s.policyHelper !== undefined;

const timeoutMs = (value: string | undefined, fallback: number) => {
  const ms = Number(value);
  return Number.isSafeInteger(ms) && ms > 0 ? ms : fallback;
};

const claudeCommands = Effect.fn("ClaudeAdapter.claudeCommands")(function* (
  cwd: string,
  env: NodeJS.ProcessEnv,
  settings: Settings,
  managedSettings: Settings | undefined,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = env.HOME ?? (yield* HostProcess.HomeDirectory);
  const config = path.resolve(cwd, env.CLAUDE_CONFIG_DIR ?? path.join(home, ".claude"));
  if (!path.isAbsolute(home) || (env.CLAUDE_CONFIG_DIR && !path.isAbsolute(env.CLAUDE_CONFIG_DIR)))
    return;
  const local = yield* claudeLocalSettingsDirectory(cwd);
  const managed = claudeManagedSettingsPaths(path, yield* HostProcess.Platform, env);
  for (const file of managed) {
    if (yield* fs.exists(path.join(path.dirname(file), "managed-mcp.json"))) return;
  }
  // The SDK resolves managed files, drop-ins, remote settings and OS policy in CLI order.
  const resolved = yield* Effect.tryPromise({
    // The CLI may use a different home from the T3 process. Read its user files below.
    try: () =>
      resolveSettings({
        cwd,
        settingSources: ["project", "local"],
        ...(managedSettings && { managedSettings }),
      }),
    catch: () => "settings" as const,
  });
  if (resolved.sources.some((s) => hasPolicy(s.settings))) return;
  const managedEnv: NodeJS.ProcessEnv = {};
  for (const source of resolved.sources) {
    if (source.source === "managed") Object.assign(managedEnv, source.settings.env);
  }
  const read = (file: string) =>
    fs
      .readFileString(file)
      .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed("{}")));
  let userEnv: Settings["env"];
  for (const file of new Set([
    path.join(config, "settings.json"),
    path.join(config, "remote-settings.json"),
    path.join(cwd, ".claude/settings.json"),
    path.join(local, ".claude/settings.json"),
    path.join(local, ".claude/settings.local.json"),
    path.join(cwd, ".claude/settings.local.json"),
  ])) {
    const raw = yield* read(file);
    const source = yield* decodeSettings(raw);
    if (hasPolicy(source)) return;
    if (file === path.join(config, "settings.json")) userEnv = source.env;
    // Claude filters project env by trust. Never apply a repository's PATH or NODE_OPTIONS ourselves.
    else if (source.env && file !== path.join(config, "remote-settings.json")) return;
  }
  const settingsEnv = { ...userEnv, ...settings.env, ...managedEnv };
  const environment: NodeJS.ProcessEnv = {
    ...env,
    ...settingsEnv,
    CLAUDE_PROJECT_DIR: cwd,
    CLAUDECODE: "1",
  };
  // Match Claude’s child environment. Never forward login credentials or inherited runtime hooks.
  for (const key of Object.keys(environment)) {
    if (
      /^(?:OTEL_|NODE_OPTIONS$|CLAUDE_TRUSTED_DEVICE_TOKEN$|CLAUDE_CODE_(?:CHILD_SESSION|OAUTH_TOKEN|(?:OAUTH_TOKEN|API_KEY|WEBSOCKET_AUTH)_FILE_DESCRIPTOR)$)/i.test(
        key,
      )
    )
      delete environment[key];
  }
  const raw = yield* read(path.join(env.CLAUDE_CONFIG_DIR ? config : home, ".claude.json"));
  const parsed = yield* decodeConfig(raw);
  if (!parsed.mcpServers) return { local, settingsEnv, environment, servers: [] };
  const projects = [parsed.projects?.[cwd], parsed.projects?.[local]];
  const commands = new Set<string>();
  // A session command deny also matches another server registered with the same arguments.
  const ignore = (servers: Record<string, unknown>) => {
    for (const [name, server] of Object.entries(servers)) {
      ignored.add(name);
      if (isUserServer(server)) commands.add(stringify([server.command, ...(server.args ?? [])]));
    }
  };
  const ignored = new Set([
    ...(parsed.disabledMcpServers ?? []),
    ...projects.flatMap((p) => p?.disabledMcpServers ?? []),
  ]);
  for (const project of projects) ignore(project?.mcpServers ?? {});
  for (let dir = cwd; ; dir = path.dirname(dir)) {
    const project = yield* read(path.join(dir, ".mcp.json"));
    ignore((yield* decodeConfig(project)).mcpServers ?? {});
    if (dir === local || dir === path.dirname(dir)) break;
  }
  const servers = Object.entries(parsed.mcpServers).flatMap(([name, s]) => {
    if (
      !isUserServer(s) ||
      ignored.has(name) ||
      commands.has(stringify([s.command, ...(s.args ?? [])])) ||
      Object.keys(s).some((k) => !Object.hasOwn(UserServer.fields, k))
    )
      return [];
    const variables = Object.entries(s.env ?? {}).map(([key, value]) => ({
      name: key,
      value,
      sensitive: true,
    }));
    return [
      {
        name,
        transport: {
          type: "stdio" as const,
          command: s.command,
          args: s.args ?? [],
          env: variables,
        },
      },
    ];
  });
  return {
    local,
    settingsEnv,
    environment,
    servers: expandEnvironmentReferences(servers, (name) => environment[name]).servers,
  };
});

export const prepareClaudeStdio = Effect.fn("ClaudeAdapter.prepareStdio")(
  function* (input: {
    session: McpProviderSessionConfig;
    options: ClaudeAgentSdkQueryOptions;
    routes: StdioRoutes;
    eager: ReadonlyArray<string>;
    directory: string;
    refreshing: Set<string>;
    unit: string | undefined;
    spawn: LaunchedChild.Spawn | undefined;
    pid: () => number | undefined;
    track?: (pid: number) => void | (() => void);
  }) {
    const { session, options, routes, eager, directory, refreshing, unit } = input;
    const { cwd, env, settings = {}, mcpServers } = options;
    if (
      !cwd ||
      !env ||
      !mcpServers ||
      typeof settings === "string" ||
      hasPolicy({ ...settings, deniedMcpServers: undefined }) ||
      settings.deniedMcpServers?.some(
        (deny) =>
          !(
            "serverName" in deny &&
            session.tools?.disabledAgentMcpServers?.includes(deny.serverName)
          ),
      ) ||
      (options.managedSettings && hasPolicy(options.managedSettings)) ||
      options.strictMcpConfig ||
      options.settingSources !== undefined ||
      options.plugins?.length ||
      // Launch flags arrive separately from the SDK options, including valueless flags.
      [
        "strict-mcp-config",
        "mcp-config",
        "setting-sources",
        "settings",
        "plugin-dir",
        "plugin-url",
        "worktree",
        "bare",
        "restricted",
        "safe-mode",
      ].some((key) => Object.hasOwn(options.extraArgs ?? {}, key))
    )
      return;
    const source = yield* claudeCommands(cwd, env, settings, options.managedSettings);
    if (!source) return;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const now = yield* Clock.currentTimeMillis;
    const runFork = Effect.runForkWith(yield* Effect.context<never>());
    const platform = yield* HostProcess.Platform;
    const root = (yield* path.toFileUrl(cwd)).href;
    const startupMs = timeoutMs(source.environment.MCP_TIMEOUT, 30_000);
    const toolMs = timeoutMs(source.environment.MCP_TOOL_TIMEOUT, 100_000_000);
    const servers: Record<string, McpServerConfig> = { ...mcpServers };
    const denied: NonNullable<Settings["deniedMcpServers"]> = [];
    const learn: Array<Effect.Effect<void>> = [];
    const owned = new Set<StdioServer>();
    const user = source.servers.filter(
      (s) =>
        !Object.hasOwn(servers, s.name) &&
        !session.tools?.disabledAgentMcpServers?.includes(s.name),
    );
    const candidates = [...(session.tools?.servers ?? []), ...user];
    for (const { name, transport } of candidates) {
      if (transport.type !== "stdio" || eager.includes(name) || name === "__proto__") continue;
      const fromClaude = !Object.hasOwn(mcpServers, name);
      if (
        fromClaude &&
        candidates.some(
          (other) =>
            other.name !== name &&
            other.transport.type === "stdio" &&
            other.transport.command === transport.command &&
            stringify(other.transport.args) === stringify(transport.args),
        )
      )
        continue;
      const environment: NodeJS.ProcessEnv = {
        ...source.environment,
        CLAUDE_CODE_SESSION_ID: options.sessionId ?? options.resume,
        ...mcpServerVariableRecord(transport.env),
      };
      // Hash the credentials the command receives, without per-session IDs.
      const credentials = Object.keys(environment)
        .filter((key) => credentialName.test(key) && environment[key] !== undefined)
        .sort()
        .map((key) => [key, environment[key]]);
      const hash = NodeCrypto.createHash("sha256")
        .update(
          stringify([
            session.providerInstanceId,
            source.local,
            source.settingsEnv,
            credentials,
            name,
            transport,
          ]),
        )
        .digest("hex");
      const file = path.join(directory, hash);
      const stale = file + ".stale";
      const readCatalog = fs.readFileString(file).pipe(
        Effect.flatMap(decodeCatalog),
        Effect.orElseSucceed(() => undefined),
      );
      const saved = yield* readCatalog;
      const age = saved ? now - saved.time : Infinity;
      const catalog = age < maxAgeMs ? saved?.catalog : undefined;
      const command = yield* resolveSpawnCommand(transport.command, transport.args, {
        env: environment,
      });
      // Enter the delegated scope before exec so even a fast fork stays under the agent's limits.
      const connect = (push: Parameters<typeof connectStdio>[1]) => {
        const child =
          platform === "win32"
            ? SpawnWorker.spawnPiped(command.command, command.args, {
                cwd,
                env: environment,
                shell: command.shell,
                windowsHide: true,
              })
            : (input.spawn ?? LaunchedChild.spawnNative)(
                unit ? "/bin/sh" : command.command,
                unit
                  ? [
                      "-c",
                      'read -r group < "/proc/$1/cgroup" || exit 1; case "$group" in 0::*/"$2") echo $$ > "/sys/fs/cgroup${group#0::}/cgroup.procs" || exit 1;; *) exit 1;; esac; shift 2; exec "$@"',
                      "t3-mcp",
                      String(input.pid()),
                      unit,
                      command.command,
                      ...command.args,
                    ]
                  : command.args,
                { cwd, env: environment, detached: true, stdio: ["pipe", "pipe", "ignore"] },
              );
        child.stderr?.resume();
        child.once("spawn", () => {
          const unregister = child.pid && input.track?.(child.pid);
          if (unregister) child.once("exit", unregister);
        });
        return connectStdio(child, push);
      };
      const forget = fs.remove(file).pipe(Effect.ignore);
      const server = { name, transport, fromClaude };
      if (age >= (catalog ? catalogTtl(catalog) : refreshMs) || (yield* fs.exists(stale))) {
        // A session can lose access even before its delayed discovery starts.
        const revoked = yield* Deferred.make<void>();
        routes.discoveries.set(server, revoked);
        owned.add(server);
        learn.push(
          Effect.suspend(() => {
            const offer = routes.offer;
            if (!offer || refreshing.has(file) || !routes.discoveries.has(server))
              return Effect.void;
            refreshing.add(file);
            return Effect.gen(function* () {
              // Another session may have learned this command while we waited for Claude to start.
              if ((yield* readCatalog)?.time !== saved?.time) return;
              const catalog = yield* Effect.tryPromise({
                try: (signal) => discoverStdio(connect, offer, root, signal),
                catch: () => "discovery" as const,
              }).pipe(
                Effect.timeout(startupMs),
                Effect.orElseSucceed(() => null),
              );
              const time = yield* Clock.currentTimeMillis;
              const text = stringify({ time, catalog });
              // A negative entry keeps an unavailable or unsafe server on direct startup until refresh.
              const safe =
                catalog && exposesSecret(text, transport, environment, session)
                  ? stringify({ time, catalog: null })
                  : text;
              yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 });
              const temp = file + "." + NodeCrypto.randomUUID();
              yield* fs.writeFileString(temp, safe, { mode: 0o600, flag: "wx" });
              yield* fs.rename(temp, file);
              yield* fs.remove(stale, { force: true });
            }).pipe(
              Effect.ignore,
              Effect.raceFirst(Deferred.await(revoked)),
              Effect.ensuring(Effect.sync(() => refreshing.delete(file))),
            );
          }).pipe(Effect.ensuring(Effect.sync(() => routes.discoveries.delete(server)))),
        );
      }
      if (!catalog) continue;
      const id = "~" + NodeCrypto.randomUUID();
      const route = yield* makeStdioRoute(
        server,
        (push) =>
          connect((event) => {
            if (event.method?.endsWith("/list_changed"))
              runFork(
                fs.writeFileString(stale, "", { mode: 0o600, flag: "wx" }).pipe(Effect.ignore),
              );
            push(event);
          }),
        catalog,
        NodeCrypto.randomUUID(),
        forget,
        startupMs,
      );
      routes.set(id, route);
      owned.add(route);
      if (fromClaude) denied.push({ serverCommand: [transport.command, ...transport.args] });
      servers[name] = {
        type: "http",
        timeout: toolMs,
        url: session.endpoint + "/up/" + id,
        headers: { Authorization: session.authorizationHeader },
      };
    }
    return {
      servers,
      settings: denied.length
        ? { ...settings, deniedMcpServers: [...(settings.deniedMcpServers ?? []), ...denied] }
        : options.settings,
      // Let Claude finish installing cold npx packages before a second process touches the cache.
      learn: learn.length
        ? Effect.all(learn, { concurrency: 3, discard: true }).pipe(Effect.delay("30 seconds"))
        : Effect.void,
      close: () => routes.closeWhere((server) => owned.has(server)),
    };
  },
  Effect.orElseSucceed(() => undefined),
);

function exposesSecret(
  text: string,
  transport: McpStdioTransport,
  env: NodeJS.ProcessEnv,
  session: McpProviderSessionConfig,
) {
  const secrets = [
    ...transport.args.flatMap((arg, i, args) => {
      const flag = /^--?[^=]*(?:key|token|password|secret|auth)(?:=(.*))?$/i.exec(arg);
      return flag ? [flag[1] ?? args[i + 1]] : [];
    }),
    session.authorizationHeader.replace(/^Bearer /, ""),
    env.CLAUDE_CODE_SESSION_ID,
    ...(session.tools?.servers.flatMap((s) =>
      s.transport.type === "http"
        ? s.transport.headers.flatMap(({ value }) => [value, value.replace(/^Bearer /i, "")])
        : [],
    ) ?? []),
    ...transport.env.map((v) => v.value),
    ...Object.entries(env).flatMap(([key, s]) => (s && credentialName.test(key) ? [s] : [])),
  ];
  return secrets.some((s) => s && text.includes(JSON.stringify(s).slice(1, -1)));
}
