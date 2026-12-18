import { useAtomSet, useAtomValue } from "@effect/atom-react";
import {
  connectLinkedEnvironment,
  type LinkedThreadTarget,
} from "@t3tools/client-runtime/linked-thread";
import type { EnvironmentId, OrchestrationV2Subagent } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { useState } from "react";

import { connectPairingUrl, reachesEnvironment } from "../connection/onboarding";
import { linkedEnvironmentPrefillAtom } from "../features/connection/linkedEnvironmentPrefill";
import { buildPairingUrl } from "../features/connection/pairing";
import { environmentPresentations } from "./presentation";
import { peerLinkEnvironment, useLinkedEnvironments } from "./peerLinks";
import { useEnvironmentQuery } from "./query";
import { useAtomCommand } from "./use-atom-command";

const NO_PRESENTATIONS_ATOM: typeof environmentPresentations.presentationsAtom = Atom.make(
  new Map(),
).pipe(Atom.withLabel("mobile-linked-thread-reach:empty-presentations"));

/**
 * What places a delegated task's thread: this app's own connections, and the links `environmentId`
 * holds. Links are listed only while a task runs somewhere this app is not connected to.
 */
export function useLinkedThreadReach(
  environmentId: EnvironmentId,
  subagents: ReadonlyArray<Pick<OrchestrationV2Subagent, "childThreadId" | "remoteChild">>,
) {
  // Only subscribe to environment presentations when a remote child exists so host churn elsewhere
  // does not re-render local subagent rows or sheets.
  const remoteEnvIds: EnvironmentId[] = [];
  const seenRemoteEnvIds = new Set<EnvironmentId>();
  for (const subagent of subagents) {
    if (subagent.childThreadId === null && subagent.remoteChild !== undefined) {
      const id = subagent.remoteChild.environmentId;
      if (!seenRemoteEnvIds.has(id)) {
        seenRemoteEnvIds.add(id);
        remoteEnvIds.push(id);
      }
    }
  }
  const hasRemote = remoteEnvIds.length > 0;
  remoteEnvIds.sort();
  const connectedKey = useAtomValue(
    hasRemote ? environmentPresentations.presentationsAtom : NO_PRESENTATIONS_ATOM,
    (presentationById) => {
      if (!hasRemote) return "";
      let key = "";
      for (const id of remoteEnvIds) {
        const own = presentationById.get(id);
        const state = own === undefined ? "0" : own.connection.phase === "connected" ? "2" : "1";
        key += `${id}:${state}\n`;
      }
      return key;
    },
  );
  const connectionById = new Map<string, { connected: boolean }>();
  if (connectedKey.length > 0) {
    for (const entry of connectedKey.split("\n")) {
      if (entry.length === 0) continue;
      const sep = entry.lastIndexOf(":");
      const state = entry.slice(sep + 1);
      if (state === "0") continue;
      connectionById.set(entry.slice(0, sep), { connected: state === "2" });
    }
  }
  const ownConnection = (id: EnvironmentId) => connectionById.get(id);
  const remote = hasRemote
    ? remoteEnvIds.filter((id) => ownConnection(id)?.connected !== true)
    : [];
  const links = useLinkedEnvironments(remote.length > 0 ? environmentId : null, remote);
  return { ownConnection, isLinked: (id: EnvironmentId) => links.has(id) };
}

export type LinkedEnvironmentConnectState =
  | { readonly phase: "idle" | "connecting" }
  | { readonly phase: "unreachable"; readonly label: string };

/**
 * Connects this app to the environment `target` lives in. One step when the linking environment
 * can get a pairing for this app; otherwise the caller opens the add-environment screen, which
 * reads what was learned about the machine.
 */
export function useConnectLinkedEnvironment(target: LinkedThreadTarget) {
  const setPrefill = useAtomSet(linkedEnvironmentPrefillAtom);
  const mayPair = useAtomValue(
    peerLinkEnvironment.pairClient.permissionAtom(target.viaEnvironmentId),
  );
  const quiet = { reportFailure: false, reportDefect: false } as const;
  const requestPairing = useAtomCommand(peerLinkEnvironment.pairClient, quiet);
  const reaches = useAtomCommand(reachesEnvironment, quiet);
  const pair = useAtomCommand(connectPairingUrl, quiet);
  const [state, setState] = useState<LinkedEnvironmentConnectState>({ phase: "idle" });
  const connect = async () => {
    setState({ phase: "connecting" });
    const outcome = await connectLinkedEnvironment({
      label: target.label,
      requestPairing: async () => {
        // Without it the linking environment refuses; the user can still pair by hand.
        if (!mayPair) return null;
        const result = await requestPairing({
          environmentId: target.viaEnvironmentId,
          input: { environmentId: target.environmentId },
        });
        return result._tag === "Success" ? result.value : null;
      },
      reaches: async (host) => {
        const result = await reaches({ host, environmentId: target.environmentId });
        return result._tag === "Success" && result.value;
      },
      pair: async ({ host, pairingCode }) => {
        const result = await pair({
          pairingUrl: buildPairingUrl(host, pairingCode),
          expectedEnvironmentId: target.environmentId,
        });
        return result._tag === "Success";
      },
    });
    setState(
      outcome.type === "unreachable"
        ? { phase: "unreachable", label: outcome.label }
        : { phase: "idle" },
    );
    if (outcome.type === "manual") {
      setPrefill({ environmentId: target.environmentId, label: outcome.label, host: outcome.host });
    }
    return outcome;
  };
  return { state, connect };
}

/**
 * The thread of `target`, streamed through the environment that links to it. The stream runs only
 * while `active`; what it last showed stays, so coming back to the screen shows it at once.
 */
export function useLinkedThreadView(target: LinkedThreadTarget, active: boolean) {
  const viewTarget = {
    environmentId: target.viaEnvironmentId,
    input: { environmentId: target.environmentId, threadId: target.threadId },
  };
  const live = useEnvironmentQuery(active ? peerLinkEnvironment.threadView(viewTarget) : null);
  const view = useAtomValue(peerLinkEnvironment.lastThreadView(viewTarget));
  return {
    view,
    /** Why the stream is not running: it ended, or it waits to ask again. */
    error: live.failure ?? view?.error ?? null,
    /** Asks again now. */
    retry: live.refresh,
  };
}
