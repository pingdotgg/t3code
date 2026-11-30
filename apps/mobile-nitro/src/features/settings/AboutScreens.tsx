import { useAtomValue } from "@effect/atom-react";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts";
import { formatBytes } from "@t3tools/shared/formatBytes";
import { msg } from "gt-i18n";
import { useEffect, useState } from "react";
import { useNavigation } from "react-nitro-navigation";
import type { StackNavigationProp } from "react-nitro-navigation";
import { Text, View } from "react-nitro-renderer";

import type { SettingsRoutes } from "../../routes.ts";
import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { environmentCacheSize } from "../../connection/cache.ts";
import { openUrl, t3Platform } from "../../platform/native.ts";
import { clearEnvironmentCaches } from "../../state/clientCache.ts";
import { environmentCatalog, environmentPresentations } from "../../state/environments.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { ActivityIndicator } from "../../ui/ActivityIndicator.tsx";
import { Button } from "../../ui/Button.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { useTheme } from "../../ui/theme.ts";
import { WebView } from "../../ui/WebView.tsx";
import { hitchRecorder } from "../../ui/uikit.ts";
import { ConfirmRow, Note, SettingsPage, TextBlock, ToggleRow } from "./controls.tsx";
import { NITRO_LICENSES } from "./licenses.ts";

export function AboutScreen() {
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const m = useMessages();
  return (
    <SettingsPage>
      <GroupedSection
        title={m(msg("App", { $context: "settings section about this mobile app" }))}
        footer={m(
          msg(
            "{product} for iOS, built on React Nitro. It shares {package} with the other clients.",
            { product: "T3 Code", package: "@t3tools/client-runtime" },
          ),
        )}
      >
        <GroupedRow
          icon="info.circle"
          title={m(msg("Version"))}
          detail={t3Platform().appVersion()}
        />
        <GroupedRow
          icon="atom"
          title={m(msg("Renderer"))}
          // oxlint-disable-next-line t3code/no-untranslated-copy -- framework name and version
          detail="React Nitro alpha.17"
        />
        <GroupedRow
          icon="cpu"
          title={m(msg("JavaScript engine"))}
          // oxlint-disable-next-line t3code/no-untranslated-copy -- engine name
          detail="Hermes"
        />
        <GroupedRow
          icon="internaldrive"
          title={m(msg("Client Storage"))}
          chevron
          onPress={() => navigation.push("ClientStorage", undefined)}
        />
        <GroupedRow
          icon="stethoscope"
          title={m(msg("Diagnostics"))}
          chevron
          onPress={() => navigation.push("Diagnostics", undefined)}
        />
        <GroupedRow
          icon="doc.on.doc"
          title={m(msg("Open source licenses"))}
          chevron
          onPress={() => navigation.push("Licenses", undefined)}
        />
        <GroupedRow
          icon="doc.text"
          title={m(msg("Legal"))}
          chevron
          onPress={() => navigation.push("Legal", undefined)}
        />
      </GroupedSection>
      {presentations.size === 0 ? null : (
        <GroupedSection title={m(msg("Environments"))}>
          {[...presentations.entries()].map(([environmentId, presentation]) => (
            <GroupedRow
              key={environmentId}
              icon="server.rack"
              title={presentation.entry.target.label}
              detail={
                presentation.serverConfig === null
                  ? m(msg("Not connected"))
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
  const m = useMessages();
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
        message:
          result._tag === "Success"
            ? mNow(msg("Cleared."))
            : mNow(msg("Could not clear the cache.")),
      }),
    );
  };
  return (
    <SettingsPage>
      <Note>
        {m(
          msg(
            "This device caches each environment's thread list, opened threads and server config under {path} so threads paint before they load. Clearing it keeps your environments, sign-ins and settings; the cache refills as you use the app. iOS may also clear it when storage runs low.",
            { path: "Library/Caches/t3code" },
          ),
        )}
      </Note>
      <GroupedSection title={m(msg("Cached environments"))}>
        {entries.length === 0 ? (
          <TextBlock lines={[m(msg("No environments are cached."))]} />
        ) : null}
        {entries.map(([environmentId, entry]) => (
          <ConfirmRow
            key={environmentId}
            icon="internaldrive"
            title={m(msg("Clear {environment}", { environment: entry.target.label }))}
            {...(sizes?.has(environmentId)
              ? { detail: formatBytes(sizes.get(environmentId) ?? 0) }
              : {})}
            confirmTitle={m(
              msg("Tap again to clear {environment}'s cache", { environment: entry.target.label }),
            )}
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
            title={m(msg("Clear all cached data"))}
            confirmTitle={m(msg("Tap again to clear every environment's cache"))}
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
  const m = useMessages();
  return (
    <SettingsPage>
      <Note>
        {m(
          msg(
            "This app's direct dependencies and bundled native code. Each project's license text is at its source.",
          ),
        )}
      </Note>
      <GroupedSection>
        {NITRO_LICENSES.map((entry) => (
          <TextBlock
            key={entry.name}
            title={entry.name}
            lines={[`${m(entry.version)} · ${entry.license}`, entry.source]}
          />
        ))}
      </GroupedSection>
    </SettingsPage>
  );
}

const LEGAL_URL = "https://t3.codes/legal";

// apps/mobile's legal-document-url allow list: the legal index and the pages it links to.
const LEGAL_DOCUMENT_URLS = [
  LEGAL_URL,
  "https://t3.codes/privacy-policy",
  "https://t3.codes/terms-of-service",
  "https://t3.codes/security-policy",
];

function isLegalDocumentUrl(value: string): boolean {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  const identity = `${url.origin}${url.pathname.replace(/\/+$/, "") || "/"}`;
  return LEGAL_DOCUMENT_URLS.includes(identity);
}

/**
 * apps/mobile's legal web view: the legal pages without scripts, cookies or storage; links that
 * leave them open in Safari.
 */
export function LegalScreen() {
  const theme = useTheme();
  const m = useMessages();
  const [reloadKey, setReloadKey] = useState(0);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [currentUrl, setCurrentUrl] = useState(LEGAL_URL);
  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar
        actions={{
          items: [{ id: "safari", title: m(msg("Open in Safari")), systemImage: "safari" }],
          onSelect: () => openUrl(isLegalDocumentUrl(currentUrl) ? currentUrl : LEGAL_URL),
        }}
      />
      {error === null ? (
        <WebView
          key={reloadKey}
          source={{ url: LEGAL_URL }}
          allowedURLs={LEGAL_DOCUMENT_URLS}
          opensLinksExternally
          javaScriptEnabled={false}
          ephemeral
          layout={{ flex: 1 }}
          onLoadEnd={(url) => {
            setLoaded(true);
            if (isLegalDocumentUrl(url)) setCurrentUrl(url);
          }}
          onLoadError={(status, description) =>
            setError(
              status > 0
                ? m(msg("The server returned status {status}.", { status }))
                : description || m(msg("The page could not be loaded.")),
            )
          }
        />
      ) : (
        <View
          layout={{
            flex: 1,
            alignItems: "center",
            justifyContent: "center",
            gap: 16,
            paddingLeft: 32,
            paddingRight: 32,
          }}
        >
          <Icon name="exclamationmark.triangle" size={32} color={theme.iconSubtle} />
          <View layout={{ alignItems: "center", gap: 8 }}>
            <Text fontSize={18} fontWeight="bold" color={theme.foreground} textAlign="center">
              {m(msg("Couldn't load the legal documents"))}
            </Text>
            <Text fontSize={14} color={theme.muted} textAlign="center">
              {error}
            </Text>
          </View>
          <View layout={{ alignItems: "center", gap: 8 }}>
            <Button
              label={m(msg("Try Again"))}
              tone="primary"
              onPress={() => {
                setError(null);
                setLoaded(false);
                setReloadKey((value) => value + 1);
              }}
            />
            <Button
              label={m(msg("Open in Browser"))}
              tone="text"
              onPress={() => openUrl(LEGAL_URL)}
            />
          </View>
        </View>
      )}
      {loaded || error !== null ? null : (
        <View
          layout={{
            position: "absolute",
            top: 0,
            left: 0,
            right: 0,
            bottom: 0,
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <ActivityIndicator />
        </View>
      )}
    </View>
  );
}

/** Frame hitch recording: every dropped frame and the list rows that were being built in it. */
export function DiagnosticsScreen() {
  const theme = useTheme();
  const m = useMessages();
  const [on, setOn] = useState(() => hitchRecorder.isOn());
  const [report, setReport] = useState(() => hitchRecorder.report());
  return (
    <SettingsPage>
      <GroupedSection
        key="record"
        title={m(msg("Frame hitches"))}
        footer={m(
          msg(
            "Records every frame that misses the display's refresh, with the list rows built during it. Keeps the screen at 120 Hz while on, so turn it off when done.",
          ),
        )}
      >
        <ToggleRow
          title={m(msg("Record frame hitches"))}
          value={on}
          onChange={(value) => {
            hitchRecorder.set(value);
            setOn(value);
            setReport(hitchRecorder.report());
          }}
        />
        <GroupedRow
          icon="arrow.clockwise"
          title={m(msg("Refresh report"))}
          tint={theme.primary}
          onPress={() => setReport(hitchRecorder.report())}
        />
        <GroupedRow
          icon="doc.on.doc"
          title={m(msg("Copy report"))}
          tint={theme.primary}
          onPress={() => t3Platform().copyText(hitchRecorder.report())}
        />
        <GroupedRow
          icon="trash"
          title={m(msg("Clear"))}
          tint={theme.danger}
          onPress={() => {
            hitchRecorder.clear();
            setReport(hitchRecorder.report());
          }}
        />
      </GroupedSection>
      <GroupedSection
        key="report"
        title={m(msg("Report", { $context: "noun, the frame hitch report" }))}
      >
        <TextBlock lines={report.split("\n").slice(0, 40)} />
      </GroupedSection>
    </SettingsPage>
  );
}
