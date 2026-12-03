import { useAtomValue } from "@effect/atom-react";
import { connectionRoutes, sshTargetKey } from "@t3tools/client-runtime/connection";
import {
  SshLinkRoutesState,
  type EnvironmentId,
  type PeerLinkSummary,
  type SshLinkRoute,
  type SshLinkRoutesBridge,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { Atom } from "effect/reactivity";

import { environmentAtomList, environmentIdsKey } from "../state/environmentAtomList";
import { useEnvironments } from "../state/environments";
import {
  offersLinkedEnvironmentsAtom,
  peerLinkEnvironment,
  peerLinkListsAtom,
} from "../state/peerLinks";
import { localEnvironmentIdAtom } from "../state/primaryEnvironment";
import {
  pairKey,
  planSshLinks,
  type SshLinkAction,
  type SshMachineLinkStatus,
} from "./sshLinkRoutes.logic";

type SshLinkPlanInput = Parameters<typeof planSshLinks>[0];
type SshLinkPlanEnvironment = SshLinkPlanInput["environments"][number];

const isSshLinkRoutesState = Schema.is(SshLinkRoutesState);

/**
 * Subscribes before asking, so a push that lands while `getState` is in flight is never
 * overwritten by the older answer.
 */
export function connectSshLinkRoutesState(
  bridge: SshLinkRoutesBridge,
  apply: (state: SshLinkRoutesState) => void,
): () => void {
  let pushed = false;
  let active = true;
  let warnedInvalidPush = false;
  const unsubscribe = bridge.onState((state) => {
    if (!isSshLinkRoutesState(state)) {
      if (!warnedInvalidPush) console.warn("Dropped an invalid SSH link routes state push.");
      warnedInvalidPush = true;
      return;
    }
    pushed = true;
    apply(state);
  });
  bridge.getState().then(
    (state) => {
      if (active && !pushed) apply(state);
    },
    // The state stays unknown until the first push; there is nothing to surface to the user.
    () => {},
  );
  return () => {
    active = false;
    unsubscribe();
  };
}

const sshLinkRoutesStreamAtom = Atom.make(
  Stream.callback<SshLinkRoutesState | null>((queue) =>
    Effect.gen(function* () {
      const bridge =
        typeof window === "undefined" ? undefined : window.desktopBridge?.sshLinkRoutes;
      if (!bridge) {
        Queue.offerUnsafe(queue, null);
        return yield* Effect.never;
      }
      yield* Effect.acquireRelease(
        Effect.sync(() =>
          connectSshLinkRoutesState(bridge, (state) => Queue.offerUnsafe(queue, state)),
        ),
        (disconnect) => Effect.sync(disconnect),
      );
      return yield* Effect.never;
    }),
  ),
  { initialValue: null },
).pipe(Atom.keepAlive, Atom.withLabel("ssh-link-routes:stream"));

const sshLinkRoutesStateAtom = Atom.make((get) =>
  AsyncResult.getOrElse(get(sshLinkRoutesStreamAtom), () => null),
).pipe(Atom.withLabel("ssh-link-routes:state"));

export type SshLinkCoordinatorState = {
  readonly inFlight: ReadonlyMap<
    string,
    { readonly holder: EnvironmentId; readonly routeKey: string; readonly revision: number }
  >;
  readonly failures: ReadonlyMap<string, string>;
  readonly routeRevisions: ReadonlyMap<string, number>;
};

const idleCoordinator: SshLinkCoordinatorState = {
  inFlight: new Map(),
  failures: new Map(),
  routeRevisions: new Map(),
};

export const sshLinkCoordinatorAtom = Atom.make(idleCoordinator).pipe(
  Atom.keepAlive,
  Atom.withLabel("ssh-link-routes:coordinator"),
);

/**
 * At most one action runs per holder: each snapshots the holder's links before it starts, so a
 * second concurrent action could unlink what the first just created. A skipped action is planned
 * again, against a fresh link list, once the running one settles.
 */
export function scheduleSshLinkActions(
  actions: ReadonlyArray<SshLinkAction>,
  coordinator: SshLinkCoordinatorState,
): { readonly start: ReadonlyArray<SshLinkAction>; readonly next: SshLinkCoordinatorState } {
  const inFlight = new Map(coordinator.inFlight);
  const busyHolders = new Set([...inFlight.values()].map((running) => running.holder));
  const start: Array<SshLinkAction> = [];
  for (const action of actions) {
    const key = pairKey(action.pair);
    if (inFlight.has(key) || busyHolders.has(action.pair.holder)) continue;
    inFlight.set(key, {
      holder: action.pair.holder,
      routeKey: action.pair.routeKey,
      revision: coordinator.routeRevisions.get(action.pair.routeKey) ?? 0,
    });
    busyHolders.add(action.pair.holder);
    start.push(action);
  }
  return { start, next: { ...coordinator, inFlight } };
}

/**
 * A failure from an action that started before its route changed is dropped: pruning already ran
 * for that change, and recording it now would block the attempt the new route state calls for.
 */
export function settleSshLinkAction(
  coordinator: SshLinkCoordinatorState,
  key: string,
  result: { readonly ok: true } | { readonly ok: false; readonly message: string },
): SshLinkCoordinatorState {
  const started = coordinator.inFlight.get(key);
  const inFlight = new Map(coordinator.inFlight);
  inFlight.delete(key);
  const failures = new Map(coordinator.failures);
  if (result.ok) {
    failures.delete(key);
  } else if (
    started === undefined ||
    started.revision === (coordinator.routeRevisions.get(started.routeKey) ?? 0)
  ) {
    failures.set(key, result.message);
  }
  return { ...coordinator, inFlight, failures };
}

const routeKeyOfPair = (key: string): string | null => {
  try {
    const parsed: unknown = JSON.parse(key);
    return Array.isArray(parsed) && typeof parsed[0] === "string" ? parsed[0] : null;
  } catch {
    return null;
  }
};

const routeChanged = (before: SshLinkRoute | undefined, after: SshLinkRoute | undefined) =>
  before === undefined ||
  after === undefined ||
  before.status !== after.status ||
  before.localPort !== after.localPort ||
  before.remotePort !== after.remotePort;

/**
 * A failed pair stays failed until its route's status or ports change, or the route goes away.
 * Link-list changes must not clear it: a link that answers as the wrong environment is unlinked
 * by the executor, which changes the list, and clearing then would retry against the same
 * endpoint with a fresh pairing code, forever.
 */
export function pruneSshLinkFailures(
  failures: ReadonlyMap<string, string>,
  previous: ReadonlyArray<SshLinkRoute>,
  next: ReadonlyArray<SshLinkRoute>,
): ReadonlyMap<string, string> {
  const kept = new Map<string, string>();
  for (const [key, message] of failures) {
    const routeKey = routeKeyOfPair(key);
    if (routeKey === null) continue;
    const before = previous.find((route) => route.key === routeKey);
    const after = next.find((route) => route.key === routeKey);
    if (routeChanged(before, after)) continue;
    kept.set(key, message);
  }
  return kept.size === failures.size ? failures : kept;
}

/** Bumps the revision of every route whose status or ports changed, or that appeared or went away. */
export function bumpSshLinkRouteRevisions(
  revisions: ReadonlyMap<string, number>,
  previous: ReadonlyArray<SshLinkRoute>,
  next: ReadonlyArray<SshLinkRoute>,
): ReadonlyMap<string, number> {
  const bumped = new Map(revisions);
  for (const key of new Set([...previous, ...next].map((route) => route.key))) {
    const before = previous.find((route) => route.key === key);
    const after = next.find((route) => route.key === key);
    if (routeChanged(before, after)) bumped.set(key, (revisions.get(key) ?? 0) + 1);
  }
  return [...bumped].every(([key, value]) => revisions.get(key) === value) ? revisions : bumped;
}

const canLinkListAtom = environmentAtomList("ssh-link-routes:can-link", (environmentId) =>
  peerLinkEnvironment.link.permissionAtom(environmentId),
);
const offersListAtom = environmentAtomList("ssh-link-routes:offers-links", (environmentId) =>
  offersLinkedEnvironmentsAtom(environmentId),
);

export function useSshLinkPlan(): {
  readonly state: SshLinkRoutesState | null;
  readonly links: ReadonlyMap<EnvironmentId, ReadonlyArray<PeerLinkSummary> | "loading">;
  readonly actions: ReadonlyArray<SshLinkAction>;
  readonly machines: ReadonlyArray<SshMachineLinkStatus>;
} {
  const state = useAtomValue(sshLinkRoutesStateAtom);
  const coordinator = useAtomValue(sshLinkCoordinatorAtom);
  const localEnvironmentId = useAtomValue(localEnvironmentIdAtom);
  const { environments } = useEnvironments();

  const ids = environments.map((environment) => environment.environmentId);
  const idsKey = environmentIdsKey(ids);
  const canLink = useAtomValue(canLinkListAtom(idsKey));
  const offers = useAtomValue(offersListAtom(idsKey));

  const planEnvironments: ReadonlyArray<SshLinkPlanEnvironment> = environments.map(
    (environment, index) => {
      const ssh = connectionRoutes(environment.entry)
        .map((route) => Option.getOrNull(route.profile))
        .find((profile) => profile?._tag === "SshConnectionProfile");
      return {
        environmentId: environment.environmentId,
        label: environment.label,
        connected: environment.connection.phase === "connected",
        offersLinkedEnvironments: offers[index] === true,
        sshTargetKey: ssh?._tag === "SshConnectionProfile" ? sshTargetKey(ssh.target) : null,
        canLink: canLink[index] === true,
      };
    },
  );

  // Listing a holder's links asks every machine it links to whether it answers, so only the
  // holders of a ready route are listed.
  const readyTargetKeys = new Set(
    state?.enabled
      ? state.routes
          .filter((route) => route.status === "ready")
          .map((route) => sshTargetKey(route.target))
      : [],
  );
  const holderIds =
    readyTargetKeys.size === 0
      ? []
      : planEnvironments
          .filter(
            (environment) =>
              environment.connected &&
              environment.offersLinkedEnvironments &&
              (environment.environmentId === localEnvironmentId ||
                (environment.sshTargetKey !== null &&
                  readyTargetKeys.has(environment.sshTargetKey))),
          )
          .map((environment) => environment.environmentId);
  const lists = useAtomValue(peerLinkListsAtom(environmentIdsKey(holderIds)));
  const links = new Map<EnvironmentId, ReadonlyArray<PeerLinkSummary> | "loading">();
  holderIds.forEach((holderId, index) => {
    const list = lists[index];
    // A list that is refreshing still holds the answer from before the last link or unlink.
    links.set(holderId, list?._tag === "Success" && !list.waiting ? list.value.links : "loading");
  });

  const plan = planSshLinks({
    enabled: state?.enabled ?? false,
    routes: state?.routes ?? [],
    localEnvironmentId,
    environments: planEnvironments,
    links,
    inFlight: new Set(coordinator.inFlight.keys()),
    failures: coordinator.failures,
  });
  return { state, links, ...plan };
}
