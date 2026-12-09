import { DeviceHostUpdates, hasDeviceHostUpdates } from "./DeviceHostUpdates";
import type {
  DeviceHostSummary,
  DevicePlatform,
  DeviceServiceState,
  DeviceSummary,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { useAtomMount } from "@effect/atom-react";
import { Schema } from "effect";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import {
  ArrowUpRight,
  CloudIcon,
  Info,
  Monitor,
  Play,
  Power,
  RotateCw,
  Server,
  Smartphone,
  Tablet,
  TriangleAlert,
  X,
} from "lucide-react";
import { useState } from "react";

import { usePreviewMiniPlayerStore } from "~/previewMiniPlayerStore";
import {
  rightPanelHostRef,
  selectThreadRightPanelState,
  useRightPanelStore,
  type RightPanelSurface,
} from "~/rightPanelStore";
import { isThreadlessSurfacesRef } from "~/threadlessSurfaces";
import { useLayoutStore } from "~/layout/layoutStore";
import { findThreadChat } from "~/layout/surfaceSync";
import { useLocalStorage } from "~/hooks/useLocalStorage";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "~/components/ui/alert";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "~/components/ui/empty";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { DiscoveryList } from "~/components/ui/discovery-list";
import { LabeledSection } from "~/components/ui/labeled-section";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { Switch } from "~/components/ui/switch";
import { Popover, PopoverPopup, PopoverTrigger } from "~/components/ui/popover";
import { Spinner } from "~/components/ui/spinner";
import { cn } from "~/lib/utils";
import { focusPanelTerminalAfterClose } from "~/lib/terminalFocus";
import {
  deviceEnvironment,
  deviceHostProbeAtom,
  NO_DEVICE_PROBE_ATOM,
  useDeviceState,
} from "~/state/device";
import type { MessageResolver } from "~/i18n/messages";
import { formatEnvironmentQueryError } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { DeviceLoadingView } from "./DeviceLoadingView";
import {
  DeviceSetup,
  deviceHubReadiness,
  incompleteListings,
  isAndroidDiscoveryUncertain,
} from "./DeviceSetup";
import { DeviceWorkspace } from "./DeviceWorkspace";
import { trackUserDeviceOpen } from "../preview/agentOpenedPreviews";
import { PreviewPanelShell, type PreviewPanelMode } from "../preview/PreviewPanelShell";

const deviceKey = (device: Pick<DeviceSummary, "hostId" | "id">) =>
  `${device.hostId}\u0000${device.id}`;

const FLOAT_OVER_CHAT_STORAGE_KEY = "t3code:devices:float-over-chat";
const DISMISSED_AVAILABILITY_STORAGE_KEY = "t3code:devices:dismissed-availability";

export function DevicePanel(props: {
  readonly mode: PreviewPanelMode;
  readonly threadRef: ScopedThreadRef;
  readonly surface: Extract<RightPanelSurface, { kind: "device" }>;
  readonly visible: boolean;
}) {
  const { environmentId, threadId } = props.threadRef;
  const gt = useGT();
  const m = useMessages();
  const { state, loaded, error: stateError, refresh: refreshState } = useDeviceState(environmentId);
  const list = useAtomCommand(deviceEnvironment.list, { reportFailure: false });
  const open = useAtomCommand(deviceEnvironment.open);
  const close = useAtomCommand(deviceEnvironment.close);
  const shutdown = useAtomCommand(deviceEnvironment.shutdown, { reportFailure: false });
  // The panel stays mounted across thread switches, so an in-flight open or
  // power-off is tagged with the thread it belongs to and only shown there.
  const scope = `${environmentId}\u0000${threadId}`;
  const [operation, setOperation] = useState<{
    readonly scope: string;
    readonly pending: DeviceSummary | null;
    readonly error: string | null;
  } | null>(null);
  const pendingDevice = operation?.scope === scope ? operation.pending : null;
  const operationError = operation?.scope === scope ? operation.error : null;
  const [selectedHostId, setSelectedHostId] = useState<string | null>(null);
  // Persistent: when on, a device opened from this list floats over chat
  // instead of taking the panel. The workspace's own Float action still works.
  // Its mini player shows over the thread's chat: with no chat tab open (or no
  // thread), the device opens in its tab instead.
  const chatShown = useLayoutStore(
    (layoutState) => findThreadChat(layoutState.layout, props.threadRef) !== null,
  );
  const canFloat = !isThreadlessSurfacesRef(props.threadRef) && chatShown;
  const [floatOverChat, setFloatOverChat] = useLocalStorage(
    FLOAT_OVER_CHAT_STORAGE_KEY,
    false,
    Schema.Boolean,
  );
  // Holds the text of the last dismissed info alert, so a change in what the
  // host can run brings the alert back.
  const [dismissedAvailability, setDismissedAvailability] = useLocalStorage(
    DISMISSED_AVAILABILITY_STORAGE_KEY,
    "",
    Schema.String,
  );
  const pendingDeviceKey = pendingDevice ? deviceKey(pendingDevice) : null;
  // Power-offs act on the environment, not the thread, so they outlive thread switches.
  const [stopping, setStopping] = useState<ReadonlySet<string>>(() => new Set());
  const [stopErrors, setStopErrors] = useState<Readonly<Record<string, string>>>({});
  const stopError = stopErrors[environmentId];
  const setStopError = (message: string | undefined) =>
    setStopErrors((current) => {
      const next = { ...current };
      if (message === undefined) delete next[environmentId];
      else next[environmentId] = message;
      return next;
    });
  const stoppingKey = (device: DeviceSummary) => `${environmentId}\u0000${deviceKey(device)}`;
  const isStopping = (device: DeviceSummary) => stopping.has(stoppingKey(device));

  const hostDisabled = state.hostStatus === "disabled";

  useAtomMount(
    props.visible && loaded && !hostDisabled
      ? deviceHostProbeAtom(environmentId)
      : NO_DEVICE_PROBE_ATOM,
  );

  const sessions = state.sessions.filter((session) => session.threadId === threadId);
  const activeSession = props.surface.target
    ? sessions.find(
        (session) =>
          session.deviceId === props.surface.target?.deviceId &&
          session.hostId === props.surface.target.hostId,
      )
    : undefined;
  const activeDevice = activeSession
    ? state.devices.find(
        (device) => device.hostId === activeSession.hostId && device.id === activeSession.deviceId,
      )
    : undefined;
  const activeHost = activeDevice
    ? state.hosts.find((host) => host.id === activeDevice.hostId)
    : undefined;

  const selectedHost =
    state.hosts.find((host) => host.id === selectedHostId) ??
    state.hosts.find((host) => state.hostStatuses[host.id]?.status === "ready") ??
    state.hosts[0] ??
    null;
  const selectedHostKey = selectedHost?.id ?? null;
  const grouped = groupDevices(state, selectedHostKey);
  const stoppable = grouped
    .flatMap((group) => group.devices)
    .filter((device) => device.booted && !device.physical);

  const startOperation = (pending: DeviceSummary | null) => {
    const started = { scope, pending, error: null };
    setOperation(started);
    // Returning to the same thread can start a newer operation before this one settles.
    return (error: string | null) =>
      setOperation((current) =>
        current === started ? { ...started, pending: null, error } : current,
      );
  };

  const selectDevice = async (value: string) => {
    const device = state.devices.find((candidate) => deviceKey(candidate) === value);
    if (!device) return;
    const settleOperation = startOperation(device);
    // The new session's snapshot arrives before `open` resolves; the picker reveals it below.
    const untrack = trackUserDeviceOpen(environmentId, threadId, {
      hostId: device.hostId,
      deviceId: device.id,
    });
    // Closing the picker while the device boots keeps its tab closed, even if it is reopened.
    const hostRef = rightPanelHostRef(props.threadRef);
    let pickerClosed = false;
    const stopWatchingPicker = useRightPanelStore.subscribe((store) => {
      const pickerShown = selectThreadRightPanelState(store.byThreadKey, hostRef).surfaces.some(
        (surface) => surface.id === props.surface.id,
      );
      if (!pickerShown) pickerClosed = true;
    });
    const result = await open({
      environmentId,
      input: {
        threadId,
        hostId: device.hostId,
        deviceId: device.id,
        platform: device.platform,
      },
    }).finally(() => {
      untrack();
      stopWatchingPicker();
    });
    if (result._tag === "Failure") {
      settleOperation(formatEnvironmentQueryError(result.cause));
    } else {
      if (!pickerClosed) {
        const target = {
          hostId: result.value.hostId,
          deviceId: result.value.deviceId,
          platform: device.platform,
          name: device.name,
        };
        if (floatOverChat && canFloat) {
          usePreviewMiniPlayerStore.getState().open(props.threadRef, { kind: "device", ...target });
          useRightPanelStore.getState().close(props.threadRef);
        } else {
          useRightPanelStore.getState().openDevice(props.threadRef, target);
        }
      }
      settleOperation(null);
    }
  };

  const stopDevices = async (devices: readonly DeviceSummary[]) => {
    setStopError(undefined);
    setStopping((current) => new Set([...current, ...devices.map(stoppingKey)]));
    const results = await Promise.all(
      devices.map((device) =>
        shutdown({
          environmentId,
          input: { hostId: device.hostId, deviceId: device.id, platform: device.platform },
        }).finally(() =>
          setStopping((current) => {
            const next = new Set(current);
            next.delete(stoppingKey(device));
            return next;
          }),
        ),
      ),
    );
    const failure = results.find((result) => result._tag === "Failure");
    if (failure?._tag === "Failure") setStopError(formatEnvironmentQueryError(failure.cause));
  };

  // Its mini player shows over a chat, so a threadless device has nowhere to float.
  const floatActive = () => {
    if (!activeDevice) return;
    usePreviewMiniPlayerStore.getState().open(props.threadRef, {
      kind: "device",
      hostId: activeDevice.hostId,
      deviceId: activeDevice.id,
      platform: activeDevice.platform,
      name: activeDevice.name,
    });
    useRightPanelStore.getState().close(props.threadRef);
  };

  const closeSurface = () => {
    const store = useRightPanelStore.getState();
    const { activeSurfaceId } = selectThreadRightPanelState(store.byThreadKey, props.threadRef);
    store.closeSurface(props.threadRef, props.surface.id);
    focusPanelTerminalAfterClose(props.threadRef, activeSurfaceId);
  };

  const closeActive = (powerOff: boolean) => {
    if (!powerOff) {
      closeSurface();
      return;
    }
    if (!activeSession) return;
    const settleOperation = startOperation(null);
    void close({
      environmentId,
      input: {
        threadId,
        hostId: activeSession.hostId,
        deviceId: activeSession.deviceId,
        shutdown: powerOff,
      },
    }).then((result) => {
      if (result._tag === "Failure") settleOperation(formatEnvironmentQueryError(result.cause));
      else closeSurface();
    });
  };

  const bootingDevices =
    state.bootingDevices?.filter((device) => device.threadId === threadId) ?? [];
  const { ready: hostReady, busy: hostBusy } = deviceHubReadiness(state);
  // Without a first snapshot a failed subscription never settles on its own.
  const loadError = loaded ? null : stateError;
  const diagnostics = state.hosts.flatMap((host) => {
    const status = state.hostStatuses[host.id];
    const detail = status?.detail ?? (host.kind === "local" ? state.hostStatusDetail : undefined);
    return detail && (status?.status ?? state.hostStatus) === "ready"
      ? [
          {
            hostId: host.id,
            label: host.label,
            detail,
            incompletePlatforms: incompleteListings(status),
          },
        ]
      : [];
  });
  const availability = selectedHost
    ? describeHostAvailability(
        selectedHost,
        state.devices.some(
          (device) => device.hostId === selectedHost.id && device.platform === "android",
        ),
        state.agentAccessEnabled,
        isAndroidDiscoveryUncertain(state),
        m,
      )
    : null;
  const availabilityKey = availability
    ? [availability.title, ...availability.details].join("\n")
    : "";

  if (loaded && (!state.onboardingCompleted || hostDisabled)) {
    return (
      <PreviewPanelShell mode={props.mode}>
        <DeviceSetup environmentId={environmentId} state={state} layout="pane" />
      </PreviewPanelShell>
    );
  }

  const showsWorkspace = activeDevice !== undefined && activeSession !== undefined;
  const showsLoading = !showsWorkspace && (pendingDevice !== null || hostBusy || !loaded);
  const hasNoticeAbove =
    diagnostics.length > 0 ||
    hasDeviceHostUpdates(state) ||
    bootingDevices.length > 0 ||
    operationError !== null ||
    stopError !== undefined;
  // The device list scrolls up under a pane's tab row (--surface-top-inset). The live screen,
  // the loading view and any notice above them keep below it.
  const listReachesUnderHeader = !showsWorkspace && !showsLoading && !hasNoticeAbove;

  return (
    <PreviewPanelShell mode={props.mode}>
      <div className="relative flex min-h-0 flex-1 flex-col">
        <div
          className={cn(
            "shrink-0 bg-background",
            showsLoading && "absolute inset-x-0 top-0 z-10 max-h-[40%] overflow-y-auto",
          )}
        >
          <div hidden={showsWorkspace}>
            {diagnostics.map((diagnostic) => (
              <DeviceDiscoveryWarning
                key={`${environmentId}\u0000${diagnostic.hostId}`}
                label={diagnostic.label}
                detail={diagnostic.detail}
                incompletePlatforms={diagnostic.incompletePlatforms}
                onRetry={() => list({ environmentId, input: {} })}
              />
            ))}
          </div>
          <DeviceHostUpdates state={state} environmentId={environmentId} />
          {bootingDevices.length > 0 ? (
            <div role="status" className="border-b px-3 py-2 text-xs text-muted-foreground">
              <T>
                Starting <Var>{bootingDevices.map((device) => device.name).join(", ")}</Var>… This
                can take a minute.
              </T>
            </div>
          ) : null}
          {operationError ? (
            <div
              role="alert"
              className="flex items-start gap-2 border-b bg-error/5 px-3 py-2 text-xs text-error-foreground"
            >
              <p
                tabIndex={0}
                className="max-h-32 min-w-0 flex-1 overflow-y-auto whitespace-pre-wrap break-words"
              >
                {operationError}
              </p>
              <Button
                size="icon-xs"
                variant="ghost"
                aria-label={gt`Dismiss device error`}
                onClick={() => setOperation(null)}
              >
                <X className="size-3" />
              </Button>
            </div>
          ) : null}
          {stopError !== undefined ? (
            <Alert role="alert" variant="error" density="strip" controlAlignment="first-line">
              <TriangleAlert />
              <AlertDescription className="max-h-32 overflow-y-auto whitespace-pre-wrap break-words">
                {stopError}
              </AlertDescription>
              <AlertAction>
                <Button
                  size="icon-xs"
                  variant="ghost"
                  aria-label={gt`Dismiss device error`}
                  onClick={() => setStopError(undefined)}
                >
                  <X />
                </Button>
              </AlertAction>
            </Alert>
          ) : null}
        </div>
        <div
          className="@container relative flex min-h-0 flex-1"
          data-surface-reaches-under-header={listReachesUnderHeader ? "" : undefined}
        >
          {showsWorkspace ? (
            <DeviceWorkspace
              key={`${environmentId}\u0000${deviceKey(activeDevice)}`}
              environmentId={environmentId}
              device={activeDevice}
              hostLabel={activeHost?.label ?? gt`Device host`}
              hostKind={activeHost?.kind}
              hostDiagnostics={
                diagnostics.find(({ hostId }) => hostId === activeDevice.hostId)?.detail
              }
              visible={props.visible}
              onFloat={canFloat ? floatActive : undefined}
              onClose={() => closeActive(false)}
              onPowerOff={() => closeActive(true)}
            />
          ) : showsLoading ? (
            <DeviceLoadingView
              name={pendingDevice?.name ?? gt`Devices`}
              description={
                pendingDevice ? (
                  <span className="flex flex-col items-center gap-0.5">
                    <span>
                      {state.hosts.find((host) => host.id === pendingDevice.hostId)?.label ??
                        gt`Device host`}
                    </span>
                    <span>{pendingDevice.version}</span>
                  </span>
                ) : (
                  ""
                )
              }
              stage="opening"
              message={
                loadError ??
                (pendingDevice
                  ? pendingDevice.booted
                    ? gt`Opening device…`
                    : gt`Starting device…`
                  : state.hostStatus === "installing"
                    ? (state.hostStatusDetail ?? gt`Installing device support…`)
                    : gt`Finding devices…`)
              }
              error={loadError !== null}
            >
              {loadError !== null ? (
                <Button size="sm" variant="secondary" onClick={refreshState}>
                  <T>Retry</T>
                </Button>
              ) : null}
            </DeviceLoadingView>
          ) : (
            <div className="scrollbar-gutter-both flex size-full scroll-pt-[var(--surface-top-inset,0px)] flex-col overflow-y-auto px-4 py-3.5 pt-under-header-3.5 text-sm text-muted-foreground">
              <div className="mx-auto flex w-full max-w-xl flex-col gap-3.5">
                <div className="flex items-center gap-2">
                  {selectedHost ? (
                    <Select
                      value={selectedHost.id}
                      items={Object.fromEntries(state.hosts.map((host) => [host.id, host.label]))}
                      onValueChange={(value) => {
                        if (typeof value === "string") setSelectedHostId(value);
                      }}
                    >
                      <SelectTrigger aria-label={gt`Device host`} className="w-auto max-w-60">
                        {selectedHost.kind === "eas" || selectedHost.kind === "simlock" ? (
                          <CloudIcon />
                        ) : selectedHost.kind === "ssh" ? (
                          <Server />
                        ) : (
                          <Monitor />
                        )}
                        <SelectValue />
                      </SelectTrigger>
                      <SelectPopup>
                        {state.hosts.map((host) => (
                          <SelectItem key={host.id} value={host.id}>
                            {host.label}
                          </SelectItem>
                        ))}
                      </SelectPopup>
                    </Select>
                  ) : null}
                  <div className="flex-1" />
                  <label className="flex shrink-0 cursor-pointer items-center gap-2 text-xs text-muted-foreground">
                    <T>Float over chat</T>
                    <Switch
                      size="sm"
                      checked={floatOverChat}
                      onCheckedChange={(checked) => setFloatOverChat(checked)}
                    />
                  </label>
                </div>
                {grouped.length === 0 ? (
                  <Empty size="compact" role="status" className="min-h-0">
                    <EmptyHeader>
                      <EmptyMedia variant="icon">
                        {state.hostStatus === "failed" ? <TriangleAlert /> : <Smartphone />}
                      </EmptyMedia>
                      <EmptyTitle>
                        {state.hostStatus === "failed"
                          ? gt`Device hub didn't start`
                          : gt`No devices found`}
                      </EmptyTitle>
                      <EmptyDescription
                        className="max-h-32 w-full overflow-y-auto whitespace-pre-line break-words"
                        tabIndex={state.hostStatus === "failed" ? 0 : undefined}
                      >
                        {state.hostStatus === "failed"
                          ? (state.hostStatusDetail ?? gt`The device hub failed to start.`)
                          : gt`No simulators or emulators were found on this environment.`}
                      </EmptyDescription>
                    </EmptyHeader>
                    {loaded && !hostBusy ? (
                      <EmptyContent>
                        <Button
                          variant="secondary"
                          size="sm"
                          onClick={() => void list({ environmentId, input: {} })}
                        >
                          <RotateCw />
                          <T>Refresh devices</T>
                        </Button>
                      </EmptyContent>
                    ) : null}
                  </Empty>
                ) : null}
                {hostReady && grouped.length > 0
                  ? grouped.map((group) => (
                      <LabeledSection
                        key={group.platform}
                        label={
                          group.devices.some((device) => device.physical)
                            ? group.platform === "ios"
                              ? gt`iOS Devices`
                              : gt`Android Devices`
                            : group.platform === "ios"
                              ? gt`iOS Simulators`
                              : gt`Android Emulators`
                        }
                      >
                        <DiscoveryList>
                          {group.devices.map((device) => (
                            <DeviceRow
                              key={deviceKey(device)}
                              device={device}
                              simlock={selectedHost?.kind === "simlock"}
                              opening={pendingDeviceKey === deviceKey(device)}
                              stopping={isStopping(device)}
                              anyOpening={pendingDeviceKey !== null}
                              onOpen={() => void selectDevice(deviceKey(device))}
                              onStop={() => void stopDevices([device])}
                            />
                          ))}
                        </DiscoveryList>
                      </LabeledSection>
                    ))
                  : null}
                {hostReady &&
                availability &&
                !(availability.available && dismissedAvailability === availabilityKey) ? (
                  <Alert
                    role="status"
                    variant={availability.available ? "info" : "warning"}
                    controlAlignment="first-line"
                  >
                    {availability.available ? <Info /> : <TriangleAlert />}
                    <AlertTitle>{availability.title}</AlertTitle>
                    {availability.details.length > 0 ? (
                      <AlertDescription>{availability.details.join(" ")}</AlertDescription>
                    ) : null}
                    {availability.available ? (
                      <AlertAction>
                        <Button
                          size="icon-xs"
                          variant="ghost"
                          aria-label={gt`Dismiss device availability`}
                          onClick={() => setDismissedAvailability(availabilityKey)}
                        >
                          <X />
                        </Button>
                      </AlertAction>
                    ) : null}
                  </Alert>
                ) : null}
                {loaded && !hostBusy && grouped.length > 0 ? (
                  <div className="flex flex-wrap gap-2 self-start">
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => void list({ environmentId, input: {} })}
                    >
                      <T>Refresh devices</T>
                    </Button>
                    {stoppable.length > 0 ? (
                      <Button
                        variant="secondary"
                        size="sm"
                        disabled={stoppable.every(isStopping)}
                        onClick={() =>
                          void stopDevices(stoppable.filter((device) => !isStopping(device)))
                        }
                      >
                        <T>Stop all devices</T>
                      </Button>
                    ) : null}
                  </div>
                ) : null}
              </div>
            </div>
          )}
        </div>
      </div>
    </PreviewPanelShell>
  );
}

/**
 * One device: the name opens (or starts) it like the whole row did before, the
 * chip says whether it runs, and the button boots or powers it off.
 */
function DeviceRow(props: {
  readonly device: DeviceSummary;
  readonly simlock: boolean;
  readonly opening: boolean;
  readonly stopping: boolean;
  readonly anyOpening: boolean;
  readonly onOpen: () => void;
  readonly onStop: () => void;
}) {
  const gt = useGT();
  const { device } = props;
  const DeviceIcon = /ipad|tablet/i.test(device.name) ? Tablet : Smartphone;
  return (
    <div className="flex items-center gap-3 px-3.5 py-2.5">
      <Button
        type="button"
        variant="bare"
        size="sm-multiline"
        disabled={props.anyOpening || props.stopping}
        aria-label={
          device.booted ? gt`Open ${{ name: device.name }}` : gt`Start ${{ name: device.name }}`
        }
        onClick={props.onOpen}
        className="-ms-2.5 min-w-0 flex-1 justify-start text-left"
      >
        <span className="flex min-w-0 flex-1 items-center gap-3">
          <span className="grid size-8 shrink-0 place-items-center rounded-control surface-raised text-foreground">
            <DeviceIcon className="size-3.75" />
          </span>
          <span className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="truncate text-label text-foreground">{device.name}</span>
            <span className="truncate text-caption text-dim-foreground">{device.version}</span>
          </span>
        </span>
      </Button>
      <Badge variant={device.booted ? "success" : "secondary"}>
        {device.physical
          ? gt({ context: "device state" })`Connected`
          : device.booted
            ? gt({ context: "device state" })`Running`
            : props.simlock
              ? gt({ context: "device state" })`Available`
              : gt({ context: "device state" })`Shut down`}
      </Badge>
      {props.opening ? (
        <Spinner size="xs" />
      ) : device.physical ? (
        <Button
          type="button"
          variant="secondary"
          size="xs"
          disabled={props.anyOpening}
          aria-label={gt`Open ${{ name: device.name }}`}
          onClick={props.onOpen}
        >
          <ArrowUpRight />
          {gt({ context: "verb, opens a running device" })`Open`}
        </Button>
      ) : device.booted ? (
        <Button
          type="button"
          variant="secondary"
          size="xs"
          disabled={props.stopping || props.opening}
          aria-label={
            props.simlock
              ? gt`Return to pool ${{ name: device.name }}`
              : gt`Stop ${{ name: device.name }}`
          }
          onClick={props.onStop}
        >
          {props.stopping ? <Spinner size="xs" /> : <Power />}
          {props.simlock
            ? gt({ context: "verb, releases a leased device" })`Return to pool`
            : gt({ context: "verb, powers off a running device" })`Stop`}
        </Button>
      ) : (
        <Button
          type="button"
          variant="secondary"
          size="xs"
          disabled={props.anyOpening || props.stopping}
          aria-label={
            props.simlock ? gt`Lease ${{ name: device.name }}` : gt`Boot ${{ name: device.name }}`
          }
          onClick={props.onOpen}
        >
          <Play />
          {props.simlock
            ? gt({ context: "verb, borrows a device from a pool" })`Lease`
            : gt({ context: "verb, starts a device" })`Boot`}
        </Button>
      )}
    </div>
  );
}

function DeviceDiscoveryWarning(props: {
  readonly label: string;
  readonly detail: string;
  readonly incompletePlatforms: readonly DevicePlatform[];
  readonly onRetry: () => Promise<unknown>;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [dismissedCause, setDismissedCause] = useState<string | null>(null);
  const cause = `${props.incompletePlatforms.join()}\u0000${props.detail}`;
  // A dismissal hides one occurrence; a cause that returns later shows again.
  if (dismissedCause !== null && dismissedCause !== cause) setDismissedCause(null);
  if (dismissedCause === cause) return null;
  const platforms = props.incompletePlatforms.map((platform) =>
    platform === "ios" ? "iOS" : "Android",
  );
  return (
    <Alert variant="warning" controlAlignment="first-line" role="status">
      <TriangleAlert />
      <AlertTitle>
        {platforms.length > 1
          ? gt`${{ first: platforms[0] }} and ${{ second: platforms[1] }} lists on ${{ host: props.label }} may be incomplete.`
          : platforms.length === 1
            ? gt`${{ platform: platforms[0] }} list on ${{ host: props.label }} may be incomplete.`
            : gt`Device discovery on ${{ host: props.label }} reported a warning.`}
      </AlertTitle>
      <AlertAction>
        {platforms.length > 0 ? (
          <Button
            size="xs"
            variant="ghost"
            disabled={retrying}
            aria-label={gt`Retry device discovery on ${{ host: props.label }}`}
            onClick={() => {
              setRetrying(true);
              void props.onRetry().finally(() => setRetrying(false));
            }}
          >
            {retrying ? gt`Retrying…` : gt`Retry`}
          </Button>
        ) : null}
        <Popover open={open} onOpenChange={setOpen}>
          <PopoverTrigger
            aria-label={gt`Details for ${{ host: props.label }}`}
            render={<Button size="xs" variant="ghost" />}
          >
            <T>Details</T>
          </PopoverTrigger>
          <PopoverPopup side="bottom" align="end" width="lg" padding="compact">
            <p className="whitespace-pre-wrap break-words font-mono text-meta text-muted-foreground">
              {props.detail}
            </p>
          </PopoverPopup>
        </Popover>
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label={gt`Dismiss device warning for ${{ host: props.label }}`}
          onClick={() => {
            setOpen(false);
            setDismissedCause(cause);
          }}
        >
          <X />
        </Button>
      </AlertAction>
    </Alert>
  );
}

/** The availability alert under the list: what this host can run and why not. */
function describeHostAvailability(
  host: DeviceHostSummary,
  hasAndroidDevices: boolean,
  agentAccessEnabled: boolean,
  androidDiscoveryUncertain: boolean,
  resolve: MessageResolver,
) {
  const ios = host.platforms.find((platform) => platform.platform === "ios");
  const android = host.platforms.find((platform) => platform.platform === "android");
  const available = host.platforms.filter((platform) => platform.available);
  if (host.kind === "simlock") {
    return {
      available: available.length > 0,
      title: resolve(msg`${{ host: host.label }} leases devices from a Simlock pool.`),
      details: [
        resolve(msg("Returning a device to the pool wipes it.")),
        ...new Set(
          host.platforms.flatMap((platform) =>
            !platform.available && platform.reason ? [platform.reason] : [],
          ),
        ),
      ],
    };
  }
  const details: string[] = [];
  const first = available[0];
  const cloudIos = available.some(({ platform }) => platform === "ios");
  const cloudAndroid = available.some(({ platform }) => platform === "android");
  const title = first
    ? host.kind === "eas"
      ? cloudIos && cloudAndroid
        ? resolve(
            msg`${{ host: host.label }} starts iOS Simulators and Android emulators in the cloud with Expo Simulators.`,
          )
        : cloudIos
          ? resolve(
              msg`${{ host: host.label }} starts iOS Simulators in the cloud with Expo Simulators.`,
            )
          : resolve(
              msg`${{ host: host.label }} starts Android emulators in the cloud with Expo Simulators.`,
            )
      : first.platform === "ios"
        ? resolve(msg("Xcode and iOS Simulator are available."))
        : resolve(msg("The Android SDK and Emulator are available."))
    : host.kind === "eas"
      ? resolve(msg("Expo Simulators is unavailable on this host."))
      : resolve(msg("No simulator or emulator tools are available on this host."));
  if (host.kind !== "eas" && ios?.available && android?.available) {
    details.push(resolve(msg("The Android SDK and Emulator are available too.")));
  }
  for (const platform of host.platforms) {
    if (platform.available) continue;
    details.push(
      platform.reason ??
        resolve(
          msg`${{ platform: platform.platform === "ios" ? "iOS" : "Android" }} is unavailable.`,
        ),
    );
  }
  if (
    host.kind !== "eas" &&
    !androidDiscoveryUncertain &&
    android?.available !== false &&
    !hasAndroidDevices
  ) {
    details.push(
      resolve(
        msg(
          "No Android virtual devices found. Create one in Android Studio's Device Manager, then refresh.",
        ),
      ),
    );
  }
  if (agentAccessEnabled && available.length > 0) {
    details.push(resolve(msg("Agents can boot a device when they need one.")));
  }
  return { available: available.length > 0, title, details };
}

function groupDevices(state: DeviceServiceState, hostId: string | null) {
  const groups: Array<{ platform: DevicePlatform; devices: DeviceSummary[] }> = [];
  for (const platform of ["ios", "android"] as const) {
    const devices = state.devices
      .filter(
        (device) => device.platform === platform && (hostId === null || device.hostId === hostId),
      )
      .toSorted((a, b) => Number(b.booted) - Number(a.booted) || a.name.localeCompare(b.name));
    if (devices.length > 0) groups.push({ platform, devices });
  }
  return groups;
}
