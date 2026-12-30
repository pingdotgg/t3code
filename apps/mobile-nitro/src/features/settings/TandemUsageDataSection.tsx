import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentServerConfig } from "@t3tools/client-runtime/connection";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  TANDEM_TELEMETRY_COPY,
  tandemTelemetryRow,
  tandemTelemetrySnoozedLabel,
} from "@t3tools/client-runtime/tandem-telemetry";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { msg } from "gt-i18n";

import { useLocale, useMessages } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { useNowMinuteMs } from "../usage/UsageLimits.tsx";

/** Says what one machine's Tandem collects, and snoozes it for 24 hours. */
export function TandemUsageDataSection(props: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly config: EnvironmentServerConfig;
}) {
  const { environmentId, label, config } = props;
  const m = useMessages();
  const locale = useLocale();
  const allowed = useAtomValue(
    serverEnvironment.snoozeTandemTelemetry.permissionAtom(environmentId),
  );
  const row = tandemTelemetryRow(config, useNowMinuteMs());
  if (row === null) return null;
  const { snoozedUntil } = row;
  return (
    <GroupedSection
      title={m(msg`Tandem usage data on ${{ machine: label }}`)}
      footer={m(TANDEM_TELEMETRY_COPY.description)}
    >
      <GroupedRow
        title={m(
          snoozedUntil === null ? TANDEM_TELEMETRY_COPY.snooze : TANDEM_TELEMETRY_COPY.resume,
        )}
        {...(snoozedUntil === null
          ? {}
          : { subtitle: tandemTelemetrySnoozedLabel(snoozedUntil, locale, m) })}
        disabled={!allowed}
        onPress={() =>
          void runAtomCommand(appAtomRegistry, serverEnvironment.snoozeTandemTelemetry, {
            environmentId,
            input: { snoozed: snoozedUntil === null },
          })
        }
      />
    </GroupedSection>
  );
}
