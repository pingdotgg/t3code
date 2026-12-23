import { Link } from "@tanstack/react-router";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { type ServerSandboxInventory } from "@t3tools/contracts/server";
import {
  AlertCircleIcon,
  LockKeyholeIcon,
  ArrowUpRightIcon,
  BoxIcon,
  CheckCircle2Icon,
  ChevronRightIcon,
  CircleDashedIcon,
  Clock3Icon,
  ClockAlertIcon,
  GitBranchIcon,
  RefreshCwIcon,
  SquareIcon,
} from "lucide-react";
import { T, useGT, useMessages, Var, plural, part } from "gt-react";

import { useEnvironments, type EnvironmentPresentation } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { sandboxEnvironment } from "../../state/sandboxes";
import { useEnvironmentScope, useEnvironmentScopeDenied } from "../../state/session";
import { buildThreadRouteParams } from "../../threadRoutes";
import { useQuietThreadShell } from "../../state/entities";
import { useClientSettings } from "../../hooks/useSettings";
import { formatDateTimeTimestamp } from "../../timestampFormat";
import { Badge } from "../ui/badge";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { FoldedSettingsSection } from "./FoldedSettingsSection";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import {
  BrokerSandboxesSettings,
  EnvironmentBrokerSandboxSummary,
} from "./BrokerSandboxesSettings";

function sandboxSectionId(environment: Pick<EnvironmentPresentation, "environmentId">) {
  return `sandbox-environment-${environment.environmentId}`;
}

function useSandboxInventory(environment: EnvironmentPresentation) {
  const messages = useMessages();
  const canRead = useEnvironmentScope(environment.environmentId, AuthOrchestrationReadScope);
  const denied = useEnvironmentScopeDenied(environment.environmentId, AuthOrchestrationReadScope);
  const connected = environment.connection.phase === "connected";
  const supported = environment.serverConfig?.environment.capabilities.sandboxInventory === true;
  const query = useEnvironmentQuery(
    connected && supported && canRead
      ? sandboxEnvironment.inventory({ environmentId: environment.environmentId, input: {} })
      : null,
    messages,
  );
  return { ...query, connected, supported, canRead, denied };
}

export function EnvironmentSandboxSummary({
  environment,
}: {
  environment: EnvironmentPresentation;
}) {
  return (
    <>
      <NativeEnvironmentSandboxSummary environment={environment} />
      <EnvironmentBrokerSandboxSummary environment={environment} />
    </>
  );
}

function NativeEnvironmentSandboxSummary({
  environment,
}: {
  environment: EnvironmentPresentation;
}) {
  const inventory = useSandboxInventory(environment);
  if (!inventory.connected || !inventory.supported || !inventory.canRead) return null;
  const data = inventory.error === null ? inventory.data : null;
  if (data?.configurationStatus === "not-configured" && data.workspaces.length === 0) return null;
  if (data === null && inventory.error === null) return null;
  return (
    <SandboxSummary environmentId={environment.environmentId} data={data} error={inventory.error} />
  );
}

export function SandboxSummary({
  environmentId,
  data,
  error,
  sample = false,
}: {
  environmentId: EnvironmentPresentation["environmentId"];
  data: ServerSandboxInventory | null;
  error: string | null;
  sample?: boolean;
}) {
  const gt = useGT();
  const count =
    data?.workspaces.filter((workspace) => workspace.execution === "darwin_vm").length ?? 0;
  const poolCount = new Set(data?.projects.map((project) => project.poolRoot) ?? []).size;
  return (
    <div className="flex items-center gap-1.5 pt-1 text-xs text-muted-foreground">
      <BoxIcon className="size-3 shrink-0" aria-hidden />
      <Link
        to="/settings/sandboxes"
        hash={`sandbox-environment-${environmentId}`}
        {...(sample ? { search: true as const } : {})}
        className="underline underline-offset-2 hover:text-foreground"
      >
        {error !== null
          ? gt`Sandbox inventory unavailable`
          : data?.configurationStatus === "error"
            ? gt`Sandbox configuration needs attention`
            : gt`${plural({ count }, { one: part`${{ count }} thread sandbox`, other: part`${{ count }} thread sandboxes` })}`}
      </Link>
      {error === null && data?.configurationStatus !== "error" ? (
        <span>
          ·{" "}
          {gt`${plural({ count: poolCount }, { one: part`${{ count: poolCount }} pool`, other: part`${{ count: poolCount }} pools` })}`}
        </span>
      ) : null}
    </div>
  );
}

export function SandboxesSettings() {
  const gt = useGT();
  const setting = useSearchableSetting();
  const { environments, isReady } = useEnvironments();
  return (
    <SettingsPageContainer>
      <SettingsSection {...setting("sandboxes")} variant="plain">
        <p className="text-sm text-muted-foreground">
          <T>
            Each T3 environment manages its own workspace pools and thread sandboxes. Connecting to
            a remote environment shows the sandboxes it manages.
          </T>
        </p>
      </SettingsSection>
      {!isReady ? (
        <SettingsSection title={gt`Environments`}>
          <SettingsRow title={gt`Loading environments…`} />
        </SettingsSection>
      ) : environments.length === 0 ? (
        <SettingsSection title={gt`No environments connected`}>
          <SettingsRow
            title={gt`Connect an environment to see its sandboxes`}
            control={
              <Button variant="outline" size="sm" render={<Link to="/settings/connections" />}>
                <T>Environments</T>
              </Button>
            }
          />
        </SettingsSection>
      ) : (
        environments.map((environment) => (
          <EnvironmentSandboxes key={environment.environmentId} environment={environment} />
        ))
      )}
    </SettingsPageContainer>
  );
}

function EnvironmentSandboxes({ environment }: { environment: EnvironmentPresentation }) {
  const query = useSandboxInventory(environment);
  return (
    <>
      <BrokerSandboxesSettings environment={environment} />
      <SandboxEnvironmentPanel environment={environment} query={query} />
    </>
  );
}

export type SandboxInventoryView = Pick<
  ReturnType<typeof useSandboxInventory>,
  "data" | "error" | "isPending" | "refresh" | "connected" | "supported" | "canRead" | "denied"
>;

export function SandboxEnvironmentPanel({
  environment,
  query,
  sample = false,
}: {
  environment: Pick<EnvironmentPresentation, "environmentId" | "label">;
  query: SandboxInventoryView;
  sample?: boolean;
}) {
  const gt = useGT();
  const data = query.error === null ? query.data : null;
  return (
    <>
      <SettingsSection
        id={sandboxSectionId(environment)}
        title={gt`Managed by ${{ environment: environment.label }}`}
        icon={<BoxIcon className="size-4" aria-hidden />}
        headerAction={
          query.connected && query.supported && query.canRead ? (
            <div className="flex items-center gap-1">
              <Button size="xs" variant="ghost-muted" render={<Link to="/settings/connections" />}>
                <T>Environments</T>
                <ArrowUpRightIcon className="size-3" aria-hidden />
              </Button>
              <Button
                variant="ghost-muted"
                size="xs"
                disabled={query.isPending}
                onClick={query.refresh}
              >
                {query.isPending ? (
                  <Spinner size="sm" />
                ) : (
                  <RefreshCwIcon className="size-3" aria-hidden />
                )}
                <T>Refresh</T>
              </Button>
            </div>
          ) : null
        }
      >
        {!query.connected ? (
          <SettingsRow
            title={<span className="text-muted-foreground">{gt`Environment offline`}</span>}
            description={gt`Connect this environment to view its sandbox inventory.`}
          />
        ) : !query.supported ? (
          <SettingsRow
            title={gt`Sandbox inventory unavailable`}
            description={gt`Update T3 Code on this environment to view its sandboxes.`}
          />
        ) : query.denied ? (
          <SettingsRow
            title={
              <span className="inline-flex items-center gap-1.5 text-warning-foreground">
                <LockKeyholeIcon className="size-3.5" aria-hidden />
                {gt`Permission required`}
              </span>
            }
            description={gt`Pair this connection with permission to view threads to see its sandboxes.`}
          />
        ) : !query.canRead ? (
          <SettingsRow title={gt`Checking access…`} />
        ) : query.error !== null ? (
          <SettingsRow
            title={
              <span className="inline-flex items-center gap-1.5 text-destructive-foreground">
                <AlertCircleIcon className="size-3.5" aria-hidden />
                {gt`Could not load sandbox inventory`}
              </span>
            }
            description={query.error}
          />
        ) : data === null ? (
          <SettingsRow title={gt`Loading sandboxes…`} />
        ) : (
          <SandboxInventory environment={environment} inventory={data} sample={sample} />
        )}
      </SettingsSection>
      {query.connected && query.supported && query.canRead && data !== null ? (
        <WorkspacePools environment={environment} inventory={data} />
      ) : null}
    </>
  );
}

function SandboxInventory({
  environment,
  inventory,
  sample,
}: {
  environment: Pick<EnvironmentPresentation, "environmentId" | "label">;
  inventory: ServerSandboxInventory;
  sample: boolean;
}) {
  const gt = useGT();
  return (
    <>
      {inventory.configurationStatus === "error" ? (
        <SettingsRow
          title={
            <span className="text-destructive-foreground">{gt`Configuration needs attention`}</span>
          }
          description={gt`The environment could not read its workspace pool configuration. Existing workspace reservations are shown below.`}
        />
      ) : null}
      {inventory.workspaces.length === 0 ? (
        <SettingsRow
          title={gt`No workspace reservations.`}
          description={
            inventory.configurationStatus === "not-configured"
              ? gt`Configure workspace pools on this environment to run threads in managed workspaces and sandboxes.`
              : gt`Reserved workspaces appear here when a thread uses a workspace pool.`
          }
        />
      ) : (
        inventory.workspaces.map((workspace) => (
          <WorkspaceReservation
            key={workspace.threadId}
            environment={environment}
            workspace={workspace}
            sample={sample}
          />
        ))
      )}
      <p className="px-4 py-3 text-xs text-muted-foreground">
        <T>
          The sandbox service has not reported an execution host. States reflect recorded lease
          operations; refresh does not check worker health.
        </T>
      </p>
    </>
  );
}

function WorkspacePools({
  environment,
  inventory,
}: {
  environment: Pick<EnvironmentPresentation, "environmentId" | "label">;
  inventory: ServerSandboxInventory;
}) {
  const gt = useGT();
  const poolCount = new Set(inventory.projects.map((project) => project.poolRoot)).size;
  return (
    <FoldedSettingsSection
      id={`sandbox-pools-${environment.environmentId}`}
      title={gt`Workspace pools managed by ${{ environment: environment.label }}`}
      summary={gt`${plural({ count: poolCount }, { one: part`${{ count: poolCount }} pool`, other: part`${{ count: poolCount }} pools` })}`}
      headerPlacement="outside"
    >
      <SettingsRow
        title={gt`Host-managed configuration`}
        description={gt`Pool configuration is managed on the host. Restart the environment after changing it.`}
      />
      {inventory.configurationStatus === "unsupported" ? (
        <SettingsRow title={gt`Managed workspaces are unavailable on this host`} />
      ) : inventory.projects.length === 0 ? (
        <SettingsRow title={gt`No workspace pools configured`} />
      ) : (
        inventory.projects.map((project) => (
          <SettingsRow
            key={project.projectRoot}
            title={project.repository}
            description={
              <span className="flex flex-wrap items-center gap-2">
                <span>
                  {project.execution === "darwin_vm" ? gt`Darwin sandbox` : gt`Host workspace`}
                </span>
                <span aria-hidden>·</span>
                <span>{gt`${plural({ count: project.slotCount }, { one: part`${{ count: project.slotCount }} slot`, other: part`${{ count: project.slotCount }} slots` })}`}</span>
              </span>
            }
          >
            <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 py-3 text-xs">
              <dt className="text-muted-foreground">
                <T>Project</T>
              </dt>
              <dd className="break-all font-mono">{project.projectRoot}</dd>
              <dt className="text-muted-foreground">
                <T>Pool</T>
              </dt>
              <dd className="break-all font-mono">{project.poolRoot}</dd>
              {project.profile !== null ? (
                <>
                  <dt className="text-muted-foreground">
                    <T>Sandbox connection profile</T>
                  </dt>
                  <dd>{project.profile}</dd>
                </>
              ) : null}
            </dl>
          </SettingsRow>
        ))
      )}
    </FoldedSettingsSection>
  );
}

function WorkspaceState({
  workspace,
}: {
  workspace: ServerSandboxInventory["workspaces"][number];
}) {
  const gt = useGT();
  const states = {
    planned: { label: gt`Planned`, Icon: Clock3Icon, variant: "secondary" },
    creating: { label: gt`Creating`, Icon: CircleDashedIcon, variant: "info" },
    ready: {
      label: gt`Ready (recorded)`,
      Icon: CheckCircle2Icon,
      variant: workspace.expired ? "warning" : "success",
    },
    stopping: { label: gt`Stopping`, Icon: SquareIcon, variant: "warning" },
    stopped: { label: gt`Stopped`, Icon: SquareIcon, variant: "secondary" },
  } as const;
  const state =
    workspace.guestState === null
      ? { label: gt`Reserved`, Icon: BoxIcon, variant: "secondary" as const }
      : states[workspace.guestState];
  return (
    <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
      <Badge variant={state.variant}>
        <state.Icon aria-hidden />
        {state.label}
      </Badge>
      {workspace.expired ? (
        <span className="inline-flex items-center gap-1.5 text-warning-foreground">
          <ClockAlertIcon className="size-3.5" aria-hidden />
          <T>Lease expired</T>
        </span>
      ) : null}
    </span>
  );
}

function WorkspaceReservation({
  environment,
  workspace,
  sample,
}: {
  environment: Pick<EnvironmentPresentation, "environmentId" | "label">;
  workspace: ServerSandboxInventory["workspaces"][number];
  sample: boolean;
}) {
  const gt = useGT();
  const ref = scopeThreadRef(environment.environmentId, workspace.threadId);
  const thread = useQuietThreadShell(sample ? null : ref);
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const deadline = workspace.deadlineMs === null ? null : new Date(workspace.deadlineMs);
  const deadlineIso =
    deadline !== null && Number.isFinite(deadline.getTime()) ? deadline.toISOString() : null;
  return (
    <SettingsRow
      title={
        thread?.title.trim() ||
        (workspace.execution === "darwin_vm" ? gt`Sandbox workspace` : gt`Managed workspace`)
      }
      description={
        <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <span>{workspace.repository}</span>
          <span className="inline-flex min-w-0 items-center gap-1.5">
            <GitBranchIcon className="size-3.5 shrink-0" aria-hidden />
            <span className="break-all">{workspace.branch}</span>
          </span>
          <span>
            {workspace.execution === "darwin_vm" ? gt`Darwin sandbox` : gt`Host workspace`}
          </span>
        </span>
      }
      status={
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <WorkspaceState workspace={workspace} />
          <span className="text-xs text-muted-foreground">
            <T>Execution host: Not reported</T>
          </span>
        </div>
      }
      control={
        sample ? (
          <span className="text-xs text-muted-foreground">
            <T>Sample thread</T>
          </span>
        ) : (
          <Button
            variant="outline"
            size="sm"
            render={<Link to="/$environmentId/$threadId" params={buildThreadRouteParams(ref)} />}
          >
            <T>Open thread</T>
            <ArrowUpRightIcon className="size-3.5" aria-hidden />
          </Button>
        )
      }
    >
      <Collapsible>
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 py-2">
          <span className="text-xs text-muted-foreground">
            {deadlineIso !== null ? (
              <T>
                Lease deadline:{" "}
                <Var>
                  <time dateTime={deadlineIso}>
                    {formatDateTimeTimestamp(deadlineIso, timestampFormat)}
                  </time>
                </Var>
              </T>
            ) : null}
          </span>
          <CollapsibleTrigger render={<Button size="xs" variant="ghost-muted" />}>
            <T>Details</T>
            <ChevronRightIcon className="size-3" aria-hidden />
          </CollapsibleTrigger>
        </div>
        <CollapsiblePanel>
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 pb-3 text-xs">
            <dt className="text-muted-foreground">
              <T>Managing environment</T>
            </dt>
            <dd>{environment.label}</dd>
            <dt className="text-muted-foreground">
              <T>Repository</T>
            </dt>
            <dd>{workspace.repository}</dd>
            <dt className="text-muted-foreground">
              <T>Project</T>
            </dt>
            <dd className="break-all font-mono">{workspace.projectRoot}</dd>
            {workspace.path !== null ? (
              <>
                <dt className="text-muted-foreground">
                  <T>Workspace</T>
                </dt>
                <dd className="break-all font-mono">{workspace.path}</dd>
              </>
            ) : null}
          </dl>
        </CollapsiblePanel>
      </Collapsible>
    </SettingsRow>
  );
}
