import type {
  EnvironmentId,
  OrchestratorMcpFailure,
  HostResourcesSnapshot,
  PeerLinkSummary,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderInteractionMode,
  RuntimeMode,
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
import type * as Tool from "effect/ai/Tool";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { runtimeModeRank } from "../mcp/delegatedTaskModes.ts";
import { EnvironmentToolkit } from "../mcp/toolkits/environment/tools.ts";
import { ProjectToolkit } from "../mcp/toolkits/project/tools.ts";
import * as PeerLinks from "./PeerLinks.ts";
import * as PeerMcpClient from "./PeerMcpClient.ts";
import { RemoteCapabilitiesTool } from "./RemoteDelegation.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { RepositoryIdentityResolver } from "../project/RepositoryIdentityResolver.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as HostResources from "../resourceTelemetry/HostResources.ts";

/** How long a start counts against the machine it went to: its load takes about this long to show. */
const PENDING_WINDOW_MS = Duration.toMillis(Duration.seconds(60));

const REQUEST_KEY_MEMORY_MS = Duration.toMillis(Duration.hours(1));
const MAX_REMEMBERED_KEYS = 1_000;

/**
 * Whether a failed launch may still have started the chat there. Transport trouble and server
 * errors come back as `orchestration_error`; every other code is a refusal that started nothing.
 */
export const mayHaveStarted = (failure: OrchestratorMcpFailure) =>
  failure.code === "orchestration_error" || failure.code === "environment_unavailable";

/** A linked machine that can take a new chat: it has the repository and a usable provider instance. */
export interface HostOffer {
  readonly link: PeerLinkSummary;
  readonly projectId: ProjectId;
  readonly instanceId: ProviderInstanceId;
  /** Set when an earlier launch under the same request key may already run there. */
  readonly mayBeRunning?: true;
}

interface Answer {
  readonly offer: Option.Option<HostOffer>;
  readonly at: number;
  readonly unsettled: boolean;
}

interface Reading {
  readonly offer: (HostOffer & { readonly resources: HostResourcesSnapshot }) | undefined;
  readonly at: number;
}

export interface PlacementRequest {
  /** The project here whose repository a machine must have. */
  readonly projectId: ProjectId;
  /** The provider instance the chat would use here; a machine needs an instance of its driver. */
  readonly instanceId: ProviderInstanceId;
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
  /** A linked machine that does not answer by then is left out. */
  readonly probeTimeout: Duration.Duration;
  /** A machine probed, or the link list read, within this long ago is not asked again; the answer stands. */
  readonly reuseProbesFor: Duration.Duration;
  /**
   * Names the call that asks, scoped to its caller. A call that repeats a key gets the answer the
   * first one got, a machine or this one, so a retry cannot start a second chat elsewhere. An
   * answer naming a machine stands until `settle` reports how its launch ended.
   */
  readonly requestKey?: string;
}

/**
 * Picks the machine for a chat that could start on any linked one, or none to start here; it never
 * fails: a probe that fails or times out leaves that machine out. Scheduled fires and delegated
 * children share one pending-starts count, so they do not herd onto one machine. Answers to a
 * `requestKey` stay in memory, a thousand at most, and a settled one for an hour.
 */
export class HostPlacement extends Context.Reference<{
  readonly choose: (input: PlacementRequest) => Effect.Effect<Option.Option<HostOffer>>;
  /** The launch for `requestKey` ended: on that machine, or here after a refusal that started nothing. */
  readonly settle: (requestKey: string, outcome: Option.Option<HostOffer>) => Effect.Effect<void>;
}>("t3/peer/HostPlacement", {
  defaultValue: () => ({ choose: () => Effect.succeedNone, settle: () => Effect.void }),
}) {}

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
  // Where recent starts went, this machine included, so a burst spreads before any load shows.
  const placements = yield* Ref.make<
    ReadonlyArray<{ readonly environmentId: EnvironmentId; readonly at: number }>
  >([]);
  const readings = yield* Ref.make<ReadonlyMap<string, Reading>>(new Map());
  const answers = yield* Ref.make<ReadonlyMap<string, Answer>>(new Map());
  // Listing links pings each one for its status, which takes seconds when one is down.
  const listing = yield* Ref.make<
    { readonly links: ReadonlyArray<PeerLinkSummary>; readonly at: number } | undefined
  >(undefined);

  const listLinks = Effect.fn("HostPlacement.listLinks")(function* (reuseFor: Duration.Duration) {
    const started = yield* Clock.currentTimeMillis;
    const earlier = yield* Ref.get(listing);
    if (earlier !== undefined && started - earlier.at < Duration.toMillis(reuseFor)) {
      return earlier.links;
    }
    const fresh = yield* links.list;
    yield* Ref.set(listing, { links: fresh, at: yield* Clock.currentTimeMillis });
    return fresh;
  });

  /** The one project there with this repository; several or none leave the machine out. */
  const projectThere = Effect.fn("HostPlacement.projectThere")(function* (
    input: PlacementRequest,
    environmentId: EnvironmentId,
    repositoryKey: string,
  ) {
    const matches: Array<ProjectId> = [];
    let cursor: number | null = 0;
    while (cursor !== null) {
      const listed: Tool.Success<typeof ProjectToolkit.tools.t3_project_list> = yield* peers.call({
        environmentId,
        tool: "t3_project_list",
        arguments: { cursor, limit: 100 },
        limits: input,
        success: ProjectToolkit.tools.t3_project_list.successSchema,
      });
      for (const project of listed.projects) {
        if (project.repositoryIdentity?.canonicalKey === repositoryKey) matches.push(project.id);
      }
      cursor = listed.nextCursor;
    }
    return matches.length === 1 ? matches[0] : undefined;
  });

  /** An instance there of the driver that can run now, preferring the one the chat would use here. */
  const instanceThere = (
    input: PlacementRequest,
    environmentId: EnvironmentId,
    driver: ProviderDriverKind,
  ) =>
    peers
      .call({
        environmentId,
        tool: "orchestrator_capabilities",
        arguments: {},
        limits: input,
        success: RemoteCapabilitiesTool.successSchema,
      })
      .pipe(
        Effect.map(({ providers }) => {
          const usable = providers.filter(
            (provider) => provider.driverKind === driver && provider.canRunChildTask,
          );
          return (
            usable.find((provider) => provider.providerInstanceId === input.instanceId) ?? usable[0]
          )?.providerInstanceId;
        }),
      );

  const probe = (
    input: PlacementRequest,
    link: PeerLinkSummary,
    repositoryKey: string,
    driver: ProviderDriverKind,
  ): Effect.Effect<Reading["offer"]> =>
    Effect.all(
      [
        peers.call({
          environmentId: link.environmentId,
          tool: "t3_environment_read",
          arguments: {},
          limits: input,
          success: EnvironmentToolkit.tools.t3_environment_read.successSchema,
        }),
        projectThere(input, link.environmentId, repositoryKey),
        instanceThere(input, link.environmentId, driver),
      ],
      { concurrency: "unbounded" },
    ).pipe(
      Effect.map(([environment, projectId, instanceId]) =>
        // An older server reports no load, so it never takes a chat.
        environment.resources === undefined || projectId === undefined || instanceId === undefined
          ? undefined
          : { link, resources: environment.resources, projectId, instanceId },
      ),
      Effect.timeoutOption(input.probeTimeout),
      Effect.map(Option.getOrUndefined),
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logInfo("host-placement.probe-failed", {
              environmentId: link.environmentId,
              cause,
            }).pipe(Effect.as(undefined)),
      ),
    );

  const reading = Effect.fn("HostPlacement.reading")(function* (
    input: PlacementRequest,
    link: PeerLinkSummary,
    repositoryKey: string,
    driver: ProviderDriverKind,
  ) {
    const key = `${link.environmentId}\n${repositoryKey}\n${driver}\n${input.instanceId}`;
    const started = yield* Clock.currentTimeMillis;
    const earlier = (yield* Ref.get(readings)).get(key);
    if (earlier !== undefined && started - earlier.at < Duration.toMillis(input.reuseProbesFor)) {
      return earlier;
    }
    const offer = yield* probe(input, link, repositoryKey, driver);
    // Taken when the answer came back, so its age is what the chooser sees.
    const fresh = { offer, at: yield* Clock.currentTimeMillis };
    yield* Ref.update(readings, (all) => new Map(all).set(key, fresh));
    return fresh;
  });

  const decide = Effect.fn("HostPlacement.decide")(
    function* (input: PlacementRequest) {
      if (links.disabled !== undefined) return Option.none<HostOffer>();
      const usable = (yield* listLinks(input.reuseProbesFor)).filter(
        (link) =>
          link.status === "reachable" &&
          link.access !== "read-only" &&
          runtimeModeRank(input.runtimeMode) <= runtimeModeRank(link.access),
      );
      if (usable.length === 0) return Option.none<HostOffer>();
      const project = yield* projects.getById(input.projectId);
      if (Option.isNone(project)) return Option.none<HostOffer>();
      const repositoryKey = (yield* repositoryIdentities.resolve(project.value.workspaceRoot))
        ?.canonicalKey;
      const driver = (yield* providerRegistry.getProviders).find(
        (provider) => provider.instanceId === input.instanceId,
      )?.driver;
      if (repositoryKey === undefined || driver === undefined) return Option.none<HostOffer>();

      const [here, probed] = yield* Effect.all(
        [
          host.read,
          Effect.forEach(usable, (link) => reading(input, link, repositoryKey, driver), {
            concurrency: "unbounded",
          }),
        ],
        { concurrency: "unbounded" },
      );
      const now = yield* Clock.currentTimeMillis;
      // Choosing and recording are one step, so starts that probed together do not all pick one machine.
      const chosen = yield* Ref.modify(placements, (earlier) => {
        const recent = earlier.filter((placed) => now - placed.at < PENDING_WINDOW_MS);
        const candidate = (
          environmentId: EnvironmentId,
          resources: HostResourcesSnapshot,
          receivedAt: number,
        ) => ({
          environmentId,
          resources,
          receivedAt,
          weight: 1,
          pendingChats: recent.filter((placed) => placed.environmentId === environmentId).length,
        });
        const winner = chooseLoadBalancedEnvironment(
          [
            candidate(hereId, here, now),
            ...probed.flatMap(({ offer, at }) =>
              offer === undefined ? [] : [candidate(offer.link.environmentId, offer.resources, at)],
            ),
          ],
          now,
        );
        // No offer chosen means the chat starts here.
        const offer = probed.find((probe) => probe.offer?.link.environmentId === winner)?.offer;
        return [
          offer,
          [...recent, { environmentId: offer?.link.environmentId ?? hereId, at: now }],
        ];
      });
      yield* Effect.logInfo("host-placement.chosen", {
        environmentId: chosen?.link.environmentId ?? hereId,
        remote: chosen !== undefined,
      });
      return Option.fromNullishOr(chosen).pipe(
        Option.map(({ link, projectId, instanceId }) => ({ link, projectId, instanceId })),
      );
    },
    (effect, input) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning("host-placement.choose-failed", {
                projectId: input.projectId,
                cause,
              }).pipe(Effect.as(Option.none<HostOffer>())),
        ),
      ),
  );

  const withAnswer = (stored: ReadonlyMap<string, Answer>, key: string, answer: Answer) => {
    const next = new Map(stored).set(key, answer);
    if (next.size > MAX_REMEMBERED_KEYS) {
      const oldestFirst = [...next].toSorted(([, left], [, right]) => left.at - right.at);
      const evicted = oldestFirst.find(([, kept]) => !kept.unsettled) ?? oldestFirst[0];
      if (evicted !== undefined) next.delete(evicted[0]);
    }
    return next;
  };

  const repeated = (answer: Answer) =>
    answer.unsettled
      ? Option.map(answer.offer, (offer) => ({ ...offer, mayBeRunning: true as const }))
      : answer.offer;

  const choose = Effect.fn("HostPlacement.choose")(function* (input: PlacementRequest) {
    const key = input.requestKey;
    if (key === undefined) return yield* decide(input);
    const now = yield* Clock.currentTimeMillis;
    const earlier = yield* Ref.modify(answers, (stored) => {
      const live = new Map(
        [...stored].filter(([, kept]) => kept.unsettled || now - kept.at < REQUEST_KEY_MEMORY_MS),
      );
      return [live.get(key), live];
    });
    if (earlier !== undefined) return repeated(earlier);
    const decided = yield* decide(input);
    const first = yield* Ref.modify(answers, (stored) => {
      const kept = stored.get(key);
      return kept !== undefined
        ? [kept, stored]
        : [
            undefined,
            withAnswer(stored, key, { offer: decided, at: now, unsettled: Option.isSome(decided) }),
          ];
    });
    return first === undefined ? decided : repeated(first);
  });

  const settle = Effect.fn("HostPlacement.settle")(function* (
    key: string,
    outcome: Option.Option<HostOffer>,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const offer = Option.map(outcome, ({ link, projectId, instanceId }) => ({
      link,
      projectId,
      instanceId,
    }));
    yield* Ref.update(answers, (stored) =>
      withAnswer(stored, key, { offer, at: now, unsettled: false }),
    );
  });

  return { choose, settle };
});

export const layer = Layer.effect(HostPlacement, make);
