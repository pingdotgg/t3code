import { WIDGET_COPY } from "@t3tools/client-runtime/thread-widgets/copy";
import {
  makeWidgetNewsReader,
  takeWidgetPopup,
  unreadNotifications,
  widgetKey,
  type WidgetPin,
} from "@t3tools/client-runtime/thread-widgets/pins";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ThreadWidgetNotification } from "@t3tools/contracts/threadWidget";
import { msg, plural, part } from "gt-i18n";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { ScrollView, ScrollViewContent, View } from "nitro-ui-renderer";
import { useEffect, useEffectEvent, useRef, useState } from "react";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { useIsFocused } from "../../lib/screenState.ts";
import { currentAppState } from "../../platform/deviceSignals.ts";
import type { DetailRoutes } from "../../routes.ts";
import { ContextMenu } from "../../ui/ContextMenu.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { alert, showToast } from "../../ui/uikit.ts";
import {
  setWidgetPreference,
  threadWidgets,
  useCanPinWidgets,
  useThreadWidgetPins,
  useWidgetLive,
  useWidgetPreferences,
} from "./threadWidgets.ts";
import { WidgetApp } from "./WidgetApp.tsx";
import { WidgetIcon } from "./WidgetIcon.tsx";

/** How many closed widgets one thread keeps running, of those the user asked to. */
const MAX_BACKGROUND = 2;
// The mini page's size: a closed app lays itself out as that page on every client.
const HIDDEN_WIDTH = 348;
const HIDDEN_HEIGHT = 220;

function useOpenWidget() {
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  return threadWidgets.screenOpener((params) => navigation.navigate("ThreadWidget", params));
}

/**
 * The thread's pinned widgets above the message box. A tap opens one; a long press shows its news,
 * its app's commands and its options.
 */
export function ThreadWidgetStrip(props: { readonly threadRef: ScopedThreadRef }) {
  const { threadRef } = props;
  const pins = useThreadWidgetPins(threadRef);
  const preferences = useWidgetPreferences();
  if (pins.length === 0) return null;
  const awake = pins.filter((pin) => preferences[pin.id]?.background).slice(0, MAX_BACKGROUND);
  return (
    <View layout={{ height: 52 }}>
      <ScrollView
        showsHorizontalScrollIndicator={false}
        contentInsetAdjustmentBehavior="never"
        layout={{ flex: 1, flexDirection: "row" }}
      >
        <ScrollViewContent
          layout={{
            flexDirection: "row",
            alignItems: "center",
            gap: 4,
            paddingLeft: 14,
            paddingRight: 14,
          }}
        >
          {pins.map((pin) => (
            <WidgetButton
              key={pin.id}
              threadRef={threadRef}
              pin={pin}
              runs={awake.includes(pin)}
              full={awake.length === MAX_BACKGROUND && !awake.includes(pin)}
            />
          ))}
        </ScrollViewContent>
      </ScrollView>
      {awake.map((pin) => (
        <BackgroundWidget key={pin.id} threadRef={threadRef} pin={pin} />
      ))}
    </View>
  );
}

function WidgetButton(props: {
  readonly threadRef: ScopedThreadRef;
  readonly pin: WidgetPin;
  /** It keeps running when closed. */
  readonly runs: boolean;
  /** As many others as may do that already. */
  readonly full: boolean;
}) {
  const { threadRef, pin, runs, full } = props;
  const m = useMessages();
  const { status, commands = [] } = useWidgetLive(widgetKey(threadRef, pin.id));
  const preference = useWidgetPreferences()[pin.id];
  const { open, openNotification, runCommand } = useOpenWidget();
  useWidgetNews(threadRef, pin);
  const canUnpin = useCanPinWidgets(threadRef.environmentId);
  const unread = unreadNotifications(pin);
  const count = unread.length;
  const news =
    count > 0
      ? m(
          msg`${plural(
            { count },
            { one: "1 new notification", other: part`${{ count }} new notifications` },
          )}`,
        )
      : pin.badge;
  return (
    <ContextMenu
      title={pin.name}
      items={[
        ...unread.slice(0, 3).map((entry) => ({
          id: `news:${entry.id}`,
          title: entry.title,
          ...(entry.body === undefined ? {} : { subtitle: entry.body }),
          systemImage: "bell.badge",
        })),
        ...commands.map(({ id, title }) => ({ id: `command:${id}`, title, systemImage: "play" })),
        { id: "mute", title: m(msg("Pop-up notifications")), on: !preference?.muted },
        {
          id: "background",
          title: m(WIDGET_COPY.background),
          on: runs,
          ...(full
            ? { disabled: true, subtitle: m(WIDGET_COPY.backgroundLimit(MAX_BACKGROUND)) }
            : {}),
        },
        ...(canUnpin
          ? [
              {
                id: "unpin",
                title: m(WIDGET_COPY.unpin),
                systemImage: "pin.slash",
                destructive: true,
              },
            ]
          : []),
      ]}
      onSelect={(id) => {
        const entry = unread.find((candidate) => id === `news:${candidate.id}`);
        const command = commands.find((candidate) => id === `command:${candidate.id}`);
        if (entry) openNotification(threadRef, pin.id, entry);
        else if (command) runCommand(threadRef, pin.id, command);
        else if (id === "mute") setWidgetPreference(pin.id, { muted: !preference?.muted });
        else if (id === "background") {
          setWidgetPreference(pin.id, { background: !runs });
        } else if (id === "unpin") {
          threadWidgets
            .edit(threadRef, pin.id, { type: "remove" }, mNow)
            .catch((error: unknown) =>
              alert(m(WIDGET_COPY.unpin), error instanceof Error ? error.message : ""),
            );
        }
      }}
    >
      <Pressable
        accessibilityTitle={[pin.name, news, status?.text].filter(Boolean).join(", ")}
        onPress={() => open(threadRef, pin.id)}
      >
        <WidgetIcon pin={pin} unread={count > 0} status={status} />
      </Pressable>
    </ContextMenu>
  );
}

function BackgroundWidget(props: { readonly threadRef: ScopedThreadRef; readonly pin: WidgetPin }) {
  const { threadRef, pin } = props;
  // Its own screen runs the app again, and one page at a time may answer for the widget.
  if (useWidgetLive(widgetKey(threadRef, pin.id)).open) return null;
  return (
    // Off the screen rather than see-through, which on Android would still take touches.
    <View
      layout={{
        position: "absolute",
        left: -10_000,
        top: 0,
        width: HIDDEN_WIDTH,
        height: HIDDEN_HEIGHT,
      }}
    >
      <WidgetApp
        key={pin.app.attachmentId}
        threadRef={threadRef}
        pin={pin}
        view="hidden"
        width={HIDDEN_WIDTH}
        height={HIDDEN_HEIGHT}
        onScreen={false}
        onClose={() => undefined}
        onDraft={() => false}
      />
    </View>
  );
}

/** Pops up what a widget reports while its thread is on screen. It stays on the icon until opened. */
function useWidgetNews(threadRef: ScopedThreadRef, pin: WidgetPin) {
  const m = useMessages();
  const focused = useIsFocused();
  const muted = useWidgetPreferences()[pin.id]?.muted === true;
  const { openNotification } = useOpenWidget();
  const [readNews] = useState(makeWidgetNewsReader);
  const hide = useRef<(() => void) | undefined>(undefined);
  // The pop-up is T3's one toast, which would stay up over the next thread.
  useEffect(() => (focused ? () => hide.current?.() : undefined), [focused]);
  const present = useEffectEvent((entry: ThreadWidgetNotification) => {
    if (!focused || muted || currentAppState() !== "active") return;
    if (!takeWidgetPopup(pin.id, Date.now())) return;
    hide.current = showToast({
      message: `${pin.name}: ${entry.title}`,
      actionTitle: m(msg({ context: "verb, opens an app" })`Open`),
      onAction: () => openNotification(threadRef, pin.id, entry),
      onDismiss: () => undefined,
    });
  });
  useEffect(() => {
    readNews(pin).forEach((entry) => present(entry));
  }, [pin, readNews]);
}
