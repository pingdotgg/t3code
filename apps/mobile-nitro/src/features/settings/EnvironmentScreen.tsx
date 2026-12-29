import { useAtomValue } from "@effect/atom-react";
import { AuthEnvironmentMaintainScope, sessionGrantsScope } from "@t3tools/contracts/auth";
import { sessionPermissionsUnavailableMessage } from "@t3tools/shared/authScopeOptions";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import { useState } from "react";
import { useNavigation, useRoute } from "nitro-ui-navigation";
import type { StackNavigationProp } from "nitro-ui-navigation";
import { View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { environmentSession } from "../../state/server.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { useTheme } from "../../ui/theme.ts";
import { Note, SettingsPage, ToggleRow } from "./controls.tsx";
import { selectOnlySettingsEnvironment } from "./EnvironmentPicker.tsx";
import { EnvironmentIdentitySection } from "./EnvironmentIdentitySection.tsx";
import { ProvidersSection, RoutesSection, ServerUpdateSection } from "./EnvironmentSections.tsx";
import { LinkedEnvironmentsSection } from "./LinkedEnvironmentsSection.tsx";
import { SharedThreadsSection } from "./SharedThreadsSection.tsx";
import { ConnectionEnvironmentRow, setEnvironmentPinned } from "./EnvironmentRows.tsx";

/** apps/mobile's environment detail page: connection, routes, T3 Code updates and providers. */
export function EnvironmentScreen() {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const { environmentId } = useRoute().params as SettingsRoutes["Environment"];
  const presentation = useAtomValue(environmentPresentations.presentationAtom(environmentId));
  const sessionResult = useAtomValue(environmentSession.sessionStateAtom(environmentId));
  const [expanded, setExpanded] = useState(false);

  if (presentation === null) {
    return (
      <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
        <SettingsPage>
          <Note>{m(msg("This environment is no longer saved on this device."))}</Note>
        </SettingsPage>
      </View>
    );
  }
  const entry = presentation.entry;
  const connected = entry.enabled && presentation.connection.phase === "connected";
  const outdated = entry.serverUpdateRequired === true;
  const failed = AsyncResult.isFailure(sessionResult);
  const session = AsyncResult.getOrElse(sessionResult, () => null);
  const allowed =
    !failed &&
    connected &&
    session?.authenticated === true &&
    sessionGrantsScope(session, AuthEnvironmentMaintainScope);
  const permissionNotice = outdated
    ? null
    : !connected
      ? m(msg("Connect this environment to manage it."))
      : allowed
        ? null
        : failed || session === null || !session.authenticated
          ? sessionPermissionsUnavailableMessage(
              {
                connected,
                failed,
                rejected: !failed && session?.authenticated === false,
              },
              m,
            )
          : m(msg("This connection does not have permission to manage the environment."));

  return (
    <SettingsPage>
      <GroupedSection title={m(msg("Connection"))}>
        <ConnectionEnvironmentRow
          presentation={presentation}
          expanded={expanded}
          onToggle={() => setExpanded((value) => !value)}
          onRemoved={() => {
            if (navigation.isFocused()) navigation.goBack();
          }}
        />
        <ToggleRow
          title={m(msg({ context: "verb, keep the environment at the top" })`Pin`)}
          description={m(msg("Pinned environments come first in environment pickers."))}
          value={entry.pinned === true}
          onChange={(pinned) => setEnvironmentPinned(environmentId, pinned)}
        />
      </GroupedSection>
      <EnvironmentIdentitySection presentation={presentation} />
      <RoutesSection environmentId={environmentId} />
      <GroupedSection>
        <GroupedRow
          icon="person.2"
          title={m(msg("Sharing & access"))}
          subtitle={m(msg("Clients and pairing links"))}
          chevron
          onPress={() => {
            selectOnlySettingsEnvironment(environmentId);
            navigation.push("Access");
          }}
        />
      </GroupedSection>
      {connected ? (
        <LinkedEnvironmentsSection
          environmentId={environmentId}
          environmentLabel={entry.target.label}
        />
      ) : null}
      {connected ? <SharedThreadsSection environmentId={environmentId} /> : null}
      {outdated ? (
        <ServerUpdateSection environmentId={environmentId} connected={connected} outdated />
      ) : null}
      {permissionNotice === null ? null : <Note>{permissionNotice}</Note>}
      {presentation.serverConfig !== null && !outdated ? (
        <ServerUpdateSection environmentId={environmentId} connected={connected} outdated={false} />
      ) : null}
      {presentation.serverConfig !== null && !outdated ? (
        <ProvidersSection environmentId={environmentId} />
      ) : null}
    </SettingsPage>
  );
}
