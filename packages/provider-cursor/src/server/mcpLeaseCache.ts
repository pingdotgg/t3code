// oxlint-disable effecttsgo/node-builtin-import -- Runs inside the SDK's promise-based lease factory and reads the files the SDK reads.
import type { McpServerConfig } from "@cursor/sdk";
import * as NodeAsyncHooks from "node:async_hooks";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

type ServerConfig = {
  readonly command?: string;
  readonly args?: ReadonlyArray<string>;
  readonly url?: string;
};
type PolicySubject = { readonly command?: string | undefined; readonly url?: string | undefined };

// The parts of the SDK's internal MCP lease and loader inputs this cache reads.
interface SdkMcpClient {
  readonly config: ServerConfig;
  readonly getState: (context: unknown) => Promise<{ readonly kind: string }>;
}
interface SdkMcpLease {
  readonly getClients: (context: unknown) => Promise<Record<string, SdkMcpClient>>;
  readonly dispose?: () => Promise<void>;
}
interface SdkLeaseRequest {
  readonly config: {
    readonly teamSettingsService: {
      readonly getMcpServerBlockInfo?: (server: PolicySubject) => Promise<unknown>;
      readonly getMcpNetworkControlsConfig?: (server: PolicySubject) => Promise<unknown>;
    };
    readonly initializationCtx: unknown;
    readonly includeProjectMcp?: boolean;
    readonly includeUserMcp?: boolean;
  };
  readonly session: {
    readonly workspaceState: {
      readonly workingDirectory?: string;
      readonly projectRoot?: string;
      readonly projectDirectory?: string;
    };
  };
  readonly create: () => Promise<SdkMcpLease>;
}
type LeaseHook = (request: SdkLeaseRequest) => Promise<SdkMcpLease>;

// The SDK builds a new MCP lease for every send that carries `mcpServers` and closes it when the
// run ends. The @cursor/sdk patch lets this hook supply that lease for the run's root session.
const MCP_LEASE_HOOK = Symbol.for("@cursor/sdk.mcpLease");
const leaseHook = new NodeAsyncHooks.AsyncLocalStorage<LeaseHook>();

interface HeldLease {
  readonly lease: SdkMcpLease;
  readonly borrowed: SdkMcpLease;
  readonly key: string;
  /** Whether the team policy and the connections are still as they were. */
  readonly isCurrent: () => Promise<boolean>;
}

const readConfig = (file: string) =>
  NodeFSP.readFile(file, "utf8").then(
    (contents) => contents,
    (error: NodeJS.ErrnoException) => ({ unreadable: error.code }),
  );

function configFiles({ config, session: { workspaceState } }: SdkLeaseRequest) {
  const root = workspaceState.projectRoot ?? workspaceState.workingDirectory;
  const { projectDirectory } = workspaceState;
  if (root === undefined || projectDirectory === undefined) return [];
  return [
    ...(config.includeProjectMcp ? [NodePath.join(root, ".cursor", "mcp.json")] : []),
    ...(config.includeUserMcp ? [NodePath.join(NodeOS.homedir(), ".cursor", "mcp.json")] : []),
    NodePath.join(projectDirectory, "mcp-disabled.json"),
  ];
}

const policySubject = (server: ServerConfig): PolicySubject => ({
  command:
    server.command === undefined ? undefined : [server.command, ...(server.args ?? [])].join(" "),
  url: server.url,
});

/** What the SDK's team MCP policy decides for each server. The SDK asks only while it builds a lease. */
async function teamPolicy({ config }: SdkLeaseRequest, servers: ReadonlyArray<PolicySubject>) {
  const team = config.teamSettingsService;
  return JSON.stringify(
    await Promise.all(
      servers.map((server) =>
        Promise.all([
          team.getMcpServerBlockInfo?.(server),
          team.getMcpNetworkControlsConfig?.(server),
        ]),
      ),
    ),
  );
}

const close = (lease: SdkMcpLease | undefined) => {
  lease?.dispose?.().catch(() => undefined);
};

async function hold(request: SdkLeaseRequest, key: string, inline: ReadonlyArray<PolicySubject>) {
  const context = request.config.initializationCtx;
  // Read before the lease is built, so a policy change during the build is seen on the next turn.
  const inlinePolicy = await teamPolicy(request, inline);
  const lease = await request.create();
  const clients = Object.values(await lease.getClients(context));
  const loaded = clients.map((client) => policySubject(client.config));
  const loadedPolicy = await teamPolicy(request, loaded);

  // A server that never connected stays failed, so an unreachable one costs its timeout once.
  const connected = new Set<SdkMcpClient>();
  const isReady = (client: SdkMcpClient) =>
    client.getState(context).then(
      (state) => state.kind === "ready",
      () => false,
    );
  for (const client of clients) {
    void isReady(client).then((ready) => {
      if (ready) connected.add(client);
    });
  }

  return {
    lease,
    // The SDK closes the lease it gets when the run ends. This one stays open for the next run.
    borrowed: Object.assign(Object.create(lease) as SdkMcpLease, {
      dispose: async () => undefined,
    }),
    key,
    isCurrent: async () =>
      (await teamPolicy(request, inline)) === inlinePolicy &&
      (await teamPolicy(request, loaded)) === loadedPolicy &&
      (await Promise.all(Array.from(connected, isReady))).every(Boolean),
  } satisfies HeldLease;
}

/**
 * Keeps one agent's MCP connections open between its turns. A turn reuses them while its servers,
 * the Cursor MCP config files and the team MCP policy are unchanged and no connected server died.
 * Otherwise the SDK builds a new lease, which applies the policy and rejects blocked servers.
 * A runtime mode change closes the provider session, and this cache with it.
 */
export function makeMcpLeaseCache() {
  let held: HeldLease | undefined;
  let closed = false;
  const release = () => {
    close(held?.lease);
    held = undefined;
  };

  return {
    /** Starts a run of this agent. `servers` are the `mcpServers` that run sends. */
    run: <A>(servers: Record<string, McpServerConfig> | undefined, start: () => A): A => {
      if (servers === undefined) {
        release();
        return start();
      }
      const hooks = globalThis as Record<symbol, unknown>;
      hooks[MCP_LEASE_HOOK] ??= () => leaseHook.getStore();
      return leaseHook.run(async (request) => {
        const key = JSON.stringify([
          servers,
          await Promise.all(configFiles(request).map(readConfig)),
        ]);
        const current = held;
        if (current?.key === key && (await current.isCurrent()) && held === current) {
          return current.borrowed;
        }
        release();
        const next = await hold(request, key, Object.values(servers).map(policySubject));
        if (closed) return next.lease;
        held = next;
        return next.borrowed;
      }, start);
    },
    close: () => {
      closed = true;
      release();
    },
  };
}
