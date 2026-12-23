import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { PreviewSessionSnapshot } from "@t3tools/contracts/preview";
import { browserTabContextRecord } from "@t3tools/shared/composerContextReferences";
import { normalizePreviewUrl, previewPdfAssetUrl } from "@t3tools/shared/preview";
import { msg } from "gt-i18n";
import { useEffect, useRef, useState } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { View } from "nitro-ui-renderer";

import { m as resolveNow, useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { useBrowserTabContextSupported, useThreadServerBrowserTabs } from "../../state/preview.ts";
import { environmentSession } from "../../state/server.ts";
import { ActivityIndicator } from "../../ui/ActivityIndicator.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { useTheme } from "../../ui/theme.ts";
import { alert } from "../../ui/uikit.ts";
import { attachComposerRecord } from "../thread/Composer.tsx";
import { BrowserChrome, browserInk, RoundButton } from "./BrowserChrome.tsx";
import { BrowserTabMenu } from "./BrowserTabMenu.tsx";
import { browserTabTitle, browserTabUrl, latestBrowserTab } from "./browserTabs.ts";
import { openLocalPreview } from "./openLocalPreview.ts";
import {
  type PreviewPictureInPictureState,
  PreviewStream,
  type PreviewStreamRef,
} from "./PreviewStream.tsx";
import { useAppForeground, useIsFocused } from "../../lib/screenState.ts";

const NO_PICTURE_IN_PICTURE: PreviewPictureInPictureState = { supported: false, active: false };

export interface BrowserPreviewInspectorProps {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly tabId?: string | undefined;
  readonly onClose: () => void;
  readonly onMaximize: (tabId: string | null) => void;
}

/** apps/mobile's BrowserPreviewRouteScreen: watch and control the thread's server browser tabs. */
export function BrowserPreviewScreen(props?: {
  readonly inspector?: BrowserPreviewInspectorProps;
}) {
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const routeParams = useRoute().params as DetailRoutes["ThreadBrowserPreview"];
  const inspector = props?.inspector;
  const environmentId = inspector?.environmentId ?? routeParams.environmentId;
  const threadId = inspector?.threadId ?? routeParams.threadId;
  const initialTabId = inspector !== undefined ? inspector.tabId : routeParams.tabId;
  const onClose = () => (inspector !== undefined ? inspector.onClose() : navigation.goBack());
  const m = useMessages();
  const theme = useTheme();
  const prepared = useAtomValue(environmentSession.preparedConnectionValueAtom(environmentId));
  const httpBaseUrl = prepared._tag === "Some" ? prepared.value.httpBaseUrl : null;
  const focused = useIsFocused();
  const foreground = useAppForeground();
  const [selectedTabId, setSelectedTabId] = useState(initialTabId ?? null);
  const [pictureInPicture, setPictureInPicture] = useState(NO_PICTURE_IN_PICTURE);
  const [streaming, setStreaming] = useState(false);
  const [canControl, setCanControl] = useState(false);
  const streamRef = useRef<PreviewStreamRef>(null);
  const { tabs, loaded } = useThreadServerBrowserTabs({ environmentId, threadId, enabled: true });
  const tab = tabs.find((entry) => entry.tabId === selectedTabId) ?? latestBrowserTab(tabs);
  const pdfUri =
    tab?.navStatus._tag === "Success" ? previewPdfAssetUrl(tab.navStatus.url, httpBaseUrl) : null;
  const tabId = tab?.tabId ?? null;
  if (tabId !== null && tabId !== selectedTabId) {
    setPictureInPicture(NO_PICTURE_IN_PICTURE);
    setSelectedTabId(tabId);
  }
  // Closes the focused route through the navigator once the thread has no browser tabs left.
  useEffect(() => {
    if (focused && loaded && tabs.length === 0) {
      if (inspector !== undefined) inspector.onClose();
      else navigation.goBack();
    }
  }, [focused, loaded, tabs.length, navigation, inspector]);
  const onPictureInPicture = (state: PreviewPictureInPictureState, detail?: string) => {
    setPictureInPicture({ supported: state.supported, active: state.active });
    if (detail) alert(resolveNow(msg("Picture in picture is unavailable")), detail);
  };
  const selectTab = (next: string) => {
    setPictureInPicture(NO_PICTURE_IN_PICTURE);
    setSelectedTabId(next);
    if (inspector === undefined) navigation.setParams({ tabId: next });
  };
  const browserTabContextSupported = useBrowserTabContextSupported(environmentId);
  const addToChat = (added: PreviewSessionSnapshot) => {
    const record = browserTabContextRecord(environmentId, added);
    // The inspector sits beside the composer; the full screen covers it.
    if (attachComposerRecord({ environmentId, threadId }, record) && inspector === undefined)
      navigation.goBack();
  };
  const live = (focused && foreground) || pictureInPicture.active;
  const ready = streaming && canControl;
  const command: PreviewStreamRef["command"] = (input) => streamRef.current?.command(input);
  const showPictureInPicture =
    pictureInPicture.supported && (pictureInPicture.active || pdfUri === null);
  const { ink, scheme } = browserInk(theme.sheet);

  return (
    <BrowserChrome
      key={tab ? `address:${tab.tabId}` : "address"}
      bar={{
        url: tab ? browserTabUrl(tab) : "",
        editable: ready,
        canGoBack: ready && (tab?.canGoBack ?? false),
        onClose,
        onBack: () => command({ type: "history", delta: -1 }),
        onReload: () => command({ type: "reload" }),
        onSubmit: (value) => {
          const url = normalizedOrNull(value);
          if (url === null)
            alert(
              resolveNow(msg("Could not open this address")),
              resolveNow(msg("Enter an http or https URL.")),
            );
          else command({ type: "navigate", url });
        },
        trailing: (
          <>
            {inspector !== undefined ? (
              <RoundButton
                icon="arrow.up.left.and.arrow.down.right"
                ink={ink}
                scheme={scheme}
                onPress={() => inspector.onMaximize(tabId)}
              />
            ) : null}
            {showPictureInPicture ? (
              <RoundButton
                icon={pictureInPicture.active ? "pip.exit" : "pip.enter"}
                ink={ink}
                scheme={scheme}
                onPress={() => streamRef.current?.togglePictureInPicture()}
              />
            ) : null}
            {tabs.length > 1 ? (
              <RoundButton icon="square.on.square" ink={ink} scheme={scheme}>
                <MenuOverlay
                  accessibilityTitle={m(msg({ context: "browser tabs menu" })`Tabs`)}
                  items={tabs.map((entry) => ({
                    id: entry.tabId,
                    title: browserTabTitle(entry, m),
                    subtitle: browserTabUrl(entry),
                    group: "",
                    on: entry.tabId === tabId,
                  }))}
                  onSelect={selectTab}
                />
              </RoundButton>
            ) : null}
            {tab ? (
              <BrowserTabMenu
                environmentId={environmentId}
                tab={tab}
                streaming={streaming}
                {...(browserTabContextSupported ? { onAddToChat: () => addToChat(tab) } : {})}
                ink={ink}
                scheme={scheme}
                onOpenOnDevice={(url) =>
                  openLocalPreview(navigation, { environmentId, threadId }, url)
                }
                {...(ready
                  ? {
                      onPaste: () => streamRef.current?.paste(),
                      onReleaseControl: () => command({ type: "releaseControl" }),
                    }
                  : {})}
              />
            ) : null}
          </>
        ),
      }}
    >
      {tab ? (
        live ? (
          <PreviewStream
            key={`stream:${tab.tabId}`}
            environmentId={environmentId}
            threadId={threadId}
            tabId={tab.tabId}
            pdfUri={pdfUri}
            ref={streamRef}
            interactive
            background={theme.sheet}
            onPictureInPicture={onPictureInPicture}
            onStreamingChange={setStreaming}
            onControl={(control) => setCanControl(control?.controller === "you")}
          />
        ) : (
          <View layout={{ flex: 1 }} />
        )
      ) : (
        <View layout={{ flex: 1, alignItems: "center", justifyContent: "center" }}>
          {focused && foreground ? <ActivityIndicator /> : null}
        </View>
      )}
    </BrowserChrome>
  );
}

export function useOpenBrowserPreview(environmentId: EnvironmentId, threadId: ThreadId) {
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  return (tabId?: string) =>
    navigation.push("ThreadBrowserPreview", {
      environmentId,
      threadId,
      ...(tabId === undefined ? {} : { tabId }),
    });
}

function normalizedOrNull(value: string): string | null {
  try {
    return normalizePreviewUrl(value);
  } catch {
    return null;
  }
}
