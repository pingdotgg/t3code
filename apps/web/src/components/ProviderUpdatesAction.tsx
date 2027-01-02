import { useAtomSet } from "@effect/atom-react";
import * as Atom from "effect/reactivity/Atom";
import * as Schema from "effect/Schema";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { AuthProvidersManageScope } from "@t3tools/contracts/auth";
import { PROVIDER_DISPLAY_NAMES } from "@t3tools/contracts/model";
import { ProviderSetupError } from "@t3tools/contracts/providerSetup";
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

const isProviderSetupError = Schema.is(ProviderSetupError);

/** The server checks versions before it refreshes models, so "models" means the versions are known. */
export const providerUpdateCheckFailedAtom = Atom.make<false | "models" | "versions">(false).pipe(
  Atom.keepAlive,
  Atom.withLabel("provider-update-check-failed"),
);

// `updatesOnly` drops cached latest versions without running explicit `refreshModels` hooks;
// keeping `refreshModels` ensures older servers that ignore `updatesOnly` still drop that cache.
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
    let versionsFailed = false;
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
            input: {
              refreshModels: true,
              updatesOnly: true,
              ...(quiet ? {} : { omitProviders: false }),
            },
          });
          if (result._tag !== "Failure") {
            const names = quiet ? "" : uncheckedProviderNames(result.value.providers);
            return { failed: [], unchecked: names === "" ? [] : [`${label}: ${names}`] };
          }
          if (isAtomCommandInterrupted(result)) return null;
          const error = squashAtomCommandFailure(result);
          if (!isProviderSetupError(error) || error.operation !== "refresh-models") {
            versionsFailed = true;
          }
          return {
            failed: [`${label}: ${thrownErrorMessage(error, m) ?? gt`Refresh failed.`}`],
            unchecked: [],
          };
        }),
    );
    const failed = results.flatMap((result) => result?.failed ?? []);
    if (failed.length > 0 || (results.length > 0 && !results.includes(null))) {
      setCheckFailed(failed.length > 0 && (versionsFailed ? "versions" : "models"));
    }
    const lines = [...failed, ...results.flatMap((result) => result?.unchecked ?? [])];
    if (quiet || lines.length === 0) return;
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: gt`Could not check provider updates`,
        description: <span className="whitespace-pre-line">{lines.join("\n")}</span>,
        data: { copyText: lines.join("\n") },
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
  const updateProvider = useAtomCommand(serverEnvironment.updateProvider, {
    reportFailure: false,
  });
  const machines = environments.flatMap((environment) => {
    if (
      environment.connection.phase !== "connected" ||
      !manageableIds.has(environment.environmentId)
    ) {
      return [];
    }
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
          data: { copyText: view.description },
        }),
      );
    }
    return runs;
  };

  return { machines, updateAll };
}

/** Names the machines whose provider versions could not be checked, or null. */
export function useUncheckedProvidersNote() {
  const m = useMessages();
  const { environments } = useEnvironments();
  const manageableIds = useEnvironmentsWithScope(environments, AuthProvidersManageScope);
  const uncheckedByEnvironment = useUncheckedProviders();
  return uncheckedProvidersNote(
    environments.flatMap(({ environmentId, label, connection }) =>
      connection.phase === "connected" && manageableIds.has(environmentId)
        ? [{ label, names: uncheckedByEnvironment.get(environmentId) ?? "" }]
        : [],
    ),
    m,
  );
}

export function UncheckedProvidersNote() {
  const note = useUncheckedProvidersNote();
  return note === null ? null : <span className="wrap-anywhere">{note}</span>;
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
