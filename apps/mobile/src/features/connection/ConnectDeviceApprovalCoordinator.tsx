import { useMessages, getMessages, msg, plural, part, type M } from "gt-react-native";
import { deviceRowKey } from "@t3tools/client-runtime/access-matrix";
import {
  answerConnectDevices,
  connectDeviceNotice,
  markConnectDevicesSeen as advanceConnectDevicesSeen,
  pruneConnectDevicesAnswered,
  unseenConnectDevices,
  type WatchedConnectHost,
} from "@t3tools/client-runtime/connect-device-notices";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  AuthAccessWriteScope,
  type AuthConnectDevice,
  type AuthPairingLink,
} from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { Fragment, useEffect, useEffectEvent } from "react";

import * as Dialog from "../../components/ui/Dialog";
import { rootNavigationRef, whenRootNavigationReady } from "../../lib/rootNavigation";
import { loadPreferences, updatePreferences } from "../../persistence/imperative";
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
                announce={!approvalRequired}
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

interface WatchedHost extends WatchedConnectHost {
  readonly environmentId: EnvironmentId;
  readonly label: string;
}

/** The latest device list per watched host, read when a notice shows so it names only unseen devices. */
const announcedHosts = new Map<EnvironmentId, WatchedHost>();

let ownDeviceKey: Promise<string | null> | undefined;
const loadOwnDeviceKey = () => (ownDeviceKey ??= authEnvironment.loadDeviceKey(appAtomRegistry));

const loadNoticeState = async () => {
  const preferences = await loadPreferences().catch(() => null);
  return preferences === null
    ? null
    : {
        seen: preferences.connectDevicesSeenThrough ?? {},
        answered: preferences.connectDevicesAnswered ?? {},
      };
};

type NewestHosts = ReadonlyArray<{
  readonly environmentId: EnvironmentId;
  readonly newest: number;
}>;

const markConnectDevicesSeen = (hosts: NewestHosts) =>
  updatePreferences((current) => ({
    connectDevicesSeenThrough: advanceConnectDevicesSeen(
      current.connectDevicesSeenThrough ?? {},
      hosts,
    ),
  })).catch(() => undefined);

const answerNewDeviceNotice = (hosts: Parameters<typeof answerConnectDevices>[1] & NewestHosts) =>
  updatePreferences((current) => ({
    connectDevicesSeenThrough: advanceConnectDevicesSeen(
      current.connectDevicesSeenThrough ?? {},
      hosts,
    ),
    connectDevicesAnswered: answerConnectDevices(current.connectDevicesAnswered ?? {}, hosts, [
      ...announcedHosts.values(),
    ]),
  })).catch(() => undefined);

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
    const stored = await loadNoticeState();
    if (stored === null) return answer("done");
    const { quiet, ...notice } = connectDeviceNotice(
      [...announcedHosts.values()],
      stored.seen,
      await loadOwnDeviceKey(),
      () => stored.answered,
    );
    if (quiet.length > 0) void markConnectDevicesSeen(quiet);
    const [firstHost] = notice.hosts;
    const [firstDevice] = notice.devices.map(({ client: device }) =>
      describeConnectDevice(device, m),
    );
    if (!firstHost || firstDevice === undefined) return answer("done");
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
            void answerNewDeviceNotice(notice.hosts).then(() => answer("done"));
            reviewDevices(notice.devices);
          },
        },
        {
          text: m(msg("OK")),
          onPress: () => {
            void answerNewDeviceNotice(notice.hosts).then(() => answer("done"));
          },
        },
      ],
      // Another dialog took the screen; the notice shows again on the next update.
      { onDismiss: () => answer("later") },
    );
  })();
});

/** Devices approved by hand are already known, so only `announce` hosts that skip approval. */
function NewConnectDeviceWatcher(props: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly announce: boolean;
}) {
  const access = useEnvironmentQuery(
    authEnvironment.accessChanges({ environmentId: props.environmentId, input: null }),
  );
  // Older servers omit the list.
  const devices = access.data?.type === "snapshot" ? access.data.payload.connectDevices : undefined;

  const check = useEffectEvent(async (current: ReadonlyArray<AuthConnectDevice>) => {
    announcedHosts.set(props.environmentId, {
      environmentId: props.environmentId,
      label: props.environmentLabel,
      announce: props.announce,
      devices: current,
    });
    const stored = await loadNoticeState();
    const host = announcedHosts.get(props.environmentId);
    // The host went away while preferences loaded.
    if (stored === null || host?.devices !== current) return;
    const { seen, answered } = stored;
    if (pruneConnectDevicesAnswered(answered, [host]) !== answered) {
      void updatePreferences((latest) => ({
        connectDevicesAnswered: pruneConnectDevicesAnswered(latest.connectDevicesAnswered ?? {}, [
          host,
        ]),
      })).catch(() => undefined);
    }
    const seenThrough = seen[props.environmentId];
    const { unseen, newest } = unseenConnectDevices(current, seenThrough);
    if (!props.announce || unseen.length === 0) {
      if (seenThrough !== newest) {
        await markConnectDevicesSeen([{ environmentId: props.environmentId, newest }]);
      }
      return;
    }
    // Rare from here on: only a key that arrived waits for this client's own key.
    const ownKey = await loadOwnDeviceKey();
    if (announcedHosts.get(props.environmentId)?.devices !== current) return;
    const { quiet } = connectDeviceNotice(
      [...announcedHosts.values()],
      seen,
      ownKey,
      () => answered,
    );
    const known = quiet.find((host) => host.environmentId === props.environmentId);
    if (known !== undefined) {
      await markConnectDevicesSeen([known]);
      return;
    }
    newDeviceNotices.offer([
      { pairingLinkId: `${props.environmentId}:${newest}`, environmentId: props.environmentId },
    ]);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a device this phone has not announced opens a native alert
  useEffect(() => {
    if (devices !== undefined) void check(devices);
  }, [devices]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- forgets this host and drops its queued notice when it goes away
  useEffect(() => {
    const environmentId = props.environmentId;
    return () => {
      announcedHosts.delete(environmentId);
      newDeviceNotices.drop((notice) => notice.environmentId === environmentId);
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
    ).then((result) =>
      result._tag !== "Success" ? "failed" : result.value.approved ? "done" : "gone",
    ),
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
    authEnvironment.accessChanges({ environmentId: props.environmentId, input: null }),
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
