import { useAtomValue } from "@effect/atom-react";
import {
  TANDEM_TELEMETRY_COPY,
  tandemTelemetryRow,
  tandemTelemetrySnoozedLabel,
} from "@t3tools/client-runtime/tandem-telemetry";
import { useLocale, useMessages } from "gt-react-native";

import { ListRow } from "../../../components/ui/ListRow";
import { useNowMinuteMs } from "../../../lib/clock";
import { serverEnvironment } from "../../../state/server";
import { useAtomCommand } from "../../../state/use-atom-command";
import type { SettingsTarget } from "../settings-environment-filter";
import { SettingsSection } from "./SettingsSection";

/** Says what one machine's Tandem collects, and snoozes it for 24 hours. */
export function TandemUsageDataSection({
  environment,
  title,
}: {
  readonly environment: SettingsTarget;
  readonly title: string;
}) {
  const m = useMessages();
  const locale = useLocale();
  const { environmentId, serverConfig } = environment;
  const allowed = useAtomValue(
    serverEnvironment.snoozeTandemTelemetry.permissionAtom(environmentId),
  );
  const snooze = useAtomCommand(serverEnvironment.snoozeTandemTelemetry, { reportFailure: true });
  const row = tandemTelemetryRow(serverConfig, useNowMinuteMs());
  if (row === null) return null;
  const { snoozedUntil } = row;
  return (
    <SettingsSection separated title={title} footer={m(TANDEM_TELEMETRY_COPY.description)}>
      <ListRow
        icon="clock"
        label={m(
          snoozedUntil === null ? TANDEM_TELEMETRY_COPY.snooze : TANDEM_TELEMETRY_COPY.resume,
        )}
        {...(snoozedUntil === null
          ? {}
          : { description: tandemTelemetrySnoozedLabel(snoozedUntil, locale, m) })}
        disabled={!allowed}
        onPress={() => void snooze({ environmentId, input: { snoozed: snoozedUntil === null } })}
      />
    </SettingsSection>
  );
}
