import { useAtomValue } from "@effect/atom-react";
import { deviceRowKey } from "@t3tools/client-runtime/access-matrix";
import {
  acknowledgeApprovedConnectDevices,
  acknowledgeConnectDevices,
  connectDeviceArrivals,
  type ConnectDevicesSeen,
  mergeConnectDeviceArrivals,
  OWN_DEVICE_KEY_RETRY_DELAYS_MS,
  settleConnectDevices,
} from "@t3tools/client-runtime/connect-device-notices";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  AuthAccessWriteScope,
  type AuthConnectDevice,
  type AuthPairingLink,
} from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { msg, part, plural } from "gt-i18n";
import { Fragment, useEffect, useRef } from "react";

import { m } from "../../i18n/messages.ts";
import { openAppLink } from "../../navigation/rootNavigation.ts";
import { onAppStateChange } from "../../platform/deviceSignals.ts";
import { authEnvironment } from "../../state/auth.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { readPreferences, savePreferences } from "../../state/preferences.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { useEnvironmentScope } from "../../state/server.ts";
import { showAlert } from "../../ui/uikit.ts";
import { selectAllSettingsEnvironments } from "../settings/EnvironmentPicker.tsx";
import {
  type ConnectDeviceApprovalPrompt,
  connectDeviceApprovalPrompts,
  createApprovalPromptQueue,
  describeConnectDevice,
} from "./connectDeviceApproval.ts";

/**
 * apps/mobile's ConnectDeviceApprovalCoordinator: asks to approve T3 Connect devices waiting on
 * hosts that require it and this phone manages, and alerts on devices that got in on hosts that
 * do not.
 */
export function ConnectDeviceApprovalCoordinator() {
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  useEffect(
    () =>
      onAppStateChange((state) => {
        if (state !== "active" || !ownKeyDeferred || watchedHosts.size === 0) return;
        clearOwnKeyRetry();
        ownKeyRetryAttempts = 0;
        newDeviceNotices.offer([]);
      }),
    [],
  );
  const connected = [...presentations.entries()].flatMap(([environmentId, presentation]) =>
    presentation.connection.phase === "connected" && presentation.serverConfig != null
      ? [
          {
            environmentId,
            label: presentation.entry.target.label,
            approvalRequired:
              presentation.serverConfig.settings.requireConnectDeviceApproval === true,
          },
        ]
      : [],
  );
  return (
    <>
      {connected.map((environment) => (
        <ManagedHostWatchers
          key={environment.environmentId}
          environmentId={environment.environmentId}
          environmentLabel={environment.label}
          approvalRequired={environment.approvalRequired}
        />
      ))}
    </>
  );
}

function ManagedHostWatchers(props: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly approvalRequired: boolean;
}) {
  const managed = useEnvironmentScope(props.environmentId, AuthAccessWriteScope);
  if (!managed) return null;
  return (
    <Fragment>
      {props.approvalRequired ? (
        <EnvironmentApprovalWatcher
          environmentId={props.environmentId}
          environmentLabel={props.environmentLabel}
        />
      ) : null}
      <NewConnectDeviceWatcher
        environmentId={props.environmentId}
        environmentLabel={props.environmentLabel}
        approvalRequired={props.approvalRequired}
      />
    </Fragment>
  );
}

interface NewDeviceNotice {
  readonly pairingLinkId: string;
  readonly environmentId: EnvironmentId;
}

const watchedHosts = new Map<
  EnvironmentId,
  {
    readonly label: string;
    readonly environmentId: EnvironmentId;
    readonly approvalRequired: boolean;
    readonly devices: ReadonlyArray<AuthConnectDevice>;
  }
>();

const readSeen = (): ConnectDevicesSeen => {
  const preferences = readPreferences();
  return {
    seenThrough: preferences.connectDevicesSeenThrough,
    known: preferences.connectDevicesKnown,
  };
};

const writeSeen = ({ seenThrough, known }: ConnectDevicesSeen) =>
  savePreferences({ connectDevicesSeenThrough: seenThrough, connectDevicesKnown: known }).catch(
    () => undefined,
  );

const pendingManualApprovals = new Map<EnvironmentId, Set<string>>();

const applyPendingManualApprovals = async (
  hosts: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly devices: ReadonlyArray<AuthConnectDevice>;
  }>,
  seen: ConnectDevicesSeen,
): Promise<ConnectDevicesSeen> => {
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
  if (changed) await writeSeen(next);
  return next;
};

const recordManualApproval = async (
  environmentId: EnvironmentId,
  verificationCode: string,
): Promise<void> => {
  const codes = pendingManualApprovals.get(environmentId) ?? new Set<string>();
  codes.add(verificationCode);
  pendingManualApprovals.set(environmentId, codes);
  const current = watchedHosts.get(environmentId);
  if (!current) return;
  await applyPendingManualApprovals([current], readSeen());
};

let ownKeyRetryAttempts = 0;
let ownKeyRetryTimer: ReturnType<typeof setTimeout> | null = null;
let ownKeyDeferred = false;

const clearOwnKeyRetry = () => {
  if (ownKeyRetryTimer !== null) {
    clearTimeout(ownKeyRetryTimer);
    ownKeyRetryTimer = null;
  }
};

const scheduleOwnKeyRetry = () => {
  ownKeyDeferred = true;
  if (ownKeyRetryTimer !== null) return;
  const delay = OWN_DEVICE_KEY_RETRY_DELAYS_MS[ownKeyRetryAttempts];
  if (delay === undefined) return;
  ownKeyRetryAttempts += 1;
  ownKeyRetryTimer = setTimeout(() => {
    ownKeyRetryTimer = null;
    if (watchedHosts.size > 0) newDeviceNotices.offer([]);
  }, delay);
};

/** Loading the key can create it, so only a device about to be announced asks for it. */
const loadOwnDeviceKey = (): Promise<Option.Option<string | null>> => {
  if (AsyncResult.isFailure(appAtomRegistry.get(authEnvironment.deviceKeyResultAtom))) {
    appAtomRegistry.refresh(authEnvironment.deviceKeyResultAtom);
  }
  return Effect.runPromise(
    AtomRegistry.getResult(appAtomRegistry, authEnvironment.deviceKeyResultAtom, {
      suspendOnWaiting: true,
    }).pipe(
      Effect.asSome,
      Effect.catchCause(() => Effect.succeed(Option.none<string | null>())),
    ),
  );
};

const reviewDevices = (devices: ReadonlyArray<Pick<AuthConnectDevice, "proofKeyThumbprint">>) => {
  const [device, ...others] = devices;
  if (others.length > 0) selectAllSettingsEnvironments();
  openAppLink({
    kind: "settings",
    screen:
      device !== undefined && others.length === 0
        ? {
            name: "AccessClient",
            clientKey: deviceRowKey(device.proofKeyThumbprint),
            everywhere: true,
          }
        : { name: "Access" },
  });
};

// One alert covers every host, so a device that signed in to all of them is announced once.
// The notices still queued behind it then find nothing unseen and end without an alert.
const newDeviceNotices = createApprovalPromptQueue<NewDeviceNotice>((_notice, answer) => {
  void (async () => {
    const ownDeviceKey = await loadOwnDeviceKey();
    if (Option.isNone(ownDeviceKey)) {
      answer("later");
      scheduleOwnKeyRetry();
      return;
    }
    ownKeyDeferred = false;
    ownKeyRetryAttempts = 0;
    clearOwnKeyRetry();
    const watched = [...watchedHosts.values()];
    const seen = await applyPendingManualApprovals(watched, readSeen());
    const notice = mergeConnectDeviceArrivals(
      watched.map((host) => connectDeviceArrivals(host, seen)),
      seen,
      ownDeviceKey.value,
    );
    if (notice.quiet.length > 0) await writeSeen(settleConnectDevices(seen, notice.quiet));
    const [firstHost] = notice.hosts;
    const [firstDevice] = notice.devices.map(({ client: device }) => describeConnectDevice(device));
    if (!firstHost || firstDevice === undefined) return answer("done");
    const choice = await showAlert(
      notice.hosts.length === 1
        ? m(msg`New device signed in to ${{ environment: firstHost.label }}`)
        : m(
            msg`New device signed in to ${plural(
              { count: notice.hosts.length },
              {
                one: part`${{ count: notice.hosts.length }} environment`,
                other: part`${{ count: notice.hosts.length }} environments`,
              },
            )}`,
          ),
      notice.devices.length === 1
        ? m(
            msg`${{ device: firstDevice }} connected through ${{ product: "T3 Connect" }}. If this was not you, revoke it in Settings → Sharing & access.`,
          )
        : m(
            msg`${plural(
              { count: notice.devices.length },
              {
                one: part`${{ count: notice.devices.length }} device`,
                other: part`${{ count: notice.devices.length }} devices`,
              },
            )} connected through ${{ product: "T3 Connect" }}. If this was not you, revoke them in Settings → Sharing & access.`,
          ),
      [
        {
          title: m(msg({ context: "button, look at a device before deciding about it" })`Review`),
          style: "default",
        },
        { title: m(msg("OK")), style: "default" },
      ],
    );
    if (choice === 0 || choice === 1) {
      await writeSeen(acknowledgeConnectDevices(readSeen(), notice.hosts, watchedHosts));
      answer("done");
      if (choice === 0) reviewDevices(notice.devices);
    } else {
      answer("later");
    }
  })();
});

function NewConnectDeviceWatcher(props: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly approvalRequired: boolean;
}) {
  const accessResult = useAtomValue(
    authEnvironment.accessChanges({ environmentId: props.environmentId, input: null }),
  );
  const access = AsyncResult.getOrElse(accessResult, () => null);
  const devices = access?.type === "snapshot" ? access.payload.connectDevices : undefined;
  const latestRef = useRef({
    environmentId: props.environmentId,
    environmentLabel: props.environmentLabel,
    approvalRequired: props.approvalRequired,
  });
  useEffect(() => {
    latestRef.current = {
      environmentId: props.environmentId,
      environmentLabel: props.environmentLabel,
      approvalRequired: props.approvalRequired,
    };
  }, [props.environmentId, props.environmentLabel, props.approvalRequired]);

  useEffect(() => {
    if (devices === undefined) return;
    const { environmentId, environmentLabel } = latestRef.current;
    const approvalRequired = props.approvalRequired;
    void (async () => {
      const watched = { environmentId, label: environmentLabel, approvalRequired, devices };
      watchedHosts.set(environmentId, watched);
      const seen = await applyPendingManualApprovals([watched], readSeen());
      if (watchedHosts.get(environmentId) !== watched) return;
      const host = connectDeviceArrivals(watched, seen);
      if (approvalRequired || host.unseen.length === 0) {
        const { quiet } = mergeConnectDeviceArrivals([host], seen, null);
        if (quiet.length > 0) await writeSeen(settleConnectDevices(seen, quiet));
        return;
      }
      ownKeyRetryAttempts = 0;
      clearOwnKeyRetry();
      newDeviceNotices.offer([{ pairingLinkId: `${environmentId}:${host.newest}`, environmentId }]);
    })();
  }, [devices, props.approvalRequired]);

  useEffect(() => {
    const environmentId = props.environmentId;
    return () => {
      watchedHosts.delete(environmentId);
      pendingManualApprovals.delete(environmentId);
      newDeviceNotices.drop((notice) => notice.environmentId === environmentId);
      if (watchedHosts.size === 0) {
        ownKeyDeferred = false;
        ownKeyRetryAttempts = 0;
        clearOwnKeyRetry();
      }
    };
  }, [props.environmentId]);

  return null;
}

type ApprovalAnswer = "done" | "failed" | "gone";

interface QueuedApprovalPrompt extends ConnectDeviceApprovalPrompt {
  readonly environmentId: EnvironmentId;
  readonly approve: () => Promise<ApprovalAnswer>;
  readonly deny: () => Promise<ApprovalAnswer>;
}

const watchedEnvironments = new Set<EnvironmentId>();

const approvalPrompts = createApprovalPromptQueue<QueuedApprovalPrompt>((prompt, answer) => {
  void (async () => {
    const choice = await showAlert(prompt.title, prompt.message, [
      { title: m(msg("Deny")), style: "destructive" },
      { title: m(msg("Approve")), style: "default" },
    ]);
    if (choice !== 0 && choice !== 1) {
      answer("later");
      return;
    }
    const action = choice === 1 ? prompt.approve : prompt.deny;
    const failure =
      choice === 1 ? m(msg("Could not approve the device")) : m(msg("Could not deny the device"));
    const outcome = await action();
    if (outcome === "done" || !watchedEnvironments.has(prompt.environmentId)) {
      answer("done");
      return;
    }
    if (outcome === "gone") {
      await showAlert(
        m(msg("Request no longer waiting")),
        m(msg("It expired or was answered elsewhere.")),
        [{ title: m(msg("OK")), style: "default" }],
      );
      answer("done");
      return;
    }
    const retryChoice = await showAlert(
      failure,
      m(msg("The request is still waiting. Try again.")),
      [{ title: m(msg("OK")), style: "default" }],
    );
    if (retryChoice === 0) {
      answer(watchedEnvironments.has(prompt.environmentId) ? "retry" : "done");
    } else {
      answer("later");
    }
  })();
});

const queuedApprovalPrompt = (
  environmentId: EnvironmentId,
  prompt: ConnectDeviceApprovalPrompt,
): QueuedApprovalPrompt => ({
  ...prompt,
  environmentId,
  approve: () =>
    runAtomCommand(
      appAtomRegistry,
      authEnvironment.approveConnectDevice,
      { environmentId, input: { pairingLinkId: prompt.pairingLinkId } },
      { reportFailure: false },
    ).then(async (result) => {
      if (result._tag !== "Success") return "failed";
      if (!result.value.approved) return "gone";
      await recordManualApproval(environmentId, prompt.verificationCode);
      return "done";
    }),
  deny: () =>
    runAtomCommand(
      appAtomRegistry,
      authEnvironment.revokePairingLink,
      { environmentId, input: { id: prompt.pairingLinkId } },
      { reportFailure: false },
    ).then((result) =>
      result._tag !== "Success" ? "failed" : result.value.revoked ? "done" : "gone",
    ),
});

/**
 * Asks about one waiting device again, in the alert and queue that announced it. Only for the
 * hosts watched here: connected, requiring approval, and managed by this phone.
 */
export function reviewWaitingConnectDevice(input: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly pairingLinks: ReadonlyArray<AuthPairingLink>;
  readonly pairingLinkId: string;
}): void {
  if (!watchedEnvironments.has(input.environmentId)) return;
  const prompt = connectDeviceApprovalPrompts({ ...input, shownIds: new Set() }).find(
    ({ pairingLinkId }) => pairingLinkId === input.pairingLinkId,
  );
  if (prompt) approvalPrompts.open(queuedApprovalPrompt(input.environmentId, prompt));
}

function EnvironmentApprovalWatcher(props: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
}) {
  const accessResult = useAtomValue(
    authEnvironment.accessChanges({ environmentId: props.environmentId, input: null }),
  );
  const access = AsyncResult.getOrElse(accessResult, () => null);
  const pairingLinks = access?.type === "snapshot" ? access.payload.pairingLinks : undefined;
  const latestLabel = useRef(props.environmentLabel);
  useEffect(() => {
    latestLabel.current = props.environmentLabel;
  }, [props.environmentLabel]);

  useEffect(() => {
    const environmentId = props.environmentId;
    watchedEnvironments.add(environmentId);
    return () => {
      watchedEnvironments.delete(environmentId);
      approvalPrompts.drop((prompt) => prompt.environmentId === environmentId);
    };
  }, [props.environmentId]);

  useEffect(() => {
    if (pairingLinks === undefined) return;
    const environmentId = props.environmentId;
    const prompts = connectDeviceApprovalPrompts({
      environmentLabel: latestLabel.current,
      pairingLinks: pairingLinks as ReadonlyArray<AuthPairingLink>,
      shownIds: approvalPrompts.known,
    });
    approvalPrompts.offer(prompts.map((prompt) => queuedApprovalPrompt(environmentId, prompt)));
  }, [pairingLinks, props.environmentId]);

  return null;
}
