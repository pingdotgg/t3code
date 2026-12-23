import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { databaseReclaimMinutes, type DatabaseStorageStatus } from "@t3tools/contracts/settings";
import { msg } from "gt-i18n";
import { useState } from "react";

import { m as mNow, useFormattingLocale, useMessages } from "../../i18n/messages.ts";
import { preferencesAtom, readPreferences, savePreferences } from "../../state/preferences.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { ActivityIndicator } from "../../ui/ActivityIndicator.tsx";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { alert, confirmAlert, copyText } from "../../ui/uikit.ts";
import type { SettingsTarget } from "./EnvironmentPicker.tsx";

/** Offers to reclaim the space on every machine whose database still holds at least 1 GiB of freed pages. */
export function DatabaseStorageNotice(props: { readonly targets: ReadonlyArray<SettingsTarget> }) {
  const m = useMessages();
  const gib = new Intl.NumberFormat(useFormattingLocale(), {
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
  });
  const recommendations = useAtomValue(
    serverEnvironment.databaseCompactionRecommendations(
      JSON.stringify(props.targets.map((target) => target.environmentId)),
    ),
  );
  const dismissed = useAtomValue(
    preferencesAtom,
    (preferences) => preferences.dismissedDatabaseStorageNotices,
  );
  const visible = recommendations.filter(
    (recommendation) => !dismissed.includes(recommendation.environmentId),
  );
  if (visible.length === 0) return null;
  return (
    <GroupedSection
      title={m(msg("Reclaim database space"))}
      footer={m(
        visible.every((recommendation) => recommendation.reclaimable)
          ? msg("These databases still hold space freed by history cleanup.")
          : msg(
              "These databases still hold space freed by history cleanup. Run the command on each machine to reclaim it. It restarts the background service. Quit the desktop app first if it hosts the environment.",
            ),
      )}
    >
      {visible.map(({ environmentId, status, reclaimable }) => {
        const label =
          props.targets.find((target) => target.environmentId === environmentId)?.label ?? "";
        const amount = m(msg`${{ size: gib.format(status.reclaimableBytes / 1024 ** 3) }} GiB`);
        return reclaimable ? (
          <ReclaimRow
            key={environmentId}
            environmentId={environmentId}
            label={label}
            amount={amount}
            status={status}
          />
        ) : (
          <GroupedRow
            key={environmentId}
            icon="doc.on.doc"
            title={label}
            subtitle={status.compactCommand}
            subtitleLines={0}
            detail={amount}
            onPress={() => copyText(status.compactCommand)}
          />
        );
      })}
      <GroupedRow
        icon="xmark"
        title={m(msg("Dismiss"))}
        onPress={() =>
          void savePreferences({
            dismissedDatabaseStorageNotices: [
              ...new Set([
                ...readPreferences().dismissedDatabaseStorageNotices,
                ...visible.map((recommendation) => recommendation.environmentId),
              ]),
            ],
          })
        }
      />
    </GroupedSection>
  );
}

function ReclaimRow(props: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly amount: string;
  readonly status: DatabaseStorageStatus;
}) {
  const { environmentId, amount, status } = props;
  const environment = props.label;
  const m = useMessages();
  const [requested, setRequested] = useState(false);
  // A failed repair reports back after the restart, which ends the wait.
  const restarting = requested && status.reclaimFailure === undefined;
  const minutes = databaseReclaimMinutes(status);
  const reclaim = async () => {
    const confirmed = await confirmAlert({
      title: m(msg`Reclaim ${{ amount }} on ${{ environment }}?`),
      message: m(
        msg`T3 Code on ${{ environment }} stops, rebuilds its database, and starts again. It will be offline for about ${{ minutes }} min. Running agents stop when it restarts.`,
      ),
      confirmTitle: m(msg("Restart and reclaim")),
    });
    if (!confirmed) return;
    setRequested(true);
    const result = await runAtomCommand(
      appAtomRegistry,
      serverEnvironment.reclaimDatabaseSpace,
      { environmentId, input: {} },
      { reportFailure: false },
    );
    if (result._tag === "Success") return;
    setRequested(false);
    if (isAtomCommandInterrupted(result)) return;
    alert(
      mNow(msg`Could not reclaim space on ${{ environment }}`),
      errorDisplayMessage(squashAtomCommandFailure(result), mNow) ?? "",
    );
  };
  return (
    <GroupedRow
      icon="arrow.clockwise"
      title={m(msg`Reclaim space on ${{ environment }}`)}
      subtitle={m(
        status.reclaimFailure !== undefined
          ? msg`The last attempt failed: ${{ reason: status.reclaimFailure }}`
          : status.incrementalVacuumEnabled
            ? msg`Shrinks on its own over time. Reclaiming it now restarts T3 Code there. It will be offline for about ${{ minutes }} min.`
            : msg`Restarts T3 Code there. It will be offline for about ${{ minutes }} min.`,
      )}
      subtitleLines={0}
      detail={amount}
      disabled={restarting}
      {...(restarting ? { accessory: <ActivityIndicator /> } : {})}
      onPress={() => void reclaim()}
    />
  );
}
