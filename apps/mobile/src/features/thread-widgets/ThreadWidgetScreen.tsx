import { useIsFocused, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { WIDGET_COPY } from "@t3tools/client-runtime/thread-widgets/copy";
import {
  unreadNotifications,
  widgetKey,
  type WidgetPin,
} from "@t3tools/client-runtime/thread-widgets/pins";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { T, useMessages } from "gt-react-native";
import { useEffect, useState } from "react";
import { View } from "react-native";
import { KeyboardAvoidingView } from "react-native-keyboard-controller";

import { AppBar } from "../../components/ui/AppBar";
import { AppText as Text } from "../../components/ui/AppText";
import { useAppActive } from "../../lib/appState";
import { appendComposerDraftText, getComposerDraftSnapshot } from "../../state/use-composer-drafts";
import { setWidgetLive, threadWidgets, useThreadWidgetPins, useWidgetLive } from "./threadWidgets";
import { WidgetApp } from "./WidgetApp";
import { WidgetMessageBox } from "./WidgetMessageBox";

/** From this width the app has the room it gets over the chat on a desktop. */
const COVER_WIDTH = 700;

type ThreadWidgetScreenProps = StaticScreenProps<{
  readonly environmentId: string;
  readonly threadId: string;
  readonly widgetId: string;
}>;

/** A pinned widget on its own page: the app, and T3's message box under it. */
export function ThreadWidgetScreen({ route }: ThreadWidgetScreenProps) {
  const { environmentId, threadId, widgetId } = route.params;
  const m = useMessages();
  const navigation = useNavigation();
  const threadRef = scopeThreadRef(EnvironmentId.make(environmentId), ThreadId.make(threadId));
  const pin = useThreadWidgetPins(threadRef).find(({ id }) => id === widgetId);
  const { status } = useWidgetLive(widgetKey(threadRef, widgetId));
  return (
    <KeyboardAvoidingView automaticOffset behavior="height" className="flex-1 bg-screen">
      <AppBar
        title={pin?.name ?? m(WIDGET_COPY.toolbar)}
        subtitle={status?.text ?? null}
        onBack={() => navigation.goBack()}
      />
      {pin ? (
        <OpenWidget threadRef={threadRef} pin={pin} />
      ) : threadWidgets.isUnpinned(threadRef, widgetId) ? (
        <Text className="m-6 text-sm text-foreground-muted">
          <T>This app cannot be shown.</T>
        </Text>
      ) : null}
    </KeyboardAvoidingView>
  );
}

function OpenWidget(props: { readonly threadRef: ScopedThreadRef; readonly pin: WidgetPin }) {
  const { threadRef, pin } = props;
  const navigation = useNavigation();
  const focused = useIsFocused();
  const active = useAppActive();
  const key = widgetKey(threadRef, pin.id);
  const [size, setSize] = useState({ width: 0, height: 0 });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- stops the copy that runs behind the thread while this page runs the app
  useEffect(() => {
    setWidgetLive(key, "open", true);
    return () => setWidgetLive(key, "open", undefined);
  }, [key]);
  const unread = focused && active && unreadNotifications(pin).length > 0;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- news the server pushes for the app on screen counts as seen
  useEffect(() => {
    if (unread) threadWidgets.markRead(threadRef, pin.id);
  }, [unread, threadRef, pin.id]);
  const leave = () => {
    if (navigation.isFocused()) navigation.goBack();
  };
  return (
    <>
      <View
        className="flex-1"
        onLayout={({ nativeEvent: { layout } }) =>
          setSize({ width: Math.round(layout.width), height: Math.round(layout.height) })
        }
      >
        {size.width > 0 ? (
          <WidgetApp
            key={pin.app.attachmentId}
            threadRef={threadRef}
            pin={pin}
            view={size.width >= COVER_WIDTH ? "cover" : "panel"}
            {...size}
            onScreen={focused}
            onClose={leave}
            onDraft={(text) => {
              const draftKey = scopedThreadKey(threadRef);
              const written = getComposerDraftSnapshot(draftKey).text;
              appendComposerDraftText(draftKey, written.trim() === "" ? text : `\n\n${text}`);
              leave();
              return true;
            }}
          />
        ) : null}
      </View>
      <WidgetMessageBox threadRef={threadRef} pin={pin} />
    </>
  );
}
