import {
  getProviderUpdateRunToastView,
  providerUpdateFooter,
  providerUpdateMachines,
  providerUpdateSummary,
  updateProvidersOn,
} from "@t3tools/client-runtime/provider-update-all";
import type { ProvidersEnvironment } from "@t3tools/client-runtime/providers-matrix";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { msg } from "gt-i18n";
import { useRef, useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { ActionRow, Note } from "./controls.tsx";
import { showReason } from "./ProblemRow.tsx";

/** Updates every provider that is behind on the environments the page covers, as web's button does. */
export function UpdateAllProviders({
  environments,
}: {
  readonly environments: ReadonlyArray<ProvidersEnvironment>;
}) {
  const m = useMessages();
  const machines = providerUpdateMachines(environments);
  // What it set out to update, since a provider leaves the list once its update starts.
  const [updating, setUpdating] = useState<string | null>(null);
  const running = useRef(false);
  const [failure, setFailure] = useState<{ title: string; reason: string } | null>(null);
  const updateAll = async () => {
    if (running.current) return;
    running.current = true;
    setUpdating(providerUpdateSummary(machines, m));
    setFailure(null);
    const runs = await updateProvidersOn(machines, (target) =>
      runAtomCommand(appAtomRegistry, serverEnvironment.updateProvider, target),
    );
    running.current = false;
    setUpdating(null);
    const view = getProviderUpdateRunToastView(runs, m);
    if (view?.type === "error") setFailure({ title: view.title, reason: view.description });
  };
  const canUpdate = machines.length > 0;
  const summary = updating ?? (canUpdate ? providerUpdateSummary(machines, m) : null);
  const footer = providerUpdateFooter(summary, environments, m);
  if (summary === null && failure === null) {
    return footer === null ? null : <Note>{footer}</Note>;
  }
  const press = () => {
    if (failure === null) void updateAll();
    else
      void showReason(
        failure.title,
        failure.reason,
        canUpdate ? () => void updateAll() : undefined,
      );
  };
  return (
    <GroupedSection {...(footer === null ? {} : { footer })}>
      <ActionRow
        icon="arrow.up.circle"
        title={m(msg("Update all"))}
        busyTitle={m(msg("Updating…"))}
        busy={updating !== null}
        spinner
        problem={failure?.title}
        onPress={press}
      />
    </GroupedSection>
  );
}
