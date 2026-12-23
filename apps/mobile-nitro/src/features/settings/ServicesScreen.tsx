import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { connectionStatusTitle } from "@t3tools/client-runtime/connection";
import { presentScheduledTaskService } from "@t3tools/client-runtime/scheduled-task-clock";
import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { formatMessageTimestamp } from "@t3tools/shared/messageTimestamp";
import { msg } from "gt-i18n";

import { useMessages } from "../../i18n/messages.ts";
import { environmentPresentations } from "../../state/environments.ts";
import {
  serverEnvironment,
  useEnvironmentScope,
  useEnvironmentScopeDenied,
} from "../../state/server.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { openUrl } from "../../platform/native.ts";
import { useSettingsScopeFilter } from "./EnvironmentPicker.tsx";
import { ActionRow, Note, SettingsPage, TextBlock } from "./controls.tsx";
import { SandboxServices } from "./SandboxServices.tsx";

export function ServicesScreen() {
  const m = useMessages();
  const { selectedIds } = useSettingsScopeFilter();
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const selected = [...presentations].filter(
    ([environmentId]) => selectedIds === null || selectedIds.has(environmentId),
  );
  return (
    <SettingsPage>
      <Note>{m(msg("Service connectivity and configuration for each environment."))}</Note>
      {selected.length === 0 ? (
        <Note>{m(msg("Connect an environment to view its services."))}</Note>
      ) : null}
      {selected.map(([environmentId, environment]) => (
        <GroupedSection key={environmentId} title={environment.entry.target.label}>
          <TextBlock
            title={m(msg("Connection to environment"))}
            lines={[connectionStatusTitle(environment.connection, m)]}
          />
          {environment.connection.phase !== "connected" ? (
            <TextBlock
              lines={[m(msg("Reconnect this environment to view current service status."))]}
            />
          ) : environment.serverConfig === null ? (
            <TextBlock lines={[m(msg("Loading service status…"))]} />
          ) : (
            <>
              <TaskClockService environmentId={environmentId} />
              <SandboxServices
                environmentId={environmentId}
                capabilities={environment.serverConfig.environment.capabilities}
              />
            </>
          )}
        </GroupedSection>
      ))}
    </SettingsPage>
  );
}

function TaskClockService(props: { readonly environmentId: EnvironmentId }) {
  const m = useMessages();
  const canRead = useEnvironmentScope(props.environmentId, AuthOrchestrationReadScope);
  const denied = useEnvironmentScopeDenied(props.environmentId, AuthOrchestrationReadScope);
  return canRead ? (
    <TaskClockServiceStatus environmentId={props.environmentId} />
  ) : (
    <TextBlock lines={[denied ? m(msg("Permission required")) : m(msg("Checking access…"))]} />
  );
}

function TaskClockServiceStatus(props: { readonly environmentId: EnvironmentId }) {
  const m = useMessages();
  const atom = serverEnvironment.scheduledTaskClockLive({
    environmentId: props.environmentId,
    input: {},
  });
  const result = useAtomValue(atom);
  const refresh = useAtomRefresh(atom);
  const clock = AsyncResult.getOrElse(result, () => null);
  if (result._tag === "Failure") {
    return (
      <>
        <TextBlock lines={[m(msg("Could not load service status."))]} tone="danger" />
        <ActionRow icon="arrow.clockwise" title={m(msg("Retry"))} onPress={refresh} />
      </>
    );
  }
  if (clock === null) {
    return <TextBlock lines={[m(msg("Loading service status…"))]} />;
  }
  const service = presentScheduledTaskService(clock, m);
  return (
    <>
      <TextBlock title={service.name} lines={[service.description]} />
      <TextBlock
        title={service.connectionLabel}
        lines={[service.summary, ...service.issues]}
        {...(service.tone === "warning" ? { tone: "danger" as const } : {})}
      />
      {service.lastSyncedAt === undefined ? null : (
        <TextBlock
          title={m(msg("Last synced"))}
          lines={[formatMessageTimestamp(service.lastSyncedAt)]}
        />
      )}
      {service.details.map((detail) => (
        <TextBlock key={detail.label} title={detail.label} lines={[detail.value]} />
      ))}
      {clock.kind === "trogon" && !service.configurationAvailable ? (
        <TextBlock lines={[m(msg("Update this server to view its connection configuration."))]} />
      ) : null}
      <TextBlock
        title={m(msg("Configuration"))}
        lines={[
          m(msg("Configure the task clock in this server's environment, then restart the server.")),
          clock.kind === "trogon"
            ? m(
                msg(
                  "Manage the credential provider in Settings, Secrets on the server's desktop or web app.",
                ),
              )
            : null,
        ]}
      />
      <ActionRow
        icon="arrow.up.right.square"
        title={m(msg("Setup guide"))}
        onPress={() =>
          openUrl(
            "https://github.com/TrogonStack/t3code/blob/main/docs/operations/06_trogon-task-clock.md",
          )
        }
      />
    </>
  );
}
