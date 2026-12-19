import { DeviceHostUpdates } from "./DeviceHostUpdates";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { otherThreadDeviceSessions } from "@t3tools/client-runtime/state/device";
import { threadRuntimeIsActive } from "@t3tools/client-runtime/state/shell";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import type {
  DevicePlatform,
  DeviceServiceState,
  DeviceSession,
  DeviceSummary,
  EnvironmentId,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { ArrowUpRight, CircleAlert, Play, Smartphone, Square, X } from "lucide-react";
import { useAtomMount } from "@effect/atom-react";
import { T, useGT, useMessages, Var } from "gt-react";
import { type ReactNode, useState } from "react";

import { usePreviewMiniPlayerStore } from "~/previewMiniPlayerStore";
import {
  rightPanelHostRef,
  selectThreadRightPanelState,
  useRightPanelStore,
  type RightPanelSurface,
} from "~/rightPanelStore";
import { Button } from "~/components/ui/button";
import { DiscoveryList } from "~/components/ui/discovery-list";
import { Dialog } from "~/components/ui/dialog";
import { Popover, PopoverPopup, PopoverTrigger } from "~/components/ui/popover";
import { WizardPopup } from "~/components/ui/wizard";
import { Spinner } from "~/components/ui/spinner";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { cn } from "~/lib/utils";
import { focusPanelTerminalAfterClose } from "~/lib/terminalFocus";
import {
  deviceEnvironment,
  deviceHostProbeAtom,
  NO_DEVICE_PROBE_ATOM,
  useDeviceState,
} from "~/state/device";
import { useThreadShell } from "~/state/entities";
import { formatEnvironmentQueryError } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { ThreadContextChip } from "../ThreadContextChip";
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

export function DevicePanel(props: {
  readonly mode: PreviewPanelMode;
  readonly threadRef: ScopedThreadRef;
  readonly surface: Extract<RightPanelSurface, { kind: "device" }>;
  readonly visible: boolean;
  readonly onDismissSetup: () => void;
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
  const holders = activeSession ? otherThreadDeviceSessions(state.sessions, activeSession) : [];

  const grouped = groupDevices(state);
  const stoppable = state.devices.filter((device) => device.booted && !device.physical);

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
    if (result._tag === "Failure") settleOperation(formatEnvironmentQueryError(result.cause, m));
    else {
      // The server opened the device for the starting thread, so its tab opens there.
      if (!pickerClosed) {
        useRightPanelStore.getState().openDevice(props.threadRef, {
          hostId: result.value.hostId,
          deviceId: result.value.deviceId,
          platform: device.platform,
          name: device.name,
        });
      }
      settleOperation(null);
    }
  };

  const stopDevices = async (devices: readonly DeviceSummary[]) => {
    setStopError(undefined);
    setStopping((current) => new Set([...current, ...devices.map(stoppingKey)]));
    const results = await Promise.all(
      devices.map(async (device) => {
        const result = await shutdown({
          environmentId,
          input: { hostId: device.hostId, deviceId: device.id, platform: device.platform },
        }).finally(() =>
          setStopping((current) => {
            const next = new Set(current);
            next.delete(stoppingKey(device));
            return next;
          }),
        );
        if (result._tag === "Success")
          useRightPanelStore
            .getState()
            .closeStoppedDevice(environmentId, { hostId: device.hostId, deviceId: device.id });
        return result;
      }),
    );
    const failure = results.find((result) => result._tag === "Failure");
    if (failure?._tag === "Failure") setStopError(formatEnvironmentQueryError(failure.cause, m));
  };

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
      if (result._tag === "Failure") settleOperation(formatEnvironmentQueryError(result.cause, m));
      else closeSurface();
    });
  };

  const takeOver = (holder: DeviceSession) => {
    const settleOperation = startOperation(null);
    return close({
      environmentId,
      input: { threadId: holder.threadId, hostId: holder.hostId, deviceId: holder.deviceId },
    }).then((result) =>
      settleOperation(
        result._tag === "Failure" ? formatEnvironmentQueryError(result.cause, m) : null,
      ),
    );
  };

  const bootingDevices =
    state.bootingDevices?.filter((device) => device.threadId === threadId) ?? [];
  const { ready: hostReady, busy: hostBusy } = deviceHubReadiness(state);
  const loading = !activeDevice && (pendingDevice !== null || hostBusy || !loaded);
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
  const unavailablePlatforms = state.hosts.flatMap((host) =>
    host.platforms
      .filter((platform) => !platform.available)
      .map((platform) => ({ ...platform, hostId: host.id, hostLabel: host.label })),
  );

  if (loaded && (!state.onboardingCompleted || hostDisabled)) {
    return (
      <Dialog
        open={props.visible}
        onOpenChange={(isOpen) => {
          if (!isOpen) props.onDismissSetup();
        }}
      >
        <WizardPopup>
          <DeviceSetup environmentId={environmentId} state={state} />
        </WizardPopup>
      </Dialog>
    );
  }

  return (
    <PreviewPanelShell mode={props.mode}>
      <div className="relative flex min-h-0 flex-1 flex-col">
        <div
          className={cn(
            "shrink-0 bg-background",
            loading && "absolute inset-x-0 top-0 z-10 max-h-[40%] overflow-y-auto",
          )}
        >
          <div hidden={!!activeDevice}>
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
          {holders.map((holder) => (
            <DeviceHolderNotice
              key={holder.threadId}
              environmentId={environmentId}
              holder={holder}
              onTakeOver={() => takeOver(holder)}
            />
          ))}
          {operationError ? (
            <DeviceNotice onDismiss={() => setOperation(null)}>{operationError}</DeviceNotice>
          ) : null}
          {stopError !== undefined ? (
            <DeviceNotice onDismiss={() => setStopError(undefined)}>{stopError}</DeviceNotice>
          ) : null}
        </div>
        <div className="@container relative flex min-h-0 flex-1">
          {activeDevice && activeSession ? (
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
              onFloat={floatActive}
              onClose={() => closeActive(false)}
              onPowerOff={() => closeActive(true)}
            />
          ) : loading ? (
            <DeviceLoadingView
              name={pendingDevice?.name ?? gt`Devices`}
              description={
                pendingDevice
                  ? `${state.hosts.find((host) => host.id === pendingDevice.hostId)?.label ?? gt`Device host`} · ${pendingDevice.version}`
                  : ""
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
                <Button size="sm" variant="outline" onClick={refreshState}>
                  <T>Retry</T>
                </Button>
              ) : null}
            </DeviceLoadingView>
          ) : (
            <div className="scrollbar-gutter-both flex size-full flex-col overflow-y-auto px-5 py-8 text-sm text-muted-foreground">
              <div
                className={cn(
                  "mx-auto flex w-full max-w-xl flex-col gap-6",
                  grouped.length === 0 && "my-auto items-center text-center",
                )}
              >
                {grouped.length === 0 ? (
                  <>
                    <Smartphone className="size-6 opacity-60" />
                    <p
                      className="max-h-32 w-full max-w-sm overflow-y-auto whitespace-pre-line break-words"
                      tabIndex={state.hostStatus === "failed" ? 0 : undefined}
                    >
                      {state.hostStatus === "failed"
                        ? (state.hostStatusDetail ?? gt`The device hub failed to start.`)
                        : gt`No simulators or emulators were found on this environment.`}
                    </p>
                  </>
                ) : null}
                {hostReady && grouped.length > 0 ? (
                  <div className="w-full space-y-6 text-left">
                    {grouped.map((group) => (
                      <section key={group.platform} className="space-y-3">
                        <div className="flex items-center gap-2 text-sm text-muted-foreground">
                          <Smartphone className="size-4 shrink-0" />
                          <h3 className="font-medium">
                            {group.devices.some((device) => device.physical)
                              ? group.platform === "ios"
                                ? gt`iOS Devices`
                                : gt`Android Devices`
                              : group.platform === "ios"
                                ? gt`iOS Simulators`
                                : gt`Android Emulators`}
                          </h3>
                        </div>
                        <DiscoveryList>
                          {group.devices.map((device) => (
                            <div
                              key={deviceKey(device)}
                              className="flex items-center gap-3 px-3 py-3"
                            >
                              <span className="grid size-8 shrink-0 place-items-center rounded-md border border-border/60">
                                <Smartphone className="size-4" />
                              </span>
                              <div className="flex min-w-0 flex-1 flex-col">
                                <span className="truncate text-sm font-medium text-foreground">
                                  {device.name}
                                </span>
                                <span className="flex min-w-0 gap-1 text-xs text-muted-foreground">
                                  <span className="truncate">
                                    {state.hosts.find((host) => host.id === device.hostId)?.label}
                                  </span>
                                  <span className="shrink-0">
                                    {`· ${device.version} ${device.physical ? `· ${gt({ context: "physical device, not a simulator" })`Physical`} ` : ""}· ${device.booted ? gt({ context: "device state" })`Running` : gt({ context: "device state" })`Stopped`}`}
                                  </span>
                                </span>
                              </div>
                              {device.booted && !device.physical ? (
                                <Tooltip>
                                  <TooltipTrigger
                                    render={
                                      <Button
                                        variant="outline"
                                        size="icon-sm"
                                        disabled={
                                          isStopping(device) ||
                                          pendingDeviceKey === deviceKey(device)
                                        }
                                        aria-label={gt`Stop ${{ name: device.name }}`}
                                        onClick={() => void stopDevices([device])}
                                      />
                                    }
                                  >
                                    {isStopping(device) ? <Spinner size="xs" /> : <Square />}
                                  </TooltipTrigger>
                                  <TooltipPopup>
                                    {gt({ context: "verb, powers off a running device" })`Stop`}
                                  </TooltipPopup>
                                </Tooltip>
                              ) : null}
                              <Button
                                variant="outline"
                                size="sm"
                                disabled={pendingDeviceKey !== null || isStopping(device)}
                                aria-label={
                                  device.booted
                                    ? gt`Open ${{ name: device.name }}`
                                    : gt`Start ${{ name: device.name }}`
                                }
                                onClick={() => void selectDevice(deviceKey(device))}
                              >
                                {pendingDeviceKey === deviceKey(device) ? (
                                  <Spinner size="xs" />
                                ) : device.booted ? (
                                  <ArrowUpRight />
                                ) : (
                                  <Play />
                                )}
                                {device.booted
                                  ? gt({ context: "verb, opens a running device" })`Open`
                                  : gt({ context: "verb, boots a device" })`Start`}
                              </Button>
                            </div>
                          ))}
                        </DiscoveryList>
                      </section>
                    ))}
                  </div>
                ) : null}
                {hostReady &&
                !isAndroidDiscoveryUncertain(state) &&
                !state.devices.some((device) => device.platform === "android") &&
                !unavailablePlatforms.some((platform) => platform.platform === "android") ? (
                  <p className="max-w-sm text-xs">
                    <T>
                      No Android virtual devices found. Create one in Android Studio's Device
                      Manager, then refresh.
                    </T>
                  </p>
                ) : null}
                {loaded && !hostBusy ? (
                  <div
                    className={cn(
                      "flex flex-wrap gap-2",
                      grouped.length > 0 ? "self-start" : "self-center",
                    )}
                  >
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => void list({ environmentId, input: {} })}
                    >
                      <T>Refresh devices</T>
                    </Button>
                    {stoppable.length > 0 ? (
                      <Button
                        variant="outline"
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

function DeviceHolderNotice(props: {
  readonly environmentId: EnvironmentId;
  readonly holder: DeviceSession;
  readonly onTakeOver: () => Promise<unknown>;
}) {
  const gt = useGT();
  const shell = useThreadShell(scopeThreadRef(props.environmentId, props.holder.threadId));
  const running =
    threadRuntimeIsActive(shell?.runtime) ||
    backgroundWorkHoldsCompletion(shell?.pendingBackgroundTasks ?? []);
  const [takingOver, setTakingOver] = useState(false);
  const title = shell?.title.trim() || gt`another thread`;
  const holderLink = (
    <ThreadContextChip
      record={{
        environmentId: props.environmentId,
        threadId: props.holder.threadId,
        title: gt`another thread`,
      }}
    />
  );
  return (
    <div
      role="status"
      className="flex flex-wrap items-center gap-x-2 gap-y-1 border-b px-3 py-2 text-xs text-muted-foreground"
    >
      <span className="min-w-0 flex-1 basis-56">
        {running ? (
          <T>
            Busy in <Var>{holderLink}</Var>, which is running.
          </T>
        ) : shell ? (
          <T>
            Busy in <Var>{holderLink}</Var>, which isn't running.
          </T>
        ) : (
          <T>
            Busy in <Var>{holderLink}</Var>.
          </T>
        )}
      </span>
      <Button
        size="xs"
        aria-label={gt`Take over from ${{ title }}`}
        disabled={takingOver}
        onClick={() => {
          setTakingOver(true);
          void props.onTakeOver().finally(() => setTakingOver(false));
        }}
      >
        {takingOver ? gt`Taking over…` : gt`Take over`}
      </Button>
    </div>
  );
}

function DeviceNotice(props: { readonly onDismiss: () => void; readonly children: ReactNode }) {
  const gt = useGT();
  return (
    <div
      role="alert"
      className="flex items-start gap-2 border-b bg-destructive/5 px-3 py-2 text-xs text-destructive"
    >
      <CircleAlert className="mt-1 size-3.5 shrink-0" />
      <div
        className="max-h-32 min-w-0 flex-1 overflow-y-auto whitespace-pre-wrap break-words"
        tabIndex={0}
      >
        {props.children}
      </div>
      <Button
        size="icon-xs"
        variant="ghost"
        aria-label={gt`Dismiss device error`}
        onClick={props.onDismiss}
      >
        <X />
      </Button>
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
    <div
      role="status"
      className="flex flex-wrap items-center gap-x-2 gap-y-0.5 border-b px-3 py-1 text-xs text-muted-foreground"
    >
      <span className="flex min-w-0 flex-1 basis-56 items-start gap-2">
        <CircleAlert className="mt-px size-3.5 shrink-0 text-warning-foreground" />
        <span className="min-w-0">
          {platforms.length > 1
            ? gt`${{ first: platforms[0] }} and ${{ second: platforms[1] }} lists on ${{ host: props.label }} may be incomplete.`
            : platforms.length === 1
              ? gt`${{ platform: platforms[0] }} list on ${{ host: props.label }} may be incomplete.`
              : gt`Device discovery on ${{ host: props.label }} reported a warning.`}
        </span>
      </span>
      <span className="ml-auto flex shrink-0 items-center gap-0.5">
        {platforms.length > 0 ? (
          <Button
            size="micro"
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
            render={<Button size="micro" variant="ghost" />}
          >
            <T>Details</T>
          </PopoverTrigger>
          <PopoverPopup side="bottom" align="end" width="lg" padding="compact">
            <p className="whitespace-pre-wrap break-words font-mono text-xs text-muted-foreground">
              {props.detail}
            </p>
          </PopoverPopup>
        </Popover>
        <Button
          size="icon-micro"
          variant="ghost"
          aria-label={gt`Dismiss device warning for ${{ host: props.label }}`}
          onClick={() => {
            setOpen(false);
            setDismissedCause(cause);
          }}
        >
          <X />
        </Button>
      </span>
    </div>
  );
}

function groupDevices(state: DeviceServiceState) {
  const groups: Array<{ platform: DevicePlatform; devices: DeviceSummary[] }> = [];
  for (const platform of ["ios", "android"] as const) {
    const devices = state.devices
      .filter((device) => device.platform === platform)
      .toSorted((a, b) => Number(b.booted) - Number(a.booted) || a.name.localeCompare(b.name));
    if (devices.length > 0) groups.push({ platform, devices });
  }
  return groups;
}
