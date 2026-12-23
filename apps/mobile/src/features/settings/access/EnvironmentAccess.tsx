import { useNavigation } from "@react-navigation/native";
import {
  accessFailureMessage,
  waitingConnectDevices,
  waitingDevicesNote,
} from "@t3tools/client-runtime/access-matrix";
import { toServerClock } from "@t3tools/client-runtime/clock";
import {
  type AccessClientSession,
  type AccessPairingLink,
  accessScopeCountLabel,
  canRevokeOtherClients,
  clientSessionDetails,
  clientSessionDeviceType,
  clientSessionName,
  clientSessionStatus,
  listedPairingLinks,
  pairingLinkStateLabel,
  revokeClientConsequence,
  revokedOtherClientsMessage,
  revokeOtherClientsConsequence,
  togglePairingLinkExpanded,
} from "@t3tools/client-runtime/environment-access";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthAccessWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { type Msg, T, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../../components/ui/AppText";
import * as Dialog from "../../../components/ui/Dialog";
import { ListActionRow } from "../../../components/ui/ListActionRow";
import { ListRow } from "../../../components/ui/ListRow";
import { authEnvironment } from "../../../state/auth";
import { readEnvironmentScope } from "../../../state/session";
import { useAtomCommand } from "../../../state/use-atom-command";
import { useNowMinuteMs } from "../../../lib/clock";
import { useVisibleSecondClock } from "../../threads/use-visible-second-clock";
import { SettingsSection } from "../components/SettingsSection";
import { reviewWaitingConnectDevice } from "../../connection/ConnectDeviceApprovalCoordinator";
import { MatrixListRow } from "../components/EnvironmentMatrix";
import { AccessRow } from "./AccessRow";
import { CLIENT_ICONS } from "./accessClients";
import { SessionPermissions } from "./SessionPermissions";
import { useEnvironmentAccess } from "./useEnvironmentAccess";

const formatTimestamp = (iso: string) =>
  new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

/** Who can reach one environment, pairing links for more, and what this phone may do there. */
export function EnvironmentAccess({
  environmentId,
  labelled,
}: {
  readonly environmentId: EnvironmentId;
  readonly labelled: boolean;
}) {
  const gt = useGT();
  const messages = useMessages();
  const navigation = useNavigation();
  const access = useEnvironmentAccess(environmentId);
  const revokePairingLink = useAtomCommand(authEnvironment.revokePairingLink, {
    reportFailure: false,
  });
  const revokeClient = useAtomCommand(authEnvironment.revokeClient, { reportFailure: false });
  const revokeOtherClients = useAtomCommand(authEnvironment.revokeOtherClients, {
    reportFailure: false,
  });
  const [revoking, setRevoking] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  if (access.presentation === null) {
    return (
      <Text className="px-2 text-base text-foreground-muted">
        <T>This environment is no longer saved on this device.</T>
      </Text>
    );
  }

  const { lists } = access;
  const { label } = access.presentation.entry.target;
  const revoke = async <A,>(
    id: string,
    failureTitle: string,
    run: () => Promise<AtomCommandResult<A, unknown>>,
    onDone?: (value: A) => void,
  ) => {
    if (revoking !== null || !readEnvironmentScope(environmentId, AuthAccessWriteScope)) return;
    setRevoking(id);
    setNotice(null);
    const result = await run();
    setRevoking(null);
    if (result._tag === "Success") onDone?.(result.value);
    else if (!isAtomCommandInterrupted(result)) {
      Dialog.alert(
        failureTitle,
        accessFailureMessage(squashAtomCommandFailure(result), label, messages) ??
          gt`The action could not be completed. Try again.`,
      );
    }
  };
  const confirmRevokeLink = (link: AccessPairingLink) =>
    void Dialog.confirm({
      title: gt`Revoke ${{ name: link.label ?? gt`Pairing link` }}?`,
      message: gt`Nobody can pair with this link anymore.`,
      confirmText: gt`Revoke`,
      destructive: true,
      onConfirm: () =>
        void revoke(link.id, gt`Could not revoke pairing link`, () =>
          revokePairingLink({ environmentId, input: { id: link.id } }),
        ),
    });
  const confirmRevokeClient = (session: AccessClientSession) =>
    void Dialog.confirm({
      title: gt`Revoke ${{ name: clientSessionName(session) }}?`,
      message: revokeClientConsequence(
        session,
        access.deviceKey,
        access.approvalRequired,
        messages,
      ),
      confirmText: gt`Revoke`,
      destructive: true,
      onConfirm: () =>
        void revoke(session.sessionId, gt`Could not revoke client access`, () =>
          revokeClient({ environmentId, input: { sessionId: session.sessionId } }),
        ),
    });
  const confirmRevokeOthers = () =>
    void Dialog.confirm({
      title: gt`Revoke all other clients?`,
      message: revokeOtherClientsConsequence(lists, access.approvalRequired, messages),
      confirmText: gt`Revoke others`,
      destructive: true,
      onConfirm: () =>
        void revoke(
          "others",
          gt`Could not revoke other clients`,
          () => revokeOtherClients({ environmentId, input: null }),
          (count) => setNotice(revokedOtherClientsMessage(count, messages)),
        ),
    });

  return (
    <>
      {labelled ? (
        <Text className="px-2 text-base font-t3-medium text-foreground">{label}</Text>
      ) : null}
      {access.unavailable !== null ? (
        <Text className="px-2 text-sm text-foreground-muted">{access.unavailable}</Text>
      ) : (
        <>
          {access.error !== null ? (
            <Text
              selectable
              accessibilityLiveRegion="polite"
              className="px-2 text-sm text-danger-foreground"
            >
              {access.error}
            </Text>
          ) : null}
          {notice !== null ? (
            <Text accessibilityLiveRegion="polite" className="px-2 text-sm text-foreground-muted">
              {notice}
            </Text>
          ) : null}
          {lists === null ? null : (
            <WaitingDevices
              environmentId={environmentId}
              requests={lists.connectDeviceRequests}
              note={waitingDevicesNote(access)}
              onReview={(pairingLinkId) =>
                reviewWaitingConnectDevice(
                  {
                    environmentId,
                    environmentLabel: label,
                    pairingLinks: access.snapshot?.pairingLinks ?? [],
                    pairingLinkId,
                  },
                  messages,
                )
              }
            />
          )}
          <SettingsSection
            title={gt`Pairing links`}
            footer={
              access.pairingDenial ??
              (access.canWrite
                ? gt`A pairing link lets one more device connect to this environment.`
                : undefined)
            }
          >
            {access.canWrite ? (
              <ListRow
                icon="plus"
                label={gt`New pairing link`}
                disabled={access.pairingDenial !== undefined}
                onPress={() => navigation.navigate("SettingsPairingLink", { environmentId })}
              />
            ) : null}
            {access.canRead ? (
              lists === null ? (
                access.error === null ? (
                  <SectionNote>{gt`Loading…`}</SectionNote>
                ) : null
              ) : (
                <PairingLinkRows
                  environmentId={environmentId}
                  links={lists.pairingLinks}
                  canRevoke={access.canWrite}
                  revoking={revoking}
                  onRevoke={confirmRevokeLink}
                />
              )
            ) : null}
          </SettingsSection>
          <SettingsSection title={gt`Authorized clients`}>
            {!access.canRead ? (
              <SectionNote>
                {gt`This connection can create access links but cannot view authorized clients.`}
              </SectionNote>
            ) : lists === null ? (
              access.error === null ? (
                <SectionNote>{gt`Loading…`}</SectionNote>
              ) : null
            ) : lists.clientSessions.length === 0 ? (
              <SectionNote>{gt`No authorized clients.`}</SectionNote>
            ) : (
              lists.clientSessions.map((clientSession) => (
                <AccessRow
                  key={clientSession.sessionId}
                  icon={CLIENT_ICONS[clientSessionDeviceType(clientSession)]}
                  label={clientSessionName(clientSession)}
                  badge={
                    clientSession.current
                      ? gt`This device`
                      : clientSession.connected
                        ? gt`Connected`
                        : undefined
                  }
                  description={[
                    ...clientSessionDetails(clientSession, messages),
                    accessScopeCountLabel(clientSession.scopes, messages),
                  ].join(" · ")}
                  status={clientSessionStatus(clientSession, formatTimestamp, messages)}
                  scopes={clientSession.scopes}
                  // The server refuses to revoke the clientSession that asks.
                  revoke={
                    clientSession.current || !access.canWrite
                      ? undefined
                      : {
                          busy: revoking === clientSession.sessionId,
                          disabled: revoking !== null,
                          onPress: () => confirmRevokeClient(clientSession),
                        }
                  }
                />
              ))
            )}
            {access.canWrite ? (
              <ListActionRow
                icon="xmark.circle"
                tone="danger"
                label={revoking === "others" ? gt`Revoking…` : gt`Revoke others`}
                loading={revoking === "others"}
                disabled={revoking !== null || !canRevokeOtherClients(lists, access.deviceKey)}
                onPress={confirmRevokeOthers}
              />
            ) : null}
          </SettingsSection>
        </>
      )}
      <SettingsSection title={gt`Permissions`}>
        <SessionPermissions environmentId={environmentId} connected={access.connected} />
      </SettingsSection>
    </>
  );
}

/** T3 Connect devices that asked for access, with the code to compare. */
function WaitingDevices(props: {
  readonly environmentId: EnvironmentId;
  readonly requests: ReadonlyArray<AccessPairingLink>;
  /** Why the requests can't be answered here; null when they can. */
  readonly note: string | Msg | null;
  readonly onReview: (pairingLinkId: string) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const nowMs = toServerClock(props.environmentId, useNowMinuteMs(props.requests.length > 0));
  const waiting = waitingConnectDevices(props.requests, nowMs, messages);
  if (waiting.length === 0) return null;
  return (
    <SettingsSection
      separated
      title={gt`Waiting for approval`}
      {...(props.note === null ? {} : { footer: messages(props.note) })}
    >
      {waiting.map(({ id, name, code }) => (
        <MatrixListRow
          key={id}
          title={name}
          note={{ tone: "warning", text: gt`Code ${{ code }}` }}
          {...(props.note === null
            ? {
                action: gt({
                  context: "button, look at a device before deciding about it",
                })`Review`,
                onPress: () => props.onReview(id),
              }
            : {})}
        />
      ))}
    </SettingsSection>
  );
}

/** Ticks on its own, so counting down does not redraw the clients. */
function PairingLinkRows(props: {
  readonly environmentId: EnvironmentId;
  readonly links: ReadonlyArray<AccessPairingLink>;
  readonly canRevoke: boolean;
  readonly revoking: string | null;
  readonly onRevoke: (link: AccessPairingLink) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const [expanded, setExpanded] = useState<ReadonlyMap<string, AccessPairingLink>>(() => new Map());
  const nowMs = toServerClock(
    props.environmentId,
    useVisibleSecondClock(props.links.length > 0 || expanded.size > 0),
  );
  const links = listedPairingLinks(props.links, expanded, nowMs);
  if (links.length === 0) return <SectionNote>{gt`No pairing links.`}</SectionNote>;
  return links.map(({ link, ended }) => {
    const state = pairingLinkStateLabel({ link, ended }, nowMs, messages);
    return (
      <AccessRow
        key={link.id}
        icon="link"
        label={link.label ?? gt`Pairing link`}
        description={[state, accessScopeCountLabel(link.scopes, messages)].join(" · ")}
        status={gt`Link created at ${{ time: formatTimestamp(link.createdAt) }}`}
        scopes={link.scopes}
        onOpenChange={(open) =>
          setExpanded((current) => togglePairingLinkExpanded(current, link, open))
        }
        ended={ended !== null && props.canRevoke ? state : undefined}
        revoke={
          props.canRevoke
            ? {
                busy: props.revoking === link.id,
                disabled: props.revoking !== null,
                onPress: () => props.onRevoke(link),
              }
            : undefined
        }
      />
    );
  });
}

function SectionNote(props: { readonly children: string }) {
  return (
    <View className="px-4 py-4">
      <Text textRole="footnote" className="text-foreground-muted">
        {props.children}
      </Text>
    </View>
  );
}
