import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { linkRequestFailureMessage } from "@t3tools/client-runtime/link-request";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import * as Result from "effect/Result";
import { useContext, useEffect, useEffectEvent, useRef } from "react";

import { m } from "~/i18n/messages";
import { pairKey, type SshLinkAction } from "../../sshLinkRoutes/sshLinkRoutes.logic";
import { runSshLinkAction, type SshLinkOps } from "../../sshLinkRoutes/sshLinkActions";
import {
  bumpSshLinkRouteRevisions,
  pruneSshLinkFailures,
  scheduleSshLinkActions,
  settleSshLinkAction,
  sshLinkCoordinatorAtom,
  useSshLinkPlan,
} from "../../sshLinkRoutes/sshLinkRoutesState";
import { peerLinkEnvironment } from "../../state/peerLinks";
import { mintPairingCodeOn } from "../../state/peerPairingCode";
import { useAtomCommand } from "../../state/use-atom-command";

function SshLinkRouteLinker() {
  const registry = useContext(RegistryContext);
  const { state, links, actions } = useSshLinkPlan();
  // The failure cause holds the request, and with it the pairing code; keep it out of the console.
  const link = useAtomCommand(peerLinkEnvironment.link, {
    reportFailure: false,
    reportDefect: false,
  });
  const unlink = useAtomCommand(peerLinkEnvironment.unlink, {
    reportFailure: false,
    reportDefect: false,
  });
  const { inFlight } = useAtomValue(sshLinkCoordinatorAtom);
  const routes = state?.routes;
  const previousRoutes = useRef(routes);
  const actionsKey = actions.map((action) => `${action._tag}${pairKey(action.pair)}`).join("\n");

  const run = async (action: SshLinkAction, ops: SshLinkOps) => {
    const holderLinks = links.get(action.pair.holder);
    const holderLinkedBefore =
      holderLinks === undefined || holderLinks === "loading"
        ? []
        : holderLinks.map((holderLink) => holderLink.environmentId);
    const key = pairKey(action.pair);
    const result = await runSshLinkAction(action, ops, holderLinkedBefore);
    let settled: Parameters<typeof settleSshLinkAction>[2];
    if (result.ok) {
      settled = { ok: true };
    } else {
      const message = linkRequestFailureMessage(result.failure, m);
      console.warn("SSH link route action failed", { pair: key, action: action._tag, message });
      settled = { ok: false, message };
    }
    registry.set(
      sshLinkCoordinatorAtom,
      settleSshLinkAction(registry.get(sshLinkCoordinatorAtom), key, settled),
    );
  };

  const startActions = useEffectEvent(() => {
    const current = registry.get(sshLinkCoordinatorAtom);
    const previous = previousRoutes.current ?? [];
    const failures = pruneSshLinkFailures(current.failures, previous, routes ?? []);
    const routeRevisions = bumpSshLinkRouteRevisions(
      current.routeRevisions,
      previous,
      routes ?? [],
    );
    previousRoutes.current = routes;
    const { start, next } = scheduleSshLinkActions(actions, {
      ...current,
      failures,
      routeRevisions,
    });
    if (
      start.length === 0 &&
      failures === current.failures &&
      routeRevisions === current.routeRevisions
    ) {
      return;
    }
    registry.set(sshLinkCoordinatorAtom, next);
    if (start.length === 0) return;

    const ops: SshLinkOps = {
      mintCode: async (peer) => {
        const minted = await mintPairingCodeOn(peer, "approval-required");
        if (Result.isFailure(minted)) throw minted.failure;
        return minted.success;
      },
      link: async (holder, input) => {
        const result = await link({ environmentId: holder, input });
        if (result._tag !== "Success") throw squashAtomCommandFailure(result);
        return result.value;
      },
      unlink: async (holder, peer) => {
        const result = await unlink({ environmentId: holder, input: { environmentId: peer } });
        if (result._tag !== "Success") throw squashAtomCommandFailure(result);
      },
    };
    for (const action of start) void run(action, ops);
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- creates and removes links on the servers, which no render or handler triggers
  useEffect(() => {
    startActions();
  }, [
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- Link changes and route changes both start a plan pass; the effect event reads the latest plan.
    actionsKey,
    routes,
    inFlight,
  ]);

  return null;
}

export function SshLinkRouteCoordinator() {
  if (window.desktopBridge?.sshLinkRoutes === undefined) return null;
  return <SshLinkRouteLinker />;
}
