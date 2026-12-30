import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { createMobileWhatsNew, type WhatsNewRequest } from "@t3tools/client-runtime/whats-new";
import type { WhatsNewEntry, WhatsNewHighlight } from "@t3tools/shared/whatsNew";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";
import { Image, renderRoot, Text, View, ViewController } from "nitro-ui-renderer";

import { WHATS_NEW_URL } from "../../releaseConfig.ts";
import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { activeNavigationRouteAtom } from "../../navigation/rootNavigation.ts";
import { isPresentedRoute } from "../../navigation/routePresentations.ts";
import { currentAppState, onAppStateChange } from "../../platform/deviceSignals.ts";
import { platformFetch } from "../../platform/globals.ts";
import { openUrl, t3Platform } from "../../platform/native.ts";
import {
  hadSavedPreferences,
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

const requestAtom = Atom.make<WhatsNewRequest | null>(null).pipe(Atom.keepAlive);
let sheet: ViewController | undefined;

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
    true,
    () => {},
    () => appAtomRegistry.set(requestAtom, null),
  );
}

const version = () => t3Platform().appVersion();

export const { install: installWhatsNew, openLatest: openLatestWhatsNew } = createMobileWhatsNew({
  url: WHATS_NEW_URL,
  registry: appAtomRegistry,
  version,
  fetch: platformFetch,
  present: presentSheet,
  threadShellAtom: (ref) => environmentThreadShells.threadShellAtom(ref),
  loadPreferences() {
    const preferences = readPreferences();
    return {
      existingInstall: hadSavedPreferences(),
      enabled: preferences.whatsNewAfterUpdates,
      lastSeenAppVersion: preferences.whatsNewLastSeenAppVersion,
      lastSeenEntry: preferences.whatsNewLastSeenEntry,
    };
  },
  record(lastSeenEntry) {
    void savePreferences({
      whatsNewLastSeenAppVersion: version(),
      whatsNewLastSeenEntry: lastSeenEntry,
    });
  },
  enabled() {
    const preferences = readPreferences();
    return preferences.whatsNewAfterUpdates && preferences.whatsNewLastSeenAppVersion !== version();
  },
  screen() {
    const route = appAtomRegistry.get(activeNavigationRouteAtom);
    return {
      blocked:
        currentAppState() !== "active" ||
        route.name === null ||
        isPresentedRoute(route.name) ||
        appAtomRegistry.get(nativePopupCountAtom) > 0,
      thread: route.threadRef,
    };
  },
  subscribe: (onChange) => [
    onAppStateChange(onChange),
    appAtomRegistry.subscribe(activeNavigationRouteAtom, onChange),
    appAtomRegistry.subscribe(nativePopupCountAtom, onChange),
    appAtomRegistry.subscribe(preferencesAtom, onChange),
  ],
});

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
