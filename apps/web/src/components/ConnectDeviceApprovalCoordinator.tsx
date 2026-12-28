import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { useNavigate } from "@tanstack/react-router";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthAccessWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  answerConnectDevices,
  connectDeviceNotice,
  type ConnectDevicesAnswered,
  markConnectDevicesSeen,
  pruneConnectDevicesAnswered,
} from "@t3tools/client-runtime/connect-device-notices";
import { useAtomValue } from "@effect/atom-react";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as Schema from "effect/Schema";
import { useEffect, useRef, useState } from "react";
import { useMessages, getMessages, msg, plural, part } from "gt-react";

import { readLocalStorageValue, writeLocalStorageValue } from "../hooks/useLocalStorage";

import { appAtomRegistry } from "../rpc/atomRegistry";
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

let ownDeviceKey: Promise<string | null> | undefined;

const CONNECT_DEVICES_SEEN_KEY = "t3code:connect-devices-seen-through";
const ConnectDevicesSeenThrough = Schema.Record(Schema.String, Schema.Number);

const CONNECT_DEVICES_ANSWERED_KEY = "t3code:connect-devices-answered";
// Storage is read once and again only when a key arrives; another tab may have answered since.
let answeredDevices: ConnectDevicesAnswered | undefined;
const readAnswered = () =>
  (answeredDevices = readLocalStorageValue(
    CONNECT_DEVICES_ANSWERED_KEY,
    {},
    ConnectDevicesSeenThrough,
  ));
const updateAnswered = (update: (current: ConnectDevicesAnswered) => ConnectDevicesAnswered) =>
  writeLocalStorageValue(
    CONNECT_DEVICES_ANSWERED_KEY,
    (current) => (answeredDevices = update(current)),
    {},
    ConnectDevicesSeenThrough,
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
  const shown = useRef<{ toastId: string; renderedKey: string } | null>(null);
  const [ownKey, setOwnKey] = useState<string | null>();

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- opens, updates and closes an imperative toastManager toast to match devices this client has not announced
  useEffect(() => {
    const seen = readLocalStorageValue(CONNECT_DEVICES_SEEN_KEY, {}, ConnectDevicesSeenThrough);
    const watched = hosts.flatMap((host, index) => {
      const event = AsyncResult.getOrElse(access[index]!, () => null);
      // Older servers omit the list.
      const devices = event?.type === "snapshot" ? event.payload.connectDevices : undefined;
      return devices === undefined ? [] : [{ ...host, announce: !host.approvalRequired, devices }];
    });
    const markSeen = (
      targets: ReadonlyArray<{ readonly environmentId: EnvironmentId; readonly newest: number }>,
    ) =>
      writeLocalStorageValue(
        CONNECT_DEVICES_SEEN_KEY,
        (current) => markConnectDevicesSeen(current, targets),
        {},
        ConnectDevicesSeenThrough,
      );
    // Nothing is read from storage for a client that watches no T3 Connect host.
    const remembered = watched.length === 0 ? null : (answeredDevices ?? readAnswered());
    if (remembered !== null && pruneConnectDevicesAnswered(remembered, watched) !== remembered) {
      updateAnswered((current) => pruneConnectDevicesAnswered(current, watched));
    }
    const { quiet, ...notice } = connectDeviceNotice(watched, seen, ownKey ?? null, readAnswered);
    const answer = () => {
      markSeen(notice.hosts);
      updateAnswered((current) => answerConnectDevices(current, notice.hosts, watched));
    };
    if (quiet.length > 0) markSeen(quiet);
    // Only a notice waits for this client's own key, which is loaded once and only then.
    if (ownKey === undefined) {
      if (notice.devices.length > 0) {
        ownDeviceKey ??= authEnvironment.loadDeviceKey(appAtomRegistry);
        void ownDeviceKey.then(setOwnKey);
      }
      return;
    }
    const close = () => {
      if (shown.current) toastManager.close(shown.current.toastId);
      shown.current = null;
    };
    const [firstHost] = notice.hosts;
    const [firstDevice] = notice.devices;
    if (!firstHost || !firstDevice) return close();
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
          answer();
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
          answer();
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
              reportFailure(m(msg("Could not approve the device")), () =>
                approve({ environmentId, input: { pairingLinkId: id } }),
              ),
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
