import {
  cloudEnvironmentLabel,
  provisionCloudEnvironment,
  type CloudProvisioningProgressPhase,
} from "@t3tools/client-runtime/cloud";
import {
  holdsPairing,
  isOffDeviceReachablePairingUrl,
  provisionedGatewayPairingUrl,
} from "@t3tools/client-runtime/connection";
import type { EnvironmentId, ProvisionProvider, ScopedProjectRef } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { mSource, msg } from "gt-react-native";
import { useCallback, useRef, useState } from "react";

import { environmentCatalog } from "../../connection/catalog";
import type { MessageResolver } from "../../i18n/messages";
import { connectBoxPairing } from "../../connection/box-onboarding";
import { uuidv4 } from "../../lib/uuid";
import { appAtomRegistry } from "../../state/atom-registry";
import { holdBoxDemand } from "../../state/box-demand";
import { waitForEnvironmentProject } from "../../state/cloud-entities";
import type { ConnectedEnvironmentSummary } from "../../state/remote-runtime-types";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { hydrateProvisionStorage } from "../../state/provision-storage";
import { provisionRequests, provisionedSandboxLeases } from "../../state/provision-stores";
import type { CloudMachineAccountOption } from "./cloudMachineOptions";

export type CreateCloudMachineState =
  | { readonly kind: "idle" }
  | { readonly kind: "working"; readonly phase: CloudProvisioningProgressPhase }
  | { readonly kind: "failed"; readonly message: string };

const IDLE: CreateCloudMachineState = { kind: "idle" };

/** What each phase of the shared flow is called on a screen with no thread to show progress in. */
export function createCloudMachineProgressText(
  phase: CloudProvisioningProgressPhase,
  provider: ProvisionProvider,
  resolve: MessageResolver = mSource,
): string {
  const label = cloudEnvironmentLabel(provider);
  switch (phase) {
    case "creating":
      return resolve(msg`Starting your ${{ label }} machine…`);
    case "pairing":
      return resolve(msg("Connecting this device to it…"));
    case "loading-project":
      return resolve(msg("Waiting for the checkout…"));
  }
}

/**
 * Starts a cloud machine from this device and joins it, using the same flow the web composer
 * runs. The phone has no draft to hang the machine on, so each attempt gets its own request
 * identity; the request record is still what a later disposal reads.
 */
export function useCreateCloudMachine(input: {
  readonly managerId: EnvironmentId;
  readonly connectedEnvironments: ReadonlyArray<ConnectedEnvironmentSummary>;
  /** Called with the machine's checkout once it is joined and the checkout has appeared. */
  readonly onCreated: (projectRef: ScopedProjectRef) => void;
}) {
  const { managerId, connectedEnvironments, onCreated } = input;
  const managerDisplayUrl = connectedEnvironments.find(
    (entry) => entry.environmentId === managerId,
  )?.displayUrl;
  const provision = useAtomCommand(serverEnvironment.provisionEnvironment, {
    reportFailure: false,
  });
  const attach = useAtomCommand(serverEnvironment.attachProvisionedEnvironment, {
    reportFailure: false,
  });
  const pair = useAtomCommand(connectBoxPairing, { reportFailure: false });
  const [state, setState] = useState<CreateCloudMachineState>(IDLE);
  // One machine at a time from this screen: a second tap while the first is in flight would
  // allocate a sandbox nobody is waiting for.
  const inFlight = useRef(false);

  const create = useCallback(
    async (selection: {
      readonly repository: string;
      readonly provider: ProvisionProvider;
      readonly account: CloudMachineAccountOption;
    }) => {
      if (inFlight.current) return;
      inFlight.current = true;
      setState({ kind: "working", phase: "creating" });
      // The request record has to be readable before one is reserved, or a machine started
      // just before an app kill would have no record to dispose it by.
      await hydrateProvisionStorage();
      const draftId = `mobile-cloud-machine:${uuidv4()}`;
      const outcome = await provisionCloudEnvironment(
        {
          draftId,
          managerEnvironmentId: managerId,
          input: {
            provider: selection.provider,
            providerInstanceId: selection.account.instanceId,
            agentDriver: selection.account.driver,
            repository: selection.repository,
          },
        },
        {
          requests: provisionRequests,
          leases: provisionedSandboxLeases,
          provision: async (request) => {
            const result = await provision({
              environmentId: request.managerEnvironmentId,
              input: request.input,
            });
            return AsyncResult.isSuccess(result) ? result.value : null;
          },
          attach: async (request) => {
            const result = await attach({
              environmentId: request.managerEnvironmentId,
              input: { requestId: request.input.requestId },
            });
            return AsyncResult.isSuccess(result) ? result.value : null;
          },
          pair: async (pairingUrl) => {
            const result = await pair({ pairingUrl, managerId });
            return AsyncResult.isSuccess(result) ? result.value : null;
          },
          ...(managerDisplayUrl
            ? {
                rewritePairingUrl: (pairingUrl: string, leaseId: string) =>
                  provisionedGatewayPairingUrl(managerDisplayUrl, leaseId, pairingUrl),
              }
            : {}),
          isPaired: (environmentId) =>
            holdsPairing(
              appAtomRegistry.get(environmentCatalog.catalogValueAtom).entries.get(environmentId),
            ),
          // A phone is never the machine that started the box, so a loopback pairing URL is
          // one it cannot reach however healthy the box is.
          canReach: isOffDeviceReachablePairingUrl,
          waitForProject: (environmentId, timeoutMs) => {
            // The box publishes its checkout over its connection; its draft holds it after.
            const release = holdBoxDemand(environmentId);
            return waitForEnvironmentProject(environmentId, timeoutMs)
              .then((project) => project?.id ?? null)
              .finally(release);
          },
          onPhase: (phase) => setState({ kind: "working", phase }),
        },
      ).finally(() => {
        inFlight.current = false;
      });
      if (outcome.kind === "failed") {
        setState({ kind: "failed", message: outcome.message });
        return;
      }
      setState(IDLE);
      if (outcome.kind === "ready") {
        // The first turn on the machine claims it on the host (see the outbox drain); until
        // then its lease waits under the machine's environment.
        const lease = provisionedSandboxLeases.leaseFor(draftId);
        if (lease) {
          provisionedSandboxLeases.rememberForEnvironment(outcome.projectRef.environmentId, lease);
          provisionedSandboxLeases.forget(draftId);
        }
        onCreated(outcome.projectRef);
      }
    },
    [attach, managerDisplayUrl, managerId, onCreated, pair, provision],
  );

  const dismissError = useCallback(() => setState(IDLE), []);

  return { state, create, dismissError };
}
