// oxlint-disable effecttsgo/node-builtin-import -- Runs inside the SDK's promise-based lease factory and reads the files the SDK reads.
import type { McpServerConfig } from "@cursor/sdk";
import * as NodeAsyncHooks from "node:async_hooks";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

// The parts of the SDK's internal MCP lease and loader inputs this cache reads.
interface SdkMcpClient {
  readonly getState: (context: unknown) => Promise<{ readonly kind: string }>;
}
interface SdkMcpLease {
  readonly getClients: (context: unknown) => Promise<Record<string, SdkMcpClient>>;
  readonly dispose?: () => Promise<void>;
}
interface SdkLeaseRequest {
  readonly config: {
    readonly teamSettingsService: {
      /** Resolves to undefined when the settings cannot be read. */
      readonly getTeamAdminSettings?: () => Promise<
        { readonly toJson: () => Record<string, unknown> } | undefined
      >;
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

// Every team setting the SDK 1.7.0 loader reads to decide which servers start and how.
const TEAM_MCP_SETTINGS = [
  "allowedMcpConfiguration",
  "networkAllowlist",
  "cloudAgentEgressAllowlist",
  "cloudAgentMcpAllowlistApplied",
  "mirrorSandboxAllowlistForEgress",
  "unsandboxUserExtensionStdio",
  "memberSlackManagedWorkspaces",
  "memberSlackManagedWorkspacesUnreadable",
];

interface HeldLease {
  readonly lease: SdkMcpLease;
  readonly borrowed: SdkMcpLease;
  readonly key: string;
  readonly lostConnection: () => Promise<boolean>;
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

/** The team settings behind the SDK's MCP policy, which it applies only while it builds a lease. */
async function teamPolicy({ config: { teamSettingsService: team } }: SdkLeaseRequest) {
  // The loader tries a failed read once more.
  const settings = (
    (await team.getTeamAdminSettings?.()) ?? (await team.getTeamAdminSettings?.())
  )?.toJson();
  return settings === undefined ? null : TEAM_MCP_SETTINGS.map((name) => settings[name]);
}

const close = (lease: SdkMcpLease | undefined) => {
  lease?.dispose?.().catch(() => undefined);
};

async function hold(request: SdkLeaseRequest, key: string) {
  const context = request.config.initializationCtx;
  const lease = await request.create();
  const clients = await lease.getClients(context);

  // A server that never connected stays failed, so an unreachable one costs its timeout once.
  const connected: Array<SdkMcpClient> = [];
  const isReady = (client: SdkMcpClient) =>
    client.getState(context).then(
      (state) => state.kind === "ready",
      () => false,
    );
  for (const client of Object.values(clients)) {
    void isReady(client).then((ready) => {
      if (ready) connected.push(client);
    });
  }

  return {
    lease,
    // The SDK closes the lease it gets when the run ends. This one stays open for the next run.
    borrowed: Object.assign(Object.create(lease) as SdkMcpLease, {
      dispose: async () => undefined,
    }),
    key,
    lostConnection: async () => !(await Promise.all(connected.map(isReady))).every(Boolean),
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
        // Read before the lease is built, so a change during the build is seen on the next turn.
        const key = JSON.stringify([
          servers,
          await Promise.all([teamPolicy(request), ...configFiles(request).map(readConfig)]),
        ]);
        const current = held;
        if (current?.key === key && !(await current.lostConnection()) && held === current) {
          return current.borrowed;
        }
        release();
        const next = await hold(request, key);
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
