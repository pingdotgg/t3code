import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { useNavigate } from "@tanstack/react-router";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthAccessWriteScope, type AuthConnectDevice } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  acknowledgeApprovedConnectDevices,
  acknowledgeConnectDevices,
  connectDeviceArrivals,
  type ConnectDevicesSeen,
  mergeConnectDeviceArrivals,
  OWN_DEVICE_KEY_RETRY_DELAYS_MS,
  settleConnectDevices,
} from "@t3tools/client-runtime/connect-device-notices";
import { useAtomRefresh, useAtomSet, useAtomValue } from "@effect/atom-react";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as Schema from "effect/Schema";
import { useEffect, useRef, useState } from "react";
import { useMessages, getMessages, msg, plural, part } from "gt-react";

import { readLocalStorageValue, writeLocalStorageValue } from "../hooks/useLocalStorage";

import { authEnvironment } from "../state/auth";
import { environmentAtomList, environmentIdsKey } from "../state/environmentAtomList";
import { environmentPresentations } from "../state/presentation";
import { useEnvironmentQuery } from "../state/query";
import { useEnvironmentsWithScope } from "../state/session";
import { useAtomCommand } from "../state/use-atom-command";
import { describeConnectDeviceClient } from "./settings/ConnectionsSettings.logic";
import { toastManager } from "./ui/toast";
import { stackedThreadToast } from "./ui/toastHelpers";

const accessChangesAtom = environmentAtomList("web-connect-device-access", (environmentId) =>
  authEnvironment.accessChanges({ environmentId, input: null }),
);

interface ManagedHost {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly approvalRequired: boolean;
}

const connectedManagedHostsAtom = Atom.make((get) => {
  const next: Array<ManagedHost> = [];
  for (const [environmentId, presentation] of get(environmentPresentations.presentationsAtom)) {
    if (presentation.connection.phase !== "connected" || !presentation.serverConfig) {
      continue;
    }
    next.push({
      environmentId,
      label: presentation.entry.target.label,
      approvalRequired: presentation.serverConfig.settings.requireConnectDeviceApproval,
    });
  }
  const previous = Option.getOrNull(get.self<ReadonlyArray<ManagedHost>>());
  if (
    previous !== null &&
    previous.length === next.length &&
    next.every(
      (host, index) =>
        host.environmentId === previous[index]!.environmentId &&
        host.label === previous[index]!.label &&
        host.approvalRequired === previous[index]!.approvalRequired,
    )
  ) {
    return previous;
  }
  return next;
}).pipe(Atom.withLabel("web-connect-device-managed-hosts"));

/**
 * Asks whoever can approve to look at T3 Connect devices waiting on an environment, and tells
 * them about devices that got in without approval.
 */
export function ConnectDeviceApprovalCoordinator() {
  const connected = useAtomValue(connectedManagedHostsAtom);
  const managed = useEnvironmentsWithScope(connected, AuthAccessWriteScope);
  const hosts = connected.filter((host) => managed.has(host.environmentId));
  return (
    <>
      {hosts.map((host) =>
        host.approvalRequired ? (
          <ConnectDeviceRequestToasts
            key={host.environmentId}
            environmentId={host.environmentId}
            environmentLabel={host.label}
          />
        ) : null,
      )}
      <NewConnectDeviceToast hosts={hosts} />
    </>
  );
}

const CONNECT_DEVICES_SEEN_KEY = "t3code:connect-devices-seen-through";
const ConnectDevicesSeenThrough = Schema.Record(Schema.String, Schema.Number);
const CONNECT_DEVICES_KNOWN_KEY = "t3code:connect-devices-known";
const ConnectDevicesKnown = Schema.Record(
  Schema.String,
  Schema.Record(Schema.String, Schema.Boolean),
);

const readSeen = (): ConnectDevicesSeen => ({
  seenThrough: readLocalStorageValue(CONNECT_DEVICES_SEEN_KEY, {}, ConnectDevicesSeenThrough),
  known: readLocalStorageValue(CONNECT_DEVICES_KNOWN_KEY, {}, ConnectDevicesKnown),
});

const writeSeen = ({ seenThrough, known }: ConnectDevicesSeen) => {
  writeLocalStorageValue(CONNECT_DEVICES_SEEN_KEY, seenThrough, {}, ConnectDevicesSeenThrough);
  writeLocalStorageValue(CONNECT_DEVICES_KNOWN_KEY, known, {}, ConnectDevicesKnown);
};

const pendingManualApprovals = new Map<EnvironmentId, Set<string>>();
const manualApprovalListeners = new Set<() => void>();

/** Remembers a device code manually approved on a host so its key counts as known across hosts. */
export function recordManualConnectDeviceApproval(
  environmentId: EnvironmentId,
  verificationCode: string,
): void {
  const codes = pendingManualApprovals.get(environmentId) ?? new Set<string>();
  codes.add(verificationCode);
  pendingManualApprovals.set(environmentId, codes);
  for (const notify of manualApprovalListeners) notify();
}

const applyPendingManualApprovals = (
  seen: ConnectDevicesSeen,
  hosts: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly devices: ReadonlyArray<AuthConnectDevice>;
  }>,
): { readonly seen: ConnectDevicesSeen; readonly changed: boolean } => {
  let next = seen;
  let changed = false;
  for (const host of hosts) {
    const codes = pendingManualApprovals.get(host.environmentId);
    if (!codes || codes.size === 0) continue;
    const applied = acknowledgeApprovedConnectDevices(
      next,
      host.environmentId,
      host.devices,
      codes,
    );
    if (applied.matchedCodes.length === 0) continue;
    for (const code of applied.matchedCodes) codes.delete(code);
    if (codes.size === 0) pendingManualApprovals.delete(host.environmentId);
    if (applied.seen !== next) {
      next = applied.seen;
      changed = true;
    }
  }
  return { seen: next, changed };
};

// Loading the key can create it, so only a device about to be announced asks for it.
const deviceKeyNeededAtom = Atom.make(false);
const neededDeviceKeyAtom = Atom.make((get) =>
  get(deviceKeyNeededAtom)
    ? get(authEnvironment.deviceKeyResultAtom)
    : AsyncResult.initial<string | null>(),
);

/**
 * One toast for every new device, however many environments it signed in to. Devices approved
 * by hand are already known, so hosts that require approval only move their watermark.
 */
function NewConnectDeviceToast({ hosts }: { readonly hosts: ReadonlyArray<ManagedHost> }) {
  const m = useMessages();
  const navigate = useNavigate();
  const access = useAtomValue(
    accessChangesAtom(environmentIdsKey(hosts.map((host) => host.environmentId))),
  );
  const ownDeviceKey = useAtomValue(neededDeviceKeyAtom);
  const setDeviceKeyNeeded = useAtomSet(deviceKeyNeededAtom);
  const refreshDeviceKey = useAtomRefresh(authEnvironment.deviceKeyResultAtom);
  const [, setManualApprovalVersion] = useState(0);
  const settledLists = useRef(new WeakSet<ReadonlyArray<AuthConnectDevice>>());
  const failedLists = useRef(new WeakSet<ReadonlyArray<AuthConnectDevice>>());
  const ownDeviceKeyRef = useRef(ownDeviceKey);
  const needsOwnKeyRef = useRef(false);
  const retryState = useRef<{ attempts: number; timer: ReturnType<typeof setTimeout> | null }>({
    attempts: 0,
    timer: null,
  });
  const shown = useRef<{ toastId: string; renderedKey: string } | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- re-runs notice evaluation after a manual approval in this window
  useEffect(() => {
    const notify = () => {
      settledLists.current = new WeakSet();
      setManualApprovalVersion((version) => version + 1);
    };
    manualApprovalListeners.add(notify);
    return () => {
      manualApprovalListeners.delete(notify);
    };
  }, []);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- retries a failed own-device key lookup when the tab becomes visible and clears pending timers on unmount
  useEffect(() => {
    const clearRetryTimer = () => {
      if (retryState.current.timer !== null) {
        clearTimeout(retryState.current.timer);
        retryState.current.timer = null;
      }
    };
    const onVisibilityChange = () => {
      if (document.visibilityState !== "visible") return;
      if (!needsOwnKeyRef.current) return;
      const currentKey = ownDeviceKeyRef.current;
      if (!AsyncResult.isFailure(currentKey) || currentKey.waiting) return;
      clearRetryTimer();
      retryState.current.attempts = 0;
      refreshDeviceKey();
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      clearRetryTimer();
    };
  }, [refreshDeviceKey]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- opens, updates and closes an imperative toastManager toast to match devices this client has not announced
  useEffect(() => {
    ownDeviceKeyRef.current = ownDeviceKey;
    const clearRetryTimer = () => {
      if (retryState.current.timer !== null) {
        clearTimeout(retryState.current.timer);
        retryState.current.timer = null;
      }
    };
    if (AsyncResult.isSuccess(ownDeviceKey)) {
      needsOwnKeyRef.current = false;
      clearRetryTimer();
      retryState.current.attempts = 0;
    }
    const close = () => {
      if (shown.current) toastManager.close(shown.current.toastId);
      shown.current = null;
    };
    const watched = hosts.flatMap((host, index) => {
      const event = AsyncResult.getOrElse(access[index]!, () => null);
      // Older servers omit the list.
      const devices = event?.type === "snapshot" ? event.payload.connectDevices : undefined;
      return devices === undefined ? [] : [{ ...host, devices }];
    });
    // Session changes keep the same device list, and a settled list has nothing left to save.
    if (
      watched.every(
        ({ environmentId, devices }) =>
          settledLists.current.has(devices) &&
          (pendingManualApprovals.get(environmentId)?.size ?? 0) === 0,
      )
    ) {
      needsOwnKeyRef.current = false;
      return close();
    }
    let seen = readSeen();
    const manual = applyPendingManualApprovals(seen, watched);
    if (manual.changed) {
      seen = manual.seen;
      writeSeen(seen);
    }
    const arrivals = watched.map((host) => connectDeviceArrivals(host, seen));
    const needsOwnKey = arrivals.some((host) => !host.approvalRequired && host.unseen.length > 0);
    needsOwnKeyRef.current = needsOwnKey;
    if (!AsyncResult.isSuccess(ownDeviceKey) && needsOwnKey) {
      const readyToSettle = arrivals.filter(
        (host) => host.approvalRequired || host.unseen.length === 0,
      );
      if (readyToSettle.length > 0) {
        const { quiet } = mergeConnectDeviceArrivals(readyToSettle, seen, null);
        if (quiet.length > 0) {
          seen = settleConnectDevices(seen, quiet);
          writeSeen(seen);
        }
      }
      if (AsyncResult.isInitial(ownDeviceKey)) {
        setDeviceKeyNeeded(true);
      } else if (AsyncResult.isFailure(ownDeviceKey) && !ownDeviceKey.waiting) {
        if (!watched.every(({ devices }) => failedLists.current.has(devices))) {
          retryState.current.attempts = 0;
          for (const { devices } of watched) failedLists.current.add(devices);
        }
        if (retryState.current.timer === null) {
          const delay = OWN_DEVICE_KEY_RETRY_DELAYS_MS[retryState.current.attempts];
          if (delay !== undefined) {
            retryState.current.attempts += 1;
            retryState.current.timer = setTimeout(() => {
              retryState.current.timer = null;
              refreshDeviceKey();
            }, delay);
          }
        }
      }
      return;
    }
    const notice = mergeConnectDeviceArrivals(
      arrivals,
      seen,
      AsyncResult.getOrElse(ownDeviceKey, () => null),
    );
    if (notice.quiet.length > 0) writeSeen(settleConnectDevices(seen, notice.quiet));
    const markSeen = () => writeSeen(acknowledgeConnectDevices(readSeen(), notice.hosts));
    const [firstHost] = notice.hosts;
    const [firstDevice] = notice.devices;
    if (!firstHost || !firstDevice) {
      for (const { devices } of watched) settledLists.current.add(devices);
      return close();
    }
    const device = describeConnectDeviceClient(firstDevice, m);
    // The watermark is part of the key: Dismiss and Review save the one they were built with.
    // So is the device text: a reconnect can change a known device's details.
    const renderedKey = [
      ...notice.hosts.map((host) => `${host.environmentId}:${host.newest}`),
      ...notice.devices.map(({ proofKeyThumbprint }) => proofKeyThumbprint),
      device,
    ].join(",");
    if (shown.current?.renderedKey === renderedKey) return;
    const options = stackedThreadToast({
      type: "warning",
      title:
        notice.hosts.length === 1
          ? m(msg`New device signed in to ${{ environmentLabel: firstHost.label }}`)
          : m(
              msg`New device signed in to ${plural(
                { count: notice.hosts.length },
                {
                  one: part`${{ count: notice.hosts.length }} environment`,
                  other: part`${{ count: notice.hosts.length }} environments`,
                },
              )}`,
            ),
      description:
        notice.devices.length === 1
          ? m(
              msg`${{ device }} connected through ${{ product: "T3 Connect" }}. Not you? Review it.`,
            )
          : m(
              msg`${plural(
                { count: notice.devices.length },
                {
                  one: part`${{ count: notice.devices.length }} device`,
                  other: part`${{ count: notice.devices.length }} devices`,
                },
              )} connected through ${{ product: "T3 Connect" }}. Not you? Review them.`,
            ),
      timeout: 0,
      actionProps: {
        children: m(msg({ context: "verb, opens the device in settings" })`Review`),
        onClick: () => {
          markSeen();
          close();
          void navigate({
            to: "/settings/access",
            search: { machine: firstHost.environmentId },
          });
        },
      },
      data: {
        hideCopyButton: true,
        onClose: () => {
          markSeen();
          // A dismissed toast is gone, so the next unseen device needs a new one.
          if (shown.current?.renderedKey === renderedKey) shown.current = null;
        },
      },
    });
    if (shown.current) {
      toastManager.update(shown.current.toastId, options);
      shown.current = { toastId: shown.current.toastId, renderedKey };
    } else {
      shown.current = { toastId: toastManager.add(options), renderedKey };
    }
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- closes the imperative toast when the coordinator goes away
  useEffect(
    () => () => {
      if (shown.current) toastManager.close(shown.current.toastId);
    },
    [],
  );

  return null;
}

/** Reports a failed command and says whether it failed, so its request can be offered again. */
async function reportFailure(
  title: string,
  action: () => Promise<AtomCommandResult<unknown, unknown>>,
): Promise<boolean> {
  const m = await getMessages();
  const result = await action();
  if (result._tag !== "Failure") return false;
  if (!isAtomCommandInterrupted(result)) {
    const error = squashAtomCommandFailure(result);
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title,
        description: thrownErrorMessage(error, m) ?? m(msg("An error occurred.")),
      }),
    );
  }
  return true;
}

function ConnectDeviceRequestToasts({
  environmentId,
  environmentLabel,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
}) {
  const m = useMessages();
  const navigate = useNavigate();
  const access = useEnvironmentQuery(authEnvironment.accessChanges({ environmentId, input: null }));
  const approve = useAtomCommand(authEnvironment.approveConnectDevice, { reportFailure: false });
  const deny = useAtomCommand(authEnvironment.revokePairingLink, { reportFailure: false });
  const toasts = useRef(new Map<string, { toastId: string; renderedKey: string }>());
  const [, setRetryGeneration] = useState(0);
  // A failed approve or deny forgets its toast and re-renders, so the request is offered again.
  const settle = async (id: string, failed: Promise<boolean>) => {
    if (!(await failed)) return;
    toasts.current.delete(id);
    setRetryGeneration((generation) => generation + 1);
  };

  const requests =
    access.data?.type === "snapshot"
      ? access.data.payload.pairingLinks.flatMap((link) =>
          link.connectDeviceRequest
            ? [{ id: link.id, request: link.connectDeviceRequest, expiresAt: link.expiresAt }]
            : [],
        )
      : null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- opens, updates and closes imperative toastManager toasts to match the pending requests
  useEffect(() => {
    if (requests === null) return;
    // The server publishes no event when a request expires, so the toast ends itself then.
    const now = Date.now();
    const live = requests.flatMap((entry) => {
      const remainingMs = DateTime.toEpochMillis(entry.expiresAt) - now;
      return remainingMs > 0 ? [{ ...entry, remainingMs }] : [];
    });
    const pendingIds = new Set(live.map(({ id }) => id));
    for (const [id, tracked] of toasts.current) {
      if (pendingIds.has(id)) continue;
      toastManager.close(tracked.toastId);
      toasts.current.delete(id);
    }
    for (const { id, request, remainingMs } of live) {
      const device = describeConnectDeviceClient(request, m);
      const renderedKey = `${request.verificationCode}:${device}`;
      const tracked = toasts.current.get(id);
      if (tracked?.renderedKey === renderedKey) continue;
      const close = () => {
        const current = toasts.current.get(id);
        if (current) toastManager.close(current.toastId);
      };
      const options = stackedThreadToast({
        type: "info",
        title: m(msg`A device wants to connect to ${{ environmentLabel }}`),
        description: m(
          msg`${{ device }}. Approve only if it shows code ${{ code: request.verificationCode }}.`,
        ),
        timeout: remainingMs,
        actionProps: {
          children: m(msg("Approve")),
          onClick: () => {
            close();
            void settle(
              id,
              reportFailure(m(msg("Could not approve the device")), async () => {
                const result = await approve({ environmentId, input: { pairingLinkId: id } });
                if (result._tag === "Success" && result.value.approved) {
                  recordManualConnectDeviceApproval(environmentId, request.verificationCode);
                }
                return result;
              }),
            );
          },
        },
        data: {
          hideCopyButton: true,
          secondaryActionProps: {
            children: m(msg("Deny")),
            onClick: () => {
              close();
              void settle(
                id,
                reportFailure(m(msg("Could not deny the device")), () =>
                  deny({ environmentId, input: { id } }),
                ),
              );
            },
          },
          additionalActions: [
            {
              id: "review",
              props: {
                children: m(msg({ context: "verb, opens the device in settings" })`Review`),
                onClick: () =>
                  void navigate({ to: "/settings/access", search: { machine: environmentId } }),
              },
            },
          ],
        },
      });
      if (tracked) {
        toastManager.update(tracked.toastId, options);
        toasts.current.set(id, { toastId: tracked.toastId, renderedKey });
      } else {
        toasts.current.set(id, { toastId: toastManager.add(options), renderedKey });
      }
    }
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- closes this environment's imperative toasts when it stops needing approval
  useEffect(() => {
    const tracked = toasts.current;
    return () => {
      for (const { toastId } of tracked.values()) toastManager.close(toastId);
      tracked.clear();
    };
  }, []);

  return null;
}
