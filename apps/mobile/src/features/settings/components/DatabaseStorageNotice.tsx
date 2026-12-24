import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { databaseReclaimMinutes, type DatabaseStorageStatus } from "@t3tools/contracts/settings";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";

import * as Dialog from "../../../components/ui/Dialog";
import { useFormattingLocale } from "../../../i18n/formattingLocale";
import { copyTextWithHaptic } from "../../../lib/copyTextWithHaptic";
import { serverEnvironment } from "../../../state/server";
import { useAtomCommand } from "../../../state/use-atom-command";
import type { SettingsTarget } from "../settings-environment-filter";
import { ListActionRow as SettingsActionRow } from "../../../components/ui/ListActionRow";
import { SettingsSection } from "./SettingsSection";

/** Offers to reclaim the space on every machine whose database still holds at least 1 GiB of freed pages. */
export function DatabaseStorageNotice({
  targets,
}: {
  readonly targets: readonly SettingsTarget[];
}) {
  const gt = useGT();
  const gib = new Intl.NumberFormat(useFormattingLocale(), {
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
  });
  const recommendations = useAtomValue(
    serverEnvironment.databaseCompactionRecommendations(
      JSON.stringify(targets.map((target) => target.environmentId)),
    ),
  );
  if (recommendations.length === 0) return null;
  return (
    <SettingsSection
      title={gt`Reclaim database space`}
      footer={
        recommendations.every((recommendation) => recommendation.reclaimable)
          ? gt`These databases still hold space freed by history cleanup.`
          : gt`These databases still hold space freed by history cleanup. If a machine shows a command, run it there. It restarts the background service. Quit the desktop app first if it hosts the environment.`
      }
    >
      {recommendations.map(({ environmentId, status, reclaimable }) => {
        const label =
          targets.find((target) => target.environmentId === environmentId)?.displayLabel ?? "";
        const amount = gt`${{ size: gib.format(status.reclaimableBytes / 1024 ** 3) }} GiB`;
        return reclaimable ? (
          <ReclaimRow
            key={environmentId}
            environmentId={environmentId}
            label={label}
            amount={amount}
            status={status}
          />
        ) : (
          <SettingsActionRow
            key={environmentId}
            icon="doc.on.doc"
            label={label}
            description={status.compactCommand}
            detail={amount}
            onPress={() => copyTextWithHaptic(status.compactCommand, { target: "command" })}
          />
        );
      })}
    </SettingsSection>
  );
}

function ReclaimRow({
  environmentId,
  label,
  amount,
  status,
}: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly amount: string;
  readonly status: DatabaseStorageStatus;
}) {
  const gt = useGT();
  const m = useMessages();
  const reclaim = useAtomCommand(serverEnvironment.reclaimDatabaseSpace, { reportFailure: false });
  const [requested, setRequested] = useState(false);
  // A failed repair reports back after the restart, which ends the wait.
  const restarting = requested && status.reclaimFailure === undefined;
  const minutes = databaseReclaimMinutes(status);
  const start = async () => {
    setRequested(true);
    const result = await reclaim({ environmentId, input: {} });
    if (result._tag === "Success") return;
    setRequested(false);
    if (isAtomCommandInterrupted(result)) return;
    Dialog.alert(
      gt`Could not reclaim space on ${{ environment: label }}`,
      errorDisplayMessage(squashAtomCommandFailure(result), m) ?? undefined,
    );
  };
  return (
    <SettingsActionRow
      icon="arrow.clockwise"
      label={gt`Reclaim space on ${{ environment: label }}`}
      description={
        status.reclaimFailure !== undefined
          ? gt`The last attempt failed: ${{ reason: status.reclaimFailure }}`
          : status.incrementalVacuumEnabled
            ? gt`Shrinks on its own over time. Reclaiming it now restarts S3 Code there. It will be offline for about ${{ minutes }} min.`
            : gt`Restarts S3 Code there. It will be offline for about ${{ minutes }} min.`
      }
      {...(restarting ? { loading: true } : { detail: amount })}
      onPress={() =>
        Dialog.confirm({
          title: gt`Reclaim ${{ amount }} on ${{ environment: label }}?`,
          message: gt`S3 Code on ${{ environment: label }} stops, rebuilds its database, and starts again. It will be offline for about ${{ minutes }} min. Running agents stop when it restarts.`,
          confirmText: gt`Restart and reclaim`,
          onConfirm: () => void start(),
        })
      }
    />
  );
}
