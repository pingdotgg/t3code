import { useAtomSet } from "@effect/atom-react";
import * as Atom from "effect/reactivity/Atom";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { AuthProvidersManageScope } from "@t3tools/contracts/auth";
import { PROVIDER_DISPLAY_NAMES } from "@t3tools/contracts/model";
import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { useRef, useState } from "react";
import { useMessages, T, useGT } from "gt-react";

import {
  useEnvironments,
  useProviderUpdateCandidates,
  useUncheckedProviders,
} from "~/state/environments";
import { serverEnvironment } from "~/state/server";
import { useEnvironmentsWithScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
import {
  getProviderUpdateRunToastView,
  type ProviderUpdateRun,
  uncheckedProviderNames,
  uncheckedProvidersNote,
  updateProvidersOn,
} from "@t3tools/client-runtime/provider-update-all";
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
    const results = await Promise.all(
      environments
        .filter(
          (environment) =>
            environment.connection.phase === "connected" &&
            manageableIds.has(environment.environmentId),
        )
        .map(async ({ environmentId, label }) => {
          const result = await refreshProviders({
            environmentId,
            // The pushed state lags this reply, so a check that reports failures reads the reply.
            input: { refreshModels: true, ...(quiet ? {} : { omitProviders: false }) },
          });
          if (result._tag !== "Failure") {
            const names = quiet ? "" : uncheckedProviderNames(result.value.providers);
            return { failed: [], unchecked: names === "" ? [] : [`${label}: ${names}`] };
          }
          if (isAtomCommandInterrupted(result)) return null;
          const error = squashAtomCommandFailure(result);
          return {
            failed: [`${label}: ${thrownErrorMessage(error, m) ?? gt`Refresh failed.`}`],
            unchecked: [],
          };
        }),
    );
    const failed = results.flatMap((result) => result?.failed ?? []);
    if (failed.length > 0 || (results.length > 0 && !results.includes(null))) {
      setCheckFailed(failed.length > 0);
    }
    const lines = [...failed, ...results.flatMap((result) => result?.unchecked ?? [])];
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
  const uncheckedByEnvironment = useUncheckedProviders();
  const updateProvider = useAtomCommand(serverEnvironment.updateProvider, {
    reportFailure: false,
  });
  const reachable = environments.filter(
    (environment) =>
      environment.connection.phase === "connected" && manageableIds.has(environment.environmentId),
  );
  const uncheckedNote = uncheckedProvidersNote(
    reachable.map(({ environmentId, label }) => ({
      label,
      names: uncheckedByEnvironment.get(environmentId) ?? "",
    })),
    m,
  );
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
    const runs = await updateProvidersOn(machines, updateProvider, onMachineFinished);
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

  return { machines, uncheckedNote, updateAll };
}

export function ProviderUpdatesAction() {
  const { machines, uncheckedNote, updateAll } = useProviderUpdates();
  const pending = useRef(false);
  const [isPending, setIsPending] = useState(false);
  if (machines.length === 0 && !isPending) {
    return uncheckedNote === null ? null : (
      <SharedTooltipTrigger
        render={
          <span className="min-w-0 truncate text-xs text-muted-foreground">{uncheckedNote}</span>
        }
        label={uncheckedNote}
      />
    );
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
      label={
        <>
          {machines.map((machine) => (
            <div key={machine.environmentId}>
              {machine.label}:{" "}
              {machine.candidates
                .map((candidate) => PROVIDER_DISPLAY_NAMES[candidate.driver] ?? candidate.driver)
                .join(", ")}
            </div>
          ))}
          {uncheckedNote === null ? null : <div>{uncheckedNote}</div>}
        </>
      }
    />
  );
}
