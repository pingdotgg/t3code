import { useAtomValue } from "@effect/atom-react";
import {
  linkableMachines,
  type LinkableMachine,
  offersLinkedEnvironments,
} from "@t3tools/client-runtime/link-request";
import {
  connectLinkedEnvironment,
  type LinkedThreadTarget,
} from "@t3tools/client-runtime/linked-thread";
import {
  createPeerLinkEnvironmentAtoms,
  createThreadHandoffEnvironmentAtoms,
} from "@t3tools/client-runtime/state/peerLinks";
import { createPeerPairingCodeCommand } from "@t3tools/client-runtime/state/peerPairingCode";
import { createActiveRelayUrlsAtom } from "@t3tools/client-runtime/state/presentation";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { AuthMcpClientAccess, EnvironmentId } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import * as Result from "effect/Result";
import { useState } from "react";

import { m } from "../i18n/messages.ts";
import { connectionAtomRuntime } from "../connection/runtime.ts";
import { buildPairingUrl } from "../features/settings/pairing.ts";
import { relayEnvironmentDiscovery } from "./cloud.ts";
import {
  connectExpectedPairingUrl,
  environmentPresentations,
  reachesEnvironment,
} from "./environments.ts";
import { appAtomRegistry } from "./registry.ts";
import { environmentSession } from "./server.ts";
import { environmentServerConfigsAtom } from "./threadList.ts";

export const peerLinkEnvironment = createPeerLinkEnvironmentAtoms(connectionAtomRuntime);
export const threadHandoffEnvironment = createThreadHandoffEnvironmentAtoms(
  connectionAtomRuntime,
  m,
);

const mintPairingCode = createPeerPairingCodeCommand(connectionAtomRuntime);
const activeRelayUrlsAtom = createActiveRelayUrlsAtom(
  environmentPresentations.presentationsAtom,
  environmentSession.preparedConnectionValueAtom,
);

const NO_LINKS = Atom.make(AsyncResult.initial<{ readonly links: ReadonlyArray<never> }>());
const NO_PERMISSION = Atom.make(false);

/** Whether `environmentId` offers links and this app may move its threads over one. */
export function useCanMoveThreads(environmentId: EnvironmentId | null): boolean {
  const permitted = useAtomValue(
    environmentId === null
      ? NO_PERMISSION
      : threadHandoffEnvironment.start.permissionAtom(environmentId),
  );
  return useAtomValue(
    environmentServerConfigsAtom,
    (configs) =>
      permitted &&
      offersLinkedEnvironments(environmentId === null ? undefined : configs.get(environmentId)),
  );
}

/** apps/mobile's useLinkableMachines: the user's other machines, Connect-only ones included. */
export function useLinkableMachines(
  environmentId: EnvironmentId,
  enabled = true,
): ReadonlyArray<LinkableMachine> {
  const links = useAtomValue(
    enabled ? peerLinkEnvironment.list({ environmentId, input: {} }) : NO_LINKS,
  );
  const machines = useOtherMachines(environmentId, AsyncResult.getOrElse(links, () => null)?.links);
  return enabled ? machines : [];
}

export function useOtherMachines(
  environmentId: EnvironmentId,
  links: Parameters<typeof linkableMachines>[0]["links"] = [],
) {
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const discovery = useAtomValue(relayEnvironmentDiscovery.stateValueAtom);
  const activeRelayUrls = useAtomValue(activeRelayUrlsAtom);
  return linkableMachines({
    environments: [...presentations.entries()].map(([id, presentation]) => ({
      ...presentation,
      environmentId: id,
    })),
    threadEnvironmentId: environmentId,
    links,
    activeRelayUrls,
    connect: discovery.environments,
  });
}

export type LinkedEnvironmentConnectState =
  | { readonly phase: "idle" | "connecting" }
  | { readonly phase: "unreachable"; readonly label: string };

/**
 * Connects this app to the environment `target` lives in. One step when the linking environment
 * can get a pairing for this app.
 */
export function useConnectLinkedEnvironment(target: LinkedThreadTarget) {
  const mayPair = useAtomValue(
    peerLinkEnvironment.pairClient.permissionAtom(target.viaEnvironmentId),
  );
  const [state, setState] = useState<LinkedEnvironmentConnectState>({ phase: "idle" });
  const quiet = { reportFailure: false, reportDefect: false } as const;
  const connect = async () => {
    setState({ phase: "connecting" });
    const outcome = await connectLinkedEnvironment({
      label: target.label,
      requestPairing: async () => {
        if (!mayPair) return null;
        const result = await runAtomCommand(
          appAtomRegistry,
          peerLinkEnvironment.pairClient,
          {
            environmentId: target.viaEnvironmentId,
            input: { environmentId: target.environmentId },
          },
          quiet,
        );
        return result._tag === "Success" ? result.value : null;
      },
      reaches: async (host) => {
        const result = await runAtomCommand(
          appAtomRegistry,
          reachesEnvironment,
          { host, environmentId: target.environmentId },
          quiet,
        );
        return result._tag === "Success" && result.value;
      },
      pair: async ({ host, pairingCode }) => {
        const result = await runAtomCommand(
          appAtomRegistry,
          connectExpectedPairingUrl,
          {
            pairingUrl: buildPairingUrl(host, pairingCode),
            expectedEnvironmentId: target.environmentId,
          },
          quiet,
        );
        return result._tag === "Success";
      },
    });
    setState(
      outcome.type === "unreachable"
        ? { phase: "unreachable", label: outcome.label }
        : { phase: "idle" },
    );
    return outcome;
  };
  return { state, connect };
}

/**
 * A fresh pairing code minted on `environmentId` with this client's session there, for linking
 * with `access`. Fails with `PeerPairingCodeError` when the session may not create one.
 */
export async function mintPairingCodeOn(
  environmentId: EnvironmentId,
  access: AuthMcpClientAccess,
): Promise<Result.Result<string, unknown>> {
  const result = await runAtomCommand(
    appAtomRegistry,
    mintPairingCode,
    { environmentId, input: access },
    { reportFailure: false },
  );
  return result._tag === "Success"
    ? Result.succeed(result.value)
    : Result.fail(squashAtomCommandFailure(result));
}
