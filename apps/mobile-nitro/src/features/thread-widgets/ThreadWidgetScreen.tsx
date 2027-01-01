import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { WIDGET_COPY } from "@t3tools/client-runtime/thread-widgets/copy";
import { dropOnScreenEvents } from "@t3tools/client-runtime/thread-widgets/live";
import {
  unreadNotifications,
  widgetKey,
  type WidgetPin,
} from "@t3tools/client-runtime/thread-widgets/pins";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { isProviderNativeSubagentThread } from "@t3tools/contracts/orchestrationV2";
import { msg } from "gt-i18n";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { Text, View, type ViewRef } from "nitro-ui-renderer";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { useIsFocused } from "../../lib/screenState.ts";
import { currentAppState, onAppStateChange } from "../../platform/deviceSignals.ts";
import type { DetailRoutes } from "../../routes.ts";
import { readComposerDraft } from "../../state/composerDrafts.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { environmentThreadShells } from "../../state/threads.ts";
import { KeyboardInset } from "../../ui/KeyboardInset.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { useBottomInset } from "../../ui/bottomInsets.ts";
import { useSafeArea } from "../../ui/safeArea.ts";
import { useTheme } from "../../ui/theme.ts";
import { queueComposerDraft } from "../thread/Composer.tsx";
import { useScreenSize } from "../thread/embedWidth.ts";
import { openThreadLink } from "../thread/MessageMarkdown.tsx";
import {
  setWidgetLive,
  threadWidgets,
  useThreadWidgetPin,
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
  const pin = useThreadWidgetPin(threadRef, widgetId);
  const { status } = useWidgetLive(widgetKey(threadRef, widgetId));
  const screen = useScreenSize();
  return (
    <View
      layout={{
        flex: 1,
        paddingTop: insets.top,
        paddingLeft: insets.left,
        paddingRight: insets.right,
      }}
      style={{ background: theme.screen }}
    >
      <NavigationBar
        itemStyle="standard"
        title={{
          text: pin?.name ?? m(WIDGET_COPY.toolbar),
          ...(status?.text === undefined ? {} : { subtitle: status.text }),
        }}
      />
      {pin ? (
        <OpenWidget
          threadRef={threadRef}
          pin={pin}
          width={Math.max(0, screen.width - insets.left - insets.right)}
        />
      ) : pin === null ? (
        <Text fontSize={14} color={theme.muted} textAlign="center" layout={{ marginTop: 24 }}>
          {m(msg("This app cannot be shown."))}
        </Text>
      ) : null}
    </View>
  );
}

function OpenWidget(props: {
  readonly threadRef: ScopedThreadRef;
  readonly pin: WidgetPin;
  readonly width: number;
}) {
  const { threadRef, pin, width } = props;
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const focused = useIsFocused();
  const active = useSyncExternalStore(onAppStateChange, () => currentAppState() === "active");
  const key = widgetKey(threadRef, pin.id);
  const screen = useScreenSize();
  const bottomInset = useBottomInset();
  const page = useRef<ViewRef>(null);
  const box = useRef<ViewRef>(null);
  const [pageHeight, setPageHeight] = useState(0);
  const [boxHeight, setBoxHeight] = useState(0);
  // Nitro views report no layout events, so read the frames after each commit that can change them.
  const measure = useCallback(() => {
    const frame = requestAnimationFrame(() => {
      if (page.current) setPageHeight(page.current.getFrame().height);
      if (box.current) setBoxHeight(box.current.getFrame().height);
    });
    return () => cancelAnimationFrame(frame);
  }, []);
  useEffect(() => measure());
  // Stops the copy that runs behind the thread while this page runs the app.
  useEffect(() => {
    setWidgetLive(key, "open", true);
    return () => {
      setWidgetLive(key, "open", undefined);
      dropOnScreenEvents(key);
    };
  }, [key]);
  const unread = focused && active && unreadNotifications(pin).length > 0;
  useEffect(() => {
    if (unread) threadWidgets.markRead(threadRef, pin.id);
  }, [unread, threadRef, pin.id]);
  const leave = () => {
    if (navigation.isFocused()) navigation.goBack();
  };
  return (
    // The message box, its last child, rides the keyboard. The app fills the page under it, as
    // Android lifts any other child that is shorter than the page.
    <KeyboardInset layout={{ flex: 1 }}>
      <View ref={page} layout={{ flex: 1, paddingBottom: boxHeight + bottomInset }}>
        {width > 0 ? (
          <WidgetApp
            key={pin.app.attachmentId}
            threadRef={threadRef}
            pin={pin}
            view={width >= COVER_WIDTH ? "cover" : "panel"}
            width={width}
            height={(pageHeight || screen.height) - boxHeight - bottomInset}
            onScreen={focused}
            onClose={leave}
            onDraft={(text) => {
              // The opened thread says why: it has a notice where the message box would be.
              const shell = appAtomRegistry.get(environmentThreadShells.threadShellAtom(threadRef));
              const takesText = shell === null || !isProviderNativeSubagentThread(shell.source);
              if (takesText) {
                const written = readComposerDraft(scopedThreadKey(threadRef)).text;
                queueComposerDraft(
                  threadRef,
                  written.trim() === "" ? text : `${written}\n\n${text}`,
                  "append",
                );
              }
              if (navigation.isFocused()) openThreadLink(navigation, threadRef, threadRef);
              return takesText;
            }}
          />
        ) : null}
      </View>
      <WidgetMessageBox ref={box} threadRef={threadRef} pin={pin} onCommit={measure} />
    </KeyboardInset>
  );
}
