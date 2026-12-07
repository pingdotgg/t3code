import {
  WS_METHODS,
  type DispatchPair,
  type DispatchPairSnapshot,
  type DispatchPairStartInput,
  type EnvironmentId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type { Atom } from "effect/reactivity";

import type * as EnvironmentRegistry from "../connection/registry.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";

const perSlug = {
  mode: "singleFlight",
  key: ({
    environmentId,
    input,
  }: {
    readonly environmentId: EnvironmentId;
    readonly input: { readonly slug: string };
  }) => `${environmentId}:${input.slug}`,
} as const;

export function createDispatchPairEnvironmentAtoms<R, ER>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, ER>,
) {
  return {
    snapshot: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:dispatch-pair:snapshot",
      tag: WS_METHODS.dispatchPairSubscribe,
    }),
    authorize: createEnvironmentRpcCommand(runtime, {
      label: "dispatch-pair:authorize",
      tag: WS_METHODS.dispatchPairAuthorize,
      concurrency: perSlug,
    }),
    decline: createEnvironmentRpcCommand(runtime, {
      label: "dispatch-pair:decline",
      tag: WS_METHODS.dispatchPairDecline,
      concurrency: perSlug,
    }),
    setNotNow: createEnvironmentRpcCommand(runtime, {
      label: "dispatch-pair:setNotNow",
      tag: WS_METHODS.dispatchPairSetNotNow,
      concurrency: perSlug,
    }),
    start: createEnvironmentRpcCommand(runtime, {
      label: "dispatch-pair:start",
      tag: WS_METHODS.dispatchPairStart,
      concurrency: perSlug,
    }),
    setSupervision: createEnvironmentRpcCommand(runtime, {
      label: "dispatch-pair:setSupervision",
      tag: WS_METHODS.dispatchPairSetSupervision,
      concurrency: perSlug,
    }),
    checkIn: createEnvironmentRpcCommand(runtime, {
      label: "dispatch-pair:checkIn",
      tag: WS_METHODS.dispatchPairCheckIn,
      concurrency: perSlug,
    }),
    stop: createEnvironmentRpcCommand(runtime, {
      label: "dispatch-pair:stop",
      tag: WS_METHODS.dispatchPairStop,
      concurrency: perSlug,
    }),
    settle: createEnvironmentRpcCommand(runtime, {
      label: "dispatch-pair:settle",
      tag: WS_METHODS.dispatchPairSettle,
      concurrency: perSlug,
    }),
    raiseCeiling: createEnvironmentRpcCommand(runtime, {
      label: "dispatch-pair:raiseCeiling",
      tag: WS_METHODS.dispatchPairRaiseCeiling,
      concurrency: perSlug,
    }),
    answerDecision: createEnvironmentRpcCommand(runtime, {
      label: "dispatch-pair:answerDecision",
      tag: WS_METHODS.dispatchPairAnswerDecision,
      concurrency: perSlug,
    }),
    packInitiative: createEnvironmentRpcCommand(runtime, {
      label: "dispatch-pair:packInitiative",
      tag: WS_METHODS.dispatchPairPackInitiative,
      concurrency: perSlug,
    }),
    unpackInitiative: createEnvironmentRpcCommand(runtime, {
      label: "dispatch-pair:unpackInitiative",
      tag: WS_METHODS.dispatchPairUnpackInitiative,
      // The slug is inside the archive, so the input cannot key it.
      concurrency: { mode: "singleFlight", key: ({ environmentId }) => environmentId },
    }),
    releaseInitiative: createEnvironmentRpcCommand(runtime, {
      label: "dispatch-pair:releaseInitiative",
      tag: WS_METHODS.dispatchPairReleaseInitiative,
      concurrency: perSlug,
    }),
  } as const;
}

export type DispatchPairThreadRole = "planner" | "driver" | "supervisor";

/** The pair a thread plans or sits in; an open pair wins over a closed one. */
export function dispatchPairForThread(
  snapshot: DispatchPairSnapshot,
  threadId: ThreadId,
): { readonly pair: DispatchPair; readonly role: DispatchPairThreadRole } | null {
  const matches = snapshot.pairs.flatMap((pair) => {
    const role: DispatchPairThreadRole | undefined =
      pair.parentThreadId === threadId
        ? "planner"
        : pair.seats.find((seat) => seat.threadId === threadId)?.role;
    return role === undefined ? [] : [{ pair, role }];
  });
  return (
    matches.find(({ pair }) => !["stopped", "settled", "declined"].includes(pair.lifecycle)) ??
    matches[0] ??
    null
  );
}

export function dispatchPairWaitingOnPerson(pair: DispatchPair): boolean {
  return (
    (pair.lifecycle === "proposed" && !pair.notNow) ||
    pair.attention.some((item) => item.waitingOnPerson)
  );
}

export interface DispatchPairMoveClient {
  readonly pack: (
    slug: string,
    dir: string,
  ) => Effect.Effect<{ packId: string; archiveBase64: string }, DispatchPairMoveFailure>;
  readonly handoff: () => Effect.Effect<
    { targetThreadId: ThreadId; targetDir: string },
    DispatchPairMoveFailure
  >;
  readonly unpack: (
    archiveBase64: string,
    dir: string,
  ) => Effect.Effect<{ slug: string; packId: string }, DispatchPairMoveFailure>;
  readonly decline: (slug: string) => Effect.Effect<void, DispatchPairMoveFailure>;
  readonly start: (input: DispatchPairStartInput) => Effect.Effect<void, DispatchPairMoveFailure>;
  readonly authorize: (slug: string) => Effect.Effect<void, DispatchPairMoveFailure>;
  readonly release: (
    slug: string,
    packId: string,
    dir: string,
  ) => Effect.Effect<void, DispatchPairMoveFailure>;
}

export type DispatchPairMoveStep =
  | "pack"
  | "handoff"
  | "unpack"
  | "decline"
  | "start"
  | "authorize"
  | "release";

export interface DispatchPairMoveFailure {
  readonly step: DispatchPairMoveStep;
  readonly error: unknown;
}

/**
 * Moves a not-yet-started pair with its chat and starts it there, stopping at the first failure.
 * A `release` failure means the pair has started but the source copy remains.
 */
export function startPairOnAnotherMachine(
  pair: DispatchPair,
  client: DispatchPairMoveClient,
): Effect.Effect<{ readonly targetThreadId: ThreadId }, DispatchPairMoveFailure> {
  const slug = pair.initiative;
  const { ceilingUsd, driverModel, supervisorModel, permissionMode } = pair.start;
  const { statusPath, donePath, handoffPath } = pair.start;
  return Effect.gen(function* () {
    const { packId, archiveBase64 } = yield* client.pack(slug, pair.dir);
    const { targetThreadId, targetDir } = yield* client.handoff();
    const unpacked = yield* client.unpack(archiveBase64, targetDir);
    // Unpacks share one in-flight call per environment, so a reply can belong to another move.
    if (unpacked.slug !== slug || unpacked.packId !== packId) {
      return yield* Effect.fail<DispatchPairMoveFailure>({ step: "unpack", error: unpacked });
    }
    // The source gives up its proposal only once the target holds the initiative.
    yield* client.decline(slug);
    yield* client.start({
      slug,
      parentThreadId: targetThreadId,
      dir: targetDir,
      ceilingUsd,
      driverModel,
      supervisorModel,
      permissionMode,
      statusPath,
      donePath,
      handoffPath,
    });
    yield* client.authorize(slug);
    yield* client.release(slug, packId, pair.dir);
    return { targetThreadId };
  });
}
