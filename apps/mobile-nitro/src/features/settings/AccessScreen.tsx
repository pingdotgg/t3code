import { useAtomValue } from "@effect/atom-react";
import {
  type AccessClientRow,
  accessColumns,
  type AccessEnvironment,
  buildAccessEnvironmentRows,
  hasOpenAccessLinks,
  hiddenAccessNote,
} from "@t3tools/client-runtime/access-matrix";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { msg } from "gt-i18n";
import { useNavigation, useRoute } from "nitro-ui-navigation";
import type { StackNavigationProp } from "nitro-ui-navigation";
import { View } from "nitro-ui-renderer";
import { type ReactNode, useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { useIsFocused } from "../../lib/screenState.ts";
import { useSecondClock } from "../../lib/useSecondClock.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { SegmentedControl } from "../../ui/SegmentedControl.tsx";
import { useTheme } from "../../ui/theme.ts";
import { CLIENT_ICONS, refreshAccess, useAccessClients } from "./accessClients.ts";
import { ActionRow, Note, SettingsPage } from "./controls.tsx";
import { EnvironmentAccess } from "./EnvironmentAccess.tsx";
import { EnvironmentMatrix, MatrixListRow } from "./EnvironmentMatrix.tsx";
import { MACHINE_SYMBOLS } from "./EnvironmentRows.tsx";

/**
 * Settings → Sharing & access: every environment with what matters about its access, or every
 * client with where it has access. With one environment in reach, its page takes their place.
 */
export function AccessScreen() {
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const access = useAccessClients();
  const { environments } = access;
  // On the route, because folding, rotating or resizing can mount the page anew.
  const side = (useRoute().params as SettingsRoutes["Access"])?.side;
  const reachable = environments.filter(({ online }) => online);
  // Once shown, the lists stay, so an environment that drops out doesn't swap the page.
  const [listed, setListed] = useState(side !== undefined);
  if (!listed && environments.length > 1 && reachable.length !== 1) setListed(true);
  const only = listed ? undefined : environments.length === 1 ? environments[0] : reachable[0];
  return (
    <AccessPage title={m(msg("Sharing & access"))}>
      {environments.length === 0 ? (
        <Note>{m(msg("Connect an environment to view its settings and access."))}</Note>
      ) : only !== undefined ? (
        <EnvironmentAccess
          key={only.environmentId}
          environmentId={only.environmentId}
          labelled={environments.length > 1}
        />
      ) : (
        <>
          <SegmentedControl
            compact
            options={[
              { value: "environments", label: m(msg("Environments")) },
              { value: "clients", label: m(msg("Clients")) },
            ]}
            selected={side ?? "environments"}
            onSelect={(next) => navigation.setParams({ side: next })}
          />
          {side === "clients" ? <Clients {...access} /> : <Environments {...access} />}
        </>
      )}
    </AccessPage>
  );
}

/** Sharing & access for one environment, opened from a list. */
export function AccessEnvironmentScreen() {
  const m = useMessages();
  const { environmentId } = useRoute().params as SettingsRoutes["AccessEnvironment"];
  const presentation = useAtomValue(environmentPresentations.presentationAtom(environmentId));
  return (
    <AccessPage title={presentation?.entry.target.label ?? m(msg("Sharing & access"))}>
      <EnvironmentAccess environmentId={environmentId} labelled={false} />
    </AccessPage>
  );
}

export function AccessPage(props: { readonly title: string; readonly children: ReactNode }) {
  return (
    <View layout={{ flex: 1 }}>
      <NavigationBar itemStyle="standard" title={{ text: props.title }} />
      <SettingsPage>{props.children}</SettingsPage>
    </View>
  );
}

export function MachineIcon(props: { readonly environment: Pick<AccessEnvironment, "machine"> }) {
  const theme = useTheme();
  return (
    <Icon name={MACHINE_SYMBOLS[props.environment.machine]} size={22} color={theme.iconMuted} />
  );
}

function Environments({ environments, deviceKey, nowMs }: ReturnType<typeof useAccessClients>) {
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const focused = useIsFocused();
  // Reads 0 while the page is covered or no link is counting down.
  const secondMs = useSecondClock(focused && hasOpenAccessLinks(environments));
  return (
    <>
      <GroupedSection separated>
        {buildAccessEnvironmentRows(environments, deviceKey, secondMs || nowMs, m).map(
          ({ environment, note, value }) => (
            <MatrixListRow
              key={environment.environmentId}
              leading={<MachineIcon environment={environment} />}
              title={environment.label}
              note={note}
              {...(value === null ? {} : { value })}
              dimmed={!environment.online}
              chevron={environment.online}
              onPress={
                environment.online
                  ? () =>
                      navigation.push("AccessEnvironment", {
                        environmentId: environment.environmentId,
                      })
                  : undefined
              }
            />
          ),
        )}
      </GroupedSection>
      <NewPairingLink
        environments={environments.filter(({ online, canCreateLink }) => online && canCreateLink)}
      />
    </>
  );
}

/** Asks which environment the link is for, unless there is only one. */
function NewPairingLink(props: { readonly environments: ReadonlyArray<AccessEnvironment> }) {
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const title = m(msg("New pairing link"));
  const open = (environmentId: EnvironmentId) => navigation.push("PairingLink", { environmentId });
  const [first, ...rest] = props.environments;
  if (first === undefined) return null;
  return (
    <GroupedSection>
      <View>
        <ActionRow icon="plus" title={title} onPress={() => open(first.environmentId)} />
        {rest.length === 0 ? null : (
          <MenuOverlay
            accessibilityTitle={title}
            items={props.environments.map((environment) => ({
              id: environment.environmentId,
              title: environment.label,
              group: "",
              on: false,
            }))}
            onSelect={(id) => {
              const picked = props.environments.find(({ environmentId }) => environmentId === id);
              if (picked) open(picked.environmentId);
            }}
          />
        )}
      </View>
    </GroupedSection>
  );
}

function Clients({ environments, rows }: ReturnType<typeof useAccessClients>) {
  const m = useMessages();
  const theme = useTheme();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const columns = accessColumns(environments);
  const devices = rows.filter(({ kind }) => kind !== "sessions");
  const others = rows.filter(({ kind }) => kind === "sessions");
  const hidden = hiddenAccessNote(environments);
  const matrix = {
    environments: columns,
    renderIcon: (row: AccessClientRow) => (
      <Icon name={CLIENT_ICONS[row.deviceType]} size={22} color={theme.iconMuted} />
    ),
    note: (row: AccessClientRow) => row.note,
    onOpen: (row: AccessClientRow) => {
      const waiting = row.kind === "request" ? row.places[0] : undefined;
      if (waiting === undefined) navigation.push("AccessClient", { clientKey: row.key });
      else {
        navigation.push("AccessEnvironment", { environmentId: waiting.environment.environmentId });
      }
    },
  };
  // Headings tell the groups apart, so one group needs none.
  const titled = devices.length > 0 && others.length > 0;
  return (
    <>
      <UnreadAccess environments={environments} />
      {devices.length > 0 ? (
        <EnvironmentMatrix
          {...matrix}
          rows={devices}
          {...(titled ? { title: m(msg("Devices")) } : {})}
          {...(hidden !== null && others.length === 0 ? { footer: m(hidden) } : {})}
        />
      ) : null}
      {others.length > 0 ? (
        <EnvironmentMatrix
          {...matrix}
          rows={others}
          labelledColumns={devices.length === 0}
          {...(titled ? { title: m(msg("Other clients")) } : {})}
          {...(hidden === null ? {} : { footer: m(hidden) })}
        />
      ) : null}
      {rows.length > 0 ? null : (
        <Note>
          {columns.some(({ read }) => read === "pending")
            ? m(msg("Checking…"))
            : m(hidden ?? msg("No connected environments."))}
        </Note>
      )}
    </>
  );
}

/** The environments whose clients couldn't be read, each with a way to try again. */
function UnreadAccess(props: { readonly environments: ReadonlyArray<AccessEnvironment> }) {
  const m = useMessages();
  const unread = props.environments.filter(({ failure }) => failure !== null);
  if (unread.length === 0) return null;
  return (
    <GroupedSection separated>
      {unread.map(({ environmentId, label, failure, retrying }) => (
        <MatrixListRow
          key={environmentId}
          title={label}
          note={{
            tone: "muted",
            text: [
              m(msg("Couldn't check who has access")),
              errorDisplayMessage(failure?.error, m) ?? m(msg("The environment request failed.")),
            ].join("\n"),
          }}
          action={retrying ? m(msg("Checking…")) : m(msg("Try again"))}
          disabled={retrying}
          onPress={() => refreshAccess(environmentId)}
        />
      ))}
    </GroupedSection>
  );
}
