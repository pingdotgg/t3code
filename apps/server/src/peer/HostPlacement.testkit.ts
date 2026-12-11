import {
  EnvironmentId,
  OrchestratorMcpFailure,
  type HostResourcesSnapshot,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as PeerLinks from "./PeerLinks.ts";
import * as PeerMcpClient from "./PeerMcpClient.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { RepositoryIdentityResolver } from "../project/RepositoryIdentityResolver.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as HostResources from "../resourceTelemetry/HostResources.ts";

/** One call to a peer's tool; a scheduled task's launch also names the task. */
export type PeerCall = {
  readonly environmentId: string;
  readonly tool: string;
  readonly args: unknown;
  readonly scheduledTaskId?: string;
};

/** Linked machines as the shared placement sees them: each answers the probes and launches itself. */
export const REPOSITORY = "github.com/acme/app";
const GiB = 1024 ** 3;

export const load = (cpuUtilization: number, availableGiB: number): HostResourcesSnapshot => ({
  // Placement compares receipt times, not the sampling clock.
  sampledAt: 0,
  cpuUtilization,
  cpuCount: 32,
  availableMemoryBytes: availableGiB * GiB,
  totalMemoryBytes: 128 * GiB,
});

export interface Peer {
  readonly environmentId: string;
  /** A function reads the load afresh on each probe, for a machine whose load changes between calls. */
  readonly resources: HostResourcesSnapshot | undefined | (() => HostResourcesSnapshot);
  readonly projects?: ReadonlyArray<{ id: string; canonicalKey: string }>;
  readonly launch?: "ok" | "refuse" | "drop";
  readonly access?: "read-only" | "approval-required" | "full-access";
  /** What the machine's load reading does: answer (the default), fail, or never come back. */
  readonly reading?: "ok" | "fail" | "hang";
  readonly status?: "reachable" | "unreachable";
}

const project = (id: string, canonicalKey: string) => ({
  id,
  title: id,
  workspaceRoot: `/home/user/${id}`,
  repositoryIdentity: {
    canonicalKey,
    locator: { source: "git-remote", remoteName: "origin", remoteUrl: `https://${canonicalKey}` },
  },
  defaultModelSelection: null,
  scripts: [],
  createdAt: "2026-11-28T00:00:00.000Z",
  updatedAt: "2026-11-28T00:00:00.000Z",
  deletedAt: null,
});

export const hostMocks = (input: {
  readonly here: HostResourcesSnapshot;
  readonly peers: ReadonlyArray<Peer>;
  readonly calls: Ref.Ref<ReadonlyArray<PeerCall>>;
  readonly enabled?: boolean;
  /** Counts each read of the link list, which pings every link. */
  readonly listings?: Ref.Ref<number>;
  /** The provider instance the chat would use here. */
  readonly hereProvider?: { readonly instanceId: string; readonly driver: string };
}) => {
  const byId = new Map(input.peers.map((peer) => [peer.environmentId, peer]));
  return Layer.mergeAll(
    Layer.mock(PeerLinks.PeerLinks)({
      disabled: input.enabled === false ? "Linked environments are off." : undefined,
      list: Effect.suspend(() =>
        (input.listings === undefined
          ? Effect.void
          : Ref.update(input.listings, (count) => count + 1)
        ).pipe(
          Effect.as(
            input.peers.map((peer) => ({
              environmentId: EnvironmentId.make(peer.environmentId),
              label: peer.environmentId,
              urls: [`https://${peer.environmentId}`],
              access: peer.access ?? "full-access",
              linkedAt: DateTime.makeUnsafe("2026-11-27T00:00:00.000Z"),
              expiresAt: DateTime.makeUnsafe("2026-12-27T00:00:00.000Z"),
              lastReachedAt: null,
              lastError: null,
              status: peer.status ?? "reachable",
            })),
          ),
        ),
      ),
    }),
    Layer.mock(PeerMcpClient.PeerMcpClient)({
      call: ({ environmentId, tool, arguments: args, scheduledTaskId, success }) =>
        Effect.gen(function* () {
          yield* Ref.update(input.calls, (calls) => [
            ...calls,
            {
              environmentId,
              tool,
              args,
              ...(scheduledTaskId === undefined ? {} : { scheduledTaskId }),
            },
          ]);
          const peer = byId.get(environmentId)!;
          const resources =
            typeof peer.resources === "function" ? peer.resources() : peer.resources;
          const result = (() => {
            switch (tool) {
              case "t3_environment_read":
                if (peer.reading === "fail") return "drop";
                if (peer.reading === "hang") return "hang";
                return {
                  environmentId,
                  label: environmentId,
                  serverVersion: "0.1.149",
                  platform: { os: "linux", arch: "x64" },
                  preferences: {
                    defaultThreadEnvMode: "local",
                    newWorktreesStartFromOrigin: true,
                    enableProviderUpdateChecks: true,
                    backgroundActivity: { profile: "balanced" },
                    sourceControlWritingStyle: {
                      mode: "default",
                      followChangeRequestTemplates: true,
                      customInstructions: "",
                      truncated: false,
                    },
                  },
                  ...(resources === undefined ? {} : { resources }),
                };
              case "t3_project_list":
                return {
                  projects: (
                    peer.projects ?? [{ id: `project-${environmentId}`, canonicalKey: REPOSITORY }]
                  ).map(({ id, canonicalKey }) => project(id, canonicalKey)),
                  nextCursor: null,
                };
              case "orchestrator_capabilities":
                return {
                  parentThreadId: null,
                  inheritedProviderInstanceId: null,
                  inheritedModel: null,
                  runtimeMode: "full-access",
                  interactionMode: "default",
                  providers: [
                    {
                      providerInstanceId: `codex_${environmentId}`,
                      driverKind: "codex",
                      displayName: null,
                      models: [],
                      canRunChildTask: true,
                      canRunCrossProviderChildTask: true,
                      constraints: [],
                    },
                    {
                      providerInstanceId: `claude_${environmentId}`,
                      driverKind: "claudeAgent",
                      displayName: null,
                      models: [],
                      canRunChildTask: true,
                      canRunCrossProviderChildTask: true,
                      constraints: [],
                    },
                  ],
                  features: {
                    appOwnedSubagents: true,
                    asyncPolling: true,
                    cancellation: true,
                    batchThreadCreation: true,
                    threadManagement: true,
                    incrementalThreadRead: true,
                    scheduledTasks: true,
                    maxBatchThreads: 10,
                  },
                };
              case "t3_thread_launch":
                if (peer.launch !== undefined && peer.launch !== "ok") return peer.launch;
                return {
                  threadId: `thread-on-${environmentId}`,
                  projectId: `project-${environmentId}`,
                  modelSelection: {
                    instanceId: `claude_${environmentId}`,
                    model: "claude-opus-5-5",
                  },
                  runId: null,
                  status: null,
                };
            }
            throw new Error(`unexpected tool ${tool}`);
          })();
          if (result === "hang") return yield* Effect.never;
          if (result === "refuse")
            return yield* new OrchestratorMcpFailure({
              code: "model_unavailable",
              message: "That model is not available there.",
            });
          if (result === "drop")
            return yield* new OrchestratorMcpFailure({
              code: "orchestration_error",
              message: "The linked environment stopped answering.",
            });
          return yield* Schema.decodeEffect(success)(result).pipe(Effect.orDie);
        }),
    }),
    Layer.mock(HostResources.HostResources)({ read: Effect.succeed(input.here) }),
    Layer.mock(ProjectService.ProjectService)({
      getById: () => Effect.succeedSome({ workspaceRoot: "/home/user/app" } as never),
    }),
    Layer.mock(RepositoryIdentityResolver)({
      resolve: () => Effect.succeed({ canonicalKey: REPOSITORY } as never),
    }),
    Layer.mock(ProviderRegistry.ProviderRegistry)({
      getProviders: Effect.succeed([
        (input.hereProvider ?? { instanceId: "claude_here", driver: "claudeAgent" }) as never,
      ]),
    }),
    Layer.mock(ServerEnvironment.ServerEnvironment)({
      getEnvironmentId: Effect.succeed(EnvironmentId.make("here")),
    }),
  );
};
