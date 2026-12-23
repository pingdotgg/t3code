import { useAtomValue } from "@effect/atom-react";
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
  isLinkedEnvironmentSession,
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
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  type AuthEnvironmentScope,
  AuthAccessWriteScope,
  sessionGrantsScope,
} from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  AUTH_SCOPE_OPTIONS,
  sessionPermissionsUnavailableMessage,
} from "@t3tools/shared/authScopeOptions";
import { msg } from "gt-i18n";
import { useNavigation, useRoute } from "nitro-ui-navigation";
import type { StackNavigationProp } from "nitro-ui-navigation";
import { useState } from "react";
import { View } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { useIsFocused } from "../../lib/screenState.ts";
import { useSecondClock } from "../../lib/useSecondClock.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { authEnvironment } from "../../state/auth.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { readEnvironmentScope } from "../../state/server.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { useTheme } from "../../ui/theme.ts";
import { alert, confirmAlert } from "../../ui/uikit.ts";
import { Note, SettingsPage, TextBlock, ValueRow } from "./controls.tsx";
import { useEnvironmentAccess } from "./environmentAccess.ts";

const CLIENT_ICONS: Record<ReturnType<typeof clientSessionDeviceType>, string> = {
  desktop: "desktopcomputer",
  mobile: "iphone",
  tablet: "iphone",
  bot: "terminal",
  unknown: "globe",
};

const formatTimestamp = (iso: string) =>
  new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

const quiet = { reportFailure: false } as const;

/** Settings → Sharing & access: who can reach an environment, and pairing links for more. */
export function AccessScreen() {
  const m = useMessages();
  const requested = (useRoute().params as SettingsRoutes["Access"])?.environmentId ?? null;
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
  return (
    <SettingsPage>
      {picking ? (
        <GroupedSection>
          <ValueRow
            label={m(msg("Environment"))}
            value={choices.find((choice) => choice.environmentId === environmentId)?.label ?? ""}
            chevron="down"
            menu={
              <MenuOverlay
                accessibilityTitle={m(msg("Environment"))}
                items={choices.map((choice) => ({
                  id: choice.environmentId,
                  title: choice.label,
                  group: "env",
                  on: choice.environmentId === environmentId,
                  ...(choice.connected ? {} : { subtitle: m(msg("Offline")) }),
                }))}
                onSelect={(id) => {
                  const choice = choices.find((entry) => entry.environmentId === id);
                  if (choice) setPicked(choice.environmentId);
                }}
              />
            }
          />
        </GroupedSection>
      ) : null}
      {environmentId === null ? (
        <Note>{m(msg("Connect an environment to view its settings and access."))}</Note>
      ) : (
        <EnvironmentAccess key={environmentId} environmentId={environmentId} labelled={!picking} />
      )}
    </SettingsPage>
  );
}

function EnvironmentAccess({
  environmentId,
  labelled,
}: {
  readonly environmentId: EnvironmentId;
  readonly labelled: boolean;
}) {
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const access = useEnvironmentAccess(environmentId);
  const [revoking, setRevoking] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  if (access.presentation === null) {
    return <Note>{m(msg("This environment is no longer saved on this device."))}</Note>;
  }

  const { lists } = access;
  const revoke = async <A,>(
    id: string,
    copy: {
      readonly title: string;
      readonly message: string;
      readonly confirm: string;
      readonly failed: string;
    },
    run: () => Promise<AtomCommandResult<A, unknown>>,
    onDone?: (value: A) => void,
  ) => {
    if (revoking !== null) return;
    const confirmed = await confirmAlert({
      title: copy.title,
      message: copy.message,
      confirmTitle: copy.confirm,
      destructive: true,
    });
    if (!confirmed || !readEnvironmentScope(environmentId, AuthAccessWriteScope)) return;
    setRevoking(id);
    setNotice(null);
    const result = await run();
    setRevoking(null);
    if (result._tag === "Success") onDone?.(result.value);
    else if (!isAtomCommandInterrupted(result)) {
      alert(
        copy.failed,
        errorDisplayMessage(squashAtomCommandFailure(result), mNow) ??
          mNow(msg("The action could not be completed. Try again.")),
      );
    }
  };
  const revokeLink = (link: AccessPairingLink) =>
    void revoke(
      link.id,
      {
        title: m(msg`Revoke ${{ name: link.label ?? m(msg("Pairing link")) }}?`),
        message: m(msg("Nobody can pair with this link anymore.")),
        confirm: m(msg("Revoke")),
        failed: m(msg("Could not revoke pairing link")),
      },
      () =>
        runAtomCommand(
          appAtomRegistry,
          authEnvironment.revokePairingLink,
          { environmentId, input: { id: link.id } },
          quiet,
        ),
    );
  const revokeClient = (clientSession: AccessClientSession) =>
    void revoke(
      clientSession.sessionId,
      {
        title: m(msg`Revoke ${{ name: clientSessionName(clientSession) }}?`),
        message: revokeClientConsequence(clientSession, access.approvalRequired, m),
        confirm: m(msg("Revoke")),
        failed: m(msg("Could not revoke client access")),
      },
      () =>
        runAtomCommand(
          appAtomRegistry,
          authEnvironment.revokeClient,
          { environmentId, input: { sessionId: clientSession.sessionId } },
          quiet,
        ),
    );
  const revokeOthers = () =>
    void revoke(
      "others",
      {
        title: m(msg("Revoke all other clients?")),
        message: revokeOtherClientsConsequence(lists, access.approvalRequired, m),
        confirm: m(msg("Revoke others")),
        failed: m(msg("Could not revoke other clients")),
      },
      () =>
        runAtomCommand(
          appAtomRegistry,
          authEnvironment.revokeOtherClients,
          { environmentId, input: null },
          quiet,
        ),
      (count) => setNotice(revokedOtherClientsMessage(count, mNow)),
    );
  const footer =
    access.pairingDenial ??
    (access.canWrite
      ? m(msg("A pairing link lets one more device connect to this environment."))
      : undefined);

  return (
    <>
      {labelled ? <Note>{access.presentation.entry.target.label}</Note> : null}
      {access.unavailable !== null ? (
        <Note>{access.unavailable}</Note>
      ) : (
        <>
          {access.error === null ? null : <Note tone="danger">{access.error}</Note>}
          {notice === null ? null : <Note>{notice}</Note>}
          <GroupedSection
            title={m(msg("Pairing links"))}
            {...(footer === undefined ? {} : { footer })}
          >
            {access.canWrite ? (
              <GroupedRow
                icon="plus"
                title={m(msg("New pairing link"))}
                disabled={access.pairingDenial !== undefined}
                chevron
                onPress={() => navigation.push("PairingLink", { environmentId })}
              />
            ) : null}
            {!access.canRead ? null : lists !== null ? (
              <PairingLinkRows
                environmentId={environmentId}
                links={lists.pairingLinks}
                canRevoke={access.canWrite}
                revoking={revoking}
                onRevoke={revokeLink}
              />
            ) : access.error === null ? (
              <TextBlock lines={[m(msg("Loading…"))]} />
            ) : null}
          </GroupedSection>
          <GroupedSection title={m(msg("Authorized clients"))}>
            {!access.canRead ? (
              <TextBlock
                lines={[
                  m(
                    msg(
                      "This connection can create access links but cannot view authorized clients.",
                    ),
                  ),
                ]}
              />
            ) : lists === null ? (
              access.error === null ? (
                <TextBlock lines={[m(msg("Loading…"))]} />
              ) : null
            ) : lists.clientSessions.length === 0 ? (
              <TextBlock lines={[m(msg("No authorized clients."))]} />
            ) : (
              lists.clientSessions.map((clientSession) => (
                <AccessRow
                  key={clientSession.sessionId}
                  icon={CLIENT_ICONS[clientSessionDeviceType(clientSession)]}
                  title={clientSessionName(clientSession)}
                  badge={
                    clientSession.current
                      ? m(msg("This device"))
                      : clientSession.connected
                        ? m(msg("Connected"))
                        : isLinkedEnvironmentSession(clientSession)
                          ? m(msg("Linked environment"))
                          : undefined
                  }
                  subtitle={[
                    ...clientSessionDetails(clientSession, m),
                    accessScopeCountLabel(clientSession.scopes, m),
                  ].join(" · ")}
                  status={clientSessionStatus(clientSession, formatTimestamp, m)}
                  scopes={clientSession.scopes}
                  revoking={revoking === clientSession.sessionId}
                  disabled={revoking !== null}
                  // The server refuses to revoke the session that asks.
                  onRevoke={
                    clientSession.current || !access.canWrite
                      ? undefined
                      : () => revokeClient(clientSession)
                  }
                />
              ))
            )}
            {access.canWrite ? (
              <RevokeRow
                title={revoking === "others" ? m(msg("Revoking…")) : m(msg("Revoke others"))}
                disabled={revoking !== null || !canRevokeOtherClients(lists, access.deviceKey)}
                onPress={revokeOthers}
              />
            ) : null}
          </GroupedSection>
        </>
      )}
      <SessionPermissions access={access} />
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
  const m = useMessages();
  const focused = useIsFocused();
  const [expanded, setExpanded] = useState<ReadonlyMap<string, AccessPairingLink>>(() => new Map());
  const clockMs = useSecondClock(focused && (props.links.length > 0 || expanded.size > 0));
  const nowMs = toServerClock(props.environmentId, clockMs);
  const links = listedPairingLinks(props.links, expanded, nowMs);
  if (links.length === 0) return <TextBlock lines={[m(msg("No pairing links."))]} />;
  return (
    <>
      {links.map(({ link, ended }) => {
        const state = pairingLinkStateLabel({ link, ended }, nowMs, m);
        return (
          <AccessRow
            key={link.id}
            icon="link"
            title={link.label ?? m(msg("Pairing link"))}
            subtitle={[
              // The clock reads 0 while the page is covered; nothing shows the countdown then.
              clockMs === 0 ? null : state,
              accessScopeCountLabel(link.scopes, m),
            ]
              .filter((part) => part !== null)
              .join(" · ")}
            status={m(msg`Link created at ${{ time: formatTimestamp(link.createdAt) }}`)}
            scopes={link.scopes}
            revoking={props.revoking === link.id}
            disabled={props.revoking !== null}
            onOpenChange={(open) =>
              setExpanded((current) => togglePairingLinkExpanded(current, link, open))
            }
            ended={ended !== null && props.canRevoke ? state : undefined}
            onRevoke={props.canRevoke ? () => props.onRevoke(link) : undefined}
          />
        );
      })}
    </>
  );
}

/** A pairing link or client that opens to what it was granted and the action that ends it. */
function AccessRow(props: {
  readonly icon: string;
  readonly title: string;
  readonly badge?: string | undefined;
  readonly subtitle: string;
  readonly status: string;
  readonly scopes: ReadonlyArray<AuthEnvironmentScope>;
  readonly revoking: boolean;
  readonly disabled: boolean;
  readonly onOpenChange?: (open: boolean) => void;
  /** Takes the place of the revoke row once there is nothing left to revoke. */
  readonly ended?: string | undefined;
  readonly onRevoke: (() => void) | undefined;
}) {
  const m = useMessages();
  const [open, setOpen] = useState(false);
  return (
    <View>
      <GroupedRow
        icon={props.icon}
        title={props.title}
        subtitle={props.subtitle}
        {...(props.badge === undefined ? {} : { detail: props.badge })}
        accessory={<DisclosureIcon open={open} />}
        onPress={() => {
          setOpen(!open);
          props.onOpenChange?.(!open);
        }}
      />
      {open ? (
        <>
          <TextBlock lines={[props.status]} />
          <TextBlock
            title={m(msg("Granted scopes"))}
            lines={props.scopes.map((scope) => {
              const title = AUTH_SCOPE_OPTIONS.find((option) => option.scope === scope)?.title;
              return title === undefined ? scope : m(title);
            })}
          />
          {props.ended !== undefined ? (
            <GroupedRow icon="info.circle" title={props.ended} disabled />
          ) : props.onRevoke === undefined ? null : (
            <RevokeRow
              title={props.revoking ? m(msg("Revoking…")) : m(msg("Revoke"))}
              disabled={props.disabled}
              onPress={props.onRevoke}
            />
          )}
        </>
      ) : null}
    </View>
  );
}

function DisclosureIcon(props: { readonly open: boolean }) {
  const theme = useTheme();
  return <Icon name={props.open ? "chevron.up" : "chevron.down"} size={14} color={theme.chevron} />;
}

function RevokeRow(props: {
  readonly title: string;
  readonly disabled: boolean;
  readonly onPress: () => void;
}) {
  const theme = useTheme();
  return (
    <GroupedRow
      icon="xmark.circle"
      title={props.title}
      tint={theme.danger}
      iconColor={theme.danger}
      disabled={props.disabled}
      onPress={props.onPress}
    />
  );
}

/** What this phone's own session may do on the environment, folded under a row. */
function SessionPermissions({
  access,
}: {
  readonly access: ReturnType<typeof useEnvironmentAccess>;
}) {
  const m = useMessages();
  const [open, setOpen] = useState(false);
  const { connected, session, sessionResult } = access;
  const failed = sessionResult._tag === "Failure";
  return (
    <GroupedSection title={m(msg("Permissions"))}>
      <GroupedRow
        icon="checkmark.circle"
        title={m(msg("Your permissions"))}
        accessory={<DisclosureIcon open={open} />}
        onPress={() => setOpen((value) => !value)}
      />
      {!open ? null : connected && !failed && !sessionResult.waiting && session?.authenticated ? (
        <>
          <TextBlock
            lines={[m(msg("These permissions apply to this client’s current connection."))]}
          />
          <TextBlock
            lines={AUTH_SCOPE_OPTIONS.map(({ scope, title }) =>
              sessionGrantsScope(session, scope)
                ? m(msg`${{ scope: m(title) }}: Allowed`)
                : m(msg`${{ scope: m(title) }}: Not granted`),
            )}
          />
        </>
      ) : (
        <TextBlock
          lines={[
            sessionPermissionsUnavailableMessage(
              {
                connected,
                failed,
                rejected: !failed && !sessionResult.waiting && session?.authenticated === false,
              },
              m,
            ),
          ]}
        />
      )}
    </GroupedSection>
  );
}
