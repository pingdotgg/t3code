import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  isMovedThreadId,
  linkOriginIsFenced,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import type {
  PeerLinkName,
  PeerLinkSummary,
  PeerLinkThreadInput,
} from "@t3tools/contracts/peerLink";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type { ServerConfig } from "@t3tools/contracts/server";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Stream from "effect/Stream";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import {
  lazyScopedThreadKeySet,
  parseScopedThreadKey,
  scopeThreadRef,
} from "../environment/scoped.ts";
import {
  followLinkedThread,
  keepLinkedThreadView,
  type LinkedThreadView,
} from "../linkedThread.ts";
import { type HandoffTarget, namedHandoffTargets } from "../handoffRequest.ts";
import { linkedEnvironmentNames, offersLinkedEnvironments } from "../linkRequest.ts";
import { request, subscribe } from "../rpc/client.ts";
import { type EnvironmentCatalogState, environmentTurnedOff } from "./connections.ts";
import { type EnvironmentThreadShell, threadRuntimeIsActive } from "./models.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  followStreamInEnvironment,
} from "./runtime.ts";

/** The environment a client reads through, and the linked environment's thread it reads. */
export interface LinkedThreadViewTarget {
  readonly environmentId: EnvironmentId;
  readonly input: PeerLinkThreadInput;
}

const threadViewKey = ({ environmentId, input }: LinkedThreadViewTarget) =>
  JSON.stringify({
    environmentId,
    input: { environmentId: input.environmentId, threadId: input.threadId },
  });

export function createPeerLinkEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const list = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:peer-links:list",
    tag: WS_METHODS.peerLinksList,
    // Listing probes every linked environment, so a list stays fresh briefly.
    staleTimeMs: 10_000,
  });
  // Names only, for opening linked threads with thread read access; it probes nothing.
  const names = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:peer-links:names",
    tag: WS_METHODS.peerLinksNames,
    staleTimeMs: 10_000,
  });
  const refreshLinks = (registry: AtomRegistry.AtomRegistry, environmentId: EnvironmentId) =>
    Effect.sync(() => {
      registry.refresh(list({ environmentId, input: {} }));
      registry.refresh(names({ environmentId, input: {} }));
    });
  /**
   * What a view of the thread last showed. It outlives the subscription for a while, so coming
   * back to the view shows the thread at once while the stream starts again.
   */
  const lastThreadView = Atom.family((key: string) =>
    Atom.make<LinkedThreadView | null>(null).pipe(
      Atom.setIdleTTL(5 * 60_000),
      Atom.withLabel(`environment-data:peer-links:last-thread-view:${key}`),
    ),
  );
  /**
   * A linked environment's thread, streamed while a view reads it. The subscription ends with its
   * last reader, which closes the stream at the linked environment too.
   */
  const threadView = Atom.family((key: string) => {
    const { environmentId, input } = JSON.parse(key) as LinkedThreadViewTarget;
    const kept = lastThreadView(key);
    const stream = runtime
      .atom(({ registry }) =>
        followStreamInEnvironment(
          environmentId,
          Stream.suspend(() =>
            followLinkedThread({
              items: ({ acceptTextDeltas, ifSnapshotMatches }) =>
                subscribe(WS_METHODS.peerLinksSubscribeThread, {
                  ...input,
                  ifSnapshotMatches,
                  acceptCompactTurnItems: true,
                  acceptDedupedBodies: true,
                  ...(acceptTextDeltas ? { acceptTextDeltas: true } : {}),
                  acceptCompactItemBodies: true,
                }),
              historyPage: (cursor) =>
                request(WS_METHODS.peerLinksThreadHistoryPage, { ...input, cursor }),
              previous: registry.get(kept),
            }),
          ),
        ),
      )
      .pipe(Atom.setIdleTTL(0), Atom.withLabel(`environment-data:peer-links:thread-stream:${key}`));
    return Atom.readable(
      (get) => {
        const live = get(stream);
        if (AsyncResult.isSuccess(live)) {
          get.set(kept, keepLinkedThreadView(get.once(kept), live.value));
        }
        return live;
      },
      (refresh) => refresh(stream),
    ).pipe(Atom.setIdleTTL(0), Atom.withLabel(`environment-data:peer-links:thread-view:${key}`));
  });
  return {
    list,
    names,
    /**
     * Rereads `environmentId`'s link names when they lack one of `wanted`, however fresh they
     * are. Links made elsewhere (the CLI, another client, a batch) are not pushed, so a reader
     * that meets a machine the names lack asks once more; a read under way already answers it.
     */
    refreshNamesLacking: (
      registry: AtomRegistry.AtomRegistry,
      environmentId: EnvironmentId,
      wanted: ReadonlyArray<EnvironmentId>,
    ) => {
      const atom = names({ environmentId, input: {} });
      const result = registry.get(atom);
      if (!AsyncResult.isSuccess(result) || result.waiting) return;
      const known = new Set(result.value.links.map((link) => link.environmentId));
      if (wanted.every((id) => known.has(id))) return;
      registry.refresh(atom);
    },
    link: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:peer-links:link",
      tag: WS_METHODS.peerLinksLink,
      onSuccess: ({ environmentId }, registry) => refreshLinks(registry, environmentId),
    }),
    // Leaves the list alone: a batch refreshes it once, when it ends (`runLinkBatch`).
    linkInBatch: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:peer-links:link-in-batch",
      tag: WS_METHODS.peerLinksLink,
    }),
    unlink: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:peer-links:unlink",
      tag: WS_METHODS.peerLinksUnlink,
      onSuccess: ({ environmentId }, registry) => refreshLinks(registry, environmentId),
    }),
    threadView: (target: LinkedThreadViewTarget) => threadView(threadViewKey(target)),
    lastThreadView: (target: LinkedThreadViewTarget) => lastThreadView(threadViewKey(target)),
    /** One item of a linked environment's thread in full, for a row the reader opened. */
    threadItem: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:peer-links:thread-item",
      tag: WS_METHODS.peerLinksThreadItem,
      idleTtlMs: 0,
    }),
    /** Asks for a one-time pairing with a linked environment. Its answer is a credential: never cached. */
    pairClient: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:peer-links:pair-client",
      tag: WS_METHODS.peerLinksPairClient,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) => JSON.stringify([environmentId, input.environmentId]),
      },
    }),
    /** Asks for a pairing code from a linked environment, to link another one there. Never cached. */
    pairLink: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:peer-links:pair-link",
      tag: WS_METHODS.peerLinksPairLink,
    }),
    // An agent's link card. One answer per card at a time.
    answerRequest: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:peer-links:answer-request",
      tag: WS_METHODS.peerLinksAnswerRequest,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) =>
          JSON.stringify([environmentId, input.threadId, input.turnItemId]),
      },
      onSuccess: ({ environmentId }, registry) => refreshLinks(registry, environmentId),
    }),
  };
}

/**
 * The machines each environment's threads can go to, for menus that name them. Reading stored
 * links asks no machine, so a client can keep this warm. An unchanged list keeps its identity.
 */
export function createHandoffTargetsAtom(input: {
  readonly serverConfigsAtom: Atom.Atom<
    ReadonlyMap<EnvironmentId, Pick<ServerConfig, "environment" | "managedPolicy">>
  >;
  readonly identitiesAtom: Atom.Atom<
    ReadonlyArray<{ readonly environmentId: EnvironmentId; readonly label: string }>
  >;
  readonly namesAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<AsyncResult.AsyncResult<{ readonly links: ReadonlyArray<PeerLinkName> }, unknown>>;
  readonly permissionAtom: (environmentId: EnvironmentId) => Atom.Atom<boolean>;
}): Atom.Atom<ReadonlyMap<EnvironmentId, ReadonlyArray<HandoffTarget>>> {
  let previous: ReadonlyMap<EnvironmentId, ReadonlyArray<HandoffTarget>> = new Map();
  return Atom.make((get) => {
    const environments = get(input.identitiesAtom);
    const next = new Map<EnvironmentId, ReadonlyArray<HandoffTarget>>();
    for (const [environmentId, config] of get(input.serverConfigsAtom)) {
      if (!offersLinkedEnvironments(config) || !get(input.permissionAtom(environmentId))) continue;
      const links = AsyncResult.getOrElse(get(input.namesAtom(environmentId)), () => null)?.links;
      const named = namedHandoffTargets(
        [...linkedEnvironmentNames({ links: links ?? [], environments })].map(([id, label]) => ({
          environmentId: id,
          label,
        })),
      );
      if (named === null) continue;
      const prior = previous.get(environmentId);
      next.set(environmentId, prior && Equal.equals(prior, named) ? prior : named);
    }
    if (next.size !== previous.size || [...next].some(([id, to]) => previous.get(id) !== to)) {
      previous = next;
    }
    return previous;
  }).pipe(Atom.withLabel("thread-handoff:targets"));
}

type ThreadHandoff = NonNullable<OrchestrationV2ThreadShell["handoff"]>;
type DepartedHandoff = Extract<ThreadHandoff, { readonly state: "departed" }>;

/** How often an open move picker rereads the links the server has stored. */
const LINKED_MACHINES_POLL_MS = 2_000;

/** Moving threads to linked environments, as one environment's server does it. */
export function createThreadHandoffEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
  threadShellAtom: (
    ref: ScopedThreadRef,
  ) => Atom.Atom<Pick<EnvironmentThreadShell, "handoff"> | null>,
) {
  const sameThread = {
    mode: "singleFlight" as const,
    key: (target: {
      readonly environmentId: EnvironmentId;
      readonly input: { threadId: string };
    }) => JSON.stringify([target.environmentId, target.input.threadId]),
  };
  const adopt = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:thread-handoff:adopt",
    tag: WS_METHODS.threadHandoffAdopt,
    concurrency: sameThread,
  });
  const adoptMoved = (registry: AtomRegistry.AtomRegistry, moved: DepartedHandoff) =>
    adopt
      .run(registry, {
        environmentId: moved.environmentId,
        input: { threadId: moved.threadId },
      })
      .pipe(Effect.ignore);
  /** Follows a move that is still under way, for as long as this client runs. */
  const adoptOnceMoved = (
    registry: AtomRegistry.AtomRegistry,
    source: ScopedThreadRef,
    handoffId: string,
  ) =>
    AtomRegistry.toStream(registry, threadShellAtom(source)).pipe(
      Stream.map((shell) => shell?.handoff),
      // The shell can lag behind the reply that started the move.
      Stream.dropWhile((handoff) => handoff?.handoffId !== handoffId),
      Stream.filter(
        (handoff) =>
          handoff?.handoffId !== handoffId ||
          handoff.state === "departed" ||
          handoff.state === "failed",
      ),
      Stream.take(1),
      Stream.runForEach((handoff) =>
        handoff?.handoffId === handoffId && handoff.state === "departed"
          ? adoptMoved(registry, handoff)
          : Effect.void,
      ),
    );
  const linked = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:thread-handoff:linked",
    tag: WS_METHODS.peerLinksNames,
    staleTimeMs: 0,
    refreshIntervalMs: LINKED_MACHINES_POLL_MS,
  });
  return {
    adopt,
    /** The linked machines by name, for a picker. Links made elsewhere are not pushed. */
    linked,
    options: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:thread-handoff:options",
      tag: WS_METHODS.threadHandoffOptions,
      // Each read asks the chosen environment for a matching project.
      staleTimeMs: 15_000,
      // An answer from before the machine was linked, by anyone, has no option for it.
      refreshTrigger: ({ environmentId, input }) =>
        Atom.map(linked({ environmentId, input: {} }), (result) =>
          AsyncResult.getOrElse(result, () => null)?.links.some(
            (link) => link.environmentId === input.environmentId,
          ),
        ),
    }),
    start: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:thread-handoff:start",
      tag: WS_METHODS.threadHandoffStart,
      concurrency: sameThread,
      // The user who moved the thread makes it theirs where it landed, when this client has
      // its own connection there. Otherwise the thread offers that itself once they open it.
      onSuccess: ({ environmentId, input }, registry, moved) =>
        moved.state === "departed"
          ? adoptMoved(registry, moved)
          : adoptOnceMoved(
              registry,
              scopeThreadRef(environmentId, input.threadId),
              moved.handoffId,
            ).pipe(Effect.forkDetach, Effect.asVoid),
    }),
    cancel: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:thread-handoff:cancel",
      tag: WS_METHODS.threadHandoffCancel,
      concurrency: sameThread,
    }),
  };
}

/**
 * Whether a thread was moved here over a link below full access and nobody here has taken it
 * over yet: its agent may still change only what that link started.
 */
export const threadAwaitsAdoption = (thread: {
  readonly id: string;
  readonly linkOrigin?: OrchestrationV2ThreadShell["linkOrigin"] | null;
}): boolean =>
  isMovedThreadId(thread.id) && thread.linkOrigin != null && linkOriginIsFenced(thread.linkOrigin);

/**
 * Takes unsent drafts along when their thread moves to another machine. The thread continues
 * under a new key there and the copy left behind redirects to it, so a draft that stayed could
 * not be reached. A machine the user switched off is not followed, so its draft stays too.
 */
export function subscribeMovedThreadDrafts(input: {
  readonly registry: AtomRegistry.AtomRegistry;
  /** Keys of drafts holding something the user wrote. */
  readonly draftKeysAtom: Atom.Atom<ReadonlyArray<string>>;
  readonly threadRefsAtom: Atom.Atom<ReadonlyArray<ScopedThreadRef>>;
  readonly threadShellAtom: (
    ref: ScopedThreadRef,
  ) => Atom.Atom<Pick<EnvironmentThreadShell, "handoff"> | null>;
  readonly catalogValueAtom: Atom.Atom<EnvironmentCatalogState>;
  /** Leaves both drafts alone when `to` already has one of its own. */
  readonly move: (from: ScopedThreadRef, to: ScopedThreadRef) => void;
}): () => void {
  const threadKeysAtom = Atom.map(input.threadRefsAtom, lazyScopedThreadKeySet);
  const movesAtom = Atom.make((get) => {
    const threadKeys = get(threadKeysAtom);
    const moves: Array<readonly [ScopedThreadRef, ScopedThreadRef]> = [];
    for (const key of get(input.draftKeysAtom)) {
      const ref = parseScopedThreadKey(key);
      if (!ref || !threadKeys.has(key)) continue;
      const handoff = get(input.threadShellAtom(ref))?.handoff;
      if (
        handoff?.state !== "departed" ||
        environmentTurnedOff(get(input.catalogValueAtom), handoff.environmentId)
      ) {
        continue;
      }
      moves.push([ref, scopeThreadRef(handoff.environmentId, handoff.threadId)]);
    }
    return moves;
  });
  return input.registry.subscribe(
    movesAtom,
    (moves) => {
      for (const [from, to] of moves) input.move(from, to);
    },
    { immediate: true },
  );
}

/** A thread can start a move unless one is waiting, under way or done. */
export const threadCanStartHandoff = (handoff: ThreadHandoff | null | undefined): boolean =>
  handoff == null || handoff.state === "failed";

export const threadCanChangeProject = (
  thread: Pick<EnvironmentThreadShell, "lineage" | "handoff">,
): boolean =>
  thread.lineage.sideChat !== true &&
  thread.lineage.relationshipToParent !== "subagent" &&
  threadCanStartHandoff(thread.handoff);

/** Whether the host's thread shells say when a move is blocked, so `threadCanMoveNow` can be trusted. */
export const hostReportsMoveBlockers = (
  config: Pick<ServerConfig, "environment"> | null | undefined,
): boolean => config?.environment.capabilities.threadHandoffBlocked === true;

/** Whether a move of the thread waits for its turn or subagents before it leaves. */
export const threadMoveWaits = (
  thread: Pick<EnvironmentThreadShell, "runtime" | "pendingBackgroundTasks">,
): boolean =>
  threadRuntimeIsActive(thread.runtime) ||
  thread.pendingBackgroundTasks.some((task) => task.kind === "subagent");

/** Whether a move the user starts now would leave at once. */
export const threadCanMoveNow = (
  thread: Pick<
    EnvironmentThreadShell,
    "handoff" | "runtime" | "source" | "archivedAt" | "pendingBackgroundTasks"
  >,
): boolean =>
  thread.archivedAt === null &&
  (thread.source.linkOrigin === undefined || !linkOriginIsFenced(thread.source.linkOrigin)) &&
  threadCanStartHandoff(thread.handoff) &&
  thread.source.handoffBlocked !== true &&
  !threadMoveWaits(thread);

/** The copy left behind takes no messages once the move is under way. */
export const threadHandoffClosesComposer = (
  handoff: ThreadHandoff | null | undefined,
): handoff is Extract<ThreadHandoff, { state: "departing" | "departed" }> =>
  handoff?.state === "departing" || handoff?.state === "departed";

const EXPIRY_WARNING_DAYS = 5;

export type PeerLinkHealth =
  | { readonly kind: "reachable"; readonly expiresInDays: number | null }
  | { readonly kind: "unreachable"; readonly detail: string | null }
  | { readonly kind: "failing"; readonly detail: string }
  | { readonly kind: "expired" };

/**
 * Listing only checks that the peer answers, so a link whose last call failed
 * (the peer revoked it, say) is `failing` with the recorded reason; the next
 * successful call clears it.
 */
export function peerLinkHealth(link: PeerLinkSummary, now: DateTime.Utc): PeerLinkHealth {
  if (link.status === "expired" || DateTime.isLessThanOrEqualTo(link.expiresAt, now)) {
    return { kind: "expired" };
  }
  if (link.status === "unreachable") return { kind: "unreachable", detail: link.lastError };
  if (link.lastError !== null) return { kind: "failing", detail: link.lastError };
  const days = Math.ceil(Duration.toDays(DateTime.distance(now, link.expiresAt)));
  return { kind: "reachable", expiresInDays: days <= EXPIRY_WARNING_DAYS ? days : null };
}

/** A linked machine, and the environment that can get a pairing code from it. */
export interface LinkThroughRoute {
  readonly viaEnvironmentId: EnvironmentId;
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly urls: ReadonlyArray<string>;
}

/**
 * The machines `sourceEnvironmentId` can link to without a pasted code: those another of the
 * client's environments reaches over a full-access link that answers. `hosts` are environments
 * the client is connected to and manages access on, the only ones it may ask.
 */
export function linkThroughRoutes(input: {
  readonly sourceEnvironmentId: EnvironmentId;
  readonly hosts: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly links: ReadonlyArray<PeerLinkSummary>;
  }>;
  readonly now: DateTime.Utc;
}): ReadonlyMap<EnvironmentId, LinkThroughRoute> {
  const routes = new Map<EnvironmentId, LinkThroughRoute>();
  for (const host of input.hosts) {
    if (host.environmentId === input.sourceEnvironmentId) continue;
    for (const link of host.links) {
      if (
        link.environmentId === input.sourceEnvironmentId ||
        link.access !== "full-access" ||
        routes.has(link.environmentId) ||
        peerLinkHealth(link, input.now).kind !== "reachable"
      ) {
        continue;
      }
      routes.set(link.environmentId, {
        viaEnvironmentId: host.environmentId,
        environmentId: link.environmentId,
        label: link.label,
        urls: link.urls,
      });
    }
  }
  return routes;
}
