import { useMessages, getMessages, msg, plural, part, type M } from "gt-react-native";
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
import { Fragment, useEffect, useEffectEvent } from "react";
import { AppState } from "react-native";

import * as Dialog from "../../components/ui/Dialog";
import { rootNavigationRef, whenRootNavigationReady } from "../../lib/rootNavigation";
import { loadPreferences, type Preferences, updatePreferences } from "../../persistence/imperative";
import { appAtomRegistry } from "../../state/atom-registry";
import { authEnvironment } from "../../state/auth";
import { useEnvironments } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentsWithScope } from "../../state/session";
import { openSettings } from "../settings/settings-navigation";
import {
  type ConnectDeviceApprovalPrompt,
  connectDeviceApprovalPrompts,
  createApprovalPromptQueue,
  describeConnectDevice,
} from "./connectDeviceApproval";

/**
 * Asks to approve T3 Connect devices waiting on hosts that require it and this phone manages,
 * and tells it about devices that got in on hosts that do not.
 */
export function ConnectDeviceApprovalCoordinator() {
  const { environments } = useEnvironments();
  const connected = environments.filter(
    (environment) =>
      environment.connection.phase === "connected" && environment.serverConfig !== undefined,
  );
  const managed = useEnvironmentsWithScope(connected, AuthAccessWriteScope);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- retries a deferred own-device key lookup when the app returns to the foreground
  useEffect(() => {
    const subscription = AppState.addEventListener("change", (state) => {
      if (state !== "active" || !ownKeyDeferred || watchedHosts.size === 0) return;
      clearOwnKeyRetry();
      ownKeyRetryAttempts = 0;
      newDeviceNotices.offer([]);
    });
    return () => {
      subscription.remove();
    };
  }, []);
  return (
    <>
      {connected
        .filter((environment) => managed.has(environment.environmentId))
        .map((environment) => {
          const approvalRequired =
            environment.serverConfig?.settings.requireConnectDeviceApproval === true;
          return (
            <Fragment key={environment.environmentId}>
              {approvalRequired ? (
                <EnvironmentApprovalWatcher
                  environmentId={environment.environmentId}
                  environmentLabel={environment.label}
                />
              ) : null}
              <NewConnectDeviceWatcher
                environmentId={environment.environmentId}
                environmentLabel={environment.label}
                approvalRequired={approvalRequired}
              />
            </Fragment>
          );
        })}
    </>
  );
}

interface NewDeviceNotice {
  /** Keys the queue; a later notice for the same host carries a newer watermark. */
  readonly pairingLinkId: string;
  readonly environmentId: EnvironmentId;
}

/** The latest device list per watched host, read when a notice shows so it names only unseen devices. */
const watchedHosts = new Map<
  EnvironmentId,
  {
    readonly label: string;
    readonly environmentId: EnvironmentId;
    readonly approvalRequired: boolean;
    readonly devices: ReadonlyArray<AuthConnectDevice>;
  }
>();

const seenIn = (preferences: Preferences): ConnectDevicesSeen => ({
  seenThrough: preferences.connectDevicesSeenThrough ?? {},
  known: preferences.connectDevicesKnown ?? {},
});

const loadSeen = () => loadPreferences().then(seenIn, () => null);

const updateSeen = (update: (seen: ConnectDevicesSeen) => ConnectDevicesSeen) =>
  updatePreferences((current) => {
    const { seenThrough, known } = update(seenIn(current));
    return { connectDevicesSeenThrough: seenThrough, connectDevicesKnown: known };
  }).catch(() => undefined);

const pendingManualApprovals = new Map<EnvironmentId, Set<string>>();

const applyPendingManualApprovals = async (
  hosts: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly devices: ReadonlyArray<AuthConnectDevice>;
  }>,
  seen: ConnectDevicesSeen,
): Promise<ConnectDevicesSeen> => {
  let next = seen;
  const matchedByHost: Array<{
    readonly environmentId: EnvironmentId;
    readonly devices: ReadonlyArray<AuthConnectDevice>;
    readonly codes: ReadonlySet<string>;
  }> = [];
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
      matchedByHost.push({
        environmentId: host.environmentId,
        devices: host.devices,
        codes: new Set(applied.matchedCodes),
      });
    }
  }
  if (matchedByHost.length > 0) {
    await updateSeen((latest) =>
      matchedByHost.reduce(
        (current, entry) =>
          acknowledgeApprovedConnectDevices(
            current,
            entry.environmentId,
            entry.devices,
            entry.codes,
          ).seen,
        latest,
      ),
    );
  }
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
  const seen = await loadSeen();
  if (seen === null) return;
  await applyPendingManualApprovals([current], seen);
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
  whenRootNavigationReady(() => {
    if (device !== undefined && others.length === 0) {
      openSettings(rootNavigationRef, "SettingsAccessClient", {
        clientKey: deviceRowKey(device.proofKeyThumbprint),
        everywhere: true,
      });
    } else openSettings(rootNavigationRef, "SettingsAccess", { scope: "all" });
  });
};

// One alert covers every host, so a device that signed in to all of them is announced once.
// The notices still queued behind it then find nothing unseen and end without an alert.
const newDeviceNotices = createApprovalPromptQueue<NewDeviceNotice>((_notice, answer) => {
  void (async () => {
    const m = await getMessages();
    const ownDeviceKey = await loadOwnDeviceKey();
    if (Option.isNone(ownDeviceKey)) {
      answer("later");
      scheduleOwnKeyRetry();
      return;
    }
    ownKeyDeferred = false;
    ownKeyRetryAttempts = 0;
    clearOwnKeyRetry();
    const loadedSeen = await loadSeen();
    if (loadedSeen === null) return answer("done");
    const watched = [...watchedHosts.values()];
    const seen = await applyPendingManualApprovals(watched, loadedSeen);
    const notice = mergeConnectDeviceArrivals(
      watched.map((host) => connectDeviceArrivals(host, seen)),
      seen,
      ownDeviceKey.value,
    );
    if (notice.quiet.length > 0) {
      await updateSeen((current) => settleConnectDevices(current, notice.quiet));
    }
    const [firstHost] = notice.hosts;
    const [firstDevice] = notice.devices.map(({ client: device }) =>
      describeConnectDevice(device, m),
    );
    if (!firstHost || firstDevice === undefined) return answer("done");
    const acknowledge = () =>
      updateSeen((current) => acknowledgeConnectDevices(current, notice.hosts, watchedHosts));
    Dialog.alert(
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
          text: m(msg({ context: "button, look at a device before deciding about it" })`Review`),
          onPress: () => {
            void acknowledge().then(() => answer("done"));
            reviewDevices(notice.devices);
          },
        },
        {
          text: m(msg("OK")),
          onPress: () => {
            void acknowledge().then(() => answer("done"));
          },
        },
      ],
      // Another dialog took the screen; the notice shows again on the next update.
      { onDismiss: () => answer("later") },
    );
  })();
});

/** Devices approved by hand are already known, so only hosts that skip approval are announced. */
function NewConnectDeviceWatcher(props: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly approvalRequired: boolean;
}) {
  const access = useEnvironmentQuery(
    authEnvironment.watchedAccessChanges({ environmentId: props.environmentId, input: null }),
  );
  // Older servers omit the list.
  const devices = access.data?.type === "snapshot" ? access.data.payload.connectDevices : undefined;

  const check = useEffectEvent(
    async (current: ReadonlyArray<AuthConnectDevice>, approvalRequired: boolean) => {
      const { environmentId, environmentLabel: label } = props;
      const watched = { environmentId, label, approvalRequired, devices: current };
      watchedHosts.set(environmentId, watched);
      const loadedSeen = await loadSeen();
      // The host went away while preferences loaded.
      if (loadedSeen === null || watchedHosts.get(environmentId) !== watched) return;
      const seen = await applyPendingManualApprovals([watched], loadedSeen);
      if (watchedHosts.get(environmentId) !== watched) return;
      const host = connectDeviceArrivals(watched, seen);
      if (approvalRequired || host.unseen.length === 0) {
        const { quiet } = mergeConnectDeviceArrivals([host], seen, null);
        if (quiet.length > 0) await updateSeen((latest) => settleConnectDevices(latest, quiet));
        return;
      }
      ownKeyRetryAttempts = 0;
      clearOwnKeyRetry();
      newDeviceNotices.offer([{ pairingLinkId: `${environmentId}:${host.newest}`, environmentId }]);
    },
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a device this phone has not announced opens a native alert
  useEffect(() => {
    if (devices !== undefined) void check(devices, props.approvalRequired);
  }, [devices, props.approvalRequired]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- forgets this host and drops its queued notice when it goes away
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

/** "gone": the request expired or was answered elsewhere before this answer arrived. */
type ApprovalAnswer = "done" | "failed" | "gone";

interface QueuedApprovalPrompt extends ConnectDeviceApprovalPrompt {
  readonly resolve: M;
  readonly environmentId: EnvironmentId;
  readonly approve: () => Promise<ApprovalAnswer>;
  readonly deny: () => Promise<ApprovalAnswer>;
}

const watchedEnvironments = new Set<EnvironmentId>();

// One queue for every host: a second Android alert would replace an unanswered first one.
const approvalPrompts = createApprovalPromptQueue<QueuedApprovalPrompt>((prompt, answer) => {
  const m = prompt.resolve;
  const respond = (action: () => Promise<ApprovalAnswer>, failure: string) => () =>
    void action().then((outcome) => {
      // A host that went away or lost access cannot be retried; let the next prompt show.
      if (outcome === "done" || !watchedEnvironments.has(prompt.environmentId)) {
        return answer("done");
      }
      if (outcome === "gone") {
        return Dialog.alert(
          m(msg("Request no longer waiting")),
          m(msg("It expired or was answered elsewhere.")),
          [{ text: m(msg("OK")), onPress: () => answer("done") }],
          { onDismiss: () => answer("done") },
        );
      }
      const retryIfWatched = () =>
        answer(watchedEnvironments.has(prompt.environmentId) ? "retry" : "done");
      Dialog.alert(
        failure,
        m(msg("The request is still waiting. Try again.")),
        [{ text: m(msg("OK")), onPress: retryIfWatched }],
        // Another dialog took the screen; offer the request again on the next update.
        { onDismiss: () => answer("later") },
      );
    });
  Dialog.alert(
    prompt.title,
    prompt.message,
    [
      {
        text: m(msg("Deny")),
        onPress: respond(prompt.deny, m(msg("Could not deny the device"))),
      },
      {
        text: m(msg("Approve")),
        onPress: respond(prompt.approve, m(msg("Could not approve the device"))),
      },
    ],
    // Another dialog took the screen; offer the request again on the next update.
    { cancelable: false, onDismiss: () => answer("later") },
  );
});

const queuedApprovalPrompt = (
  environmentId: EnvironmentId,
  prompt: ConnectDeviceApprovalPrompt,
  resolve: M,
): QueuedApprovalPrompt => ({
  ...prompt,
  resolve,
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
export function reviewWaitingConnectDevice(
  input: {
    readonly environmentId: EnvironmentId;
    readonly environmentLabel: string;
    readonly pairingLinks: ReadonlyArray<AuthPairingLink>;
    readonly pairingLinkId: string;
  },
  resolve: M,
): void {
  if (!watchedEnvironments.has(input.environmentId)) return;
  const prompt = connectDeviceApprovalPrompts({ ...input, shownIds: new Set() }, resolve).find(
    ({ pairingLinkId }) => pairingLinkId === input.pairingLinkId,
  );
  if (prompt) approvalPrompts.open(queuedApprovalPrompt(input.environmentId, prompt, resolve));
}

function EnvironmentApprovalWatcher(props: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
}) {
  const m = useMessages();
  const access = useEnvironmentQuery(
    authEnvironment.watchedAccessChanges({ environmentId: props.environmentId, input: null }),
  );
  const pairingLinks =
    access.data?.type === "snapshot" ? access.data.payload.pairingLinks : undefined;

  const offerPrompts = useEffectEvent((links: ReadonlyArray<AuthPairingLink>) => {
    const prompts = connectDeviceApprovalPrompts(
      {
        environmentLabel: props.environmentLabel,
        pairingLinks: links,
        shownIds: approvalPrompts.known,
      },
      m,
    );
    approvalPrompts.offer(
      prompts.map((prompt) => queuedApprovalPrompt(props.environmentId, prompt, m)),
    );
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers this host with the module-level prompt queue and drops its prompts when it goes away
  useEffect(() => {
    const environmentId = props.environmentId;
    watchedEnvironments.add(environmentId);
    return () => {
      watchedEnvironments.delete(environmentId);
      approvalPrompts.drop((prompt) => prompt.environmentId === environmentId);
    };
  }, [props.environmentId]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a new request on the access stream opens a native alert
  useEffect(() => {
    if (pairingLinks !== undefined) offerPrompts(pairingLinks);
  }, [pairingLinks]);

  return null;
}
