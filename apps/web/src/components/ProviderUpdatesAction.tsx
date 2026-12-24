import { useAtomSet } from "@effect/atom-react";
import * as Atom from "effect/reactivity/Atom";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { AuthProvidersManageScope } from "@t3tools/contracts/auth";
import { PROVIDER_DISPLAY_NAMES } from "@t3tools/contracts/model";
import { providerUpdateCheckFailed } from "@t3tools/client-runtime/provider-update";
import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { useRef, useState } from "react";
import { useMessages, T, useGT } from "gt-react";

import {
  useEnvironmentProvidersIgnoringCheckedAt,
  useEnvironments,
  useProviderUpdateCandidates,
} from "~/state/environments";
import { serverEnvironment } from "~/state/server";
import { useEnvironmentsWithScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
import {
  getProviderUpdateRunToastView,
  type ProviderUpdateRun,
} from "./ProviderUpdateLaunchNotification.logic";
import { Button } from "./ui/button";
import { stackedThreadToast, toastManager } from "./ui/toast";
import { SharedTooltipTrigger } from "./ui/shared-tooltip";

export const providerUpdateCheckFailedAtom = Atom.make(false).pipe(
  Atom.keepAlive,
  Atom.withLabel("provider-update-check-failed"),
);

// `refreshModels` always drops the server's hour-long latest-version cache. `modelCatalogOnly`
// drops it only when the model manifest changed.
export function useCheckProviderUpdates() {
  const m = useMessages();
  const gt = useGT();
  const { environments } = useEnvironments();
  const manageableIds = useEnvironmentsWithScope(environments, AuthProvidersManageScope);
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders, {
    reportFailure: false,
  });
  const inFlight = useRef<Promise<void> | null>(null);
  const setCheckFailed = useAtomSet(providerUpdateCheckFailedAtom);

  const check = async (quiet: boolean) => {
    const failures = await Promise.all(
      environments
        .filter(
          (environment) =>
            environment.connection.phase === "connected" &&
            manageableIds.has(environment.environmentId),
        )
        .map(async ({ environmentId, label }) => {
          const result = await refreshProviders({ environmentId, input: { refreshModels: true } });
          if (result._tag !== "Failure") return [];
          if (isAtomCommandInterrupted(result)) return null;
          const error = squashAtomCommandFailure(result);
          return [`${label}: ${thrownErrorMessage(error, m) ?? gt`Refresh failed.`}`];
        }),
    );
    const lines = failures.flatMap((failure) => failure ?? []);
    if (lines.length > 0 || (failures.length > 0 && !failures.includes(null))) {
      setCheckFailed(lines.length > 0);
    }
    if (quiet || lines.length === 0) return;
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: gt`Could not check provider updates`,
        description: <span className="whitespace-pre-line">{lines.join("\n")}</span>,
      }),
    );
  };

  // A repeat click must not start a second model rediscovery while one is running.
  return ({ quiet = false }: { readonly quiet?: boolean } = {}) => {
    if (inFlight.current) return inFlight.current;
    const running = check(quiet).finally(() => {
      inFlight.current = null;
    });
    inFlight.current = running;
    return running;
  };
}

export function useProviderUpdates() {
  const m = useMessages();
  const { environments } = useEnvironments();
  const manageableIds = useEnvironmentsWithScope(environments, AuthProvidersManageScope);
  const candidatesByEnvironment = useProviderUpdateCandidates();
  const providersByEnvironment = useEnvironmentProvidersIgnoringCheckedAt();
  const updateProvider = useAtomCommand(serverEnvironment.updateProvider, {
    reportFailure: false,
  });
  const reachable = environments.filter(
    (environment) =>
      environment.connection.phase === "connected" && manageableIds.has(environment.environmentId),
  );
  /** Machines whose version lookup failed, so they may be missing from `machines`. */
  const unchecked = reachable.flatMap(({ environmentId, label }) => {
    const drivers = new Set(
      (providersByEnvironment.get(environmentId) ?? [])
        .filter(
          (provider) => provider.enabled && providerUpdateCheckFailed(provider.versionAdvisory),
        )
        .map((provider) => PROVIDER_DISPLAY_NAMES[provider.driver] ?? provider.driver),
    );
    return drivers.size > 0 ? [{ label, providers: Array.from(drivers) }] : [];
  });
  const machines = reachable.flatMap((environment) => {
    const candidates = candidatesByEnvironment.get(environment.environmentId) ?? [];
    return candidates.length > 0
      ? [{ environmentId: environment.environmentId, label: environment.label, candidates }]
      : [];
  });

  const updateAll = async ({
    quiet = false,
    onMachineFinished,
  }: {
    readonly quiet?: boolean;
    readonly onMachineFinished?: (
      environmentId: ProviderUpdateRun["environmentId"],
      runs: readonly ProviderUpdateRun[],
    ) => void;
  } = {}) => {
    const batches = await Promise.all(
      machines.map(async ({ environmentId, label, candidates }) => {
        const runs = await Promise.all(
          candidates.map(async (candidate): Promise<ProviderUpdateRun> => ({
            environmentId,
            machineLabel: label,
            driver: candidate.driver,
            instanceId: candidate.instanceId,
            result: await updateProvider({
              environmentId,
              input: { provider: candidate.driver, instanceId: candidate.instanceId },
            }),
          })),
        );
        onMachineFinished?.(environmentId, runs);
        return runs;
      }),
    );
    const runs = batches.flat();
    const view = quiet ? null : getProviderUpdateRunToastView(runs, m);
    if (view) {
      toastManager.add(
        stackedThreadToast({
          ...view,
          description: <span className="whitespace-pre-line">{view.description}</span>,
        }),
      );
    }
    return runs;
  };

  return { machines, unchecked, updateAll };
}

export function ProviderUpdatesAction() {
  const { machines, updateAll } = useProviderUpdates();
  const pending = useRef(false);
  const [isPending, setIsPending] = useState(false);
  if (machines.length === 0 && !isPending) {
    return null;
  }

  const handleUpdate = async () => {
    if (pending.current) return;
    pending.current = true;
    setIsPending(true);
    await settlePromise(() => updateAll());
    pending.current = false;
    setIsPending(false);
  };

  return (
    <SharedTooltipTrigger
      render={
        <Button
          size="xs"
          variant="ghost-muted"
          disabled={isPending}
          onClick={() => void handleUpdate()}
        >
          {isPending ? <T>Updating…</T> : <T>Update all</T>}
        </Button>
      }
      label={machines.map((machine) => (
        <div key={machine.environmentId}>
          {machine.label}:{" "}
          {machine.candidates
            .map((candidate) => PROVIDER_DISPLAY_NAMES[candidate.driver] ?? candidate.driver)
            .join(", ")}
        </div>
      ))}
    />
  );
}
