import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { managedCapabilityDenial } from "@t3tools/client-runtime/contract-labels";
import { SessionPermissions } from "./SessionPermissions";
import {
  CopyIcon,
  MoreVerticalIcon,
  PencilIcon,
  PinIcon,
  PinOffIcon,
  PlusIcon,
  ShieldIcon,
} from "lucide-react";
import { useAtomValue } from "@effect/atom-react";
import { useEffect, useEffectEvent, useState } from "react";
import { AuthRelayWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  connectReachabilityHelpUrl,
  formatConnectReachable,
} from "@t3tools/contracts/environmentHttp";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";
import {
  hasSavedBearerRoute,
  connectionErrorText,
  connectionStatusText,
  environmentMcpUrl,
  localEnvironmentMcpUrl,
  type ConnectionCatalogEntry,
} from "@t3tools/client-runtime/connection";
import * as Option from "effect/Option";
import { mSource, msg, T, useGT, useMessages } from "gt-react";
import type { MessageResolver } from "../../i18n/messages";

import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { SETTINGS_DETAIL_ICON_CLASS_NAME, SettingsDetailHead } from "./SettingsDetailHead";
import { SettingsEmpty } from "./SettingsEmpty";
import { SettingsItem } from "./SettingsItem";
import { SettingsNote } from "./SettingsNote";
import { SettingsStatusDot, type SettingsStatusTone } from "./SettingsStatusDot";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { EnvironmentIconMenu } from "./EnvironmentIconPicker";
import { EnvironmentRoutesList } from "./EnvironmentRoutesList";
import { RenameEnvironmentDialog } from "./RenameEnvironmentDialog";
import { ConnectionDiagnosisPanel, useConnectionDiagnosis } from "./ConnectionDiagnosisDetails";
import { usePreparedConnection } from "~/state/session";
import { environmentTransportLabel } from "./EnvironmentRow";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import { Switch } from "../ui/switch";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Button, InlineButton } from "../ui/button";
import {
  resolveServerConfigVersionMismatch,
  resolveServerSelfUpdateCapability,
  supportsDesktopAppUpdate,
} from "~/versionSkew";
import { hasCloudPublicConfig } from "~/cloud/publicConfig";
import { useT3ConnectTurnOn } from "~/cloud/useT3ConnectTurnOn";
import { accessSettingTarget, tunnelOffQuestion } from "@t3tools/client-runtime/access-settings";
import { requestConfirmDialog } from "~/confirmDialog";
import { useAccessSettingsEnvironment } from "./AccessSettingsSection";
import { useCloudLinkController } from "~/cloud/useCloudLinkController";
import { usePrimaryCloudLinkState } from "~/cloud/cloudLinkState";
import { t3ConnectMcpUrl } from "@t3tools/client-runtime/t3-connect-state";
import { useManagedTunnelUsage } from "~/cloud/managedRelayState";
import { useT3ConnectAccountPage } from "../clerk/T3ConnectAccountPages";
import { TunnelLimitAlert, TunnelUsageMeter, TunnelUsageMeterSkeleton } from "../cloud/TunnelUsage";
import { environmentCatalog } from "~/connection/catalog";
import { isLoopbackHostname } from "~/environments/primary/target";
import { readEnvironmentScope } from "~/state/session";
import { type EnvironmentPresentation, useRelayEnvironmentDiscovery } from "~/state/environments";
import { APP_VERSION } from "~/branding";
import { useManagedPolicy } from "~/state/managedPolicy";
import { useAtomCommand } from "../../state/use-atom-command";
import { useUpdateEnvironmentSettings } from "~/hooks/useSettings";
import { serverEnvironment } from "~/state/server";
import {
  OutdatedServerUpdateAction,
  ServerUpdateAction,
  ServerUpdateProgress,
} from "../ServerUpdateAction";
import { CloudEnvironmentConnectRows } from "../cloud/CloudEnvironmentConnectList";
import { useT3ConnectAuthPrompt } from "../clerk/useT3ConnectAuthPrompt";

export function savedBackendStatus(
  environment: EnvironmentPresentation,
  resolve: MessageResolver = mSource,
): {
  readonly text: string;
  readonly tone: "muted" | "error";
} {
  if (!environment.entry.enabled && environment.connection.phase !== "unsupported")
    return { text: resolve(msg({ context: "environment switched off" })`Off`), tone: "muted" };
  const { connection } = environment;
  const error = connectionErrorText(connection, resolve);
  switch (connection.phase) {
    case "connected":
      return { text: resolve(msg("Connected")), tone: "muted" };
    case "connecting":
      return { text: resolve(msg("Connecting")), tone: "muted" };
    case "reconnecting":
      if (connection.awaitingApproval) {
        return { text: error ?? resolve(msg("Waiting for approval")), tone: "muted" };
      }
      return {
        text: error ? resolve(msg`Reconnecting: ${{ error }}`) : resolve(msg("Reconnecting")),
        tone: "error",
      };
    case "unsupported":
      return { text: resolve(msg("Client not supported")), tone: "muted" };
    case "error":
      return {
        text: error
          ? resolve(msg`Connection failed: ${{ error }}`)
          : resolve(msg("Connection failed")),
        tone: "error",
      };
    case "offline":
      return { text: resolve(msg("Offline")), tone: "muted" };
    case "available":
      return { text: resolve(msg("Not connected")), tone: "muted" };
  }
}

function useCopyMcpUrl() {
  const messages = useMessages();
  const gt = useGT();
  return useCopyToClipboard<{ url: string }>({
    target: {
      target: "MCP URL",
      unavailableMessage: msg("Clipboard API is unavailable while copying MCP URL."),
      failureMessage: msg("Failed to copy MCP URL to the clipboard."),
    },
    onCopy: ({ url }) => {
      toastManager.add({
        type: "success",
        title: gt`MCP URL copied`,
        description: gt`Add it to an agent, e.g. claude mcp add --transport http t3 ${{ url }}`,
      });
    },
    onError: (error) => {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not copy MCP URL`,
          description: thrownErrorMessage(error, messages),
        }),
      );
    },
  });
}

interface SavedEnvironmentProps {
  readonly environment: EnvironmentPresentation;
  readonly removing: boolean;
  readonly onSetEnabled: (environmentId: EnvironmentId, enabled: boolean) => void;
  readonly onSetPinned: (environmentId: EnvironmentId, pinned: boolean) => void;
  readonly onRemove: (environment: EnvironmentPresentation) => void;
}

function useSavedEnvironment(environment: EnvironmentPresentation) {
  const messages = useMessages();
  const gt = useGT();
  const environmentId = environment.environmentId;
  const unsupported = environment.connection.phase === "unsupported";
  const blocked = unsupported && !hasSavedBearerRoute(environment.entry);
  const enabled = environment.entry.enabled && !unsupported;
  const isConnected = environment.connection.phase === "connected";
  const versionMismatch = resolveServerConfigVersionMismatch(environment.serverConfig, messages);
  const updateState = useAtomValue(serverEnvironment.updateStateAtom(environmentId));
  const resumingServerUpdate = updateState.status === "running" && updateState.stage === "resuming";
  const status = savedBackendStatus(environment, messages);
  const serverVersion = environment.serverConfig?.environment.serverVersion ?? null;
  // Discovery empties its map on every refresh, so hold the last descriptor
  // seen or the glyph would blink back to the generic one each time.
  const discovered = useRelayEnvironmentDiscovery().environments.get(environmentId);
  const discoveredDescriptor = Option.getOrNull(discovered?.status ?? Option.none())?.descriptor;
  const [lastDescriptor, setLastDescriptor] = useState(discoveredDescriptor);
  if (discoveredDescriptor !== undefined && discoveredDescriptor !== lastDescriptor) {
    setLastDescriptor(discoveredDescriptor);
  }
  const discoveredRelayHttpBaseUrl = discovered?.environment.endpoint.httpBaseUrl;
  const [lastRelayHttpBaseUrl, setLastRelayHttpBaseUrl] = useState(discoveredRelayHttpBaseUrl);
  if (
    discoveredRelayHttpBaseUrl !== undefined &&
    discoveredRelayHttpBaseUrl !== lastRelayHttpBaseUrl
  ) {
    setLastRelayHttpBaseUrl(discoveredRelayHttpBaseUrl);
  }
  const {
    diagnosis: currentDiagnosis,
    state: connectionState,
    relayOnly,
  } = useConnectionDiagnosis(environment);
  const diagnosis = resumingServerUpdate ? null : currentDiagnosis;
  const prepared = usePreparedConnection(environmentId);
  const connectedTarget = isConnected && prepared._tag === "Some" ? prepared.value.target : null;
  const mcpUrl = environmentMcpUrl({
    entry: environment.entry,
    relayHttpBaseUrl: discoveredRelayHttpBaseUrl ?? lastRelayHttpBaseUrl,
    connectedTarget,
  });
  const machineKind = resolveEnvironmentMachineKind(
    environment.serverConfig ??
      (lastDescriptor === undefined ? null : { environment: lastDescriptor }),
  );
  const tone: SettingsStatusTone = !enabled
    ? "muted"
    : isConnected
      ? "success"
      : diagnosis || (status.tone === "error" && !resumingServerUpdate)
        ? "danger"
        : environment.connection.phase === "connecting" ||
            environment.connection.phase === "reconnecting"
          ? "warning"
          : "muted";
  const summary = [
    // The headline of a failure stands on its own line.
    diagnosis ? null : resumingServerUpdate ? gt`Restarting` : status.text,
    environmentTransportLabel(environment, connectedTarget, messages),
  ]
    .filter((value): value is string => value !== null)
    .join(", ");
  return {
    environmentId,
    unsupported,
    blocked,
    enabled,
    isConnected,
    versionMismatch,
    updateState,
    serverVersion,
    lastDescriptor,
    diagnosis,
    connectionState,
    relayOnly,
    mcpUrl,
    machineKind,
    tone,
    summary,
  };
}

type SavedEnvironmentState = ReturnType<typeof useSavedEnvironment>;

function SavedEnvironmentUpdate({
  environment,
  state,
}: {
  readonly environment: EnvironmentPresentation;
  readonly state: SavedEnvironmentState;
}) {
  const gt = useGT();
  const { environmentId, updateState, versionMismatch } = state;
  const serverLabel = gt({
    context: "names a T3 server inside sentences such as {serverLabel} updated",
  })`${{ label: environment.label }} server`;
  const label = updateState.status === "failed" ? gt`Retry update` : gt`Update`;
  if (state.unsupported) {
    return environment.entry.serverUpdateRequired === true && updateState.status !== "running" ? (
      <OutdatedServerUpdateAction
        environmentId={environmentId}
        serverLabel={serverLabel}
        fromVersion={state.lastDescriptor?.serverVersion}
        targetVersion={APP_VERSION}
        switchedOn={environment.entry.enabled}
        label={label}
      />
    ) : null;
  }
  return state.enabled &&
    state.isConnected &&
    versionMismatch !== null &&
    (updateState.status === "idle" || updateState.status === "failed") ? (
    <ServerUpdateAction
      size="sm"
      environmentId={environmentId}
      serverLabel={serverLabel}
      selfUpdate={resolveServerSelfUpdateCapability(environment.serverConfig)}
      installation={environment.serverConfig?.environment.capabilities.serverInstallation}
      desktopAppUpdate={supportsDesktopAppUpdate(environment.serverConfig)}
      targetVersion={versionMismatch.clientVersion}
      label={label}
    />
  ) : null;
}

function SavedEnvironmentSwitch({
  environment,
  state,
  removing,
  onSetEnabled,
}: Pick<SavedEnvironmentProps, "environment" | "removing" | "onSetEnabled"> & {
  readonly state: SavedEnvironmentState;
}) {
  const gt = useGT();
  const { blocked, enabled } = state;
  return (
    <SharedTooltipTrigger
      render={
        <Switch
          checked={enabled}
          disabled={removing || blocked}
          aria-label={
            enabled
              ? gt`Switch off ${{ label: environment.label }}`
              : gt`Switch on ${{ label: environment.label }}`
          }
          onCheckedChange={(checked) => onSetEnabled(environment.environmentId, checked)}
        />
      }
      label={blocked ? gt`Client not supported` : enabled ? gt`Switch off` : gt`Switch on`}
    />
  );
}

/** Pin, icon and name: what every machine's menu starts with. */
export function EnvironmentIdentityMenuItems({
  environment,
  onSetPinned,
  onRename,
}: Pick<SavedEnvironmentProps, "environment" | "onSetPinned"> & {
  readonly onRename: () => void;
}) {
  const gt = useGT();
  const { environmentId, pinned } = environment;
  return (
    <>
      <MenuItem onClick={() => onSetPinned(environmentId, !pinned)}>
        {pinned ? <PinOffIcon /> : <PinIcon />}
        {pinned
          ? gt({ context: "verb, unpin an environment" })`Unpin`
          : gt({ context: "verb, pin an environment" })`Pin`}
      </MenuItem>
      <EnvironmentIconMenu environmentId={environmentId} serverConfig={environment.serverConfig} />
      <MenuItem onClick={onRename}>
        <PencilIcon />
        <T>Rename…</T>
      </MenuItem>
    </>
  );
}

function SavedEnvironmentMenuItems({
  environment,
  state,
  removing,
  onSetPinned,
  onRemove,
  onRename,
}: Omit<SavedEnvironmentProps, "onSetEnabled"> & {
  readonly state: SavedEnvironmentState;
  readonly onRename: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const { copyToClipboard: copyMcpUrl } = useCopyMcpUrl();
  const { copyToClipboard: copyTraceId } = useCopyToClipboard<{ traceId: string }>({
    target: {
      target: "trace ID",
      unavailableMessage: msg("Clipboard API is unavailable while copying trace ID."),
      failureMessage: msg("Failed to copy trace ID to the clipboard."),
    },
    onError: (error) => {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not copy trace ID`,
          description: thrownErrorMessage(error, messages),
        }),
      );
    },
  });
  const { mcpUrl } = state;
  const { traceId } = environment.connection;
  return (
    <>
      <EnvironmentIdentityMenuItems
        environment={environment}
        onSetPinned={onSetPinned}
        onRename={onRename}
      />
      {mcpUrl ? (
        <MenuItem onClick={() => copyMcpUrl(mcpUrl, { url: mcpUrl })}>
          <CopyIcon />
          <T>Copy MCP URL</T>
        </MenuItem>
      ) : null}
      {traceId ? (
        <MenuItem onClick={() => copyTraceId(traceId, { traceId })}>
          <CopyIcon />
          <T>Copy trace ID</T>
        </MenuItem>
      ) : null}
      <MenuSeparator />
      <MenuItem variant="destructive" disabled={removing} onClick={() => onRemove(environment)}>
        {removing ? gt`Removing…` : gt`Remove from this device…`}
      </MenuItem>
    </>
  );
}

function PinnedMark() {
  const gt = useGT();
  return (
    <PinIcon
      role="img"
      aria-label={gt({ context: "environment state" })`Pinned`}
      className="size-3 shrink-0 text-muted-foreground"
    />
  );
}

/** The machine that serves this app. It is reached directly, so it has no page of routes. */
export function ThisEnvironmentItem({
  environment,
  onSetPinned,
  onRename,
  onOpenAccess,
}: Pick<SavedEnvironmentProps, "environment" | "onSetPinned"> & {
  readonly onRename: () => void;
  readonly onOpenAccess: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const connected = environment.connection.phase === "connected";
  const version = environment.serverConfig?.environment.serverVersion;
  return (
    <SettingsItem
      icon={
        <EnvironmentMachineIcon
          aria-hidden
          kind={resolveEnvironmentMachineKind(environment.serverConfig)}
        />
      }
      name={environment.label}
      badge={environment.pinned ? <PinnedMark /> : undefined}
      status={{ tone: connected ? "success" : "muted" }}
      detail={[
        savedBackendStatus(environment, m).text,
        gt`This machine`,
        version === undefined || connected ? version : gt`Last known host version ${{ version }}`,
      ]
        .filter(Boolean)
        .join(", ")}
      menu={
        <>
          <EnvironmentIdentityMenuItems
            environment={environment}
            onSetPinned={onSetPinned}
            onRename={onRename}
          />
          <MenuItem onClick={onOpenAccess}>
            <ShieldIcon />
            <T>Sharing & access</T>
          </MenuItem>
        </>
      }
    />
  );
}

/** A saved machine in the list. Opening it shows its routes and permissions. */
export function SavedBackendListRow({
  environment,
  removing,
  onSetEnabled,
  onSetPinned,
  onRemove,
  onOpen,
}: SavedEnvironmentProps & { readonly onOpen: () => void }) {
  const state = useSavedEnvironment(environment);
  const [renameOpen, setRenameOpen] = useState(false);
  return (
    <>
      <SettingsItem
        data-settings-list-item={environment.environmentId}
        icon={<EnvironmentMachineIcon aria-hidden kind={state.machineKind} />}
        name={environment.label}
        badge={environment.pinned ? <PinnedMark /> : undefined}
        muted={!state.enabled}
        status={{ tone: state.tone }}
        detail={state.summary}
        problem={state.diagnosis?.headline}
        onOpen={onOpen}
        menu={
          <SavedEnvironmentMenuItems
            environment={environment}
            state={state}
            removing={removing}
            onSetPinned={onSetPinned}
            onRemove={onRemove}
            onRename={() => setRenameOpen(true)}
          />
        }
        actions={
          <>
            <SavedEnvironmentUpdate environment={environment} state={state} />
            <SavedEnvironmentSwitch
              environment={environment}
              state={state}
              removing={removing}
              onSetEnabled={onSetEnabled}
            />
          </>
        }
      >
        {state.updateState.status === "idle" ? undefined : (
          <ServerUpdateProgress state={state.updateState} />
        )}
      </SettingsItem>
      <RenameEnvironmentDialog
        open={renameOpen}
        onOpenChange={setRenameOpen}
        target={{
          environmentId: environment.environmentId,
          label: environment.label,
          serverConfig: state.isConnected ? environment.serverConfig : null,
        }}
      />
    </>
  );
}

/** One saved machine as its own page: what is wrong, how it is reached, what this app may do. */
export function SavedEnvironmentDetail({
  environment,
  removing,
  onSetEnabled,
  onSetPinned,
  onRemove,
  onAddRoute,
  onOpenAccess,
}: SavedEnvironmentProps & {
  readonly onOpenAccess: () => void;
  readonly onAddRoute: (environment: EnvironmentPresentation) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const state = useSavedEnvironment(environment);
  const [renameOpen, setRenameOpen] = useState(false);
  const retryNow = useAtomCommand(environmentCatalog.retryNow);
  const { diagnosis, connectionState, environmentId, updateState, versionMismatch } = state;
  const version = state.serverVersion ?? state.lastDescriptor?.serverVersion ?? null;
  return (
    <>
      <SettingsDetailHead
        icon={
          <span className={SETTINGS_DETAIL_ICON_CLASS_NAME}>
            <EnvironmentMachineIcon aria-hidden kind={state.machineKind} />
          </span>
        }
        name={environment.label}
        detail={
          <>
            <SettingsStatusDot tone={state.tone} />
            <span
              aria-live="polite"
              className="min-w-0 truncate @max-lg/settings-page:whitespace-normal @max-lg/settings-page:[overflow-wrap:anywhere]"
            >
              {state.summary}
            </span>
          </>
        }
        actions={
          <>
            <Menu>
              <MenuTrigger
                render={
                  <Button
                    size="icon-sm"
                    variant="ghost-muted"
                    aria-label={gt`More actions for ${{ label: environment.label }}`}
                  />
                }
              >
                <MoreVerticalIcon />
              </MenuTrigger>
              <MenuPopup align="end">
                <SavedEnvironmentMenuItems
                  environment={environment}
                  state={state}
                  removing={removing}
                  onSetPinned={onSetPinned}
                  onRemove={onRemove}
                  onRename={() => setRenameOpen(true)}
                />
              </MenuPopup>
            </Menu>
            <SavedEnvironmentSwitch
              environment={environment}
              state={state}
              removing={removing}
              onSetEnabled={onSetEnabled}
            />
          </>
        }
      />
      {diagnosis ? (
        <ConnectionDiagnosisPanel
          hostLabel={environment.label}
          diagnosis={diagnosis}
          retryAt={connectionState.phase === "backoff" ? connectionState.retryAt : null}
          attempt={connectionState.attempt}
          onRetry={() => void retryNow(environmentId)}
          reloadsToRetry={environment.connection.signInMissing === true}
          onAddRoute={state.relayOnly ? () => onAddRoute(environment) : null}
        />
      ) : state.unsupported ? (
        <SettingsNote tone="warning" title={gt`Client not supported`}>
          {connectionErrorText(environment.connection, messages) ??
            connectionStatusText(environment.connection, messages)}
        </SettingsNote>
      ) : null}
      <SettingsSection
        title={gt`Routes`}
        description={gt`The ways to reach this machine. The first one that answers is used.`}
        headerAction={
          <Button size="sm" variant="outline" onClick={() => onAddRoute(environment)}>
            <PlusIcon />
            <T>Add route</T>
          </Button>
        }
      >
        <EnvironmentRoutesList environment={environment} />
      </SettingsSection>
      {version !== null || updateState.status !== "idle" || state.unsupported ? (
        <SettingsSection title={gt`T3 Code on this machine`}>
          <SettingsRow
            title={gt`Version`}
            description={
              state.serverVersion !== null && !state.isConnected
                ? gt`Last known host version ${{ version: state.serverVersion }}`
                : versionMismatch
                  ? gt`${{ serverVersion: versionMismatch.serverVersion }} is installed. This app is ${{ clientVersion: versionMismatch.clientVersion }}.`
                  : (version ?? undefined)
            }
            status={
              updateState.status === "idle" ? null : <ServerUpdateProgress state={updateState} />
            }
            control={<SavedEnvironmentUpdate environment={environment} state={state} />}
          />
        </SettingsSection>
      ) : null}
      {state.enabled ? (
        <SettingsSection title={gt`Sharing & access`}>
          <SettingsRow
            title={gt`Who can connect`}
            description={gt`Clients, pairing links and network access of this machine.`}
            control={
              <Button size="sm" variant="outline" onClick={onOpenAccess}>
                <T>Open</T>
              </Button>
            }
          />
        </SettingsSection>
      ) : null}
      <SettingsSection title={gt`Your permissions`} collapsible>
        <SessionPermissions
          environmentId={environmentId}
          connected={state.isConnected}
          routeContext
        />
      </SettingsSection>
      <RenameEnvironmentDialog
        open={renameOpen}
        onOpenChange={setRenameOpen}
        target={{
          environmentId,
          label: environment.label,
          serverConfig: state.isConnected ? environment.serverConfig : null,
        }}
      />
    </>
  );
}

/** Copying the host's own MCP address, for hosted agents or agents on this machine. */
export function LocalEnvironmentMcpUrlRow({ entry }: { readonly entry: ConnectionCatalogEntry }) {
  const cloudLink = usePrimaryCloudLinkState();
  const setting = useSearchableSetting();
  const gt = useGT();
  const { copyToClipboard: copyMcpUrl } = useCopyMcpUrl();
  const tunnelMcpUrl = t3ConnectMcpUrl({
    thisMachine: true,
    tunnelHostname: cloudLink.data?.tunnelHostname,
    relayEndpoint: undefined,
  });
  const mcpUrl = tunnelMcpUrl ?? localEnvironmentMcpUrl({ entry });
  if (mcpUrl === null) return null;
  const tunnelAvailable = tunnelMcpUrl !== null;
  const tunnelReachability = tunnelAvailable ? cloudLink.data?.reachability : undefined;
  const loopback = isLoopbackHostname(new URL(mcpUrl).hostname);
  return (
    <SettingsRow
      {...setting("mcp-url")}
      description={
        tunnelReachability?.status === "reachable"
          ? gt`Tunnel connected. Give this URL to a hosted agent, such as ChatGPT: ${{ url: mcpUrl }}`
          : tunnelReachability?.status === "unreachable"
            ? gt`T3 Connect is unreachable right now, so a hosted agent can use this URL after the tunnel recovers: ${{ url: mcpUrl }}`
            : tunnelAvailable
              ? gt`Give this URL to a hosted agent, such as ChatGPT: ${{ url: mcpUrl }}`
              : loopback
                ? gt`Give this URL to an agent running on this machine: ${{ url: mcpUrl }}`
                : gt`Give this URL to an agent that can reach this environment: ${{ url: mcpUrl }}`
      }
      control={
        <Button size="sm" variant="outline" onClick={() => copyMcpUrl(mcpUrl, { url: mcpUrl })}>
          <T>Copy</T>
        </Button>
      }
    />
  );
}

function CloudLinkSwitch({
  checked,
  disabled,
  disabledReason,
  onCheckedChange,
  ariaLabel,
}: {
  readonly checked: boolean;
  readonly disabled: boolean;
  readonly disabledReason: string | null;
  readonly onCheckedChange?: (enabled: boolean) => void;
  readonly ariaLabel?: string;
}) {
  const gt = useGT();
  const control = (
    <Switch
      aria-label={ariaLabel ?? gt`Enable T3 Connect`}
      checked={checked}
      disabled={disabled}
      {...(onCheckedChange ? { onCheckedChange } : {})}
    />
  );
  return disabledReason ? (
    <SharedTooltipTrigger
      render={<span className="inline-flex">{control}</span>}
      label={disabledReason}
    />
  ) : (
    control
  );
}

/** Tunnel meter, plus the upgrade prompt after the relay refuses a tunnel at the cap. */
function T3ConnectTunnelUsage({ tunnelLimit }: { readonly tunnelLimit: number | null }) {
  const usage = useManagedTunnelUsage();
  const accountPage = useT3ConnectAccountPage();
  const openAccountPage = accountPage.open;
  // Usage when the relay refused. The relay also counts tunnels still being set up, so only
  // a freed tunnel or a higher cap clears the alert, not a meter that merely shows room.
  const [usedAtRefusal, setUsedAtRefusal] = useState<number | null>(null);
  if (tunnelLimit === null) {
    if (usedAtRefusal !== null) setUsedAtRefusal(null);
  } else if (usedAtRefusal === null && usage.used !== null) {
    setUsedAtRefusal(usage.used);
  }
  const showLimitAlert =
    tunnelLimit !== null &&
    !(usedAtRefusal !== null && usage.used !== null && usage.used < usedAtRefusal) &&
    !(usage.limit !== null && usage.limit > tunnelLimit);
  const meter =
    usage.used !== null && usage.limit !== null ? (
      <TunnelUsageMeter
        used={usage.used}
        limit={usage.limit}
        action={
          // At the cap the alert below carries the same actions.
          !openAccountPage || showLimitAlert ? null : usage.upgrade ? (
            <InlineButton onClick={() => openAccountPage("t3-chat")}>
              <T>Get more tunnels</T>
            </InlineButton>
          ) : usage.used >= usage.limit ? (
            <InlineButton onClick={() => openAccountPage("t3-connect")}>
              <T>Manage tunnels</T>
            </InlineButton>
          ) : null
        }
      />
    ) : usage.loading ? (
      <TunnelUsageMeterSkeleton />
    ) : null;
  return (
    <>
      {meter || showLimitAlert ? (
        <div className="flex flex-col gap-3 pt-3">
          {meter}
          {showLimitAlert ? (
            <TunnelLimitAlert
              upgrade={usage.upgrade}
              onLinkT3Chat={openAccountPage ? () => openAccountPage("t3-chat") : null}
              onManageTunnels={openAccountPage ? () => openAccountPage("t3-connect") : null}
            />
          ) : null}
        </div>
      ) : null}
      {/* Kept outside the conditional so an open account page does not remount. */}
      {accountPage.portals}
    </>
  );
}

function ConfiguredCloudLinkRow({
  environmentId,
  canManageRelay,
  connectDeviceApproval,
}: {
  readonly environmentId: EnvironmentId;
  readonly canManageRelay: boolean;
  readonly connectDeviceApproval: ConnectDeviceApprovalControl | null;
}) {
  const setting = useSearchableSetting();
  const gt = useGT();
  const updateEnvironmentSettings = useUpdateEnvironmentSettings(environmentId);
  const {
    isSignedIn,
    linkState: cloudLinkState,
    linkRevoked,
    managedTunnelActive,
    managedTunnelOutOfSync,
    publishAgentActivity,
    holdWebhooksWhileOffline,
    operationError,
    tunnelLimit,
    needsRelayConfiguration,
    reconcileCloudState,
  } = useCloudLinkController(environmentId);
  const { openAuthPrompt } = useT3ConnectAuthPrompt();
  // The server unlinks and refuses relay changes under such a policy; unlinking stays possible.
  const messages = useMessages();
  const connectDenial = managedCapabilityDenial(
    useManagedPolicy(environmentId),
    "connect",
    messages,
  );
  const turnOn = useT3ConnectTurnOn(environmentId);
  const accessSettings = useAccessSettingsEnvironment(environmentId);
  const tunnelOffBlocked =
    accessSettings?.connection.throughTunnel === true
      ? (accessSettingTarget("tunnel", accessSettings)?.blocked.off ?? null)
      : null;
  // Turning on needs relay configuration permission; turning off works from anywhere.
  const showSwitch = turnOn.kind !== "on-host" || managedTunnelActive;
  const [isUpdating, setIsUpdating] = useState(false);
  const [isUpdatingPreference, setIsUpdatingPreference] = useState(false);

  const disabledReason = canManageRelay
    ? null
    : gt`Your session does not have permission to manage T3 Connect access.`;
  const isBusy = isUpdating || isUpdatingPreference;
  const switchDisabled =
    !canManageRelay ||
    !isSignedIn ||
    cloudLinkState.data === null ||
    cloudLinkState.isPending ||
    isBusy;
  const configureReason = gt`This connection needs the relay configuration permission to configure T3 Connect.`;
  const tunnelNeedsConfigure = needsRelayConfiguration({
    managedTunnel: !managedTunnelActive,
    publish: publishAgentActivity,
  });
  const publishNeedsConfigure = needsRelayConfiguration({
    managedTunnel: managedTunnelActive,
    publish: !publishAgentActivity,
  });
  // `isSignedIn` is undefined until Clerk loads. Signed out, one row shows a
  // sign-in button instead of its switch; the onboarding dialog that opens after
  // a fresh sign-in offers both linking and publishing.
  const signedOut = isSignedIn === false;
  const signInButton = (
    <Button size="sm" variant="outline" onClick={openAuthPrompt}>
      <T>Sign in</T>
    </Button>
  );
  const refreshLinkState = useEffectEvent(cloudLinkState.refresh);
  // The onboarding dialog keeps this atom mounted from app start, so its revalidate-on-mount never
  // fires for this row. Refresh on open, but leave a read that is still running to answer.
  const refreshOnOpen = useEffectEvent(() => {
    if (!cloudLinkState.isPending) cloudLinkState.refresh();
  });
  // The server rechecks reachability when the tunnel's 30 s readiness poll changes.
  // Poll while mounted, so a failed read does not stop later ones.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- refreshes the cloud link state on open and every 30 s while mounted
  useEffect(() => {
    refreshOnOpen();
    const interval = window.setInterval(() => refreshLinkState(), 30_000);
    return () => window.clearInterval(interval);
  }, []);
  const reachability = managedTunnelActive ? cloudLinkState.data?.reachability : undefined;
  const reachabilityStatus =
    reachability?.status === "reachable" ? (
      formatConnectReachable(reachability)
    ) : reachability?.status === "unreachable" ? (
      <span className="block text-destructive">
        {[reachability.reason, reachability.hint, gt`Fix: ${{ fix: reachability.fix }}`]
          .filter(Boolean)
          .join(" ")}{" "}
        <a
          href={connectReachabilityHelpUrl(reachability.cause)}
          target="_blank"
          rel="noreferrer"
          className="underline underline-offset-2"
        >
          <T>More info</T>
        </a>
      </span>
    ) : null;

  const updateManagedTunnel = async (enabled: boolean) => {
    if (!readEnvironmentScope(environmentId, AuthRelayWriteScope)) return;
    const question =
      enabled || accessSettings === undefined
        ? null
        : tunnelOffQuestion([accessSettings], messages);
    if (question !== null) {
      const confirmed = await requestConfirmDialog(`${question.title}\n${question.message}`, {
        variant: "destructive",
      });
      if (confirmed !== true) return;
    }
    setIsUpdating(true);
    const ok = await reconcileCloudState(
      { managedTunnel: enabled, publish: publishAgentActivity },
      !enabled && accessSettings?.connection.throughTunnel === true,
    );
    if (ok) {
      toastManager.add({
        type: "success",
        title: enabled
          ? gt`T3 Connect linked`
          : publishAgentActivity
            ? gt`T3 Connect tunnel disabled`
            : gt`T3 Connect unlinked`,
        description: enabled
          ? gt`This environment is available through T3 Connect.`
          : publishAgentActivity
            ? gt`The managed tunnel was removed. Agent activity publishing stays on.`
            : gt`This environment is no longer available through T3 Connect.`,
      });
    }
    setIsUpdating(false);
  };

  const updatePublishAgentActivity = async (enabled: boolean) => {
    if (!readEnvironmentScope(environmentId, AuthRelayWriteScope)) return;
    setIsUpdatingPreference(true);
    const ok = await reconcileCloudState({ managedTunnel: managedTunnelActive, publish: enabled });
    if (ok) {
      toastManager.add({
        type: "success",
        title: enabled ? gt`Agent activity enabled` : gt`Agent activity disabled`,
        description: enabled
          ? gt`This environment publishes agent activity to your mobile clients.`
          : gt`This environment will stop publishing agent activity.`,
      });
    }
    setIsUpdatingPreference(false);
  };

  const updateHoldWebhooks = async (enabled: boolean) => {
    setIsUpdatingPreference(true);
    const ok = await reconcileCloudState({
      managedTunnel: managedTunnelActive,
      publish: publishAgentActivity,
      holdWebhooksWhileOffline: enabled,
    });
    if (ok) {
      toastManager.add({
        type: "success",
        title: enabled ? gt`Webhooks held while offline` : gt`Webhooks no longer held`,
        description: enabled
          ? gt`T3 Connect keeps webhook requests for up to 24 hours while this environment is offline.`
          : gt`Requests to an offline environment now fail. Anything already held is still delivered.`,
      });
    }
    setIsUpdatingPreference(false);
  };

  return (
    <>
      {showSwitch ? (
        <SettingsRow
          title={setting("t3-connect").title}
          description={
            connectDenial !== undefined && !managedTunnelActive
              ? connectDenial
              : signedOut
                ? gt`Sign in to make this environment available to your other devices through T3 Connect.`
                : linkRevoked
                  ? gt`This environment was removed from T3 Connect. Turn it on to link it again.`
                  : managedTunnelActive
                    ? reachability?.status === "unreachable"
                      ? gt`T3 Connect is on, but other devices cannot reach this environment.`
                      : reachability?.status === "reachable"
                        ? gt`This environment is available to your other devices through T3 Connect.`
                        : gt`T3 Connect is on. Reachability has not been checked yet.`
                    : managedTunnelOutOfSync
                      ? gt`T3 Connect is out of sync. This environment is linked only to publish agent activity, so other devices cannot connect. Turn T3 Connect on to repair it.`
                      : gt`Make this environment available to your other devices through T3 Connect.`
          }
          status={operationError ?? cloudLinkState.error ?? reachabilityStatus}
          managed={managedTunnelActive ? undefined : connectDenial}
          control={
            signedOut ? (
              signInButton
            ) : (
              <CloudLinkSwitch
                checked={managedTunnelActive}
                disabled={
                  switchDisabled ||
                  tunnelNeedsConfigure ||
                  (managedTunnelActive && tunnelOffBlocked !== null)
                }
                disabledReason={
                  disabledReason ??
                  (tunnelNeedsConfigure
                    ? configureReason
                    : managedTunnelActive && tunnelOffBlocked !== null
                      ? messages(tunnelOffBlocked)
                      : null)
                }
                onCheckedChange={(enabled) => void updateManagedTunnel(enabled)}
              />
            )
          }
        >
          {signedOut || connectDenial !== undefined ? null : (
            <T3ConnectTunnelUsage tunnelLimit={tunnelLimit} />
          )}
        </SettingsRow>
      ) : linkRevoked ? (
        <SettingsRow
          title={setting("t3-connect").title}
          description={gt`This environment was removed from T3 Connect. Run \`t3 connect link\` on the host to link it again.`}
        />
      ) : (
        <SettingsRow
          title={setting("t3-connect").title}
          description={gt`Run \`t3 connect link\` on the host, then restart T3 Code there.`}
        />
      )}
      {signedOut && showSwitch ? null : (
        <SettingsRow
          title={setting("publish-agent-activity").title}
          description={
            signedOut
              ? gt`Sign in to send activity to mobile notifications and Live Activities.`
              : gt`Send activity to mobile notifications and Live Activities without T3 Connect.`
          }
          managed={connectDenial}
          control={
            signedOut ? (
              signInButton
            ) : (
              <CloudLinkSwitch
                ariaLabel={gt`Publish agent activity to mobile clients`}
                checked={publishAgentActivity}
                disabled={switchDisabled || publishNeedsConfigure}
                disabledReason={disabledReason ?? (publishNeedsConfigure ? configureReason : null)}
                onCheckedChange={(enabled) => void updatePublishAgentActivity(enabled)}
              />
            )
          }
        />
      )}
      {managedTunnelActive && !signedOut ? (
        <SettingsRow
          title={setting("hold-webhooks-while-offline").title}
          description={gt`Keep webhook requests for up to 24 hours while this environment is offline, then deliver them. Off: T3 Connect only forwards requests and stores nothing.`}
          managed={connectDenial}
          control={
            <CloudLinkSwitch
              ariaLabel={gt`Hold webhook requests while this environment is offline`}
              checked={holdWebhooksWhileOffline}
              disabled={switchDisabled}
              disabledReason={disabledReason}
              onCheckedChange={(enabled) => void updateHoldWebhooks(enabled)}
            />
          }
        />
      ) : null}
      {managedTunnelActive && connectDeviceApproval ? (
        <SettingsRow
          title={setting("connect-device-approval").title}
          description={gt`Devices that sign in to your T3 Connect account wait until someone already connected here approves them.`}
          managed={connectDenial}
          control={
            <CloudLinkSwitch
              ariaLabel={gt`Require approval for new T3 Connect devices`}
              checked={connectDeviceApproval.required}
              disabled={!connectDeviceApproval.canManage}
              disabledReason={
                connectDeviceApproval.canManage
                  ? null
                  : gt`Your session does not have permission to manage access.`
              }
              onCheckedChange={(enabled) =>
                updateEnvironmentSettings({ requireConnectDeviceApproval: enabled })
              }
            />
          }
        />
      ) : null}
    </>
  );
}

/** Older servers have no device approval, so callers pass null and the row stays hidden. */
export interface ConnectDeviceApprovalControl {
  readonly required: boolean;
  readonly canManage: boolean;
}

export function CloudLinkRow({
  environmentId,
  canReadRelay,
  canManageRelay,
  connectDeviceApproval,
}: {
  readonly environmentId: EnvironmentId;
  readonly canReadRelay: boolean;
  readonly canManageRelay: boolean;
  readonly connectDeviceApproval: ConnectDeviceApprovalControl | null;
}) {
  const gt = useGT();
  if (!hasCloudPublicConfig()) return null;
  if (!canReadRelay) {
    return (
      <SettingsRow
        title={gt`T3 Connect`}
        description={gt`To edit these settings, pair this connection with both View relay and Manage relay permissions.`}
      />
    );
  }
  return (
    <ConfiguredCloudLinkRow
      environmentId={environmentId}
      canManageRelay={canManageRelay}
      connectDeviceApproval={connectDeviceApproval}
    />
  );
}

function EmptyRemoteEnvironments({ cloudEnabled = true }: { readonly cloudEnabled?: boolean }) {
  return (
    <SettingsEmpty>
      {cloudEnabled ? (
        <T>
          No other machines yet. Add one, or sign in to T3 Connect on it, to work there from here.
        </T>
      ) : (
        <T>No other machines yet. Add one to work there from here.</T>
      )}
    </SettingsEmpty>
  );
}

export function CloudRemoteEnvironmentRows({
  primaryEnvironmentId,
  savedEnvironments,
  only,
}: {
  readonly primaryEnvironmentId: EnvironmentId | null;
  readonly savedEnvironments: ReadonlyArray<EnvironmentPresentation>;
  readonly only?: EnvironmentId;
}) {
  if (only !== undefined) {
    return (
      <CloudEnvironmentConnectRows
        only={only}
        primaryEnvironmentId={primaryEnvironmentId}
        savedEnvironments={savedEnvironments}
      />
    );
  }
  return hasCloudPublicConfig() ? (
    <CloudEnvironmentConnectRows
      primaryEnvironmentId={primaryEnvironmentId}
      savedEnvironments={savedEnvironments}
      empty={<EmptyRemoteEnvironments />}
    />
  ) : savedEnvironments.length === 0 ? (
    <EmptyRemoteEnvironments cloudEnabled={false} />
  ) : null;
}
