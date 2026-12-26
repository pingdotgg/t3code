import * as NodeWorkerThreads from "node:worker_threads";

import { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  CONFIGURED_LOCAL_SERVER_URLS_MAX_ITEMS,
  PREVIEW_URL_MAX_LENGTH,
  PreviewStopLocalServerError,
  type DiscoveredLocalServer,
  type PreviewStopLocalServerInput,
} from "@t3tools/contracts/preview";
import { signalProcessGroup } from "@t3tools/provider-core/server/processGroup";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { windowsSystem32Path } from "@t3tools/shared/windowsSystem";
import { isLoopbackHost, LSOF_LOCAL_HOST_TOKENS } from "@t3tools/shared/preview";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Latch from "effect/Latch";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as RcRef from "effect/RcRef";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";

import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as MacProcess from "../process/macProcess.ts";
import * as MacTcpListeners from "../process/macTcpListeners.ts";
import * as ProcessLauncher from "../process/ProcessLauncher.ts";
import * as WindowsProcessEnvironment from "../process/windowsProcessEnvironment.ts";
import * as WindowsProcessNames from "../process/windowsProcessNames.ts";
import * as WindowsTcpListeners from "../process/windowsTcpListeners.ts";
import * as ProcessRunner from "../processRunner.ts";
import { rawAsset } from "../rawAsset.ts";
import { withoutParentSpan } from "../serverActivation.ts";
import { isProcessAlive } from "../serverRuntimeState.ts";

export const ProcessGroupSignaler = Context.Reference<
  (pgid: number, signal: "SIGTERM" | "SIGKILL") => void
>("t3/preview/PortScanner/ProcessGroupSignaler", {
  defaultValue: () => signalProcessGroup,
});

export class PortDiscovery extends Context.Service<
  PortDiscovery,
  {
    readonly scan: (
      configuredUrls?: ReadonlyArray<string>,
    ) => Effect.Effect<ReadonlyArray<DiscoveredLocalServer>>;
    readonly subscribe: (
      input: {
        readonly configuredUrls: ReadonlyArray<string>;
        readonly initialSnapshot: ReadonlyArray<DiscoveredLocalServer>;
      },
      listener: (servers: ReadonlyArray<DiscoveredLocalServer>) => Effect.Effect<void>,
    ) => Effect.Effect<void, never, Scope.Scope>;
    readonly retain: Effect.Effect<void, never, Scope.Scope>;
    readonly registerTerminalProcesses: (input: {
      readonly threadId: string;
      readonly terminalId: string;
      readonly processIds: ReadonlyArray<number>;
    }) => Effect.Effect<void>;
    readonly unregisterTerminal: (input: {
      readonly threadId: string;
      readonly terminalId: string;
    }) => Effect.Effect<void>;
    /**
     * Counts a running agent until the returned function is called. While one runs, any
     * listener may be a server it started. Synchronous because provider spawn callbacks run
     * outside Effect.
     */
    readonly trackAgent: () => () => void;
    /**
     * Tells an agent CLI's adapter which of its commands a user stop is about to signal, so the
     * exit is not reported to the agent as the command finishing by itself.
     */
    readonly watchAgentCommandStops: (
      watcher: AgentCommandStopWatcher,
    ) => Effect.Effect<void, never, Scope.Scope>;
    /** Stops a listed server's process group, never this server, an agent CLI, or a shell. */
    readonly stopServer: (
      input: PreviewStopLocalServerInput,
    ) => Effect.Effect<void, PreviewStopLocalServerError>;
    /**
     * Whether any of `threadIds` owns a listening local server started by an agent (not a terminal).
     */
    readonly hasAgentServerForThreads: (threadIds: ReadonlySet<ThreadId>) => Effect.Effect<boolean>;
  }
>()("t3/preview/PortScanner/PortDiscovery") {}

/**
 * Agents launch with this set to their thread, and every job they start inherits it, so a
 * server stays attributed after its launching shell exits or the agent settles.
 */
export const AGENT_THREAD_ENV = "T3CODE_THREAD_ID";

/**
 * Set next to the thread on a stdio MCP server an agent CLI starts outside its own process group.
 * Whatever the server launches inherits it, in its group or not, so only a group leader the CLI
 * started is the server itself. Windows has no groups: there it is what an unmarked CLI started.
 */
export const AGENT_MCP_SERVER_ENV = "T3CODE_MCP_SERVER";

export interface AgentCommandStopWatcher {
  /** The variable the CLI sets on each command it starts, naming that command. */
  readonly variable: string;
  readonly onStop: (command: string) => Effect.Effect<void>;
  /** The signal never reached the command, so it is still running or ended by itself. */
  readonly onStopAbandoned: (command: string) => Effect.Effect<void>;
}

/** `0` turns off listener discovery; configured preview URLs are still probed. */
const PORT_DISCOVERY_ENV = "T3CODE_PORT_DISCOVERY";

const POLL_INTERVAL = Duration.seconds(3);
const LISTENER_PROBE_TIMEOUT_MS = 5_000;
// lsof reads every descriptor. On macOS, reading a socket while a process replaces that descriptor
// can shut the socket down for all its holders, which cuts off agents that share theirs with
// children. netstat reads the kernel's TCP listen queues instead.
const MAC_LISTENER_PROBE = {
  command: "/usr/sbin/netstat",
  args: ["-Lanv", "-p", "tcp"],
} as const;
// Node raises RLIMIT_NOFILE to the hard limit and children inherit it; without the lower limit
// lsof can try to close every fd up to it.
const LSOF_PROBE = {
  command: "/bin/sh",
  args: [
    "-c",
    'ulimit -n 256 2>/dev/null; exec lsof "$@"',
    "lsof",
    "-iTCP",
    "-sTCP:LISTEN",
    "-P",
    "-n",
    "-F",
    "pcn",
  ],
} as const;
const SHELL_COMMAND_NOT_FOUND = 127;
const PROC_FD_WALK_LIMIT = 50_000;
const SOCKET_OWNER_ATTEMPTS = 3;
const MAC_OWNER_CACHE_TTL_MS = Duration.toMillis(Duration.seconds(15));
// Larger process tables are walked in a worker; small ones keep the Effect walk.
const PROC_FD_WORKER_MIN_PIDS = 128;
const PROC_FD_WORKER_IDLE = Duration.minutes(1);

const ProcFdWalk = Schema.Struct({
  owners: Schema.Array(
    Schema.Tuple([
      Schema.String,
      Schema.Struct({ pid: Schema.Number, processName: Schema.NullOr(Schema.String) }),
    ]),
  ),
  budget: Schema.Number,
});
const decodeProcFdWalk = Schema.decodeUnknownOption(ProcFdWalk);

class ProcFdWorkerStartError extends Schema.TaggedError<ProcFdWorkerStartError>()(
  "ProcFdWorkerStartError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Failed to start the socket owner worker.";
  }
}

const WINDOWS_LISTENER_TIMEOUT_MS = 5_000;
const WEB_PROBE_TIMEOUT = Duration.seconds(1);
const WEB_PROBE_CACHE_TTL_MS = Duration.toMillis(Duration.seconds(15));
/** Bounds how long a cached Windows image name can outlive its process if Windows reuses the PID. */
const WINDOWS_PROCESS_NAME_TTL_MS = Duration.toMillis(Duration.seconds(60));
const WINDOWS_PROCESS_NAME_CONCURRENCY = 4;
const WEB_PROBE_CONCURRENCY = 16;
const NAVIGATION_REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const PS_TIMEOUT_MS = 5_000;
const PS_MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
const STOP_GRACE_MS = 3_000;
const STOP_POLL_INTERVAL = Duration.millis(250);

type Listener = (servers: ReadonlyArray<DiscoveredLocalServer>) => Effect.Effect<void>;

interface ListenerSubscription {
  readonly configuredUrls: ReadonlyArray<string>;
  readonly lastSnapshot: ReadonlyArray<DiscoveredLocalServer>;
}

interface ScannerState {
  readonly listeners: ReadonlyMap<Listener, ListenerSubscription>;
  readonly terminalProcesses: ReadonlyMap<
    string,
    {
      readonly owner: TerminalProcessOwner;
      readonly processIds: ReadonlySet<number>;
    }
  >;
  readonly retainCount: number;
}

interface TerminalProcessOwner {
  readonly threadId: ThreadId;
  readonly terminalId: string;
}

type ServerOwner = Pick<DiscoveredLocalServer, "terminal" | "agent">;

const UNOWNED: ServerOwner = { terminal: null, agent: null };

const isOwned = (server: DiscoveredLocalServer): boolean =>
  server.terminal !== null || (server.agent ?? null) !== null;

interface ProcessTableRow {
  readonly pid: number;
  readonly ppid: number;
  readonly pgid: number;
}

interface WebProbeCacheEntry {
  readonly pid: number | null;
  readonly isWeb: boolean;
  readonly expiresAtMillis: number;
}

interface WebProbeGroup {
  readonly server: DiscoveredLocalServer;
  readonly url: string;
  readonly configuredKey: string;
}

interface WebProbeSnapshot {
  readonly discovered: ReadonlyArray<DiscoveredLocalServer>;
  readonly configured: ReadonlyMap<string, DiscoveredLocalServer>;
}

const terminalOwnerKey = (owner: {
  readonly threadId: string;
  readonly terminalId: string;
}): string => `${owner.threadId}\u0000${owner.terminalId}`;

const parseConfiguredUrl = (raw: string): URL | null => {
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    if (!isLoopbackHost(url.hostname)) return null;
    return url;
  } catch {
    return null;
  }
};

const localServerKey = (host: string, port: number): string =>
  `${isLoopbackHost(host) ? "loopback" : host.toLowerCase()}:${port}`;

const urlPort = (url: URL): number =>
  url.port.length > 0 ? Number.parseInt(url.port, 10) : url.protocol === "http:" ? 80 : 443;

const webProbeCacheKey = (raw: string): string => {
  const url = new URL(raw);
  url.hash = "";
  return url.href;
};

const normalizeConfiguredUrls = (urls: ReadonlyArray<string>): ReadonlyArray<string> => [
  ...new Set(
    urls
      .slice(0, CONFIGURED_LOCAL_SERVER_URLS_MAX_ITEMS)
      .filter((raw) => raw.length <= PREVIEW_URL_MAX_LENGTH)
      .map(parseConfiguredUrl)
      .filter((url): url is URL => url !== null && url.href.length <= PREVIEW_URL_MAX_LENGTH)
      .map((url) => {
        if (url.hostname === "0.0.0.0") url.hostname = "localhost";
        return url.href;
      })
      .filter((url) => url.length <= PREVIEW_URL_MAX_LENGTH),
  ),
];

const projectWebProbeSnapshot = (
  snapshot: WebProbeSnapshot,
  configuredUrls: ReadonlyArray<string>,
): ReadonlyArray<DiscoveredLocalServer> => {
  const visibleByServer = new Map<string, DiscoveredLocalServer>();
  const firstConfiguredByServer = new Map<string, string>();
  for (const raw of normalizeConfiguredUrls(configuredUrls)) {
    const url = new URL(raw);
    const port = urlPort(url);
    const serverKey = localServerKey(url.hostname, port);
    if (!firstConfiguredByServer.has(serverKey)) firstConfiguredByServer.set(serverKey, raw);
    if (visibleByServer.has(serverKey)) continue;
    const configured = snapshot.configured.get(webProbeCacheKey(raw));
    if (configured) visibleByServer.set(serverKey, { ...configured, url: raw });
  }
  // An owned listener whose configured check failed still opens at this caller's configured URL.
  for (const server of snapshot.discovered) {
    const key = localServerKey(server.host, server.port);
    if (visibleByServer.has(key)) continue;
    const configuredUrl = firstConfiguredByServer.get(key);
    visibleByServer.set(key, configuredUrl ? { ...server, url: configuredUrl } : server);
  }
  return [...visibleByServer.values()].toSorted((left, right) => left.port - right.port);
};

interface InheritedOwners extends Effect.Success<
  ReturnType<typeof MacTcpListeners.inheritedListenerOwners>
> {
  readonly key: string;
  readonly misses: number;
  readonly expiresAtMillis: number;
}

interface TcpListener {
  readonly port: number;
  readonly pid: number | null;
  readonly processName?: string | null;
}

const parseLsofOutput = (raw: string): ReadonlyArray<TcpListener> => {
  const listeners: Array<TcpListener> = [];
  let pid: number | null = null;
  let processName: string | null = null;

  for (const line of raw.split("\n")) {
    if (line.length === 0) continue;
    const tag = line.charAt(0);
    const value = line.slice(1);
    if (tag === "p") {
      const parsed = Number.parseInt(value, 10);
      pid = Number.isFinite(parsed) && parsed > 0 ? parsed : null;
      processName = null;
      continue;
    }
    if (tag === "c") {
      processName = value.trim() || null;
      continue;
    }
    if (tag === "n") {
      const port = parsePortFromLsofName(value);
      if (port !== null) listeners.push({ port, pid, processName });
    }
  }
  return listeners;
};

const parseMacNetstat = (raw: string) => {
  const listeners: Array<TcpListener> = [];
  const inherited = new Map<string, { readonly port: number; readonly creatorPid: number }>();
  for (const line of raw.split("\n")) {
    const [, host, portText, details] =
      /^\s*\d+\/\d+\/\d+\s+(\S+)\.(\d+)(?:\s+(.*))?$/.exec(line) ?? [];
    if (!host || !LSOF_LOCAL_HOST_TOKENS.has(host)) continue;
    const port = Number(portText);
    if (port <= 0 || port >= 65536) continue;
    // After byte counts and buffer sizes comes name:pid (just pid on older macOS).
    const [, name, pidText] = /^(?:\d+\s+){4}(?:(.*):)?(-?\d+)(?:\s|$)/.exec(details ?? "") ?? [];
    const pid = Number(pidText);
    // Older macOS also omits names for live creators. A reused PID looks alive, so verify the socket.
    if (pid > 0 && !name?.trim()) {
      inherited.set(MacTcpListeners.listenerEndpoint(host, port), { port, creatorPid: pid });
      continue;
    }
    listeners.push({ port, pid: pid > 0 ? pid : null, processName: name?.trim() || null });
  }
  return { listeners, inherited };
};

const parsePortFromLsofName = (name: string): number | null => {
  const trimmed = name.split(" ", 1)[0]?.trim() ?? "";
  if (trimmed.length === 0) return null;
  const lastColon = trimmed.lastIndexOf(":");
  if (lastColon < 0) return null;
  const hostPart = trimmed.slice(0, lastColon);
  const portPart = trimmed.slice(lastColon + 1);
  if (!LSOF_LOCAL_HOST_TOKENS.has(hostPart)) return null;
  const port = Number.parseInt(portPart, 10);
  if (!Number.isFinite(port) || port <= 0 || port >= 65536) return null;
  return port;
};

const exitedWithError = (result: ProcessRunner.ProcessRunOutput): boolean =>
  result.code !== null && result.code !== 0;

const parseTasklistProcessName = (raw: string, pid: number): string | null => {
  for (const line of raw.split(/\r?\n/g)) {
    const match = /^"([^"]*)","(\d+)"/.exec(line.trim());
    if (match && Number(match[2]) === pid) return match[1]!.replace(/\.exe$/i, "") || null;
  }
  return null;
};

const discoveredListeners = (
  listeners: ReadonlyArray<TcpListener>,
  owners: ReadonlyMap<number, ServerOwner>,
): ReadonlyArray<DiscoveredLocalServer> => {
  const seen = new Map<number, DiscoveredLocalServer>();
  for (const { port, pid, processName } of listeners) {
    const owner = pid === null ? undefined : owners.get(pid);
    const existing = seen.get(port);
    if (existing) {
      if (owner === undefined) seen.set(port, { ...existing, ...UNOWNED });
      continue;
    }
    seen.set(port, {
      host: "localhost",
      port,
      url: `http://localhost:${port}`,
      processName: processName ?? null,
      pid,
      ...(owner ?? UNOWNED),
    });
  }
  return [...seen.values()].toSorted((left, right) => left.port - right.port);
};

const PROC_TCP_LISTEN = "0A";

/** Each 32-bit word of the hex address is little-endian. */
const procLocalAddress = (hex: string): boolean => {
  if (hex.length === 8) {
    return hex === "00000000" || hex === "0100007F";
  }
  if (hex.length !== 32) return false;
  if (hex === "0".repeat(32) || hex === `${"0".repeat(24)}01000000`) return true;
  return hex.startsWith(`${"0".repeat(16)}FFFF0000`) && procLocalAddress(hex.slice(24));
};

const parseProcNetTcp = (
  raw: string,
): ReadonlyArray<{ readonly port: number; readonly inode: string }> => {
  const listeners: Array<{ port: number; inode: string }> = [];
  for (const line of raw.split("\n").slice(1)) {
    const fields = line.trim().split(/\s+/);
    const [address, portHex] = fields[1]?.split(":") ?? [];
    if (fields[3] !== PROC_TCP_LISTEN || !address || !portHex) continue;
    if (!procLocalAddress(address.toUpperCase())) continue;
    const port = Number.parseInt(portHex, 16);
    const inode = fields[9];
    if (!Number.isInteger(port) || port <= 0 || port >= 65536 || !inode) continue;
    listeners.push({ port, inode });
  }
  return listeners;
};

const AGENT_THREAD_ASSIGNMENT = new RegExp(`(?:^|\\s)${AGENT_THREAD_ENV}=(\\S+)`);
const AGENT_MCP_SERVER_ASSIGNMENT = new RegExp(`(?:^|\\s)${AGENT_MCP_SERVER_ENV}=`);

/** A browser an agent's tool drives listens only for DevTools, which is not a page to preview. */
const DEVTOOLS_PORT_ARGUMENT = /(?:^|[\s\0])--remote-debugging-port=/;

/** Reads NUL-separated entries, as in `/proc/<pid>/environ`. */
const parseEnvironThread = (raw: string): ThreadId | null => {
  const prefix = `${AGENT_THREAD_ENV}=`;
  const value = raw
    .split("\0")
    .find((entry) => entry.startsWith(prefix))
    ?.slice(prefix.length)
    .trim();
  return value ? ThreadId.make(value) : null;
};

const hasEnvironMcpServer = (raw: string): boolean =>
  raw.split("\0").some((entry) => entry.startsWith(`${AGENT_MCP_SERVER_ENV}=`));

/**
 * A listener with an agent thread in its environment. The CLI itself, a child of this server or
 * its launcher, has that too, and so has what it leaves in its group: agents give each command a
 * group of its own. An MCP server T3 starts is marked, and what it leaves in its group is its work.
 */
interface AgentListener {
  readonly threadId: ThreadId;
  readonly isAgentCli: boolean;
}

const isServerSpawnedChild = (
  parentPid: number | null,
  serverPid: number,
  launcherPid?: number,
): boolean =>
  parentPid !== null &&
  (parentPid === serverPid || (launcherPid !== undefined && parentPid === launcherPid));

/**
 * Reads the parent pid and process group from `/proc/<pid>/stat`, whose command field can hold
 * spaces.
 */
const parseProcStat = (raw: string): { readonly parent: number; readonly group: number } | null => {
  const [, parent, group] = raw
    .slice(raw.lastIndexOf(")") + 1)
    .trim()
    .split(" ")
    .map(Number);
  return Number.isInteger(parent) && Number.isInteger(group)
    ? { parent: parent!, group: group! }
    : null;
};

interface PsEnvironmentRow {
  readonly parent: number;
  readonly group: number;
  readonly threadId: ThreadId | null;
  readonly mcpServer: boolean;
  readonly isDevTools: boolean;
}

/**
 * Reads macOS `ps -E -o pid=,ppid=,pgid=,command=`, which appends each process's launch
 * environment to its argv with spaces, so an argument that spells the assignment out also matches.
 */
const parsePsEnvironmentRows = (raw: string): ReadonlyMap<number, PsEnvironmentRow> => {
  const rows = new Map<number, PsEnvironmentRow>();
  for (const line of raw.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s(.*)$/.exec(line);
    if (!match) continue;
    const value = AGENT_THREAD_ASSIGNMENT.exec(match[4]!)?.[1];
    const isDevTools = DEVTOOLS_PORT_ARGUMENT.test(match[4]!);
    rows.set(Number(match[1]), {
      parent: Number(match[2]),
      group: Number(match[3]),
      threadId: value && !isDevTools ? ThreadId.make(value) : null,
      mcpServer: AGENT_MCP_SERVER_ASSIGNMENT.test(match[4]!),
      isDevTools,
    });
  }
  return rows;
};

/**
 * The processes in `ps -E` rows that may hold an agent's listener: those with a thread in their
 * environment, and those whose `process.title` hides it. A direct child of this server is an agent
 * CLI, whose sockets must not be read.
 */
const parseAgentListenerCandidates = (
  raw: string,
  serverPid: number,
  launcherPid?: number,
): ReadonlyArray<number> =>
  raw.split("\n").flatMap((line) => {
    const match = /^\s*(\d+)\s+(\d+)\s+\d+\s(.*)$/.exec(line);
    if (!match || isServerSpawnedChild(Number(match[2]), serverPid, launcherPid)) return [];
    const command = match[3]!;
    return AGENT_THREAD_ASSIGNMENT.test(command) || !/\s[A-Za-z_]\w*=/.test(command)
      ? [Number(match[1])]
      : [];
  });

const parsePsParents = (raw: string): ReadonlyMap<number, number> => {
  const parents = new Map<number, number>();
  for (const line of raw.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s*$/.exec(line);
    if (match) parents.set(Number(match[1]), Number(match[2]));
  }
  return parents;
};

const windowsAgentListeners = (
  processes: ReadonlyMap<number, WindowsProcessEnvironment.WindowsProcessEnvironment>,
  mcpServers: ReadonlySet<number>,
  serverPid: number,
  launcherPid?: number,
): ReadonlyMap<number, AgentListener | null> =>
  new Map(
    [...processes].map(([pid, { parentPid, value, commandLine }]) => [
      pid,
      value && !DEVTOOLS_PORT_ARGUMENT.test(commandLine)
        ? {
            threadId: ThreadId.make(value),
            isAgentCli:
              isServerSpawnedChild(parentPid, serverPid, launcherPid) || mcpServers.has(pid),
          }
        : null,
    ]),
  );

/** How far above an MCP server this server is looked for: an npm CLI is `cmd`, `node`, binary. */
const WINDOWS_AGENT_CLI_ANCESTORS = 4;

const parsePsCommandLines = (raw: string): ReadonlyMap<number, string> => {
  const lines = new Map<number, string>();
  for (const line of raw.split("\n")) {
    const match = /^\s*(\d+)\s(.*)$/.exec(line);
    if (match) lines.set(Number(match[1]), match[2]!);
  }
  return lines;
};

/** Splits `/proc/<pid>/environ` on NUL, or the environment macOS `ps -E` appends on spaces. */
const parseEnvironmentVariables = (
  raw: string,
  separator: "\0" | RegExp,
  names: ReadonlyArray<string>,
): ReadonlyMap<string, string> => {
  const variables = new Map<string, string>();
  for (const entry of raw.split(separator)) {
    const name = names.find((candidate) => entry.startsWith(`${candidate}=`));
    if (name !== undefined && !variables.has(name)) {
      variables.set(name, entry.slice(name.length + 1));
    }
  }
  return variables;
};

/**
 * The agent commands that signaling a group stops, by the variable naming each. A CLI starts a
 * command as a group leader and names it in the command's environment, which the CLI itself does
 * not carry. A job the command moved to its own group inherits the name from its parent, and
 * stopping that job does not end the command.
 */
export const agentCommandsInGroup = (
  variables: ReadonlyMap<number, ReadonlyMap<string, string>>,
  leader: ProcessTableRow,
): ReadonlyMap<string, string> => {
  const commands = new Map<string, string>();
  const parent = variables.get(leader.ppid);
  // An unreadable parent cannot rule out an inherited name.
  if (parent === undefined) return commands;
  for (const [name, command] of variables.get(leader.pid) ?? []) {
    if (command !== "" && parent.get(name) !== command) commands.set(name, command);
  }
  return commands;
};

const parseProcessTable = (raw: string): ReadonlyMap<number, ProcessTableRow> => {
  const rows = new Map<number, ProcessTableRow>();
  for (const line of raw.split("\n")) {
    const [pid, ppid, pgid] = line.trim().split(/\s+/).map(Number);
    if (Number.isInteger(pid) && Number.isInteger(ppid) && Number.isInteger(pgid)) {
      rows.set(pid!, { pid: pid!, ppid: ppid!, pgid: pgid! });
    }
  }
  return rows;
};

/**
 * `pid` and its ancestors, nearest first, below the agent CLI or server that started them. The CLI
 * is left out because its direct children include its own MCP servers.
 */
const agentJobAncestors = (
  table: ReadonlyMap<number, ProcessTableRow>,
  pid: number,
  serverPid: number,
  launcherPid?: number,
): ReadonlyArray<number> => {
  const ancestors = new Set<number>();
  for (
    let row = table.get(pid);
    row !== undefined &&
    row.pid > 1 &&
    row.pid !== serverPid &&
    !ancestors.has(row.pid) &&
    !isServerSpawnedChild(row.ppid, serverPid, launcherPid);
    row = table.get(row.ppid)
  ) {
    ancestors.add(row.pid);
  }
  return [...ancestors];
};

/**
 * The process group stopping `pid` signals. Shells with job control and agent tool shells give
 * every job its own group, so the group is the job. Null when the group also holds this server,
 * a direct child of it or its process launcher (agent CLIs and terminal shells), or one of its
 * ancestors.
 */
export const stoppableProcessGroup = (
  table: ReadonlyMap<number, ProcessTableRow>,
  pid: number,
  serverPid: number,
  launcherPid?: number,
): number | null => {
  const group = table.get(pid)?.pgid;
  if (group === undefined || group <= 1) return null;
  const guarded = new Set([serverPid]);
  if (launcherPid !== undefined) guarded.add(launcherPid);
  for (
    let parent = table.get(serverPid)?.ppid;
    parent !== undefined && parent > 1 && !guarded.has(parent);
    parent = table.get(parent)?.ppid
  ) {
    guarded.add(parent);
  }
  for (const row of table.values()) {
    if (
      row.pgid === group &&
      (guarded.has(row.pid) || isServerSpawnedChild(row.ppid, serverPid, launcherPid))
    ) {
      return null;
    }
  }
  return group;
};

const serversEqual = (
  left: ReadonlyArray<DiscoveredLocalServer>,
  right: ReadonlyArray<DiscoveredLocalServer>,
): boolean => {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    const a = left[i];
    const b = right[i];
    if (!a || !b) return false;
    if (
      a.host !== b.host ||
      a.port !== b.port ||
      a.url !== b.url ||
      a.processName !== b.processName ||
      a.pid !== b.pid ||
      a.terminal?.threadId !== b.terminal?.threadId ||
      a.terminal?.terminalId !== b.terminal?.terminalId ||
      a.agent?.threadId !== b.agent?.threadId
    ) {
      return false;
    }
  }
  return true;
};

const isNoSuchProcess = (cause: unknown): boolean =>
  typeof cause === "object" && cause !== null && "code" in cause && cause.code === "ESRCH";

const isCommandNotFound = (error: ProcessRunner.ProcessSpawnError): boolean =>
  PlatformError.isPlatformError(error.cause) && error.cause.reason._tag === "NotFound";

/** @public */
export const make = Effect.gen(function* PortDiscoveryMake() {
  const processRunner = yield* ProcessRunner.ProcessRunner;
  const fileSystem = yield* FileSystem.FileSystem;
  const hostPlatform = yield* HostProcess.Platform;
  const hostEnvironment = yield* HostProcess.Environment;
  const listenerDiscovery = hostEnvironment[PORT_DISCOVERY_ENV] !== "0";
  const httpClient = (yield* HttpClient.HttpClient).pipe(HttpClient.withScope);
  const backgroundPolicy = yield* BackgroundPolicy.BackgroundPolicy;
  const processLauncher = yield* ProcessLauncher.ProcessLauncher;
  const stateRef = yield* Ref.make<ScannerState>({
    listeners: new Map(),
    terminalProcesses: new Map(),
    retainCount: 0,
  });
  const webProbeCacheRef = yield* Ref.make<ReadonlyMap<string, WebProbeCacheEntry>>(new Map());
  const scanSemaphore = yield* Semaphore.make(1);
  const listenerProbeSemaphore = yield* Semaphore.make(1);
  const lsofMissingRef = yield* Ref.make(false);
  const windowsProcessNamesRef = yield* Ref.make<
    ReadonlyMap<number, { readonly name: string | null; readonly expiresAtMillis: number }>
  >(new Map());
  const socketOwnersRef = yield* Ref.make<
    ReadonlyMap<string, { readonly pid: number; readonly processName: string | null }>
  >(new Map());
  const socketOwnerMissesRef = yield* Ref.make<ReadonlyMap<string, number>>(new Map());
  // Each current listener pid's agent thread, or null without one. A process keeps its launch
  // environment, so a pid is read once while it listens. Cleared while no client retains the
  // scanner, since unscanned pids can be reused.
  const agentThreadsRef = yield* Ref.make<ReadonlyMap<number, AgentListener | null>>(new Map());
  const inheritedOwnersRef = yield* Ref.make<InheritedOwners | null>(null);
  const agentCommandStopWatchers = new Set<AgentCommandStopWatcher>();
  let runningAgents = 0;
  // Servers can outlive their agent or a restart. Scans are serialized, and each covers
  // only requests made before its socket snapshot. An exit during a scan needs another.
  let requestedAgentScan = 1;
  let completedAgentScan = 0;

  const readAgentThreads = Effect.fn("PortDiscovery.readAgentThreads")(function* (
    pids: ReadonlyArray<number>,
  ) {
    const cached = yield* Ref.get(agentThreadsRef);
    const unread = pids.filter((pid) => !cached.has(pid));
    const launcherPid = unread.length === 0 ? undefined : yield* processLauncher.currentPid;
    const readProcListener = Effect.fnUntraced(function* (pid: number) {
      const environ = yield* fileSystem
        .readFileString(`/proc/${pid}/environ`)
        .pipe(Effect.orElseSucceed(() => null));
      const threadId = environ === null ? null : parseEnvironThread(environ);
      if (environ === null || threadId === null) return [pid, null] as const;
      const isDevTools = yield* fileSystem.readFileString(`/proc/${pid}/cmdline`).pipe(
        Effect.map((cmdline) => DEVTOOLS_PORT_ARGUMENT.test(cmdline)),
        Effect.orElseSucceed(() => false),
      );
      if (isDevTools) return [pid, null] as const;
      const readStat = (statPid: number) =>
        fileSystem.readFileString(`/proc/${statPid}/stat`).pipe(
          Effect.map(parseProcStat),
          Effect.orElseSucceed(() => null),
        );
      const readAgentCli = Effect.fnUntraced(function* (cliPid: number, mcpServer = false) {
        const stat = yield* readStat(cliPid);
        const leader = stat === null || stat.group === cliPid ? stat : yield* readStat(stat.group);
        return {
          stat,
          isAgentCli:
            isServerSpawnedChild(stat?.parent ?? null, process.pid, launcherPid) ||
            (!mcpServer && isServerSpawnedChild(leader?.parent ?? null, process.pid, launcherPid)),
        };
      });
      const mcpServer = hasEnvironMcpServer(environ);
      const { stat, isAgentCli } = yield* readAgentCli(pid, mcpServer);
      const startedByAgentCli =
        !isAgentCli && stat?.group === pid && mcpServer
          ? (yield* readAgentCli(stat.parent)).isAgentCli
          : false;
      return [pid, { threadId, isAgentCli: isAgentCli || startedByAgentCli }] as const;
    });
    const readPsListeners = Effect.fnUntraced(function* () {
      const ps = (args: ReadonlyArray<string>) =>
        processRunner.run({
          command: "ps",
          args,
          timeout: Duration.millis(PS_TIMEOUT_MS),
          maxOutputBytes: PS_MAX_OUTPUT_BYTES,
        });
      const readRows = (pids: ReadonlyArray<number>) =>
        ps(["-E", "-ww", "-o", "pid=,ppid=,pgid=,command=", "-p", pids.join(",")]).pipe(
          Effect.map((result) => parsePsEnvironmentRows(result.stdout)),
        );
      const rows = new Map(yield* readRows(unread));
      const unmarked = [...rows].filter(([, row]) => row.threadId === null && !row.isDevTools);
      const processArguments = yield* MacProcess.readMacProcessArguments(
        unmarked.map(([pid]) => pid),
      );
      for (const [pid, row] of unmarked) {
        const raw = processArguments.get(pid);
        if (raw === undefined) continue;
        rows.set(pid, {
          ...row,
          threadId: parseEnvironThread(raw),
          mcpServer: hasEnvironMcpServer(raw),
        });
      }
      // Without the native read, a listener belongs to its nearest marked ancestor's thread.
      const unreadable = unmarked.filter(
        ([pid, row]) => !processArguments.has(pid) && row.parent > 1,
      );
      if (unreadable.length > 0) {
        const table = yield* ps(["-A", "-o", "pid=,ppid=,pgid="]).pipe(
          Effect.map((result) => parseProcessTable(result.stdout)),
          Effect.orElseSucceed(() => new Map<number, ProcessTableRow>()),
        );
        const ancestors = new Map(
          unreadable.map(([pid, row]) => [
            pid,
            agentJobAncestors(table, row.parent, process.pid, launcherPid),
          ]),
        );
        const ancestorPids = [...new Set([...ancestors.values()].flat())];
        const ancestorRows =
          ancestorPids.length === 0
            ? new Map<number, PsEnvironmentRow>()
            : yield* readRows(ancestorPids).pipe(
                Effect.orElseSucceed(() => new Map<number, PsEnvironmentRow>()),
              );
        for (const [pid, row] of unreadable) {
          const owner = ancestors
            .get(pid)
            ?.find((ancestor) => (ancestorRows.get(ancestor)?.threadId ?? null) !== null);
          if (owner === undefined) continue;
          rows.set(pid, { ...row, threadId: ancestorRows.get(owner)!.threadId });
        }
      }
      const readParents = (pids: ReadonlyArray<number>) =>
        pids.length === 0
          ? Effect.succeed(new Map<number, number>())
          : ps(["-o", "pid=,ppid=", "-p", pids.join(",")]).pipe(
              Effect.map((result) => parsePsParents(result.stdout)),
              Effect.orElseSucceed(() => new Map<number, number>()),
            );
      const leaderParents = yield* readParents([
        ...new Set(
          [...rows.values()].flatMap(({ group, threadId }) =>
            threadId === null || rows.has(group) ? [] : [group],
          ),
        ),
      ]);
      const leaderParent = (group: number) =>
        rows.get(group)?.parent ?? leaderParents.get(group) ?? null;
      const starterPids = [
        ...new Set(
          [...rows].flatMap(([pid, { parent, group, threadId, mcpServer }]) =>
            threadId !== null && mcpServer && group === pid ? parent : [],
          ),
        ),
      ];
      const starters =
        starterPids.length === 0
          ? new Map<number, ProcessTableRow>()
          : yield* ps(["-o", "pid=,ppid=,pgid=", "-p", starterPids.join(",")]).pipe(
              Effect.map((result) => parseProcessTable(result.stdout)),
              Effect.orElseSucceed(() => new Map<number, ProcessTableRow>()),
            );
      const starterLeaderParents = yield* readParents([
        ...new Set([...starters.values()].flatMap((row) => (row.pgid === row.pid ? [] : row.pgid))),
      ]);
      const startedByAgentCli = (parent: number) => {
        const starter = starters.get(parent);
        return (
          starter !== undefined &&
          (isServerSpawnedChild(starter.ppid, process.pid, launcherPid) ||
            isServerSpawnedChild(
              starterLeaderParents.get(starter.pgid) ?? null,
              process.pid,
              launcherPid,
            ))
        );
      };
      return new Map<number, AgentListener | null>(
        [...rows].map(([pid, { parent, group, threadId, mcpServer }]) => [
          pid,
          threadId === null
            ? null
            : {
                threadId,
                isAgentCli:
                  isServerSpawnedChild(parent, process.pid, launcherPid) ||
                  (!mcpServer &&
                    isServerSpawnedChild(leaderParent(group), process.pid, launcherPid)) ||
                  (mcpServer && group === pid && startedByAgentCli(parent)),
              },
        ]),
      );
    });
    const readWindowsMcpServers = Effect.fnUntraced(function* (
      processes: ReadonlyMap<number, WindowsProcessEnvironment.WindowsProcessEnvironment>,
    ) {
      const readMarks = (markPids: ReadonlyArray<number>) =>
        WindowsProcessEnvironment.queryWindowsProcessEnvironments(
          processRunner,
          hostEnvironment,
          markPids,
          AGENT_MCP_SERVER_ENV,
        ).pipe(
          Effect.map((marks) => marks ?? new Map<number, never>()),
          Effect.orElseSucceed(() => new Map<number, never>()),
        );
      const marked = yield* readMarks(
        [...processes].flatMap(([pid, { value }]) => (value ? [pid] : [])),
      );
      // Each marked listener's nearest ancestor not yet read. A dev server's parent is marked too,
      // and one that exited cannot be read, so neither is taken for the MCP server.
      let ancestors = new Map(
        [...marked].flatMap(([pid, { parentPid, value }]) =>
          value === null ? [] : [[pid, parentPid] as const],
        ),
      );
      const mcpServers = new Set<number>();
      for (let depth = 0; depth < WINDOWS_AGENT_CLI_ANCESTORS && ancestors.size > 0; depth += 1) {
        const rows = yield* readMarks([...new Set(ancestors.values())]);
        const next = new Map<number, number>();
        for (const [pid, ancestor] of ancestors) {
          const row = rows.get(ancestor);
          if (row === undefined || row.value !== null) continue;
          if (isServerSpawnedChild(row.parentPid, process.pid, launcherPid)) mcpServers.add(pid);
          else next.set(pid, row.parentPid);
        }
        ancestors = next;
      }
      return mcpServers;
    });
    const readWindowsListeners = WindowsProcessEnvironment.queryWindowsProcessEnvironments(
      processRunner,
      hostEnvironment,
      unread,
      AGENT_THREAD_ENV,
    ).pipe(
      Effect.flatMap((processes) =>
        processes === null
          ? Effect.succeed(null)
          : readWindowsMcpServers(processes).pipe(
              Effect.map((mcpServers) =>
                windowsAgentListeners(processes, mcpServers, process.pid, launcherPid),
              ),
            ),
      ),
      Effect.orElseSucceed(() => null),
      Effect.map((listeners) => {
        if (listeners !== null) return listeners;
        requestedAgentScan += 1;
        return new Map<number, AgentListener | null>();
      }),
    );
    const read: ReadonlyMap<number, AgentListener | null> =
      unread.length === 0
        ? new Map()
        : hostPlatform === "linux"
          ? new Map(yield* Effect.forEach(unread, readProcListener, { concurrency: 16 }))
          : hostPlatform === "win32"
            ? yield* readWindowsListeners
            : yield* readPsListeners().pipe(
                Effect.orElseSucceed(() => {
                  requestedAgentScan += 1;
                  return new Map<number, AgentListener | null>();
                }),
              );
    const next = new Map<number, AgentListener | null>();
    for (const pid of pids) {
      const listener = cached.has(pid) ? cached.get(pid) : read.get(pid);
      if (listener !== undefined) next.set(pid, listener);
    }
    yield* Ref.set(agentThreadsRef, next);
    return next;
  });

  const withAgentOwners = Effect.fn("PortDiscovery.withAgentOwners")(function* (
    terminalOwners: ReadonlyMap<number, ServerOwner>,
    pids: ReadonlyArray<number>,
    request: number,
  ) {
    const threads = yield* readAgentThreads(pids.filter((pid) => !terminalOwners.has(pid)));
    // An incomplete walk may have missed the last agent server. Keep its scan pending.
    const incomplete =
      hostPlatform === "darwin" && (yield* Ref.get(inheritedOwnersRef))?.complete === false;
    completedAgentScan = incomplete ? 0 : request;
    const owners = new Map(terminalOwners);
    for (const [pid, listener] of threads) {
      if (listener !== null && !listener.isAgentCli) {
        owners.set(pid, { terminal: null, agent: { threadId: listener.threadId } });
      }
    }
    return owners;
  });

  const walkProcFds = Effect.fnUntraced(function* (
    pids: ReadonlyArray<string>,
    inodes: ReadonlySet<string>,
  ) {
    const owners = new Map<string, { pid: number; processName: string | null }>();
    let budget = PROC_FD_WALK_LIMIT;
    for (const pidText of pids) {
      if (owners.size === inodes.size || budget <= 0) break;
      const fds = yield* fileSystem
        .readDirectory(`/proc/${pidText}/fd`)
        .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
      const walked = fds.slice(0, budget);
      budget -= walked.length;
      const links = yield* Effect.forEach(
        walked,
        (fd) =>
          fileSystem.readLink(`/proc/${pidText}/fd/${fd}`).pipe(Effect.orElseSucceed(() => "")),
        { concurrency: 16 },
      );
      const held = links.flatMap((link) => /^socket:\[(\d+)\]$/.exec(link)?.[1] ?? []);
      const matched = held.filter((inode) => inodes.has(inode) && !owners.has(inode));
      if (matched.length === 0) continue;
      const processName = yield* fileSystem.readFileString(`/proc/${pidText}/comm`).pipe(
        Effect.map((name) => name.trim() || null),
        Effect.orElseSucceed(() => null),
      );
      for (const inode of matched) owners.set(inode, { pid: Number(pidText), processName });
    }
    return { owners, budget };
  });

  const procFdWorkerRef = yield* RcRef.make({
    acquire: Effect.acquireRelease(
      Effect.try({
        try: () => {
          const worker = new NodeWorkerThreads.Worker(
            rawAsset("preview/procSocketOwners.raw.cjs"),
            {
              eval: true,
            },
          );
          // A worker can die between walks, when no walk is listening for it.
          const exited = Deferred.makeUnsafe<null>();
          worker.on("error", () => {});
          worker.once("exit", () => Deferred.doneUnsafe(exited, Effect.succeed(null)));
          worker.unref();
          return { worker, exited };
        },
        catch: (cause) => new ProcFdWorkerStartError({ cause }),
      }),
      ({ worker }) =>
        Effect.sync(() => {
          void worker.terminate().catch(() => {});
        }),
    ),
    idleTimeToLive: PROC_FD_WORKER_IDLE,
  });

  // Null when the worker failed. Scans are serialized, so a worker has one walk at a time.
  const walkProcFdsInWorker = Effect.fnUntraced(
    function* (pids: ReadonlyArray<string>, inodes: ReadonlySet<string>) {
      const { worker, exited } = yield* RcRef.get(procFdWorkerRef);
      const walk = yield* Effect.callback<typeof ProcFdWalk.Type | null>((resume) => {
        worker.once("message", (reply) =>
          resume(Effect.succeed(Option.getOrNull(decodeProcFdWalk(reply)))),
        );
        worker.postMessage({ pids, inodes, budget: PROC_FD_WALK_LIMIT }, []);
      }).pipe(
        Effect.raceFirst(Deferred.await(exited)),
        // A walk cannot be cancelled; drop its worker so the next walk never reads a late reply.
        Effect.onInterrupt(() => RcRef.invalidate(procFdWorkerRef)),
      );
      if (walk === null) {
        yield* RcRef.invalidate(procFdWorkerRef);
        return null;
      }
      return { owners: new Map(walk.owners), budget: walk.budget };
    },
    Effect.scoped,
    Effect.catchTags({ ProcFdWorkerStartError: () => Effect.succeed(null) }),
  );

  const findSocketOwners = Effect.fn("PortDiscovery.findSocketOwners")(function* (
    inodes: ReadonlySet<string>,
  ) {
    const entries = yield* fileSystem.readDirectory("/proc").pipe(Effect.option);
    if (Option.isNone(entries)) return null;
    const pids = entries.value.filter((entry) => /^\d+$/.test(entry));
    const { owners, budget } =
      (pids.length >= PROC_FD_WORKER_MIN_PIDS ? yield* walkProcFdsInWorker(pids, inodes) : null) ??
      (yield* walkProcFds(pids, inodes));
    const lsofMissing = yield* Ref.get(lsofMissingRef);
    return budget <= 0 && owners.size < inodes.size && !lsofMissing ? null : owners;
  });

  const scanProcListeners = Effect.fn("PortDiscovery.scanProcListeners")(function* (
    resolveOwners: (pids: ReadonlyArray<number>) => Effect.Effect<ReadonlyMap<number, ServerOwner>>,
  ) {
    if (hostPlatform !== "linux") return null;
    const tables = yield* Effect.forEach(["/proc/net/tcp", "/proc/net/tcp6"], (path) =>
      fileSystem.readFileString(path).pipe(
        // Kernels without IPv6 omit tcp6; a denied table can hide listeners on a shared port.
        Effect.catchIf(
          (error) => error.reason._tag === "NotFound",
          () => Effect.succeed(null),
        ),
        Effect.option,
      ),
    );
    if (tables.some(Option.isNone)) return null;
    const readable = tables.flatMap((table) =>
      Option.isSome(table) && table.value !== null ? [table.value] : [],
    );
    if (
      readable.length === 0 ||
      readable.some(
        (table) => !/^\s*sl\s+local_address\s+(?:rem|remote)_address\s+st\s/.test(table),
      )
    )
      return null;
    const listeners = readable.flatMap(parseProcNetTcp);
    const known = yield* Ref.get(socketOwnersRef);
    const knownMisses = yield* Ref.get(socketOwnerMissesRef);
    const inodes = new Set(listeners.map((listener) => listener.inode));
    // Walk fds only for unowned sockets; stop after repeated misses for inaccessible or exited processes.
    const unseen = new Set(
      [...inodes].filter(
        (inode) => !known.has(inode) && (knownMisses.get(inode) ?? 0) < SOCKET_OWNER_ATTEMPTS,
      ),
    );
    const found = unseen.size === 0 ? new Map() : yield* findSocketOwners(unseen);
    if (found === null) return null;
    const owners = new Map([...known, ...found].filter(([inode]) => inodes.has(inode)));
    const misses = new Map([...knownMisses].filter(([inode]) => inodes.has(inode)));
    for (const inode of unseen) {
      if (!found.has(inode)) misses.set(inode, (misses.get(inode) ?? 0) + 1);
    }
    yield* Ref.set(socketOwnersRef, owners);
    yield* Ref.set(socketOwnerMissesRef, misses);
    const serverOwners = yield* resolveOwners([
      ...new Set([...owners.values()].map(({ pid }) => pid)),
    ]);
    const seen = new Map<number, DiscoveredLocalServer>();
    for (const { port, inode } of listeners) {
      const socketOwner = owners.get(inode) ?? null;
      const owner = socketOwner === null ? undefined : serverOwners.get(socketOwner.pid);
      const existing = seen.get(port);
      if (existing && (existing.pid !== null || socketOwner === null)) {
        if (owner === undefined) seen.set(port, { ...existing, ...UNOWNED });
        continue;
      }
      seen.set(port, {
        host: "localhost",
        port,
        url: `http://localhost:${port}`,
        processName: socketOwner?.processName ?? null,
        pid: socketOwner?.pid ?? null,
        ...(existing ? UNOWNED : (owner ?? UNOWNED)),
      });
    }
    return {
      listeners: [...seen.values()].toSorted((left, right) => left.port - right.port),
      owners: serverOwners,
    };
  });

  const probeWebUrl = Effect.fn("PortDiscovery.probeWebUrl")((url: string) =>
    httpClient.get(url).pipe(
      Effect.map((response) => {
        const location = response.headers.location?.trim();
        if (NAVIGATION_REDIRECT_STATUSES.has(response.status) && location) return url;
        if (response.status < 200 || response.status >= 300) return null;
        if (response.status === 204 || response.status === 205) return null;
        const contentType = response.headers["content-type"]
          ?.split(";", 1)[0]
          ?.trim()
          .toLowerCase();
        return contentType === "text/html" || contentType === "application/xhtml+xml" ? url : null;
      }),
      Effect.scoped,
      Effect.timeoutOption(WEB_PROBE_TIMEOUT),
      Effect.map(Option.getOrNull),
      Effect.orElseSucceed(() => null),
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
    ),
  );

  const makeWebProbeGroups = (
    servers: ReadonlyArray<DiscoveredLocalServer>,
    configuredUrls: ReadonlyArray<string>,
  ): ReadonlyArray<WebProbeGroup> => {
    const serversByKey = new Map(
      servers.map((server) => [localServerKey(server.host, server.port), server] as const),
    );
    const groups: WebProbeGroup[] = [];
    const configuredResources = new Set<string>();

    for (const raw of configuredUrls) {
      const url = new URL(raw);
      const port = urlPort(url);
      const key = localServerKey(url.hostname, port);
      const resourceKey = webProbeCacheKey(raw);
      if (configuredResources.has(resourceKey)) continue;
      configuredResources.add(resourceKey);
      groups.push({
        server: serversByKey.get(key) ?? {
          host: url.hostname,
          port,
          url: raw,
          processName: null,
          pid: null,
          terminal: null,
        },
        url: raw,
        configuredKey: resourceKey,
      });
    }

    return groups;
  };

  // Only configured URLs are requested. Owned listeners are listed as plain HTTP without a
  // request: owning a process says nothing about its protocol, and HTTP or TLS bytes break
  // binary ones such as Unity's test runner or Steam's IPC.
  // Idle polls omit this span; requested scans and uncached probes retain their own spans.
  const probeWebServers = Effect.fnUntraced(function* (
    servers: ReadonlyArray<DiscoveredLocalServer>,
    configuredUrls: ReadonlyArray<string>,
  ) {
    const nowMillis = yield* Clock.currentTimeMillis;
    const cached = yield* Ref.get(webProbeCacheRef);
    const groups = makeWebProbeGroups(servers, configuredUrls);
    const probed = yield* Effect.forEach(
      groups,
      (group) => {
        const { pid } = group.server;
        const cachedProbe = cached.get(group.configuredKey);
        return cachedProbe?.pid === pid && cachedProbe.expiresAtMillis > nowMillis
          ? Effect.succeed({ group, probe: cachedProbe, fresh: false })
          : probeWebUrl(group.url).pipe(
              Effect.map((result) => ({
                group,
                probe: { pid, isWeb: result !== null, expiresAtMillis: 0 },
                fresh: true,
              })),
            );
      },
      { concurrency: WEB_PROBE_CONCURRENCY },
    );
    const completedAtMillis = yield* Clock.currentTimeMillis;
    const nextCache = new Map(
      [...cached].filter(([, probe]) => probe.expiresAtMillis > completedAtMillis),
    );
    const configured = new Map<string, DiscoveredLocalServer>();
    for (const { group, probe, fresh } of probed) {
      nextCache.set(
        group.configuredKey,
        fresh ? { ...probe, expiresAtMillis: completedAtMillis + WEB_PROBE_CACHE_TTL_MS } : probe,
      );
      if (probe.isWeb) configured.set(group.configuredKey, { ...group.server, url: group.url });
    }
    yield* Ref.set(webProbeCacheRef, nextCache);
    return { discovered: servers.filter(isOwned), configured } satisfies WebProbeSnapshot;
  });

  // Query visible server process names via FFI, falling back to tasklist for inaccessible PIDs.
  const withWindowsProcessNames = Effect.fn("PortDiscovery.withWindowsProcessNames")(function* (
    snapshot: WebProbeSnapshot,
  ) {
    const servers = [...snapshot.discovered, ...snapshot.configured.values()];
    const pids = new Set(servers.flatMap((server) => (server.pid === null ? [] : [server.pid])));
    const nowMillis = yield* Clock.currentTimeMillis;
    const cached = [...(yield* Ref.get(windowsProcessNamesRef))].filter(
      ([pid, entry]) => pids.has(pid) && entry.expiresAtMillis > nowMillis,
    );
    const cachedPids = new Set(cached.map(([pid]) => pid));
    const expiresAtMillis = nowMillis + WINDOWS_PROCESS_NAME_TTL_MS;
    const missingPids = [...pids].filter((pid) => !cachedPids.has(pid));
    const nativeNames = yield* WindowsProcessNames.readWindowsProcessNamesNative(missingPids);
    const tasklist = windowsSystem32Path(yield* HostProcess.Environment, "tasklist.exe");
    const fetched = yield* Effect.forEach(
      missingPids.filter((pid) => !nativeNames.has(pid)),
      (pid) =>
        processRunner
          .run({
            command: tasklist,
            args: ["/FO", "CSV", "/NH", "/FI", `PID eq ${pid}`],
            timeout: Duration.millis(WINDOWS_LISTENER_TIMEOUT_MS),
            maxOutputBytes: 64 * 1024,
          })
          .pipe(
            Effect.map((result) =>
              exitedWithError(result)
                ? []
                : [
                    [
                      pid,
                      { name: parseTasklistProcessName(result.stdout, pid), expiresAtMillis },
                    ] as const,
                  ],
            ),
            Effect.orElseSucceed(() => []),
          ),
      { concurrency: WINDOWS_PROCESS_NAME_CONCURRENCY },
    );
    const native = [...nativeNames].map(([pid, name]) => [pid, { name, expiresAtMillis }] as const);
    const names = new Map([...cached, ...native, ...fetched.flat()]);
    yield* Ref.set(windowsProcessNamesRef, names);
    const withName = (server: DiscoveredLocalServer): DiscoveredLocalServer =>
      server.pid === null || server.processName !== null
        ? server
        : { ...server, processName: names.get(server.pid)?.name ?? null };
    return {
      discovered: snapshot.discovered.map(withName),
      configured: new Map([...snapshot.configured].map(([key, server]) => [key, withName(server)])),
    } satisfies WebProbeSnapshot;
  });

  const recoverProcessProbeFailure =
    (probe: "lsof" | "netstat" | "windows-listeners") => (error: ProcessRunner.ProcessRunError) =>
      Effect.logDebug("preview port process probe failed; probing configured URLs only", {
        cause: error,
        probe,
        platform: hostPlatform,
      }).pipe(Effect.as(null));

  const terminalOwnersOf = (state: ScannerState): ReadonlyMap<number, ServerOwner> => {
    const terminalOwners = new Map<number, ServerOwner>();
    for (const registration of state.terminalProcesses.values()) {
      for (const processId of registration.processIds) {
        terminalOwners.set(processId, { terminal: registration.owner, agent: null });
      }
    }
    return terminalOwners;
  };

  const emptyUnixScanResult = (): {
    readonly listeners: ReadonlyArray<DiscoveredLocalServer>;
    readonly owners: ReadonlyMap<number, ServerOwner>;
  } => ({ listeners: [], owners: new Map() });

  const readAgentListenerCandidates = Effect.gen(function* () {
    const launcherPid = yield* processLauncher.currentPid;
    const result = yield* processRunner.run({
      command: "ps",
      args: ["-x", "-E", "-ww", "-o", "pid=,ppid=,pgid=,command="],
      timeout: Duration.millis(PS_TIMEOUT_MS),
      maxOutputBytes: PS_MAX_OUTPUT_BYTES,
    });
    return exitedWithError(result)
      ? null
      : parseAgentListenerCandidates(result.stdout, process.pid, launcherPid);
  }).pipe(Effect.orElseSucceed(() => null));

  const readInheritedOwners = Effect.fnUntraced(function* (
    inherited: ReturnType<typeof parseMacNetstat>["inherited"],
    terminalPids: ReadonlyArray<number>,
    agentsPossible: boolean,
  ) {
    const endpoints = new Set(inherited.keys());
    // `requestedAgentScan` rises when an agent exits, which can leave a new holder.
    const key = [
      [...inherited].map(([endpoint, { creatorPid }]) => `${endpoint}:${creatorPid}`),
      terminalPids,
      agentsPossible && requestedAgentScan,
    ].join(" ");
    const last = yield* Ref.get(inheritedOwnersRef);
    const reusable =
      last?.key === key &&
      [...last.owners.values()].every((pids) => [...pids].every(isProcessAlive))
        ? last
        : null;
    // A live holder can pass on the socket. Recheck successes and back off repeated misses.
    if (
      reusable !== null &&
      (reusable.misses === 0 || reusable.misses >= SOCKET_OWNER_ATTEMPTS) &&
      reusable.expiresAtMillis > (yield* Clock.currentTimeMillis)
    ) {
      return reusable;
    }
    const agentPids = agentsPossible ? yield* readAgentListenerCandidates : [];
    const walk = yield* MacTcpListeners.inheritedListenerOwners(endpoints, [
      ...terminalPids,
      ...(agentPids ?? []),
    ]);
    const complete = walk.complete && agentPids !== null;
    const next = {
      owners: walk.owners,
      complete,
      key,
      misses: complete && walk.owners.size === endpoints.size ? 0 : (reusable?.misses ?? 0) + 1,
      expiresAtMillis: (yield* Clock.currentTimeMillis) + MAC_OWNER_CACHE_TTL_MS,
    };
    yield* Ref.set(inheritedOwnersRef, next);
    return next;
  });

  const macListeners = Effect.fnUntraced(function* (
    raw: string,
    terminalPids: ReadonlyArray<number>,
    agentsPossible: boolean,
  ) {
    const { listeners, inherited } = parseMacNetstat(raw);
    if (inherited.size === 0) {
      yield* Ref.set(inheritedOwnersRef, null);
      return listeners;
    }
    const { owners, complete } = yield* readInheritedOwners(
      inherited,
      terminalPids,
      agentsPossible,
    );
    for (const [endpoint, { port }] of inherited) {
      const holders = owners.get(endpoint);
      for (const pid of holders ?? []) listeners.push({ port, pid });
      // An unknown holder keeps the port unowned without hiding the holders that were found.
      if (!holders || !complete) listeners.push({ port, pid: null });
    }
    return listeners;
  });

  const scanUnixListeners = Effect.fnUntraced(function* (
    resolveOwners: (pids: ReadonlyArray<number>) => Effect.Effect<ReadonlyMap<number, ServerOwner>>,
    terminalPids: ReadonlyArray<number>,
    agentsPossible: boolean,
  ) {
    const fromProc = yield* scanProcListeners(resolveOwners);
    if (fromProc !== null) return fromProc;
    const mac = hostPlatform === "darwin";
    const recover = recoverProcessProbeFailure(mac ? "netstat" : "lsof");
    if (yield* Ref.get(lsofMissingRef)) return emptyUnixScanResult();
    const result = yield* processRunner
      .run({
        ...(mac ? MAC_LISTENER_PROBE : LSOF_PROBE),
        pollSemaphore: listenerProbeSemaphore,
        timeout: Duration.millis(LISTENER_PROBE_TIMEOUT_MS),
        // Partial output could hide another app's listener on an owned port.
        maxOutputBytes: 1024 * 1024,
      })
      .pipe(
        Effect.catchTags({
          ProcessSpawnError: (error) =>
            (!mac && isCommandNotFound(error) ? Ref.set(lsofMissingRef, true) : Effect.void).pipe(
              Effect.andThen(recover(error)),
            ),
          ProcessStdinError: recover,
          ProcessOutputLimitError: recover,
          ProcessReadError: recover,
          ProcessTimeoutError: recover,
        }),
      );
    if (result !== null) {
      if (mac && result.code !== 0) return emptyUnixScanResult();
      if (result.code !== SHELL_COMMAND_NOT_FOUND) {
        const rows = mac
          ? yield* macListeners(result.stdout, terminalPids, agentsPossible)
          : parseLsofOutput(result.stdout);
        const owners = yield* resolveOwners([
          ...new Set(rows.flatMap(({ pid }) => (pid === null ? [] : [pid]))),
        ]);
        return { listeners: discoveredListeners(rows, owners), owners };
      }
      yield* Ref.set(lsofMissingRef, true);
    }
    // A missing lsof makes a bounded, partial /proc owner walk the only available discovery.
    const withoutLsof = (yield* Ref.get(lsofMissingRef))
      ? yield* scanProcListeners(resolveOwners)
      : null;
    return withoutLsof ?? emptyUnixScanResult();
  });

  // Routine polling helpers share operation/probe spans instead of tracing every tick.
  const scanUnlocked = Effect.fnUntraced(function* (configuredUrls: ReadonlyArray<string>) {
    if (!listenerDiscovery) return yield* probeWebServers([], configuredUrls);
    const state = yield* Ref.get(stateRef);
    const terminalOwners = terminalOwnersOf(state);
    // A server an agent started can outlive the agent, so listeners are read while the last scan
    // still found one.
    const agentsPossible =
      hostPlatform !== "win32" &&
      (runningAgents > 0 ||
        requestedAgentScan !== completedAgentScan ||
        [...(yield* Ref.get(agentThreadsRef)).values()].some((threadId) => threadId !== null));
    if (terminalOwners.size === 0 && configuredUrls.length === 0 && !agentsPossible) {
      return { discovered: [], configured: new Map() } satisfies WebProbeSnapshot;
    }
    const request = requestedAgentScan;
    const resolveOwners = (pids: ReadonlyArray<number>) =>
      agentsPossible
        ? withAgentOwners(terminalOwners, pids, request)
        : Effect.succeed(terminalOwners);
    if (hostPlatform === "win32") {
      const recoverWindowsProbeFailure = recoverProcessProbeFailure("windows-listeners");
      const listeners = yield* WindowsTcpListeners.queryWindowsTcpListeners(
        processRunner,
        "netstat.exe",
      ).pipe(
        Effect.map((snapshot) =>
          snapshot === null ? null : discoveredListeners(snapshot, terminalOwners),
        ),
        Effect.catchTags({
          ProcessSpawnError: recoverWindowsProbeFailure,
          ProcessStdinError: recoverWindowsProbeFailure,
          ProcessOutputLimitError: recoverWindowsProbeFailure,
          ProcessReadError: recoverWindowsProbeFailure,
          ProcessTimeoutError: recoverWindowsProbeFailure,
        }),
      );
      return yield* withWindowsProcessNames(
        yield* probeWebServers(listeners ?? [], configuredUrls),
      );
    }
    const { listeners } = yield* scanUnixListeners(
      resolveOwners,
      [...terminalOwners.keys()],
      agentsPossible,
    );
    return yield* probeWebServers(listeners, configuredUrls);
  });

  const clearOwnerCaches = Effect.gen(function* () {
    yield* Ref.set(socketOwnersRef, new Map());
    yield* Ref.set(socketOwnerMissesRef, new Map());
    yield* Ref.set(inheritedOwnersRef, null);
    const threads = yield* Ref.getAndSet(agentThreadsRef, new Map());
    if ([...threads.values()].some((listener) => listener !== null)) requestedAgentScan += 1;
  });

  const hasAgentServerForThreads: PortDiscovery["Service"]["hasAgentServerForThreads"] = Effect.fn(
    "PortDiscovery.hasAgentServerForThreads",
  )(function* (threadIds) {
    if (threadIds.size === 0 || !listenerDiscovery) return false;
    return yield* scanSemaphore.withPermits(1)(
      Effect.gen(function* () {
        const state = yield* Ref.get(stateRef);
        const terminalOwners = terminalOwnersOf(state);
        // Re-read ownership even while retained: a PID reused between polls must not pin a session.
        yield* clearOwnerCaches;
        const request = requestedAgentScan;
        const resolveOwners = (pids: ReadonlyArray<number>) =>
          withAgentOwners(terminalOwners, pids, request);
        // Inspect per-PID owners before presentation port deduplication so two listeners sharing
        // a port (e.g. IPv4 vs IPv6 or an unowned sibling) never mask a live agent server.
        const owners =
          hostPlatform === "win32"
            ? yield* WindowsTcpListeners.queryWindowsTcpListeners(
                processRunner,
                "netstat.exe",
              ).pipe(
                Effect.orElseSucceed(() => null),
                Effect.flatMap((listeners) =>
                  listeners === null
                    ? Effect.succeed(new Map<number, ServerOwner>())
                    : resolveOwners([
                        ...new Set(listeners.flatMap(({ pid }) => (pid === null ? [] : [pid]))),
                      ]),
                ),
              )
            : (yield* scanUnixListeners(resolveOwners, [...terminalOwners.keys()], true)).owners;
        return [...owners.values()].some(
          (owner) =>
            owner.terminal === null && owner.agent != null && threadIds.has(owner.agent.threadId),
        );
      }).pipe(
        Effect.ensuring(
          Effect.gen(function* () {
            // Unretained caches are not polled, so leave nothing for the next check to trust.
            if ((yield* Ref.get(stateRef)).retainCount !== 0) return;
            yield* clearOwnerCaches;
          }),
        ),
      ),
    );
  });

  const scanSnapshot = (configuredUrls: ReadonlyArray<string>) =>
    scanSemaphore.withPermits(1)(scanUnlocked(configuredUrls));

  const scanOnce: PortDiscovery["Service"]["scan"] = (configuredUrls = []) => {
    const normalized = normalizeConfiguredUrls(configuredUrls);
    return scanSnapshot(normalized).pipe(
      Effect.map((snapshot) => projectWebProbeSnapshot(snapshot, normalized)),
      Effect.withSpan("PortDiscovery.scan"),
    );
  };

  const pollTick = Effect.fnUntraced(
    function* () {
      const { listeners } = yield* Ref.get(stateRef);
      // Retaining without a subscriber is followed by the caller's own scan.
      if (listeners.size === 0) return;
      const configuredUrls = [
        ...new Set([...listeners.values()].flatMap((subscription) => subscription.configuredUrls)),
      ];
      const snapshot = yield* scanSnapshot(configuredUrls);
      const notifications = yield* Ref.modify(stateRef, (state) => {
        const listeners = new Map(state.listeners);
        const changed: Array<readonly [Listener, ReadonlyArray<DiscoveredLocalServer>]> = [];
        for (const [listener, subscription] of listeners) {
          const next = projectWebProbeSnapshot(snapshot, subscription.configuredUrls);
          if (serversEqual(subscription.lastSnapshot, next)) continue;
          listeners.set(listener, { ...subscription, lastSnapshot: next });
          changed.push([listener, next]);
        }
        return [changed, { ...state, listeners }];
      });
      yield* Effect.forEach(notifications, ([listener, servers]) => listener(servers), {
        discard: true,
      });
    },
    Effect.catchCause((cause: Cause.Cause<never>) =>
      Effect.logWarning("preview port scan failed", Cause.pretty(cause)),
    ),
  );

  const retained = yield* Latch.make();
  const pollIfRetained = Effect.suspend(() => (retained.isOpen() ? pollTick() : Effect.void));
  const scheduledPoll = Effect.gen(function* () {
    yield* retained.await;
    yield* Effect.sleep(POLL_INTERVAL);
    // The last release can happen during the delay or the policy read. Let in-flight scans finish.
    if (!retained.isOpen() || !(yield* backgroundPolicy.shouldRunOpportunisticWork)) return;
    yield* pollIfRetained;
  });
  yield* Effect.forkScoped(scheduledPoll.pipe(Effect.forever, withoutParentSpan));

  const acquireRetention = Effect.fn("PortDiscovery.retain")(function* () {
    const wasIdle = yield* Ref.modify(stateRef, (state) => {
      if (state.retainCount === 0) retained.openUnsafe();
      return [state.retainCount === 0, { ...state, retainCount: state.retainCount + 1 }];
    });
    if (wasIdle) {
      yield* pollTick();
    }
  });

  const releaseRetention = Effect.gen(function* () {
    const idle = yield* Ref.modify(stateRef, (state) => {
      const retainCount = Math.max(0, state.retainCount - 1);
      if (retainCount === 0) retained.closeUnsafe();
      return [retainCount === 0, { ...state, retainCount }];
    });
    if (!idle) return;
    yield* scanSemaphore.withPermits(1)(clearOwnerCaches);
  });

  const retain: PortDiscovery["Service"]["retain"] = Effect.acquireRelease(
    acquireRetention(),
    () => releaseRetention,
  );

  const subscribe: PortDiscovery["Service"]["subscribe"] = Effect.fn("PortDiscovery.subscribe")(
    (input, listener) =>
      Effect.acquireRelease(
        Ref.update(stateRef, (state) => {
          const listeners = new Map(state.listeners);
          listeners.set(listener, {
            configuredUrls: normalizeConfiguredUrls(input.configuredUrls),
            lastSnapshot: input.initialSnapshot,
          });
          return { ...state, listeners };
        }),
        () =>
          Ref.update(stateRef, (state) => {
            const listeners = new Map(state.listeners);
            listeners.delete(listener);
            return { ...state, listeners };
          }),
      ),
  );

  const registerTerminalProcesses: PortDiscovery["Service"]["registerTerminalProcesses"] =
    Effect.fn("PortDiscovery.registerTerminalProcesses")(function* (input) {
      const owner = {
        threadId: ThreadId.make(input.threadId),
        terminalId: input.terminalId,
      };
      const processIds = new Set(
        input.processIds.filter((processId) => Number.isInteger(processId) && processId > 0),
      );
      yield* Ref.update(stateRef, (state) => {
        const terminalProcesses = new Map(state.terminalProcesses);
        const key = terminalOwnerKey(owner);
        if (processIds.size === 0) {
          terminalProcesses.delete(key);
        } else {
          terminalProcesses.set(key, { owner, processIds });
        }
        return { ...state, terminalProcesses };
      });
    });

  const unregisterTerminal: PortDiscovery["Service"]["unregisterTerminal"] = Effect.fn(
    "PortDiscovery.unregisterTerminal",
  )(function* (input) {
    yield* Ref.update(stateRef, (state) => {
      const terminalProcesses = new Map(state.terminalProcesses);
      terminalProcesses.delete(terminalOwnerKey(input));
      return { ...state, terminalProcesses };
    });
  });

  const trackAgent: PortDiscovery["Service"]["trackAgent"] = () => {
    runningAgents += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      runningAgents -= 1;
      requestedAgentScan += 1;
    };
  };

  const watchAgentCommandStops: PortDiscovery["Service"]["watchAgentCommandStops"] = (watcher) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        agentCommandStopWatchers.add(watcher);
      }),
      () => Effect.sync(() => agentCommandStopWatchers.delete(watcher)),
    );

  /** Each process's launch values for `names`; a process that cannot be read is left out. */
  const readEnvironmentVariables = Effect.fn("PortDiscovery.readEnvironmentVariables")(function* (
    pids: ReadonlyArray<number>,
    names: ReadonlyArray<string>,
  ) {
    if (hostPlatform === "linux") {
      const read = yield* Effect.forEach(pids, (pid) =>
        fileSystem.readFileString(`/proc/${pid}/environ`).pipe(
          Effect.map((raw) => [pid, parseEnvironmentVariables(raw, "\0", names)] as const),
          Effect.option,
        ),
      );
      return new Map(read.flatMap(Option.toArray));
    }
    const readCommandLines = (withEnvironment: boolean) =>
      processRunner
        .run({
          command: "ps",
          args: [
            ...(withEnvironment ? ["-E"] : []),
            "-ww",
            "-o",
            "pid=,command=",
            "-p",
            pids.join(","),
          ],
          timeout: Duration.millis(PS_TIMEOUT_MS),
          maxOutputBytes: PS_MAX_OUTPUT_BYTES,
        })
        .pipe(
          Effect.map((result) => parsePsCommandLines(result.stdout)),
          Effect.orElseSucceed(() => new Map<number, string>()),
        );
    // `ps -E` prints the environment after the arguments, so the arguments alone are read
    // separately and only what follows them counts as environment.
    const [withEnvironment, argumentsOnly] = yield* Effect.all(
      [readCommandLines(true), readCommandLines(false)],
      { concurrency: 2 },
    );
    const variables = new Map<number, ReadonlyMap<string, string>>();
    for (const [pid, line] of withEnvironment) {
      const commandLine = argumentsOnly.get(pid);
      if (commandLine !== undefined && line.startsWith(commandLine)) {
        variables.set(pid, parseEnvironmentVariables(line.slice(commandLine.length), /\s+/, names));
      }
    }
    return variables;
  });

  const agentCommandStops = Effect.fn("PortDiscovery.agentCommandStops")(function* (
    leader: ProcessTableRow | undefined,
  ) {
    const watchers = [...agentCommandStopWatchers];
    if (leader === undefined || watchers.length === 0) return [];
    const names = [...new Set(watchers.map((watcher) => watcher.variable))];
    const commands = agentCommandsInGroup(
      yield* readEnvironmentVariables([leader.pid, leader.ppid], names),
      leader,
    );
    return watchers.flatMap((watcher) => {
      const command = commands.get(watcher.variable);
      return command === undefined ? [] : [{ watcher, command }];
    });
  });

  // Fails when `ps` does, so an empty table never reads as every process having exited.
  const readProcessTable = Effect.suspend(() =>
    processRunner.run({
      command: "ps",
      args: ["-A", "-o", "pid=,ppid=,pgid="],
      timeout: Duration.millis(PS_TIMEOUT_MS),
      maxOutputBytes: PS_MAX_OUTPUT_BYTES,
    }),
  ).pipe(
    Effect.mapError((cause) => new PreviewStopLocalServerError({ reason: "signal-failed", cause })),
    Effect.filterOrFail(
      (result) => !exitedWithError(result),
      () => new PreviewStopLocalServerError({ reason: "signal-failed" }),
    ),
    Effect.map((result) => parseProcessTable(result.stdout)),
  );

  const signalUntilStopped = Effect.fn("PortDiscovery.signalUntilStopped")(function* (
    input: PreviewStopLocalServerInput,
  ) {
    if (hostPlatform === "win32") {
      return yield* new PreviewStopLocalServerError({ reason: "unsupported" });
    }
    // A socket can outlive its cached owner. Wait for any in-flight scan before invalidating
    // that owner, so the /proc fallback confirms who holds it before a signal is sent.
    yield* scanSemaphore.withPermits(1)(
      Ref.update(
        socketOwnersRef,
        (owners) => new Map([...owners].filter(([, owner]) => owner.pid !== input.pid)),
      ).pipe(Effect.andThen(Ref.set(inheritedOwnersRef, null))),
    );
    // The pid comes from a client, so only a server this scan attributes to a thread is signaled,
    // from its environment as read now.
    yield* Ref.update(agentThreadsRef, (threads) => {
      const next = new Map(threads);
      next.delete(input.pid);
      return next;
    });
    requestedAgentScan += 1;
    const listed = (yield* scanOnce()).some(
      (server) => server.pid === input.pid && server.port === input.port && isOwned(server),
    );
    if (!listed) return yield* new PreviewStopLocalServerError({ reason: "not-found" });
    const table = yield* readProcessTable;
    // It exited after the scan, so there is nothing left to stop.
    if (!table.has(input.pid)) return;
    const group = stoppableProcessGroup(
      table,
      input.pid,
      process.pid,
      yield* processLauncher.currentPid,
    );
    if (group === null) return yield* new PreviewStopLocalServerError({ reason: "shared-group" });
    const signalGroupFn = yield* ProcessGroupSignaler;
    // False when the whole group already exited.
    const signalGroup = (signal: "SIGTERM" | "SIGKILL") =>
      Effect.suspend(() => {
        try {
          signalGroupFn(group, signal);
          return Effect.succeed(true);
        } catch (cause) {
          return isNoSuchProcess(cause)
            ? Effect.succeed(false)
            : Effect.fail(new PreviewStopLocalServerError({ reason: "signal-failed", cause }));
        }
      });
    // Told before the signal, since the CLI can report the exit before a later step runs.
    const commandStops = yield* agentCommandStops(table.get(group));
    yield* Effect.forEach(commandStops, ({ watcher, command }) => watcher.onStop(command), {
      discard: true,
    });
    const abandonCommandStops = Effect.forEach(
      commandStops,
      ({ watcher, command }) => watcher.onStopAbandoned(command),
      { discard: true },
    );
    if (!(yield* signalGroup("SIGTERM").pipe(Effect.tapError(() => abandonCommandStops)))) {
      return yield* abandonCommandStops;
    }
    // While one of the group's original members is still in it, the group has not been reused,
    // so SIGKILL goes only to the job that ignored SIGTERM.
    const members = [...table.values()].filter((row) => row.pgid === group).map((row) => row.pid);
    const jobRunning = readProcessTable.pipe(
      Effect.map((current) => members.some((pid) => current.get(pid)?.pgid === group)),
      Effect.orElseSucceed(() => false),
    );
    const deadline = (yield* Clock.currentTimeMillis) + STOP_GRACE_MS;
    while ((yield* Clock.currentTimeMillis) < deadline) {
      yield* Effect.sleep(STOP_POLL_INTERVAL);
      if (!(yield* jobRunning)) return;
    }
    yield* signalGroup("SIGKILL");
  });

  const stopServer: PortDiscovery["Service"]["stopServer"] = (input) =>
    // Subscribers see the server leave now rather than on the next poll.
    signalUntilStopped(input).pipe(Effect.andThen(pollIfRetained));

  return PortDiscovery.of({
    scan: scanOnce,
    subscribe,
    retain,
    registerTerminalProcesses,
    unregisterTerminal,
    trackAgent,
    watchAgentCommandStops,
    stopServer,
    hasAgentServerForThreads,
  });
}).pipe(Effect.withSpan("PortDiscovery.make"));

export const layer = Layer.effect(PortDiscovery, make);

/** A scanner that tracks nothing, for tests that build provider runners without a host. */
export const layerTestWith = (
  overrides?: Partial<Pick<PortDiscovery["Service"], "hasAgentServerForThreads">>,
) =>
  Layer.mock(PortDiscovery)({
    trackAgent: () => () => undefined,
    watchAgentCommandStops: () => Effect.void,
    hasAgentServerForThreads: overrides?.hasAgentServerForThreads ?? (() => Effect.succeed(false)),
  });

export const layerTest = layerTestWith();
