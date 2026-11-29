import {
  ScheduledTaskError,
  type EnvironmentId,
  type OrchestratorMcpFailure,
  type PeerLinkSummary,
  type ProjectId,
  type ProviderDriverKind,
  type ProviderInstanceId,
  type ScheduledTask,
  type ThreadId,
} from "@t3tools/contracts";
import { chooseLoadBalancedEnvironment } from "@t3tools/shared/loadBalancing";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import type * as Schema from "effect/Schema";
import type * as Tool from "effect/ai/Tool";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { runtimeModeRank } from "../mcp/delegatedTaskModes.ts";
import { EnvironmentToolkit } from "../mcp/toolkits/environment/tools.ts";
import { ProjectToolkit } from "../mcp/toolkits/project/tools.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import { RemoteCapabilitiesTool } from "../peer/RemoteDelegation.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { RepositoryIdentityResolver } from "../project/RepositoryIdentityResolver.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as HostResources from "../resourceTelemetry/HostResources.ts";

/** A linked machine that does not answer by then is left out of this fire. */
const PROBE_TIMEOUT = Duration.seconds(15);
const LAUNCH_TIMEOUT = Duration.minutes(1);
/** How long a fire counts against the machine it went to: its load takes about this long to show. */
const PENDING_WINDOW_MS = Duration.toMillis(Duration.seconds(60));

/**
 * Whether a failed launch may still have started the chat there. Transport trouble and server
 * errors come back as `orchestration_error`; every other code is a refusal that started nothing.
 */
const mayHaveStarted = (failure: OrchestratorMcpFailure) =>
  failure.code === "orchestration_error" || failure.code === "environment_unavailable";

export interface PlacedRun {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly threadId: ThreadId;
}

/**
 * Places one fire of a load-balanced task. It starts the fire's chat on the least busy linked
 * machine that has the task's repository and driver, and returns where. It returns nothing when
 * this server is the least busy or no linked machine can take the fire; the fire then runs here.
 */
export class ScheduledTaskPlacement extends Context.Reference<{
  readonly launchElsewhere: (input: {
    readonly task: ScheduledTask;
    readonly prompt: string;
    readonly fireKey: string;
  }) => Effect.Effect<Option.Option<PlacedRun>, ScheduledTaskError>;
}>("t3/scheduledTasks/ScheduledTaskPlacement", {
  defaultValue: () => ({ launchElsewhere: () => Effect.succeedNone }),
}) {}

interface Offer {
  readonly link: PeerLinkSummary;
  readonly resources: NonNullable<
    Tool.Success<typeof EnvironmentToolkit.tools.t3_environment_read>["resources"]
  >;
  readonly projectId: ProjectId;
  readonly instanceId: ProviderInstanceId;
}

const make = Effect.gen(function* () {
  const links = yield* PeerLinks.PeerLinks;
  const peers = yield* PeerMcpClient.PeerMcpClient;
  const host = yield* HostResources.HostResources;
  const projects = yield* ProjectService.ProjectService;
  const repositoryIdentities = yield* RepositoryIdentityResolver;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const hereId = yield* ServerEnvironment.ServerEnvironment.pipe(
    Effect.flatMap((environment) => environment.getEnvironmentId),
  );
  // Where recent fires went, this machine included, so a burst spreads before any load shows.
  const placements = yield* Ref.make<
    ReadonlyArray<{ readonly environmentId: EnvironmentId; readonly at: number }>
  >([]);

  // The task's own modes travel as the call's limits, so the machine there holds the chat to them.
  const call = <S extends Schema.Decoder<unknown>>(
    task: ScheduledTask,
    environmentId: EnvironmentId,
    tool: string,
    args: Record<string, unknown>,
    success: S,
  ) =>
    peers.call({
      environmentId,
      tool,
      arguments: args,
      limits: { runtimeMode: task.runtimeMode, interactionMode: task.interactionMode },
      success,
    });

  /** The one project there with this repository; several or none leave the machine out. */
  const projectThere = Effect.fn("ScheduledTaskPlacement.projectThere")(function* (
    task: ScheduledTask,
    environmentId: EnvironmentId,
    repositoryKey: string,
  ) {
    const matches: Array<ProjectId> = [];
    let cursor: number | null = 0;
    while (cursor !== null) {
      const listed: Tool.Success<typeof ProjectToolkit.tools.t3_project_list> = yield* call(
        task,
        environmentId,
        "t3_project_list",
        { cursor, limit: 100 },
        ProjectToolkit.tools.t3_project_list.successSchema,
      );
      for (const project of listed.projects) {
        if (project.repositoryIdentity?.canonicalKey === repositoryKey) matches.push(project.id);
      }
      cursor = listed.nextCursor;
    }
    return matches.length === 1 ? matches[0] : undefined;
  });

  /** An instance there of the task's driver that can run now, preferring the task's own id. */
  const instanceThere = (
    task: ScheduledTask,
    environmentId: EnvironmentId,
    driver: ProviderDriverKind,
  ) =>
    call(
      task,
      environmentId,
      "orchestrator_capabilities",
      {},
      RemoteCapabilitiesTool.successSchema,
    ).pipe(
      Effect.map(({ providers }) => {
        const usable = providers.filter(
          (provider) => provider.driverKind === driver && provider.canRunChildTask,
        );
        return (
          usable.find(
            (provider) => provider.providerInstanceId === task.modelSelection.instanceId,
          ) ?? usable[0]
        )?.providerInstanceId;
      }),
    );

  const offerFrom = (
    task: ScheduledTask,
    link: PeerLinkSummary,
    repositoryKey: string,
    driver: ProviderDriverKind,
  ): Effect.Effect<Offer | undefined> =>
    Effect.all(
      [
        call(
          task,
          link.environmentId,
          "t3_environment_read",
          {},
          EnvironmentToolkit.tools.t3_environment_read.successSchema,
        ),
        projectThere(task, link.environmentId, repositoryKey),
        instanceThere(task, link.environmentId, driver),
      ],
      { concurrency: "unbounded" },
    ).pipe(
      Effect.map(([environment, projectId, instanceId]) =>
        // An older server reports no load, so it never takes a fire.
        environment.resources === undefined || projectId === undefined || instanceId === undefined
          ? undefined
          : { link, resources: environment.resources, projectId, instanceId },
      ),
      Effect.timeoutOption(PROBE_TIMEOUT),
      Effect.map(Option.getOrUndefined),
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logInfo("scheduled-task-placement.probe-failed", {
              environmentId: link.environmentId,
              cause,
            }).pipe(Effect.as(undefined)),
      ),
    );

  /** The linked machine to run this fire on, or nothing when it should run here. */
  const choose = Effect.fn("ScheduledTaskPlacement.choose")(
    function* (task: ScheduledTask) {
      // A worktree path on this machine means nothing on another one.
      if (task.workspaceStrategy.type === "existing_worktree") return undefined;
      if (!(yield* links.enabled)) return undefined;
      const usable = (yield* links.list).filter(
        (link) =>
          link.status === "reachable" &&
          link.access !== "read-only" &&
          runtimeModeRank(task.runtimeMode) <= runtimeModeRank(link.access),
      );
      if (usable.length === 0) return undefined;
      const project = yield* projects.getById(task.projectId);
      if (Option.isNone(project)) return undefined;
      const repositoryKey = (yield* repositoryIdentities.resolve(project.value.workspaceRoot))
        ?.canonicalKey;
      const driver = (yield* providerRegistry.getProviders).find(
        (provider) => provider.instanceId === task.modelSelection.instanceId,
      )?.driver;
      if (repositoryKey === undefined || driver === undefined) return undefined;

      const [here, offered] = yield* Effect.all(
        [
          host.read,
          Effect.forEach(usable, (link) => offerFrom(task, link, repositoryKey, driver), {
            concurrency: "unbounded",
          }),
        ],
        { concurrency: "unbounded" },
      );
      const offers = offered.filter((offer) => offer !== undefined);
      // Every reading was taken during this fire, so all count as fresh.
      const now = yield* Clock.currentTimeMillis;
      // Choosing and recording are one step, so fires that probed together do not all pick one machine.
      const offer = yield* Ref.modify(placements, (earlier) => {
        const recent = earlier.filter((placed) => now - placed.at < PENDING_WINDOW_MS);
        const candidate = (environmentId: EnvironmentId, resources: typeof here) => ({
          environmentId,
          resources,
          receivedAt: now,
          weight: 1,
          pendingChats: recent.filter((placed) => placed.environmentId === environmentId).length,
        });
        const winner = chooseLoadBalancedEnvironment(
          [
            candidate(hereId, here),
            ...offers.map((offer) => candidate(offer.link.environmentId, offer.resources)),
          ],
          now,
        );
        // No offer chosen means the fire runs here.
        const chosen = offers.find((candidate) => candidate.link.environmentId === winner);
        return [
          chosen,
          [...recent, { environmentId: chosen?.link.environmentId ?? hereId, at: now }],
        ];
      });
      return offer;
    },
    (effect, task) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning("scheduled-task-placement.choose-failed", {
                taskId: task.id,
                cause,
              }).pipe(Effect.as(undefined)),
        ),
      ),
  );

  const launchElsewhere = Effect.fn("ScheduledTaskPlacement.launchElsewhere")(function* (input: {
    readonly task: ScheduledTask;
    readonly prompt: string;
    readonly fireKey: string;
  }) {
    const { task } = input;
    const offer = yield* choose(task);
    if (offer === undefined) return Option.none<PlacedRun>();

    // The fire's key makes a retry, or a reply lost on the way back, replay the same launch.
    const launched = yield* call(
      task,
      offer.link.environmentId,
      "t3_thread_launch",
      {
        projectId: offer.projectId,
        title: task.title,
        modelSelection: { ...task.modelSelection, instanceId: offer.instanceId },
        runtimeMode: task.runtimeMode,
        interactionMode: task.interactionMode,
        workspaceStrategy: task.workspaceStrategy,
        message: input.prompt,
        clientRequestId: `scheduled-task:${input.fireKey}`,
      },
      ProjectToolkit.tools.t3_thread_launch.successSchema,
    ).pipe(
      Effect.retry({ times: 1, while: mayHaveStarted }),
      Effect.timeoutOption(LAUNCH_TIMEOUT),
      Effect.result,
    );
    if (Result.isSuccess(launched) && Option.isSome(launched.success)) {
      const { threadId } = launched.success.value;
      yield* Effect.logInfo("scheduled-task-placement.launched", {
        taskId: task.id,
        environmentId: offer.link.environmentId,
        threadId,
      });
      return Option.some<PlacedRun>({
        environmentId: offer.link.environmentId,
        label: offer.link.label,
        threadId,
      });
    }
    // A refusal there started nothing, so the fire runs here instead.
    if (Result.isFailure(launched) && !mayHaveStarted(launched.failure)) {
      yield* Effect.logWarning("scheduled-task-placement.refused", {
        taskId: task.id,
        environmentId: offer.link.environmentId,
        failure: launched.failure,
      });
      return Option.none<PlacedRun>();
    }
    // A timeout or dropped reply may hide a chat that did start there, and starting one here
    // as well would run the task twice.
    return yield* new ScheduledTaskError({
      taskId: task.id,
      message: `Could not confirm the run started on ${offer.link.label}; it may be running there.`,
    });
  });

  return { launchElsewhere };
});

export const layer = Layer.effect(ScheduledTaskPlacement, make);
