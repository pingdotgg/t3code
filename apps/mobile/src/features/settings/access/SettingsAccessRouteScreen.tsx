import { useAtomValue } from "@effect/atom-react";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { toServerClock } from "@t3tools/client-runtime/clock";
import {
  type AccessClientSession,
  type AccessPairingLink,
  accessEnvironmentChoices,
  accessScopeCountLabel,
  canRevokeOtherClients,
  clientSessionDetails,
  clientSessionDeviceType,
  clientSessionName,
  clientSessionStatus,
  listedPairingLinks,
  pairingLinkStateLabel,
  resolveAccessEnvironmentId,
  revokeClientConsequence,
  revokedOtherClientsMessage,
  revokeOtherClientsConsequence,
  togglePairingLinkExpanded,
} from "@t3tools/client-runtime/environment-access";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthAccessWriteScope } from "@t3tools/contracts";
import type { EnvironmentId } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import type { AppSymbolName } from "../../../components/ui/AppSymbol";
import { AppText as Text } from "../../../components/ui/AppText";
import * as Dialog from "../../../components/ui/Dialog";
import { ListActionRow } from "../../../components/ui/ListActionRow";
import { ListRow } from "../../../components/ui/ListRow";
import { ScreenScrollView } from "../../../components/ui/ScreenScrollView";
import { authEnvironment } from "../../../state/auth";
import { environmentPresentations } from "../../../state/presentation";
import { readEnvironmentScope } from "../../../state/session";
import { useAtomCommand } from "../../../state/use-atom-command";
import { useVisibleSecondClock } from "../../threads/use-visible-second-clock";
import { SettingsScreen } from "../components/SettingsScreen";
import { SettingsSelectRow } from "../components/SettingsSelectRow";
import { SettingsSection } from "../components/SettingsSection";
import { AccessRow } from "./AccessRow";
import { SessionPermissions } from "./SessionPermissions";
import { useEnvironmentAccess } from "./useEnvironmentAccess";

const CLIENT_ICONS: Record<ReturnType<typeof clientSessionDeviceType>, AppSymbolName> = {
  desktop: "desktopcomputer",
  mobile: "iphone",
  tablet: "iphone",
  bot: "terminal",
  unknown: "globe",
};

const formatTimestamp = (iso: string) =>
  new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

/** Settings → Sharing & access: who can reach an environment, and pairing links for more. */
export function SettingsAccessRouteScreen({
  route,
}: StaticScreenProps<{ readonly environmentId?: EnvironmentId } | undefined>) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const requested = route.params?.environmentId ?? null;
  const [picked, setPicked] = useState<EnvironmentId | null>(null);
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const choices = accessEnvironmentChoices(presentations);
  const picking = requested === null && choices.length > 1;
  // Opened for one environment, the page stays on it instead of moving to another.
  const environmentId =
    requested ??
    resolveAccessEnvironmentId({
      primaryEnvironmentId: null,
      environments: choices,
      selected: picked,
    });
  // Losing the connection must not move the page, and what it revokes, to another environment.
  if (
    requested === null &&
    picked === null &&
    choices.some((choice) => choice.environmentId === environmentId && choice.connected)
  ) {
    setPicked(environmentId);
  }
  return (
    <SettingsScreen title={gt("Sharing & access")}>
      <ScreenScrollView
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {picking ? (
          <SettingsSection>
            <SettingsSelectRow
              label={gt("Environment")}
              value={choices.find((choice) => choice.environmentId === environmentId)?.label ?? ""}
              actions={choices.map((choice) => ({
                id: choice.environmentId,
                title: choice.label,
                ...(choice.connected ? {} : { subtitle: gt("Offline") }),
                state: choice.environmentId === environmentId ? "on" : "off",
              }))}
              onSelect={(id) => {
                const choice = choices.find((entry) => entry.environmentId === id);
                if (choice) setPicked(choice.environmentId);
              }}
            />
          </SettingsSection>
        ) : null}
        {environmentId === null ? (
          <Text className="px-2 text-base text-foreground-muted">
            <T>Connect an environment to view its settings and access.</T>
          </Text>
        ) : (
          <EnvironmentAccess
            key={environmentId}
            environmentId={environmentId}
            labelled={!picking}
          />
        )}
      </ScreenScrollView>
    </SettingsScreen>
  );
}

function EnvironmentAccess({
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
        errorDisplayMessage(squashAtomCommandFailure(result), messages) ??
          gt("The action could not be completed. Try again."),
      );
    }
  };
  const confirmRevokeLink = (link: AccessPairingLink) =>
    void Dialog.confirm({
      title: gt("Revoke {name}?", { name: link.label ?? gt("Pairing link") }),
      message: gt("Nobody can pair with this link anymore."),
      confirmText: gt("Revoke"),
      destructive: true,
      onConfirm: () =>
        void revoke(link.id, gt("Could not revoke pairing link"), () =>
          revokePairingLink({ environmentId, input: { id: link.id } }),
        ),
    });
  const confirmRevokeClient = (session: AccessClientSession) =>
    void Dialog.confirm({
      title: gt("Revoke {name}?", { name: clientSessionName(session) }),
      message: revokeClientConsequence(session, access.approvalRequired, messages),
      confirmText: gt("Revoke"),
      destructive: true,
      onConfirm: () =>
        void revoke(session.sessionId, gt("Could not revoke client access"), () =>
          revokeClient({ environmentId, input: { sessionId: session.sessionId } }),
        ),
    });
  const confirmRevokeOthers = () =>
    void Dialog.confirm({
      title: gt("Revoke all other clients?"),
      message: revokeOtherClientsConsequence(lists, access.approvalRequired, messages),
      confirmText: gt("Revoke others"),
      destructive: true,
      onConfirm: () =>
        void revoke(
          "others",
          gt("Could not revoke other clients"),
          () => revokeOtherClients({ environmentId, input: null }),
          (count) => setNotice(revokedOtherClientsMessage(count, messages)),
        ),
    });

  return (
    <>
      {labelled ? (
        <Text className="px-2 text-base font-t3-medium text-foreground">
          {access.presentation.entry.target.label}
        </Text>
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
          <SettingsSection
            title={gt("Pairing links")}
            footer={
              access.pairingDenial ??
              (access.canWrite
                ? gt("A pairing link lets one more device connect to this environment.")
                : undefined)
            }
          >
            {access.canWrite ? (
              <ListRow
                icon="plus"
                label={gt("New pairing link")}
                disabled={access.pairingDenial !== undefined}
                onPress={() => navigation.navigate("SettingsPairingLink", { environmentId })}
              />
            ) : null}
            {access.canRead ? (
              lists === null ? (
                access.error === null ? (
                  <SectionNote>{gt("Loading…")}</SectionNote>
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
          <SettingsSection title={gt("Authorized clients")}>
            {!access.canRead ? (
              <SectionNote>
                {gt("This connection can create access links but cannot view authorized clients.")}
              </SectionNote>
            ) : lists === null ? (
              access.error === null ? (
                <SectionNote>{gt("Loading…")}</SectionNote>
              ) : null
            ) : lists.clientSessions.length === 0 ? (
              <SectionNote>{gt("No authorized clients.")}</SectionNote>
            ) : (
              lists.clientSessions.map((clientSession) => (
                <AccessRow
                  key={clientSession.sessionId}
                  icon={CLIENT_ICONS[clientSessionDeviceType(clientSession)]}
                  label={clientSessionName(clientSession)}
                  badge={
                    clientSession.current
                      ? gt("This device")
                      : clientSession.connected
                        ? gt("Connected")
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
                label={revoking === "others" ? gt("Revoking…") : gt("Revoke others")}
                loading={revoking === "others"}
                disabled={revoking !== null || !canRevokeOtherClients(lists, access.deviceKey)}
                onPress={confirmRevokeOthers}
              />
            ) : null}
          </SettingsSection>
        </>
      )}
      <SettingsSection title={gt("Permissions")}>
        <SessionPermissions environmentId={environmentId} connected={access.connected} />
      </SettingsSection>
    </>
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
  if (links.length === 0) return <SectionNote>{gt("No pairing links.")}</SectionNote>;
  return links.map(({ link, ended }) => {
    const state = pairingLinkStateLabel({ link, ended }, nowMs, messages);
    return (
      <AccessRow
        key={link.id}
        icon="link"
        label={link.label ?? gt("Pairing link")}
        description={[state, accessScopeCountLabel(link.scopes, messages)].join(" · ")}
        status={gt("Link created at {time}", { time: formatTimestamp(link.createdAt) })}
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
