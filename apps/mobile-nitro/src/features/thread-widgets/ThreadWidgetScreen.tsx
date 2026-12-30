import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { WIDGET_COPY } from "@t3tools/client-runtime/thread-widgets/copy";
import {
  unreadNotifications,
  widgetKey,
  type WidgetPin,
} from "@t3tools/client-runtime/thread-widgets/pins";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { msg } from "gt-i18n";
import { useNavigation, useRoute } from "nitro-ui-navigation";
import { Text, View, type ViewRef } from "nitro-ui-renderer";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { useIsFocused } from "../../lib/screenState.ts";
import { currentAppState, onAppStateChange } from "../../platform/deviceSignals.ts";
import type { DetailRoutes } from "../../routes.ts";
import { readComposerDraft, setComposerDraftText } from "../../state/composerDrafts.ts";
import { KeyboardInset } from "../../ui/KeyboardInset.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { useSafeArea } from "../../ui/safeArea.ts";
import { useTheme } from "../../ui/theme.ts";
import { useScreenSize } from "../thread/embedWidth.ts";
import {
  setWidgetLive,
  threadWidgets,
  useThreadWidgetPins,
  useWidgetLive,
} from "./threadWidgets.ts";
import { WidgetApp } from "./WidgetApp.tsx";
import { WidgetMessageBox } from "./WidgetMessageBox.tsx";

/** From this width the app has the room it gets over the chat on a desktop. */
const COVER_WIDTH = 700;

/** A pinned widget on its own page: the app, and T3's message box under it. */
export function ThreadWidgetScreen() {
  const theme = useTheme();
  const m = useMessages();
  const insets = useSafeArea("left", "right", "top");
  const { environmentId, threadId, widgetId } = useRoute().params as DetailRoutes["ThreadWidget"];
  const threadRef = scopeThreadRef(environmentId, threadId);
  const pin = useThreadWidgetPins(threadRef).find(({ id }) => id === widgetId);
  const { status } = useWidgetLive(widgetKey(threadRef, widgetId));
  return (
    <View layout={{ flex: 1, paddingTop: insets.top }} style={{ background: theme.screen }}>
      <NavigationBar
        itemStyle="standard"
        title={{
          text: pin?.name ?? m(WIDGET_COPY.toolbar),
          ...(status?.text === undefined ? {} : { subtitle: status.text }),
        }}
      />
      {pin ? (
        <OpenWidget threadRef={threadRef} pin={pin} />
      ) : threadWidgets.isUnpinned(threadRef, widgetId) ? (
        <Text fontSize={14} color={theme.muted} textAlign="center" layout={{ marginTop: 24 }}>
          {m(msg("This app cannot be shown."))}
        </Text>
      ) : null}
    </View>
  );
}

function OpenWidget(props: { readonly threadRef: ScopedThreadRef; readonly pin: WidgetPin }) {
  const { threadRef, pin } = props;
  const navigation = useNavigation();
  const focused = useIsFocused();
  const active = useSyncExternalStore(onAppStateChange, () => currentAppState() === "active");
  const key = widgetKey(threadRef, pin.id);
  const screen = useScreenSize();
  const pane = useRef<ViewRef>(null);
  const [paneHeight, setPaneHeight] = useState(0);
  // Nitro views report no layout events, so read the frame after each commit that can change it.
  const measure = useCallback(() => {
    const frame = requestAnimationFrame(() => {
      if (pane.current) setPaneHeight(pane.current.getFrame().height);
    });
    return () => cancelAnimationFrame(frame);
  }, []);
  useEffect(() => measure());
  // Stops the copy that runs behind the thread while this page runs the app.
  useEffect(() => {
    setWidgetLive(key, "open", true);
    return () => setWidgetLive(key, "open", undefined);
  }, [key]);
  const unread = focused && active && unreadNotifications(pin).length > 0;
  useEffect(() => {
    if (unread) threadWidgets.markRead(threadRef, pin.id);
  }, [unread, threadRef, pin.id]);
  const leave = () => {
    if (navigation.isFocused()) navigation.goBack();
  };
  return (
    // The message box, its last child, rides the keyboard.
    <KeyboardInset layout={{ flex: 1 }}>
      <View ref={pane} layout={{ flex: 1 }}>
        {screen.width > 0 ? (
          <WidgetApp
            key={pin.app.attachmentId}
            threadRef={threadRef}
            pin={pin}
            view={screen.width >= COVER_WIDTH ? "cover" : "panel"}
            width={screen.width}
            height={paneHeight || screen.height}
            onScreen={focused}
            onClose={leave}
            onDraft={(text) => {
              const draftKey = scopedThreadKey(threadRef);
              const written = readComposerDraft(draftKey).text;
              setComposerDraftText(
                draftKey,
                written.trim() === "" ? text : `${written}\n\n${text}`,
              );
              leave();
              return true;
            }}
          />
        ) : null}
      </View>
      <WidgetMessageBox threadRef={threadRef} pin={pin} onCommit={measure} />
    </KeyboardInset>
  );
}
