import {
  type EnvironmentId,
  isMovedThreadId,
  linkOriginIsFenced,
  type OrchestrationV2ThreadShell,
  type PeerLinkCreateInput,
  type PeerLinkSummary,
  type PeerLinkThreadInput,
  type ThreadId,
  WS_METHODS,
} from "@t3tools/contracts";
import { msg, type M } from "gt-i18n";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import { AsyncResult, Atom, type AtomRegistry } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { errorDisplayMessage } from "../errors/translatable.ts";
import { linkWithMintedCode } from "../linkBatch.ts";
import {
  followLinkedThread,
  keepLinkedThreadView,
  type LinkedThreadView,
} from "../linkedThread.ts";
import { getInitialServerConfig, request, subscribe } from "../rpc/client.ts";
import {
  type AtomCommandResult,
  createEnvironmentQueryAtomFamily,
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
  followStreamInEnvironment,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "./runtime.ts";

// Servers predating the live picker need an explicit refresh on this client's link edits.
const linkEdits = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(0).pipe(Atom.withLabel(`environment-data:peer-links:edits:${environmentId}`)),
);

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
      registry.update(linkEdits(environmentId), (n) => n + 1);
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
              items: subscribe(WS_METHODS.peerLinksSubscribeThread, {
                ...input,
                acceptCompactTurnItems: true,
                acceptDedupedBodies: true,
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
      onSuccess: ({ environmentId }, registry) =>
        Effect.sync(() => registry.update(linkEdits(environmentId), (n) => n + 1)),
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

export async function linkHandoffMachine({
  environmentId,
  link,
  expectedLinkedAt,
  ...options
}: Omit<Parameters<typeof linkWithMintedCode>[0], "link"> & {
  readonly environmentId: EnvironmentId;
  readonly expectedLinkedAt: DateTime.Utc | null;
  readonly link: (target: {
    readonly environmentId: EnvironmentId;
    readonly input: PeerLinkCreateInput;
  }) => Promise<AtomCommandResult<unknown, unknown>>;
}) {
  let interrupted = false;
  const outcome = await linkWithMintedCode({
    ...options,
    link: async (input) => {
      const result = await link({ environmentId, input: { ...input, expectedLinkedAt } });
      if (result._tag === "Success") return Result.succeed(result.value);
      interrupted = isAtomCommandInterrupted(result);
      return Result.fail(interrupted ? null : squashAtomCommandFailure(result));
    },
  });
  return interrupted ? ({ kind: "interrupted" } as const) : outcome;
}

/** Moving threads to linked environments, as one environment's server does it. */
export function createThreadHandoffEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
  resolve: M,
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
  // The live picker and support for deferring manual moves shipped together.
  const capability = createEnvironmentQueryAtomFamily(runtime, {
    label: "environment-data:thread-handoff:capability",
    idleTtlMs: 0,
    execute: () =>
      getInitialServerConfig().pipe(
        Effect.map(
          (config) => config.environment.capabilities.threadHandoffSubscribeOptions === true,
        ),
      ),
  });
  const canDeferAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.map(
      capability({ environmentId, input: {} }),
      (result) => AsyncResult.isSuccess(result) && result.value,
    ),
  );
  const destinations = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "environment-data:thread-handoff:destinations",
    tag: WS_METHODS.threadHandoffSubscribeOptions,
    idleTtlMs: 0,
  });
  const inspect = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:thread-handoff:options",
    tag: WS_METHODS.threadHandoffOptions,
    idleTtlMs: 0,
    refreshTrigger: ({ environmentId, input }) =>
      input.environmentId === undefined
        ? linkEdits(environmentId)
        : destinations({ environmentId, input: { threadId: input.threadId } }),
  });
  const choices = Atom.family((key: string) => {
    const [environmentId, threadId, wanted] = JSON.parse(key) as [
      EnvironmentId,
      ThreadId,
      EnvironmentId | null,
    ];
    const target = { environmentId, input: { threadId } };
    const supported = capability({ environmentId, input: {} });
    const live = destinations(target);
    const legacy = inspect(target);
    return Atom.readable(
      (get) => {
        const support = get(supported);
        if (support._tag === "Failure") {
          return AsyncResult.failure<never, Cause.Cause.Error<typeof support.cause>>(support.cause);
        }
        if (!AsyncResult.isSuccess(support)) return AsyncResult.initial(true);
        if (!support.value) return get(legacy);
        const list = get(live);
        if (!AsyncResult.isSuccess(list)) return list;
        const options = list.value.options;
        const selected =
          wanted === null && options.length === 1
            ? options[0]
            : options.find((option) => option.environmentId === wanted);
        if (!selected?.checking) return AsyncResult.success(list.value);
        const checked = get(
          inspect({ environmentId, input: { threadId, environmentId: selected.environmentId } }),
        );
        if (checked.waiting || checked._tag === "Initial") return list;
        const match =
          checked._tag === "Failure"
            ? {
                environmentId: selected.environmentId,
                label: selected.label,
                projectId: null,
                reason:
                  errorDisplayMessage(Cause.squash(checked.cause), resolve) ??
                  resolve(msg("Could not load projects.")),
              }
            : checked.value.options.find(
                (option) => option.environmentId === selected.environmentId,
              );
        return AsyncResult.success({
          options: options.flatMap((option) => (option === selected ? (match ?? []) : option)),
        });
      },
      (refresh) => {
        refresh(supported);
        refresh(live);
        refresh(legacy);
      },
    ).pipe(Atom.setIdleTTL(0), Atom.withLabel(`environment-data:thread-handoff:choices:${key}`));
  });
  return {
    adopt,
    canDeferAtom,
    options: (
      target: {
        readonly environmentId: EnvironmentId;
        readonly input: { readonly threadId: ThreadId };
      },
      wanted?: EnvironmentId | null,
    ) => choices(JSON.stringify([target.environmentId, target.input.threadId, wanted ?? null])),
    start: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:thread-handoff:start",
      tag: WS_METHODS.threadHandoffStart,
      concurrency: sameThread,
      // The user who moved the thread makes it theirs where it landed, when this client has
      // its own connection there. Otherwise the thread offers that itself once they open it.
      onSuccess: (_target, registry, moved) =>
        moved.state === "departed"
          ? adopt
              .run(registry, {
                environmentId: moved.environmentId,
                input: { threadId: moved.threadId },
              })
              .pipe(Effect.ignore)
          : Effect.void,
    }),
    cancel: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:thread-handoff:cancel",
      tag: WS_METHODS.threadHandoffCancel,
      concurrency: sameThread,
    }),
  };
}

type ThreadHandoff = NonNullable<OrchestrationV2ThreadShell["handoff"]>;

/**
 * Whether a thread was moved here over a link below full access and nobody here has taken it
 * over yet: its agent may still change only what that link started.
 */
export const threadAwaitsAdoption = (thread: {
  readonly id: string;
  readonly linkOrigin?: OrchestrationV2ThreadShell["linkOrigin"] | null;
}): boolean =>
  isMovedThreadId(thread.id) && thread.linkOrigin != null && linkOriginIsFenced(thread.linkOrigin);

/** Local folder changes only need the move state. Transfers also require an unfenced thread. */
export const threadCanStartHandoff = (
  handoff: ThreadHandoff | null | undefined,
  origin?: OrchestrationV2ThreadShell["linkOrigin"] | null,
): boolean =>
  (handoff == null || handoff.state === "failed") &&
  (origin == null || !linkOriginIsFenced(origin));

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
