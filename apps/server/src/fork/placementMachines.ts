// The machines a bot's run could go to (fork/workflows/BOTS.md, "Placement"), as `placeBot` (fork/workflows/lib/bot.mjs)
// reads them: here, and each linked machine. It reads only what a linked machine already answers any linked caller:
// its link's probe (platform, capabilities), `t3_environment_read`'s `machine` (its load), `t3_project_list` (its
// projects' folders and repositories) and `orchestrator_capabilities` (its agents). Nothing new leaves a machine.
import type { EnvironmentId } from "@t3tools/contracts";
import { normalizeProjectPathForComparison } from "@t3tools/shared/path";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { PlacementCandidate } from "../../../../fork/workflows/lib/bot.mjs";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as HostResources from "../resourceTelemetry/HostResources.ts";

/** How long one linked machine may take to answer, so a link that hangs doesn't hold a run up. */
const MACHINE_TIMEOUT = Duration.seconds(10);

// Reads: the narrowest modes, which the machine holds the call to as well as the link's own access.
const READ_LIMITS = { runtimeMode: "approval-required", interactionMode: "default" } as const;

// Only the fields placement reads, of what each tool returns.
const EnvironmentRead = Schema.Struct({
  machine: Schema.optionalKey(
    Schema.Struct({
      pressure: Schema.Struct({
        memory: Schema.String,
        cpu: Schema.String,
        io: Schema.String,
        disk: Schema.String,
      }),
      cpuCount: Schema.Number,
      cpuUsedPercent: Schema.NullOr(Schema.Number),
      memoryAvailableGb: Schema.Number,
      diskFreeGb: Schema.NullOr(Schema.Number),
    }),
  ),
});
const ProjectPage = Schema.Struct({
  projects: Schema.Array(
    Schema.Struct({
      workspaceRoot: Schema.String,
      repositoryIdentity: Schema.optional(
        Schema.NullOr(Schema.Struct({ canonicalKey: Schema.String })),
      ),
    }),
  ),
  nextCursor: Schema.NullOr(Schema.Number),
});
const Agents = Schema.Struct({
  providers: Schema.Array(
    Schema.Struct({ providerInstanceId: Schema.String, driverKind: Schema.String }),
  ),
});

const GB = 1e9;
const gigabytes = (bytes: number) => Math.round((bytes / GB) * 10) / 10;

/** A candidate as `placeBot` takes it, and the project's folder there for the run to start in. */
export type Candidate = PlacementCandidate & { readonly projectPath: string | null };

export const make = Effect.gen(function* () {
  const links = yield* PeerLinks.PeerLinks;
  const peers = yield* PeerMcpClient.PeerMcpClient;
  const projects = yield* ProjectService.ProjectService;
  const identities = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
  const host = yield* HostResources.HostResources;
  const providers = yield* ProviderRegistry.ProviderRegistry;
  const environment = yield* ServerEnvironment.ServerEnvironment;

  const call = <S extends Schema.Decoder<unknown>>(
    environmentId: EnvironmentId,
    tool: string,
    success: S,
    args: Record<string, unknown> = {},
  ) => peers.call({ environmentId, tool, arguments: args, limits: READ_LIMITS, success });

  /** The first project there with this repository, or else at the same folder. */
  const projectThere = Effect.fn("placementMachines.projectThere")(function* (
    environmentId: EnvironmentId,
    project: string,
    key: string | null,
  ) {
    const folder = normalizeProjectPathForComparison(project);
    let byFolder: string | null = null;
    let cursor: number | null = 0;
    while (cursor !== null) {
      const page: typeof ProjectPage.Type = yield* call(
        environmentId,
        "t3_project_list",
        ProjectPage,
        {
          cursor,
          limit: 100,
        },
      );
      for (const { workspaceRoot, repositoryIdentity } of page.projects) {
        if (key !== null && repositoryIdentity?.canonicalKey === key) return workspaceRoot;
        if (normalizeProjectPathForComparison(workspaceRoot) === folder) byFolder ??= workspaceRoot;
      }
      cursor = page.nextCursor;
    }
    return byFolder;
  });

  const here = Effect.fn("placementMachines.here")(function* (project: string, instanceId: string) {
    const descriptor = yield* environment.getDescriptor;
    const folder = normalizeProjectPathForComparison(project);
    const shells = yield* projects.listShells().pipe(Effect.orElseSucceed(() => []));
    const hasProject = shells.some(
      (shell) => normalizeProjectPathForComparison(shell.workspaceRoot) === folder,
    );
    const [snapshot, pressure] = yield* Effect.all([host.read, host.readPressure], {
      concurrency: "unbounded",
    });
    return {
      machine: "here",
      label: descriptor.label,
      here: true,
      reachable: true,
      platform: { os: descriptor.platform.os },
      capabilities: descriptor.capabilities,
      hasProject,
      hasAgent: (yield* agentHere(instanceId)) !== null,
      room: {
        pressure,
        cpuCount: snapshot.cpuCount,
        cpuUsedPercent:
          snapshot.cpuUtilization === null ? null : Math.round(snapshot.cpuUtilization * 100),
        memoryAvailableGb: gigabytes(snapshot.availableMemoryBytes),
        diskFreeGb:
          snapshot.diskFreeBytes === undefined || snapshot.diskFreeBytes === null
            ? null
            : gigabytes(snapshot.diskFreeBytes),
      },
      projectPath: hasProject ? project : null,
    } satisfies Candidate;
  });

  /** The driver of the record's agent here, which a linked machine's instance of that name must share. */
  const agentHere = (instanceId: string) =>
    providers.getProviders.pipe(
      Effect.map((all) => all.find((one) => String(one.instanceId) === instanceId)?.driver ?? null),
      Effect.orElseSucceed(() => null),
    );

  const linked = Effect.fn("placementMachines.linked")(function* (
    link: { readonly environmentId: EnvironmentId; readonly label: string },
    project: string,
    key: string | null,
    instanceId: string,
    driver: string | null,
    timeout: Duration.Input,
  ) {
    const unreachable = (why: string): Candidate => ({
      machine: link.environmentId,
      label: link.label,
      here: false,
      reachable: false,
      unreachable: why,
      platform: null,
      capabilities: null,
      hasProject: false,
      hasAgent: false,
      room: null,
      projectPath: null,
    });
    const read = Effect.gen(function* () {
      const resolved = yield* links.resolve(link.environmentId);
      const [load, projectPath, agents] = yield* Effect.all(
        [
          // A load that can't be read leaves the machine reachable with its room unknown, which auto refuses.
          call(link.environmentId, "t3_environment_read", EnvironmentRead).pipe(
            Effect.map((read) => read.machine ?? null),
            Effect.orElseSucceed(() => null),
          ),
          projectThere(link.environmentId, project, key),
          call(link.environmentId, "orchestrator_capabilities", Agents),
        ],
        { concurrency: "unbounded" },
      );
      return {
        machine: link.environmentId,
        label: link.label,
        here: false,
        reachable: true,
        platform:
          resolved.descriptor === undefined ? null : { os: resolved.descriptor.platform.os },
        capabilities: resolved.capabilities,
        hasProject: projectPath !== null,
        hasAgent:
          driver !== null &&
          agents.providers.some(
            (one) => one.providerInstanceId === instanceId && one.driverKind === driver,
          ),
        room: load,
        projectPath,
      } satisfies Candidate;
    });
    return yield* read.pipe(
      Effect.timeoutOption(timeout),
      Effect.map(Option.getOrElse(() => unreachable("timed out"))),
      Effect.catch((error: { readonly message: string }) =>
        Effect.succeed(unreachable(error.message)),
      ),
    );
  });

  /** Here, and each linked machine read at once, each within `timeout`. */
  return Effect.fn("placementMachines.machines")(function* (
    input: { readonly project: string; readonly instanceId: string },
    timeout: Duration.Input = MACHINE_TIMEOUT,
  ) {
    const self = yield* here(input.project, input.instanceId);
    if (links.disabled !== undefined) return [self];
    const listed = yield* links.list.pipe(Effect.orElseSucceed(() => []));
    const key =
      (yield* identities.resolve(input.project).pipe(Effect.orElseSucceed(() => null)))
        ?.canonicalKey ?? null;
    const driver = yield* agentHere(input.instanceId);
    const others = yield* Effect.forEach(
      listed,
      (link) => linked(link, input.project, key, input.instanceId, driver, timeout),
      { concurrency: "unbounded" },
    );
    return [self, ...others];
  });
});
