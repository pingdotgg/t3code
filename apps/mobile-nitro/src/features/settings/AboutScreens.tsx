import { useAtomValue } from "@effect/atom-react";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { useState } from "react";
import { useNavigation } from "react-nitro-navigation";
import type { StackNavigationProp } from "react-nitro-navigation";
import { TextInput, View } from "react-nitro-renderer";

import type { SettingsRoutes } from "../../routes.ts";
import { clearEnvironmentCaches } from "../../state/clientCache.ts";
import { environmentCatalog, environmentPresentations } from "../../state/environments.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { useTheme } from "../../ui/theme.ts";
import { ConfirmRow, Note, NOT_IN_TRIAL, SettingsPage, TextBlock } from "./controls.tsx";
import { NITRO_LICENSES } from "./licenses.ts";

export function AboutScreen() {
  const theme = useTheme();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  return (
    <SettingsPage>
      <GroupedSection
        title="App"
        footer="A trial port of the mobile app to React Nitro. It shares @t3tools/client-runtime with the other clients."
      >
        <GroupedRow icon="info.circle" title="Version" detail="Trial build" />
        <GroupedRow icon="atom" title="Renderer" detail="React Nitro alpha.17" />
        <GroupedRow icon="cpu" title="JavaScript engine" detail="Hermes" />
        <GroupedRow
          icon="internaldrive"
          title="Client storage"
          chevron
          onPress={() => navigation.push("ClientStorage", undefined)}
        />
        <GroupedRow
          icon="stethoscope"
          iconColor={theme.tertiary}
          title="Diagnostics"
          tint={theme.tertiary}
          detail={NOT_IN_TRIAL}
        />
        <GroupedRow
          icon="doc.on.doc"
          title="Open source licenses"
          chevron
          onPress={() => navigation.push("Licenses", undefined)}
        />
        <GroupedRow
          icon="doc.text"
          title="Legal"
          chevron
          onPress={() => navigation.push("Legal", undefined)}
        />
      </GroupedSection>
      {presentations.size === 0 ? null : (
        <GroupedSection title="Environments">
          {[...presentations.entries()].map(([environmentId, presentation]) => (
            <GroupedRow
              key={environmentId}
              icon="server.rack"
              title={presentation.entry.target.label}
              detail={
                presentation.serverConfig === null
                  ? "Not connected"
                  : `T3 Code ${presentation.serverConfig.environment.serverVersion}`
              }
            />
          ))}
        </GroupedSection>
      )}
    </SettingsPage>
  );
}

export function ClientStorageScreen() {
  const catalog = useAtomValue(environmentCatalog.catalogValueAtom);
  const [state, setState] = useState<{ readonly busy: boolean; readonly message: string | null }>({
    busy: false,
    message: null,
  });
  const entries = [...catalog.entries.entries()];
  const clear = (environmentIds: ReadonlyArray<(typeof entries)[number][0]>) => {
    setState({ busy: true, message: null });
    void runAtomCommand(appAtomRegistry, clearEnvironmentCaches, environmentIds).then((result) =>
      setState({
        busy: false,
        message: result._tag === "Success" ? "Cleared." : "Could not clear the cache.",
      }),
    );
  };
  return (
    <SettingsPage>
      <Note>
        This device caches each environment's thread list, opened threads and server config under
        Library/Caches/t3code so threads paint before they load. Clearing it keeps your
        environments, sign-ins and settings; the cache refills as you use the app. iOS may also
        clear it when storage runs low.
      </Note>
      <GroupedSection
        title="Cached environments"
        footer="The trial cannot measure cache sizes yet; that needs a native directory size call."
      >
        {entries.length === 0 ? <TextBlock lines={["No environments are cached."]} /> : null}
        {entries.map(([environmentId, entry]) => (
          <ConfirmRow
            key={environmentId}
            icon="internaldrive"
            title={`Clear ${entry.target.label}`}
            confirmTitle={`Tap again to clear ${entry.target.label}'s cache`}
            destructive
            disabled={state.busy}
            onConfirm={() => clear([environmentId])}
          />
        ))}
      </GroupedSection>
      {entries.length > 1 ? (
        <GroupedSection>
          <ConfirmRow
            icon="trash"
            title="Clear all cached data"
            confirmTitle="Tap again to clear every environment's cache"
            destructive
            disabled={state.busy}
            onConfirm={() => clear(entries.map(([environmentId]) => environmentId))}
          />
        </GroupedSection>
      ) : null}
      {state.message === null ? null : <Note>{state.message}</Note>}
    </SettingsPage>
  );
}

export function LicensesScreen() {
  return (
    <SettingsPage>
      <Note>
        The trial's direct dependencies and bundled native code. Each project's license text is at
        its source.
      </Note>
      <GroupedSection>
        {NITRO_LICENSES.map((entry) => (
          <TextBlock
            key={entry.name}
            title={entry.name}
            lines={[`${entry.version} · ${entry.license}`, entry.source]}
          />
        ))}
      </GroupedSection>
    </SettingsPage>
  );
}

const LEGAL_DOCUMENTS = [
  { title: "Legal", url: "https://t3.codes/legal" },
  { title: "Privacy policy", url: "https://t3.codes/privacy-policy" },
  { title: "Terms of service", url: "https://t3.codes/terms-of-service" },
  { title: "Security policy", url: "https://t3.codes/security-policy" },
] as const;

/** The RN app opens these in a web view; the trial has none, so it shows copyable links. */
export function LegalScreen() {
  const theme = useTheme();
  return (
    <SettingsPage>
      <Note>Opening web pages is not in the trial yet. Copy a link into a browser.</Note>
      {LEGAL_DOCUMENTS.map((document) => (
        <GroupedSection key={document.url} title={document.title}>
          <View
            layout={{ paddingLeft: 18, paddingRight: 18 }}
            style={{ background: theme.groupedCard }}
          >
            <TextInput defaultValue={document.url} layout={{ height: 48 }} />
          </View>
        </GroupedSection>
      ))}
    </SettingsPage>
  );
}
