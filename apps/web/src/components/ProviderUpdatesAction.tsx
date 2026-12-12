import { m } from "../i18n/messages";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  AuthProvidersManageScope,
  PROVIDER_DISPLAY_NAMES,
  type EnvironmentId,
  type ProviderInstanceId,
} from "@t3tools/contracts";
import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { useRef, useState } from "react";
import { T, useGT } from "gt-react";

import { useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";

import { environmentAtomList, environmentIdsKey } from "~/state/environmentAtomList";
import { useEnvironmentProviders, useEnvironments } from "~/state/environments";
import { serverEnvironment } from "~/state/server";
import { useEnvironmentsWithScope } from "~/state/session";
import { environmentThreadShells } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import {
  canOneClickUpdateProviderCandidate,
  collectProviderUpdateCandidates,
  getProviderUpdateRunToastView,
  type ProviderUpdateRun,
} from "./ProviderUpdateLaunchNotification.logic";
import { Button } from "./ui/button";
import { stackedThreadToast, toastManager } from "./ui/toast";
import { SharedTooltipTrigger } from "./ui/shared-tooltip";

// `refreshModels` always drops the server's hour-long latest-version cache. `modelCatalogOnly`
// drops it only when the model manifest changed.
export function useCheckProviderUpdates() {
  const gt = useGT();
  const { environments } = useEnvironments();
  const manageableIds = useEnvironmentsWithScope(environments, AuthProvidersManageScope);
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders, {
    reportFailure: false,
  });
  const inFlight = useRef<Promise<void> | null>(null);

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
          if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return [];
          const error = squashAtomCommandFailure(result);
          return [`${label}: ${thrownErrorMessage(error, m) ?? gt`Refresh failed.`}`];
        }),
    );
    const lines = failures.flat();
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

const settingsListAtom = environmentAtomList(
  "provider-updates:settings",
  serverEnvironment.settingsValueAtom,
);

// A string so streaming thread updates that keep the same instances do not re-render.
const usedProviderInstanceKeysAtom = Atom.make((get) =>
  [
    ...new Set(
      get(environmentThreadShells.threadShellsAtom).map(
        (thread) => `${thread.environmentId}\t${thread.providerInstanceId}`,
      ),
    ),
  ]
    .toSorted()
    .join("\n"),
).pipe(Atom.withLabel("provider-updates:used-instances"));

function usedInstanceIdsFor(keys: string, environmentId: EnvironmentId) {
  const prefix = `${environmentId}\t`;
  return new Set(
    keys
      .split("\n")
      .flatMap((key) =>
        key.startsWith(prefix) ? [key.slice(prefix.length) as ProviderInstanceId] : [],
      ),
  );
}

export function useProviderUpdates() {
  const { environments } = useEnvironments();
  const manageableIds = useEnvironmentsWithScope(environments, AuthProvidersManageScope);
  const providersByEnvironment = useEnvironmentProviders();
  const updateProvider = useAtomCommand(serverEnvironment.updateProvider, {
    reportFailure: false,
  });
  const manageable = environments.filter(
    (environment) =>
      environment.connection.phase === "connected" && manageableIds.has(environment.environmentId),
  );
  const settingsList = useAtomValue(
    settingsListAtom(environmentIdsKey(manageable.map(({ environmentId }) => environmentId))),
  );
  const usedInstanceKeys = useAtomValue(usedProviderInstanceKeysAtom);
  const machines = manageable.flatMap((environment, index) => {
    const providers = providersByEnvironment.get(environment.environmentId) ?? [];
    const candidates = collectProviderUpdateCandidates(providers, {
      providerInstances: settingsList[index]?.providerInstances ?? {},
      usedInstanceIds: usedInstanceIdsFor(usedInstanceKeys, environment.environmentId),
    }).filter((candidate) => canOneClickUpdateProviderCandidate(candidate, providers));
    return candidates.length > 0
      ? [{ environmentId: environment.environmentId, label: environment.label, candidates }]
      : [];
  });

  const updateAll = async ({ quiet = false }: { readonly quiet?: boolean } = {}) => {
    const runs = await Promise.all(
      machines.flatMap(({ environmentId, label, candidates }) =>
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
      ),
    );
    const view = quiet ? null : getProviderUpdateRunToastView(runs);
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

  return { machines, updateAll };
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
