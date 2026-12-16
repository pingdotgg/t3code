import { resolveSavedUiLocale } from "../../i18n/locales";
import { msg, plural, part, getMessages, type M, useMessages } from "gt-react-native";
import {
  mergeUnseenConnectDevices,
  unseenConnectDevices,
} from "@t3tools/client-runtime/connect-device-notices";
import {
  AuthAccessWriteScope,
  type AuthConnectDevice,
  type AuthPairingLink,
  type EnvironmentId,
} from "@t3tools/contracts";
import { useEffect, useEffectEvent } from "react";
import { translateUi, type UiTranslator } from "@t3tools/shared/uiLocale";
import { Platform } from "react-native";

import * as Dialog from "../../components/ui/Dialog";

import { loadPreferences, updatePreferences } from "../../persistence/imperative";
import { authEnvironment } from "../../state/auth";
import { useEnvironments } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentsWithScope, usePreparedConnection } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { useUiTranslation } from "../../lib/useUiTranslation";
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
    (environment) => environment.connection.phase === "connected",
  );
  const managed = useEnvironmentsWithScope(connected, AuthAccessWriteScope);
  return (
    <>
      {connected
        .filter((environment) => managed.has(environment.environmentId))
        .map((environment) => (
          <EnvironmentConnectDevices
            key={environment.environmentId}
            environmentId={environment.environmentId}
            environmentLabel={environment.label}
            approvalSetting={environment.serverConfig?.settings.requireConnectDeviceApproval}
          />
        ))}
    </>
  );
}

function EnvironmentConnectDevices(props: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly approvalSetting: boolean | undefined;
}) {
  const prepared = usePreparedConnection(props.environmentId);
  // Strict Noise enrollment requires approval independently of the legacy host setting.
  const requiresApproval =
    props.approvalSetting === true ||
    (Platform.OS === "android" && prepared._tag === "Some" && prepared.value.transport === "noise");
  return (
    <>
      {requiresApproval ? (
        <EnvironmentApprovalWatcher
          environmentId={props.environmentId}
          environmentLabel={props.environmentLabel}
        />
      ) : null}
      {props.approvalSetting !== undefined &&
      (Platform.OS !== "android" || prepared._tag === "Some") ? (
        <NewConnectDeviceWatcher
          environmentId={props.environmentId}
          environmentLabel={props.environmentLabel}
          announce={!requiresApproval}
        />
      ) : null}
    </>
  );
}

interface NewDeviceNotice {
  /** Keys the queue; a later notice for the same host carries a newer watermark. */
  readonly pairingLinkId: string;
  readonly environmentId: EnvironmentId;
}

/** The latest device list per watched host, read when a notice shows so it names only unseen devices. */
const announcedHosts = new Map<
  EnvironmentId,
  {
    readonly label: string;
    readonly devices: ReadonlyArray<AuthConnectDevice>;
    readonly announce: boolean;
  }
>();

const loadSeenThrough = async () => {
  const preferences = await loadPreferences().catch(() => null);
  return preferences === null
    ? null
    : {
        seenThrough: preferences.connectDevicesSeenThrough ?? {},
        t: translateUi.bind(null, resolveSavedUiLocale(preferences.uiLanguage)),
      };
};

const markConnectDevicesSeen = (
  hosts: ReadonlyArray<{ readonly environmentId: EnvironmentId; readonly newest: number }>,
) =>
  updatePreferences((current) => ({
    connectDevicesSeenThrough: {
      ...current.connectDevicesSeenThrough,
      ...Object.fromEntries(
        hosts.map(({ environmentId, newest }) => [
          environmentId,
          Math.max(current.connectDevicesSeenThrough?.[environmentId] ?? 0, newest),
        ]),
      ),
    },
  })).catch(() => undefined);

// One alert covers every host, so a device that signed in to all of them is announced once.
// The notices still queued behind it then find nothing unseen and end without an alert.
const newDeviceNotices = createApprovalPromptQueue<NewDeviceNotice>((_notice, answer) => {
  void (async () => {
    const m = await getMessages();
    const seen = await loadSeenThrough();
    if (seen === null) return answer("done");
    const notice = mergeUnseenConnectDevices(
      [...announcedHosts].flatMap(([environmentId, host]) =>
        host.announce
          ? [
              {
                environmentId,
                label: host.label,
                ...unseenConnectDevices(host.devices, seen.seenThrough[environmentId]),
              },
            ]
          : [],
      ),
    );
    const [firstHost] = notice.hosts;
    const [firstDevice] = notice.devices.map(({ client: device }) =>
      describeConnectDevice(device, seen.t),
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
      notice.hosts.length === 1
        ? notice.devices.length === 1
          ? m(
              msg`${{ device: firstDevice }} connected through ${{ product: "T3 Connect" }}. If this was not you, remove it in Settings → Access in T3 Code on that computer.`,
            )
          : m(
              msg`${plural(
                { count: notice.devices.length },
                {
                  one: part`${{ count: notice.devices.length }} device`,
                  other: part`${{ count: notice.devices.length }} devices`,
                },
              )} connected through ${{ product: "T3 Connect" }}. If this was not you, remove them in Settings → Access in T3 Code on that computer.`,
            )
        : notice.devices.length === 1
          ? m(
              msg`${{ device: firstDevice }} connected through ${{ product: "T3 Connect" }}. If this was not you, remove it in Settings → Access in T3 Code on each computer.`,
            )
          : m(
              msg`${plural(
                { count: notice.devices.length },
                {
                  one: part`${{ count: notice.devices.length }} device`,
                  other: part`${{ count: notice.devices.length }} devices`,
                },
              )} connected through ${{ product: "T3 Connect" }}. If this was not you, remove them in Settings → Access in T3 Code on each computer.`,
            ),
      [
        {
          text: m(msg("OK")),
          onPress: () => {
            void markConnectDevicesSeen(notice.hosts).then(() => answer("done"));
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

  const check = useEffectEvent(
    async (current: ReadonlyArray<AuthConnectDevice>, shouldAnnounce: boolean) => {
      announcedHosts.set(props.environmentId, {
        label: props.environmentLabel,
        devices: current,
        announce: props.announce,
      });
      const seen = await loadSeenThrough();
      // The host went away while preferences loaded.
      if (seen === null || announcedHosts.get(props.environmentId)?.devices !== current) return;
      const seenThrough = seen.seenThrough[props.environmentId];
      const { unseen, newest } = unseenConnectDevices(current, seenThrough);
      if (!shouldAnnounce || unseen.length === 0) {
        if (seenThrough !== newest) {
          await markConnectDevicesSeen([{ environmentId: props.environmentId, newest }]);
        }
        return;
      }
      newDeviceNotices.offer([
        { pairingLinkId: `${props.environmentId}:${newest}`, environmentId: props.environmentId },
      ]);
    },
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a device this phone has not announced opens a native alert
  useEffect(() => {
    if (devices !== undefined) void check(devices, props.announce);
  }, [devices, props.announce]);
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
  readonly t: UiTranslator;
  readonly approve: () => Promise<ApprovalAnswer>;
  readonly deny: () => Promise<ApprovalAnswer>;
}

const watchedEnvironments = new Set<EnvironmentId>();

// One queue for every host: a second Android alert would replace an unanswered first one.
const approvalPrompts = createApprovalPromptQueue<QueuedApprovalPrompt>((prompt, answer) => {
  const { t } = prompt;
  const m = prompt.resolve;
  const respond = (action: () => Promise<ApprovalAnswer>, failure: string) => () =>
    void action().then((outcome) => {
      // A host that went away or lost access cannot be retried; let the next prompt show.
      if (outcome === "done" || !watchedEnvironments.has(prompt.environmentId)) {
        return answer("done");
      }
      if (outcome === "gone") {
        return Dialog.alert(
          t("Request no longer waiting"),
          t("It expired or was answered elsewhere."),
          [{ text: t("OK"), onPress: () => answer("done") }],
          { onDismiss: () => answer("done") },
        );
      }
      const retryIfWatched = () =>
        answer(watchedEnvironments.has(prompt.environmentId) ? "retry" : "done");
      Dialog.alert(
        t(failure),
        t("The request is still waiting. Try again."),
        [{ text: t("OK"), onPress: retryIfWatched }],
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

function EnvironmentApprovalWatcher(props: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
}) {
  const t = useUiTranslation();
  const m = useMessages();
  const access = useEnvironmentQuery(
    authEnvironment.accessChanges({ environmentId: props.environmentId, input: null }),
  );
  const approve = useAtomCommand(authEnvironment.approveConnectDevice, { reportFailure: false });
  const deny = useAtomCommand(authEnvironment.revokePairingLink, { reportFailure: false });
  const pairingLinks =
    access.data?.type === "snapshot" ? access.data.payload.pairingLinks : undefined;

  const offerPrompts = useEffectEvent((links: ReadonlyArray<AuthPairingLink>) => {
    const prompts = connectDeviceApprovalPrompts({
      environmentLabel: props.environmentLabel,
      pairingLinks: links,
      shownIds: approvalPrompts.known,
      t,
    });
    approvalPrompts.offer(
      prompts.map((prompt) => ({
        ...prompt,
        resolve: m,
        environmentId: props.environmentId,
        t,
        approve: () =>
          approve({
            environmentId: props.environmentId,
            input: { pairingLinkId: prompt.pairingLinkId },
          }).then((result) =>
            result._tag !== "Success" ? "failed" : result.value.approved ? "done" : "gone",
          ),
        deny: () =>
          deny({ environmentId: props.environmentId, input: { id: prompt.pairingLinkId } }).then(
            (result) =>
              result._tag !== "Success" ? "failed" : result.value.revoked ? "done" : "gone",
          ),
      })),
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
