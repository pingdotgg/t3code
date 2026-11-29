import { useAtomValue } from "@effect/atom-react";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts";
import { formatBytes } from "@t3tools/shared/formatBytes";
import { useEffect, useState } from "react";
import { useNavigation } from "react-nitro-navigation";
import type { StackNavigationProp } from "react-nitro-navigation";
import { View } from "react-nitro-renderer";

import type { SettingsRoutes } from "../../routes.ts";
import { environmentCacheSize } from "../../connection/cache.ts";
import { t3Platform } from "../../platform/native.ts";
import { clearEnvironmentCaches } from "../../state/clientCache.ts";
import { environmentCatalog, environmentPresentations } from "../../state/environments.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { OpenLink } from "../../ui/OpenLink.tsx";
import { useTheme } from "../../ui/theme.ts";
import { ConfirmRow, Note, NOT_AVAILABLE_YET, SettingsPage, TextBlock } from "./controls.tsx";
import { NITRO_LICENSES } from "./licenses.ts";

export function AboutScreen() {
  const theme = useTheme();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  return (
    <SettingsPage>
      <GroupedSection
        title="App"
        footer="T3 Code for iOS, built on React Nitro. It shares @t3tools/client-runtime with the other clients."
      >
        <GroupedRow icon="info.circle" title="Version" detail={t3Platform().appVersion()} />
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
          detail={NOT_AVAILABLE_YET}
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

/** Each environment's cache size on disk, re-measured after a clear finishes. */
function useCacheSizes(
  environmentIds: ReadonlyArray<EnvironmentId>,
  busy: boolean,
): ReadonlyMap<EnvironmentId, number> | null {
  const [sizes, setSizes] = useState<ReadonlyMap<EnvironmentId, number> | null>(null);
  const key = environmentIds.join("\n");
  useEffect(() => {
    if (busy) return;
    let cancelled = false;
    void Promise.all(
      key
        .split("\n")
        .filter(Boolean)
        .map(async (id) => {
          const environmentId = id as EnvironmentId;
          return [environmentId, await environmentCacheSize(environmentId)] as const;
        }),
    ).then((entries) => {
      if (!cancelled) setSizes(new Map(entries));
    });
    return () => {
      cancelled = true;
    };
  }, [key, busy]);
  return sizes;
}

export function ClientStorageScreen() {
  const catalog = useAtomValue(environmentCatalog.catalogValueAtom);
  const [state, setState] = useState<{ readonly busy: boolean; readonly message: string | null }>({
    busy: false,
    message: null,
  });
  const entries = [...catalog.entries.entries()];
  const sizes = useCacheSizes(
    entries.map(([environmentId]) => environmentId),
    state.busy,
  );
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
      <GroupedSection title="Cached environments">
        {entries.length === 0 ? <TextBlock lines={["No environments are cached."]} /> : null}
        {entries.map(([environmentId, entry]) => (
          <ConfirmRow
            key={environmentId}
            icon="internaldrive"
            title={`Clear ${entry.target.label}`}
            {...(sizes?.has(environmentId)
              ? { detail: formatBytes(sizes.get(environmentId) ?? 0) }
              : {})}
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
        This app's direct dependencies and bundled native code. Each project's license text is at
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

/** The RN app opens these in a web view; the trial opens them in Safari. */
export function LegalScreen() {
  const theme = useTheme();
  return (
    <SettingsPage>
      {LEGAL_DOCUMENTS.map((document) => (
        <GroupedSection key={document.url} title={document.title}>
          <View
            layout={{ paddingLeft: 18, paddingRight: 18, paddingTop: 14, paddingBottom: 14 }}
            style={{ background: theme.groupedCard }}
          >
            <OpenLink url={document.url} />
          </View>
        </GroupedSection>
      ))}
    </SettingsPage>
  );
}
