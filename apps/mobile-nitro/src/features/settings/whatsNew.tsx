import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { threadRuntimeIsActive } from "@t3tools/client-runtime/state/shell";
import type { ScopedThreadRef } from "@t3tools/contracts";
import {
  decideMobileWhatsNewLaunch,
  decideWhatsNewOpen,
  latestWhatsNewEntry,
  parseWhatsNewManifest,
  withoutShownWhatsNewEntries,
  type WhatsNewEntry,
  type WhatsNewHighlight,
  type WhatsNewManifest,
  type WhatsNewThreadState,
} from "@t3tools/shared/whatsNew";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";
import { msg } from "gt-i18n";
import { Image, renderRoot, Text, View, ViewController } from "nitro-ui-renderer";

import { WHATS_NEW_URL } from "../../cloud/config.ts";
import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { activeNavigationRouteAtom } from "../../navigation/rootNavigation.ts";
import { isPresentedRoute } from "../../navigation/routePresentations.ts";
import { currentAppState, onAppStateChange } from "../../platform/deviceSignals.ts";
import { openUrl, t3Platform } from "../../platform/native.ts";
import {
  hadSavedPreferences,
  loadPreferences,
  preferencesAtom,
  readPreferences,
  savePreferences,
} from "../../state/preferences.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { environmentThreadShells } from "../../state/threads.ts";
import { Button } from "../../ui/Button.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { imageLoaderFor } from "../../ui/RemoteImage.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { nativePopupCountAtom, presentSheet as presentNativeSheet } from "../../ui/uikit.ts";
import { VideoPlayerView } from "../../ui/VideoPlayerView.tsx";

interface WhatsNewRequest {
  readonly entries: ReadonlyArray<WhatsNewEntry>;
  readonly truncated: boolean;
  readonly releasesUrl: string;
}

const requestAtom = Atom.make<WhatsNewRequest | null>(null).pipe(Atom.keepAlive);
let sheet: ViewController | undefined;
let cachedManifest: WhatsNewManifest | undefined;
let pending: { readonly request: WhatsNewRequest; readonly lastSeenEntry: string } | null = null;
let watchedThread: { readonly key: string; readonly stop: () => void } | null = null;
let opening: Promise<boolean> | undefined;

async function fetchManifest(url: string): Promise<WhatsNewManifest | undefined> {
  try {
    const response = await fetch(url);
    if (!response.ok) return cachedManifest;
    const manifest = Option.getOrUndefined(parseWhatsNewManifest(await response.text(), url));
    if (manifest) cachedManifest = manifest;
    return manifest;
  } catch {
    return cachedManifest;
  }
}

function presentSheet(request: WhatsNewRequest): void {
  // Already up: swap its content instead of stacking (iOS) or replacing (Android) a second sheet.
  const showing = appAtomRegistry.get(requestAtom) !== null;
  appAtomRegistry.set(requestAtom, request);
  if (showing) return;
  if (sheet === undefined) {
    sheet = new ViewController();
    renderRoot(
      <RegistryContext.Provider value={appAtomRegistry}>
        <WhatsNewSheet />
      </RegistryContext.Provider>,
      sheet,
    );
  }
  presentNativeSheet(
    sheet,
    mNow(msg("What's new")),
    "",
    () => {},
    () => appAtomRegistry.set(requestAtom, null),
  );
}

/** Re-decides when the thread on screen loads or finishes its turn, while a request waits. */
function watchThread(ref: ScopedThreadRef | null): void {
  const key = ref === null ? null : `${ref.environmentId}:${ref.threadId}`;
  if (watchedThread?.key === key) return;
  watchedThread?.stop();
  watchedThread = null;
  if (ref === null || key === null) return;
  const stop = appAtomRegistry.subscribe(
    environmentThreadShells.threadShellAtom(ref),
    presentPending,
  );
  watchedThread = { key, stop };
}

/** Presented routes and native sheets or alerts count as popups. */
function screenState(): { readonly popupOpen: boolean; readonly thread: WhatsNewThreadState } {
  const route = appAtomRegistry.get(activeNavigationRouteAtom);
  const popupOpen =
    route.name === null ||
    isPresentedRoute(route.name) ||
    appAtomRegistry.get(nativePopupCountAtom) > 0;
  watchThread(route.threadRef);
  if (route.threadRef === null) return { popupOpen, thread: "none" };
  const shell = appAtomRegistry.get(environmentThreadShells.threadShellAtom(route.threadRef));
  const thread = !shell ? "loading" : threadRuntimeIsActive(shell.runtime) ? "busy" : "idle";
  return { popupOpen, thread };
}

function consumePending(): void {
  if (pending === null) return;
  const { lastSeenEntry } = pending;
  pending = null;
  watchThread(null);
  void savePreferences({
    whatsNewLastSeenAppVersion: t3Platform().appVersion(),
    whatsNewLastSeenEntry: lastSeenEntry,
  });
}

function presentPending(): void {
  if (pending === null) return;
  const preferences = readPreferences();
  const decision = decideWhatsNewOpen({
    enabled: preferences.whatsNewAfterUpdates,
    lastSeen: preferences.whatsNewLastSeenAppVersion,
    current: t3Platform().appVersion(),
    appFocused: currentAppState() === "active",
    ...screenState(),
  });
  if (decision === "wait") return;
  if (decision === "drop") {
    pending = null;
    watchThread(null);
    return;
  }
  const { request } = pending;
  consumePending();
  presentSheet(request);
}

async function checkWhatsNew(url: string): Promise<void> {
  await loadPreferences();
  const preferences = readPreferences();
  const currentAppVersion = t3Platform().appVersion();
  if (preferences.whatsNewLastSeenAppVersion === currentAppVersion) return;
  if (preferences.whatsNewLastSeenAppVersion !== null && !preferences.whatsNewAfterUpdates) return;
  const manifest = await fetchManifest(url);
  const decision = decideMobileWhatsNewLaunch({
    lastSeenAppVersion: preferences.whatsNewLastSeenAppVersion ?? undefined,
    lastSeenEntry: preferences.whatsNewLastSeenEntry ?? undefined,
    existingInstall: hadSavedPreferences(),
    currentAppVersion,
    manifest,
  });
  if (decision.kind === "record-silently") {
    await savePreferences({
      whatsNewLastSeenAppVersion: currentAppVersion,
      whatsNewLastSeenEntry: decision.lastSeenEntry,
    });
    return;
  }
  if (decision.kind !== "show" || !manifest) return;
  pending = {
    request: { ...decision.selection, releasesUrl: manifest.releasesUrl },
    lastSeenEntry: decision.lastSeenEntry,
  };
  presentPending();
}

/** App-lifetime: checks once per launch and presents when the app is free. */
export function installWhatsNew(): () => void {
  void checkWhatsNew(WHATS_NEW_URL).catch(() => {});
  const stops = [
    onAppStateChange(presentPending),
    appAtomRegistry.subscribe(activeNavigationRouteAtom, presentPending),
    appAtomRegistry.subscribe(nativePopupCountAtom, presentPending),
    appAtomRegistry.subscribe(preferencesAtom, presentPending),
  ];
  return () => {
    for (const stop of stops) stop();
    watchThread(null);
  };
}

async function openLatest(): Promise<boolean> {
  const manifest = await fetchManifest(WHATS_NEW_URL);
  const entry = manifest && latestWhatsNewEntry(manifest, { surface: "mobile" });
  if (!manifest || !entry) return false;
  if (pending !== null) {
    // Seen by hand: what is left of the automatic request still shows later.
    const rest = withoutShownWhatsNewEntries(pending.request, [entry]);
    if (rest === null) consumePending();
    else pending = { ...pending, request: { ...pending.request, ...rest } };
  }
  presentSheet({ entries: [entry], truncated: false, releasesUrl: manifest.releasesUrl });
  return true;
}

/** The newest entry, for Settings. Repeated taps share one load. Resolves false when nothing loaded. */
export function openLatestWhatsNew(): Promise<boolean> {
  opening ??= openLatest().finally(() => {
    opening = undefined;
  });
  return opening;
}

function MediaImage(props: {
  readonly src: string;
  readonly width: number;
  readonly height: number;
}) {
  return (
    <Image
      image={imageLoaderFor(props.src)}
      resizeMode="cover"
      layout={{ width: "100%", aspectRatio: props.width / props.height, overflow: "hidden" }}
      style={{ cornerRadius: 12 }}
    />
  );
}

function Highlight({ highlight }: { readonly highlight: WhatsNewHighlight }) {
  const theme = useTheme();
  const { media, link } = highlight;
  const body = (
    <View layout={{ gap: 2 }}>
      <Text fontSize={16} fontWeight="medium" color={theme.foreground}>
        {highlight.title}
      </Text>
      <Text fontSize={14} lineHeight={20} color={theme.secondary}>
        {highlight.body}
      </Text>
    </View>
  );
  return (
    <View layout={{ gap: 8 }}>
      {media?.kind === "video" ? (
        <VideoPlayerView
          url={media.src}
          muted
          loop
          showsControls
          layout={{ width: "100%", aspectRatio: media.width / media.height }}
          style={{ cornerRadius: 12 }}
        />
      ) : null}
      {media?.kind === "image" ? (
        <MediaImage src={media.src} width={media.width} height={media.height} />
      ) : null}
      {link ? <Pressable onPress={() => openUrl(link)}>{body}</Pressable> : body}
    </View>
  );
}

function EntryHeader({ entry }: { readonly entry: WhatsNewEntry }) {
  const theme = useTheme();
  return (
    <View layout={{ gap: 4 }}>
      <Text fontSize={12} color={theme.muted}>
        {entry.version}
      </Text>
      <Text fontSize={18} fontWeight="semibold" color={theme.foreground}>
        {entry.headline}
      </Text>
      <Text fontSize={14} lineHeight={20} color={theme.secondary}>
        {entry.note}
      </Text>
    </View>
  );
}

function WhatsNewSheet() {
  const theme = useTheme();
  const m = useMessages();
  const request = useAtomValue(requestAtom);
  const latest = request?.entries[0];
  if (!request || !latest) return null;
  return (
    <ScrollPage
      gap={20}
      paddingTop={16}
      paddingBottom={24}
      paddingHorizontal={20}
      background={theme.sheet}
    >
      {latest.banner ? (
        <MediaImage
          src={latest.banner.src}
          width={latest.banner.width}
          height={latest.banner.height}
        />
      ) : null}
      <View layout={{ gap: 6 }}>
        <Text fontSize={12} color={theme.muted}>
          {m(msg`What's new in ${{ version: latest.version }}`)}
        </Text>
        <Text fontSize={24} fontWeight="semibold" color={theme.foreground}>
          {latest.headline}
        </Text>
        <Text fontSize={16} lineHeight={22} color={theme.secondary}>
          {latest.note}
        </Text>
      </View>
      {request.entries.map((entry, index) => (
        <View key={entry.version} layout={{ gap: 16 }}>
          {index > 0 ? <EntryHeader entry={entry} /> : null}
          {entry.highlights.map((highlight) => (
            <Highlight key={highlight.title} highlight={highlight} />
          ))}
        </View>
      ))}
      {request.truncated ? (
        <Text fontSize={14} color={theme.muted}>
          {m(msg("Earlier releases are on the releases page."))}
        </Text>
      ) : null}
      <Button
        label={m(msg("See all releases"))}
        tone="secondary"
        fullWidth
        onPress={() => openUrl(request.releasesUrl)}
      />
    </ScrollPage>
  );
}
