import { isServerConfigPending } from "@t3tools/client-runtime/state/shared-settings";
import { connectionStatusTitle } from "@t3tools/client-runtime/connection";
import { presentScheduledTaskService } from "@t3tools/client-runtime/scheduled-task-clock";
import {
  keyedSandboxProfiles,
  presentSandboxService,
} from "@t3tools/client-runtime/sandbox-service";
import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { type ScheduledTaskClockStatus } from "@t3tools/contracts/scheduledTask";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";
import { hasFeatureFlag } from "@t3tools/client-runtime/state/server";
import { Link } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import {
  ArrowUpRightIcon,
  BoxIcon,
  CalendarClockIcon,
  CircleAlertIcon,
  ServerIcon,
} from "lucide-react";

import type { EnvironmentPresentation } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { useClientSettings } from "../../hooks/useSettings";
import { formatDateTimeTimestamp } from "../../timestampFormat";
import { serverEnvironment } from "../../state/server";
import { sandboxEnvironment } from "../../state/sandboxes";
import { useEnvironmentScope, useEnvironmentScopeDenied } from "../../state/session";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Skeleton } from "../ui/skeleton";
import { EnvironmentTransportLabel } from "./EnvironmentRow";
import { ScheduledRelativeLabel } from "./ScheduledRelativeLabel";
import { useSettingsScope } from "./SettingsScopeContext";
import { useSearchableSetting } from "./settingsSearch";
import { settingsScopeEnvironmentLabels } from "./settingsScopeAxis";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";

export function ServicesSettings() {
  const gt = useGT();
  const setting = useSearchableSetting();
  const { environments } = useSettingsScope();
  return (
    <SettingsPageContainer>
      <SettingsSection {...setting("services")} variant="plain">
        <p className="text-sm text-muted-foreground">
          <T>
            Check the services that power each environment, their connections, and configuration.
          </T>
        </p>
      </SettingsSection>
      {environments.length === 0 ? (
        <SettingsSection
          title={gt`No environments available`}
          icon={<ServerIcon className="size-4" />}
        >
          <SettingsRow
            title={gt`Connect an environment to see its services`}
            control={
              <Button variant="outline" size="sm" render={<Link to="/settings/connections" />}>
                <T>Environments</T>
              </Button>
            }
          />
        </SettingsSection>
      ) : (
        environments.map((environment) => (
          <EnvironmentServices key={environment.environmentId} environment={environment} />
        ))
      )}
    </SettingsPageContainer>
  );
}

function EnvironmentServices({ environment }: { readonly environment: EnvironmentPresentation }) {
  const gt = useGT();
  const messages = useMessages();
  const { environments } = useSettingsScope();
  const { primary } = settingsScopeEnvironmentLabels(environment, environments);
  const connected =
    environment.connection.phase === "connected" && environment.serverConfig !== null;
  const canRead = useEnvironmentScope(environment.environmentId, AuthOrchestrationReadScope);
  const denied = useEnvironmentScopeDenied(environment.environmentId, AuthOrchestrationReadScope);
  return (
    <SettingsSection
      title={primary}
      icon={
        <EnvironmentMachineIcon
          kind={resolveEnvironmentMachineKind(environment.serverConfig)}
          className="size-4"
        />
      }
      description={<EnvironmentTransportLabel environment={environment} />}
      headerAction={
        <Badge variant="outline">{connectionStatusTitle(environment.connection, messages)}</Badge>
      }
    >
      {isServerConfigPending(environment) ? (
        <ServiceSkeleton />
      ) : !connected ? (
        <SettingsRow
          title={gt`Environment disconnected`}
          description={gt`Reconnect ${{ label: environment.label }} to check its services.`}
        />
      ) : denied ? (
        <SettingsRow
          title={gt`Permission required`}
          description={gt`Pair this connection with permission to view threads to see its services.`}
        />
      ) : !canRead ? (
        <SettingsRow title={gt`Checking access…`} />
      ) : (
        <>
          <ClockServiceStatus environment={environment} />
          <SandboxServiceStatus environment={environment} />
        </>
      )}
    </SettingsSection>
  );
}

function ClockServiceStatus({ environment }: { readonly environment: EnvironmentPresentation }) {
  const gt = useGT();
  const query = useEnvironmentQuery(
    serverEnvironment.scheduledTaskClockLive({
      environmentId: environment.environmentId,
      input: {},
    }),
  );
  return query.error !== null ? (
    <SettingsRow
      title={gt`Could not load task clock details`}
      description={query.error}
      control={
        <Button variant="outline" size="sm" onClick={query.refresh}>
          <T>Retry</T>
        </Button>
      }
    />
  ) : query.data !== null ? (
    <TaskClockService status={query.data} environment={environment} />
  ) : (
    <ServiceSkeleton />
  );
}

function SandboxServiceStatus({ environment }: { readonly environment: EnvironmentPresentation }) {
  const gt = useGT();
  const messages = useMessages();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const capabilities = environment.serverConfig?.environment.capabilities;
  const serviceSupported = capabilities?.sandboxServiceStatus === true;
  const inventorySupported = capabilities?.sandboxInventory === true;
  const input = { environmentId: environment.environmentId, input: {} };
  const statusQuery = useEnvironmentQuery(
    serviceSupported ? sandboxEnvironment.serviceStatus(input) : null,
  );
  const inventoryQuery = useEnvironmentQuery(
    !serviceSupported && inventorySupported ? sandboxEnvironment.inventory(input) : null,
  );
  const status = statusQuery.error === null ? statusQuery.data : null;
  const inventory = !serviceSupported && inventoryQuery.error === null ? inventoryQuery.data : null;
  const view = presentSandboxService({ broker: null, inventory, status }, messages);
  const query = serviceSupported ? statusQuery : inventoryQuery;
  const loading =
    (serviceSupported || inventorySupported) &&
    (query.isPending || (query.data === null && query.error === null));
  const unavailable = query.error !== null;
  const search = { machine: environment.environmentId, project: undefined, checkout: undefined };
  return (
    <div className="flex flex-col gap-5 p-3 sm:p-4">
      <div className="flex flex-col items-start gap-3 sm:flex-row sm:flex-wrap sm:justify-between">
        <div className="flex w-full min-w-0 items-start gap-3 sm:w-auto sm:flex-1">
          <div className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground">
            <BoxIcon className="size-4.5" aria-hidden />
          </div>
          <div className="flex min-w-0 flex-col gap-1">
            <h3 className="text-sm font-medium">{view.name}</h3>
            <p className="text-xs text-muted-foreground">{view.description}</p>
          </div>
        </div>
        <Badge variant={unavailable || view.tone === "warning" ? "warning" : "secondary"}>
          {unavailable ? gt`Details unavailable` : loading ? gt`Checking…` : view.statusLabel}
        </Badge>
      </div>
      <div className="flex flex-col gap-2 rounded-lg bg-muted/50 p-3" role="status">
        <p className="text-xs">{view.summary}</p>
        {!serviceSupported ? (
          <p className="text-xs text-muted-foreground">
            <T>
              Connection and worker heartbeats are unverified on this server. Update it to enable
              connection checks.
            </T>
          </p>
        ) : null}
        {view.issues.length > 0 ? (
          <ul className="flex list-disc flex-col gap-1 ps-4 text-xs text-warning-foreground">
            {view.issues.map((issue) => (
              <li key={issue}>{issue}</li>
            ))}
          </ul>
        ) : null}
      </div>
      {query.error !== null ? (
        <p className="text-xs text-warning-foreground" role="status">
          {serviceSupported
            ? gt`Could not check sandbox service connections.`
            : gt`Could not load managed workspace inventory.`}
        </p>
      ) : null}
      {!serviceSupported && !inventorySupported ? (
        <p className="text-xs text-muted-foreground">
          <T>Workspace pool inventory is not reported by this server.</T>
        </p>
      ) : null}
      {keyedSandboxProfiles(view.profiles).map(({ key, profile }) => (
        <div key={key} className="flex flex-col gap-3 rounded-lg border p-3">
          <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
            <h4 className="text-sm font-medium">{profile.providerLabel}</h4>
            <span className="break-all text-xs text-muted-foreground">{profile.profile}</span>
          </div>
          <dl className="grid grid-cols-1 gap-x-6 gap-y-3 sm:grid-cols-2">
            <div className="flex flex-col gap-1">
              <dt className="text-xs text-muted-foreground">
                <T>Gateway connection</T>
              </dt>
              <dd className="text-sm">{profile.connectionLabel}</dd>
            </div>
            <div className="flex flex-col gap-1">
              <dt className="text-xs text-muted-foreground">
                <T>Worker heartbeat</T>
              </dt>
              <dd className="text-sm">{profile.heartbeatLabel}</dd>
            </div>
            <div className="flex flex-col gap-1">
              <dt className="text-xs text-muted-foreground">
                <T>Checked</T>
              </dt>
              <dd className="text-sm">
                <time dateTime={profile.checkedAt}>
                  {formatDateTimeTimestamp(profile.checkedAt, timestampFormat)}
                </time>
              </dd>
            </div>
          </dl>
          {profile.issues.length > 0 ? (
            <ul className="flex list-disc flex-col gap-1 ps-4 text-xs text-warning-foreground">
              {profile.issues.map((issue) => (
                <li key={issue}>{issue}</li>
              ))}
            </ul>
          ) : null}
        </div>
      ))}
      {view.details.length > 0 ? (
        <dl className="grid grid-cols-1 gap-x-6 gap-y-4 sm:grid-cols-2">
          {view.details.map(({ label, value }) => (
            <div key={label} className="flex min-w-0 flex-col gap-1">
              <dt className="text-xs text-muted-foreground">{label}</dt>
              <dd className="break-all text-sm">{value}</dd>
            </div>
          ))}
        </dl>
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        {serviceSupported || inventorySupported ? (
          <Button variant="outline" size="sm" disabled={loading} onClick={query.refresh}>
            {serviceSupported ? gt`Check connections` : gt`Refresh inventory`}
          </Button>
        ) : null}
        <Button
          variant="outline"
          size="sm"
          render={<Link to="/settings/sandboxes" search={search} />}
        >
          <T>Manage sandboxes</T>
          <ArrowUpRightIcon aria-hidden />
        </Button>
      </div>
    </div>
  );
}

function TaskClockService({
  status,
  environment,
}: {
  readonly status: ScheduledTaskClockStatus;
  readonly environment: EnvironmentPresentation;
}) {
  const gt = useGT();
  const view = presentScheduledTaskService(status, useMessages());
  const search = { machine: environment.environmentId, project: undefined, checkout: undefined };
  return (
    <>
      <div className="flex flex-col gap-5 p-3 sm:p-4">
        <div className="flex flex-col items-start gap-3 sm:flex-row sm:flex-wrap sm:justify-between">
          <div className="flex w-full min-w-0 items-start gap-3 sm:w-auto sm:flex-1">
            <div className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground">
              <CalendarClockIcon className="size-4.5" aria-hidden />
            </div>
            <div className="flex min-w-0 flex-col gap-1">
              <h3 className="text-sm font-medium">{view.name}</h3>
              <p className="text-xs text-muted-foreground">{view.description}</p>
            </div>
          </div>
          <Badge
            variant={
              view.tone === "warning" ? "warning" : view.tone === "ok" ? "success" : "secondary"
            }
          >
            {view.connectionLabel}
          </Badge>
        </div>
        <div className="flex flex-col gap-2 rounded-lg bg-muted/50 p-3" role="status">
          <div className="flex items-start gap-2 text-xs">
            {view.tone === "warning" ? (
              <CircleAlertIcon className="size-4 shrink-0 text-warning-foreground" aria-hidden />
            ) : null}
            <p>{view.summary}</p>
          </div>
          {view.issues.length > 0 ? (
            <ul className="flex list-disc flex-col gap-1 ps-4 text-xs text-warning-foreground">
              {view.issues.map((issue) => (
                <li key={issue}>{issue}</li>
              ))}
            </ul>
          ) : null}
          {view.lastSyncedAt !== undefined ? (
            <p className="text-xs text-muted-foreground">
              <T>
                Last synced <ScheduledRelativeLabel value={view.lastSyncedAt} />
              </T>
            </p>
          ) : null}
        </div>
        {view.details.length > 0 ? (
          <dl className="grid grid-cols-1 gap-x-6 gap-y-4 sm:grid-cols-2">
            {view.details.map(({ label, value }) => (
              <div key={label} className="flex min-w-0 flex-col gap-1">
                <dt className="text-xs text-muted-foreground">{label}</dt>
                <dd className="break-all text-sm">{value}</dd>
              </div>
            ))}
          </dl>
        ) : null}
        {status.kind === "trogon" && !view.configurationAvailable ? (
          <p className="text-xs text-muted-foreground">
            <T>Update this server to see its connection configuration.</T>
          </p>
        ) : null}
        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            render={<Link to="/settings/scheduled-tasks" search={search} />}
          >
            <T>Scheduled tasks</T>
            <ArrowUpRightIcon aria-hidden />
          </Button>
          {status.kind === "trogon" &&
          hasFeatureFlag(environment.serverConfig, "secretProviders") ? (
            <Button
              variant="ghost-muted"
              size="sm"
              render={<Link to="/settings/secrets" search={search} />}
            >
              <T>Secrets</T>
              <ArrowUpRightIcon aria-hidden />
            </Button>
          ) : null}
        </div>
      </div>
      <SettingsRow
        title={gt`Configuration`}
        description={gt`The task clock and broker connection are configured in this server's environment. Restart the server after changing them.`}
        control={
          <Button
            variant="outline"
            size="sm"
            render={
              <a
                href="https://github.com/TrogonStack/t3code/blob/main/docs/operations/06_trogon-task-clock.md"
                target="_blank"
                rel="noreferrer noopener"
              />
            }
          >
            <T>Setup guide</T>
            <ArrowUpRightIcon aria-hidden />
          </Button>
        }
      />
    </>
  );
}

function ServiceSkeleton() {
  return (
    <div className="flex flex-col gap-3 p-3 sm:p-4" aria-busy="true">
      <Skeleton className="h-5 w-40" />
      <Skeleton className="h-4 w-64 max-w-full" />
      <Skeleton className="h-14 w-full" />
    </div>
  );
}
