import { useAtomValue } from "@effect/atom-react";
import { appCommitUrl, COMMIT_TAP_COUNT } from "@t3tools/client-runtime/app-commit";
import { storeReviewUrl } from "@t3tools/client-runtime/app-store";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { formatBytes } from "@t3tools/shared/formatBytes";
import { msg } from "gt-i18n";
import { useEffect, useRef, useState } from "react";
import { Platform } from "nitro-ui-core";
import { useNavigation, useRoute } from "nitro-ui-navigation";
import type { StackNavigationProp } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { WHATS_NEW_URL } from "../../releaseConfig.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { environmentCacheSize } from "../../connection/cache.ts";
import { openUrl, t3Platform } from "../../platform/native.ts";
import { clearEnvironmentCaches } from "../../state/clientCache.ts";
import { environmentCatalog, environmentPresentations } from "../../state/environments.ts";
import { preferencesAtom, savePreferences } from "../../state/preferences.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { ActivityIndicator } from "../../ui/ActivityIndicator.tsx";
import { Button } from "../../ui/Button.tsx";
import { useAppearanceTypography } from "../../ui/fonts.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { alert, copyText, hitchRecorder, shareFile } from "../../ui/uikit.ts";
import { WebView } from "../../ui/WebView.tsx";
import { openStorePage, storePlatform, storeUpdateAtom } from "../appStore/storeUpdate.ts";
import { ActionRow, ConfirmRow, Note, SettingsPage, TextBlock, ToggleRow } from "./controls.tsx";
import { formatStartupCrashReport, type StartupCrashRecord } from "./crashLog.logic.ts";
import { clearStartupCrashRecords, loadStartupCrashRecords } from "./crashLog.ts";
import { filterNitroLicenses, findNitroLicense, NITRO_LICENSES } from "./licenses.ts";
import { openLatestWhatsNew } from "./whatsNew.tsx";

export function AboutScreen() {
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const m = useMessages();
  const storeUpdate = useAtomValue(storeUpdateAtom);
  const versionTaps = useRef(0);
  const [commitShown, setCommitShown] = useState(false);
  const isAndroid = Platform.OS === "android";
  return (
    <SettingsPage>
      <GroupedSection
        title={m(msg({ context: "settings section about this mobile app" })`App`)}
        footer={
          isAndroid
            ? m(
                msg`${{ product: "T3 Code" }} for Android, built on NitroUI. It shares ${{ package: "@t3tools/client-runtime" }} with the other clients.`,
              )
            : m(
                msg`${{ product: "T3 Code" }} for iOS, built on NitroUI. It shares ${{ package: "@t3tools/client-runtime" }} with the other clients.`,
              )
        }
      >
        <GroupedRow
          icon="info.circle"
          title={m(msg("Version"))}
          detail={t3Platform().appVersion()}
          onPress={() => {
            versionTaps.current += 1;
            if (versionTaps.current === COMMIT_TAP_COUNT) setCommitShown(true);
          }}
        />
        {commitShown && T3_COMMIT ? (
          <GroupedRow
            icon="git.commit"
            title={m(msg({ context: "a git commit" })`Commit`)}
            detail={T3_COMMIT}
            chevron
            onPress={() => openUrl(appCommitUrl(T3_COMMIT))}
          />
        ) : null}
        {storeUpdate === null ? null : (
          <GroupedRow
            icon="arrow.down.circle"
            title={m(msg("Update available"))}
            chevron
            onPress={openStorePage}
          />
        )}
        <GroupedRow
          icon="star.fill"
          title={m(msg("Rate T3 Code"))}
          chevron
          onPress={() => openUrl(storeReviewUrl(storePlatform))}
        />
        <GroupedRow
          icon="atom"
          title={m(msg("Renderer"))}
          // oxlint-disable-next-line t3code/no-untranslated-copy -- framework name and version
          detail="Nitro UI 0.6.1"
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
      {WHATS_NEW_URL === null ? null : <WhatsNewSection />}
      {presentations.size === 0 ? null : (
        <GroupedSection title={m(msg("Environments"))}>
          {[...presentations.entries()].map(([environmentId, presentation]) => {
            const version = presentation.serverConfig?.environment.serverVersion;
            const connected = presentation.connection.phase === "connected";
            return (
              <GroupedRow
                key={environmentId}
                icon="server.rack"
                title={presentation.entry.target.label}
                {...(version !== undefined && !connected
                  ? { subtitle: m(msg`Last known host version ${{ version }}`) }
                  : {
                      detail:
                        version === undefined ? m(msg("Not connected")) : `T3 Code ${version}`,
                    })}
              />
            );
          })}
        </GroupedSection>
      )}
    </SettingsPage>
  );
}

function WhatsNewSection() {
  const m = useMessages();
  const afterUpdates = useAtomValue(
    preferencesAtom,
    (preferences) => preferences.whatsNewAfterUpdates,
  );
  return (
    <GroupedSection title={m(msg("What's new"))}>
      <GroupedRow
        icon="star"
        title={m(msg("Latest release"))}
        chevron
        onPress={() => {
          void openLatestWhatsNew().then((opened) => {
            if (!opened) alert(mNow(msg("Could not load what's new")), "");
          });
        }}
      />
      <ToggleRow
        title={m(msg("Show after updates"))}
        description={m(msg("Highlights from the latest release, shown once after each update."))}
        value={afterUpdates}
        onChange={(value) => void savePreferences({ whatsNewAfterUpdates: value })}
      />
    </GroupedSection>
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
  const isAndroid = Platform.OS === "android";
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
        {isAndroid
          ? m(
              msg(
                "This device caches each environment's thread list, opened threads, their images and server config in the app cache directory so threads paint before they load. Clearing it keeps your environments, sign-ins and settings; the cache refills as you use the app. Android may also clear it when storage runs low.",
              ),
            )
          : m(
              msg`This device caches each environment's thread list, opened threads, their images and server config under ${{ path: "Library/Caches/t3code" }} so threads paint before they load. Clearing it keeps your environments, sign-ins and settings; the cache refills as you use the app. iOS may also clear it when storage runs low.`,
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
            title={m(msg`Clear ${{ environment: entry.target.label }}`)}
            {...(sizes?.has(environmentId)
              ? { detail: formatBytes(sizes.get(environmentId) ?? 0) }
              : {})}
            confirmTitle={m(msg`Tap again to clear ${{ environment: entry.target.label }}'s cache`)}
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
  const theme = useTheme();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const [query, setQuery] = useState("");
  const entries = filterNitroLicenses(NITRO_LICENSES, query, m);

  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar
        itemStyle="standard"
        title={{ text: m(msg("Open source licenses")) }}
        search={{
          placeholder: m(msg("Search packages")),
          onChange: setQuery,
          debounceMs: 120,
        }}
      />
      <ScrollPage paddingTop={16} paddingBottom={28} gap={16}>
        {query.trim().length === 0 ? (
          <View key="intro" layout={{ paddingLeft: 16, paddingRight: 16 }}>
            <Note>
              {m(
                msg(
                  "This app's direct dependencies, bundled native libraries, and fonts. Select any package to read its license notice.",
                ),
              )}
            </Note>
          </View>
        ) : null}
        {entries.length === 0 ? (
          <View key="empty" layout={{ paddingLeft: 16, paddingRight: 16 }}>
            <Note>{m(msg("No licenses match that search."))}</Note>
          </View>
        ) : (
          <View key="list" layout={{ paddingLeft: 16, paddingRight: 16 }}>
            <GroupedSection>
              {entries.map((entry) => (
                <Pressable
                  key={entry.key}
                  onPress={() => navigation.push("LicenseDetail", { entryKey: entry.key })}
                  layout={{
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 12,
                    minHeight: 58,
                    paddingLeft: 18,
                    paddingRight: 16,
                    paddingTop: 10,
                    paddingBottom: 10,
                  }}
                >
                  <View layout={{ flex: 1, gap: 2 }}>
                    <Text fontSize={16} color={theme.foreground} numberOfLines={2}>
                      {entry.name}
                    </Text>
                    <Text
                      fontSize={13}
                      color={theme.secondary}
                      numberOfLines={1}
                      iosRenderer="core-text"
                    >
                      {`${m(entry.version)} · ${entry.license}`}
                    </Text>
                  </View>
                  <Icon name="chevron.right" size={14} color={theme.tertiary} />
                </Pressable>
              ))}
            </GroupedSection>
          </View>
        )}
      </ScrollPage>
    </View>
  );
}

export function LicenseDetailScreen() {
  const m = useMessages();
  const theme = useTheme();
  const typography = useAppearanceTypography();
  const { entryKey } = useRoute().params as SettingsRoutes["LicenseDetail"];
  const entry = findNitroLicense(NITRO_LICENSES, entryKey);
  const sourceUrl = entry?.source.match(/^https?:\/\//) ? entry.source : null;

  if (!entry) {
    return (
      <SettingsPage>
        <Note>{m(msg("This license notice is unavailable."))}</Note>
      </SettingsPage>
    );
  }

  return (
    <SettingsPage>
      <View layout={{ gap: 6, paddingLeft: 4, paddingRight: 4 }}>
        <Text fontSize={22} fontWeight="bold" color={theme.foreground} numberOfLines={0}>
          {entry.name}
        </Text>
        <Text fontSize={15} color={theme.secondary} numberOfLines={0}>
          {`${m(entry.version)} · ${entry.license}`}
        </Text>
        {sourceUrl === null ? null : (
          <Pressable
            onPress={() => openUrl(sourceUrl)}
            layout={{
              flexDirection: "row",
              alignItems: "center",
              gap: 6,
              paddingTop: 6,
              paddingBottom: 4,
            }}
          >
            <Text fontSize={15} fontWeight="medium" color={theme.primaryText}>
              {m(msg("Project source"))}
            </Text>
            <Icon name="arrow.up.right" size={14} color={theme.primaryText} />
          </Pressable>
        )}
      </View>
      <GroupedSection>
        <View layout={{ padding: 16 }}>
          <Text
            fontSize={13}
            lineHeight={19}
            color={theme.foreground}
            numberOfLines={0}
            {...(typography.monoFont ? { font: typography.monoFont } : {})}
          >
            {entry.noticeText}
          </Text>
        </View>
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
 * leave them open in the system browser.
 */
export function LegalScreen() {
  const theme = useTheme();
  const m = useMessages();
  const isAndroid = Platform.OS === "android";
  const [reloadKey, setReloadKey] = useState(0);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [currentUrl, setCurrentUrl] = useState(LEGAL_URL);
  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar
        itemStyle="standard"
        actions={{
          items: [
            {
              id: "browser",
              title: isAndroid ? m(msg("Open in Browser")) : m(msg("Open in Safari")),
              systemImage: isAndroid ? "globe" : "safari",
            },
          ],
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
                ? m(msg`The server returned status ${{ status }}.`)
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
          <Icon name="exclamationmark.triangle" size={32} color={theme.icon} />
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
              tone="contrast"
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

function appIdentity() {
  const version = t3Platform().appVersion();
  const match = version.match(/^([^(]+?)(?:\s*\(([^)]+)\))?$/);
  return {
    version: match?.[1]?.trim() || version || "0.0.0",
    build: match?.[2]?.trim() || "nitro",
  };
}

function CrashRow(props: { readonly record: StartupCrashRecord }) {
  const theme = useTheme();
  const typography = useAppearanceTypography();
  const timestamp = new Date(props.record.timestamp).toLocaleString();
  return (
    <View layout={{ gap: 6, paddingLeft: 18, paddingRight: 18, paddingTop: 12, paddingBottom: 12 }}>
      <Text fontSize={12} color={theme.tertiary}>
        {timestamp}
      </Text>
      <Text fontSize={14} fontWeight="medium" color={theme.danger} numberOfLines={4}>
        {props.record.description}
      </Text>
      {props.record.frames.length > 0 ? (
        <Text
          fontSize={12}
          lineHeight={17}
          color={theme.secondary}
          numberOfLines={4}
          {...(typography.monoFont ? { font: typography.monoFont } : {})}
        >
          {props.record.frames.slice(0, 4).join("\n")}
        </Text>
      ) : null}
    </View>
  );
}

/** Diagnostics: connection traces toggle, 7-day startup crash log, and frame hitch recording. */
export function DiagnosticsScreen() {
  const theme = useTheme();
  const m = useMessages();
  const preferences = useAtomValue(preferencesAtom);
  const [crashState, setCrashState] = useState<
    | { readonly status: "loading" }
    | { readonly status: "ready"; readonly records: ReadonlyArray<StartupCrashRecord> }
  >({ status: "loading" });
  const [copiedCrash, setCopiedCrash] = useState(false);
  const [sharingCrash, setSharingCrash] = useState(false);
  const [on, setOn] = useState(() => hitchRecorder.isOn());
  const [report, setReport] = useState(() => hitchRecorder.report());

  useEffect(() => {
    let cancelled = false;
    void loadStartupCrashRecords().then((records) => {
      if (!cancelled) setCrashState({ status: "ready", records });
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const records = crashState.status === "ready" ? crashState.records : [];
  const crashReportText = () => formatStartupCrashReport(records, appIdentity());

  return (
    <SettingsPage>
      <GroupedSection
        key="connection-traces"
        title={m(msg("Connection diagnostics"))}
        footer={m(
          msg`When the app connects to a computer through ${{ product: "T3 Connect" }}, it records how long each step took, any error type, an ID for this app session, and the app version. Traces never include your threads, prompts, or code.`,
        )}
      >
        <ToggleRow
          title={m(msg("Send connection traces"))}
          value={preferences.connectionTracesEnabled}
          onChange={(connectionTracesEnabled) => {
            void savePreferences({ connectionTracesEnabled });
          }}
        />
      </GroupedSection>

      <GroupedSection key="startup-crashes" title={m(msg("Startup crashes"))}>
        {crashState.status === "loading" ? (
          <View
            layout={{
              alignItems: "center",
              gap: 10,
              paddingLeft: 24,
              paddingRight: 24,
              paddingTop: 24,
              paddingBottom: 24,
            }}
          >
            <ActivityIndicator />
            <Text fontSize={14} color={theme.secondary} textAlign="center">
              {m(msg("Reading crash log…"))}
            </Text>
          </View>
        ) : records.length === 0 ? (
          <View
            layout={{
              alignItems: "center",
              gap: 8,
              paddingLeft: 24,
              paddingRight: 24,
              paddingTop: 24,
              paddingBottom: 24,
            }}
          >
            <Icon name="checkmark.circle" size={28} color={theme.icon} />
            <Text fontSize={16} fontWeight="medium" color={theme.foreground} textAlign="center">
              {m(msg("No startup crashes"))}
            </Text>
            <Text fontSize={14} color={theme.secondary} textAlign="center" numberOfLines={0}>
              {m(msg("Nothing has taken the app down during launch in the last 7 days."))}
            </Text>
          </View>
        ) : (
          records.map((record) => (
            <CrashRow key={`${record.timestamp}:${record.description}`} record={record} />
          ))
        )}
      </GroupedSection>

      <GroupedSection
        key="crash-actions"
        title={m(msg("Actions"))}
        footer={m(
          msg(
            "Paste or share the report into a GitHub issue. It contains the app version, the JavaScript error message, and the component stack. Error messages can quote values from the app, so read it over before sharing.",
          ),
        )}
      >
        <ActionRow
          icon={copiedCrash ? "checkmark" : "doc.on.doc"}
          title={copiedCrash ? m(msg("Copied")) : m(msg("Copy crash report"))}
          disabled={crashState.status !== "ready"}
          onPress={() => {
            copyText(crashReportText());
            setCopiedCrash(true);
          }}
        />
        <ActionRow
          icon="square.and.arrow.up"
          title={m(msg("Share crash report"))}
          busyTitle={m(msg("Preparing report…"))}
          busy={sharingCrash}
          disabled={crashState.status !== "ready"}
          onPress={() => {
            setSharingCrash(true);
            const bytes = new TextEncoder().encode(crashReportText());
            void shareFile(bytes, "t3code-crash-report.txt").finally(() => setSharingCrash(false));
          }}
        />
        {records.length > 0 ? (
          <ConfirmRow
            icon="trash"
            title={m(msg("Clear crash log"))}
            confirmTitle={m(msg("Tap again to clear startup crashes"))}
            destructive
            onConfirm={() => {
              void clearStartupCrashRecords().then(() => {
                setCrashState({ status: "ready", records: [] });
                setCopiedCrash(false);
              });
            }}
          />
        ) : null}
      </GroupedSection>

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
          onPress={() => copyText(hitchRecorder.report())}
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
        title={m(msg({ context: "noun, the frame hitch report" })`Report`)}
      >
        <TextBlock lines={report.split("\n").slice(0, 40)} />
      </GroupedSection>
    </SettingsPage>
  );
}
