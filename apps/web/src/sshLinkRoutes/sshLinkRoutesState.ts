import { useAtomValue } from "@effect/atom-react";
import { connectionRoutes, sshTargetKey } from "@t3tools/client-runtime/connection";
import type {
  EnvironmentId,
  PeerLinkSummary,
  SshLinkRoute,
  SshLinkRoutesBridge,
  SshLinkRoutesState,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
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
  const unsubscribe = bridge.onState((state) => {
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
  readonly inFlight: ReadonlySet<string>;
  readonly failures: ReadonlyMap<string, string>;
};

const idleCoordinator: SshLinkCoordinatorState = { inFlight: new Set(), failures: new Map() };

export const sshLinkCoordinatorAtom = Atom.make(idleCoordinator).pipe(
  Atom.keepAlive,
  Atom.withLabel("ssh-link-routes:coordinator"),
);

export function scheduleSshLinkActions(
  actions: ReadonlyArray<SshLinkAction>,
  coordinator: SshLinkCoordinatorState,
): { readonly start: ReadonlyArray<SshLinkAction>; readonly next: SshLinkCoordinatorState } {
  const inFlight = new Set(coordinator.inFlight);
  const start: Array<SshLinkAction> = [];
  for (const action of actions) {
    const key = pairKey(action.pair);
    if (inFlight.has(key)) continue;
    inFlight.add(key);
    start.push(action);
  }
  return { start, next: { ...coordinator, inFlight } };
}

export function settleSshLinkAction(
  coordinator: SshLinkCoordinatorState,
  key: string,
  result: { readonly ok: true } | { readonly ok: false; readonly message: string },
): SshLinkCoordinatorState {
  const inFlight = new Set(coordinator.inFlight);
  inFlight.delete(key);
  const failures = new Map(coordinator.failures);
  if (result.ok) failures.delete(key);
  else failures.set(key, result.message);
  return { inFlight, failures };
}

const routeKeyOfPair = (key: string): string | null => {
  try {
    const parsed: unknown = JSON.parse(key);
    return Array.isArray(parsed) && typeof parsed[0] === "string" ? parsed[0] : null;
  } catch {
    return null;
  }
};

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
    if (
      before === undefined ||
      after === undefined ||
      before.status !== after.status ||
      before.localPort !== after.localPort ||
      before.remotePort !== after.remotePort
    ) {
      continue;
    }
    kept.set(key, message);
  }
  return kept.size === failures.size ? failures : kept;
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
    inFlight: coordinator.inFlight,
    failures: coordinator.failures,
  });
  return { state, links, ...plan };
}
