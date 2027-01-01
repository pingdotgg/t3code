import { scopedThreadKey } from "@t3tools/client-runtime/environment";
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
import { useIsFocused } from "@react-navigation/native";
import { part, plural, useGT, useMessages } from "gt-react-native";
import { useEffect, useEffectEvent, useState } from "react";
import { Pressable, ScrollView, View } from "react-native";

import * as Dialog from "../../components/ui/Dialog";
import { Menu } from "../../components/ui/Menu";
import { Toast } from "../../components/ui/Toast";
import { useBarInset } from "../../components/ui/useBarInset";
import { useAppActive } from "../../lib/appState";
import {
  setWidgetPreference,
  threadWidgets,
  useCanPinWidgets,
  useOpenWidget,
  useThreadWidgetPins,
  useWidgetLive,
  useWidgetPreferences,
} from "./threadWidgets";
import { WidgetApp } from "./WidgetApp";
import { WidgetIcon } from "./WidgetIcon";

/** How many closed widgets one thread keeps running, of those the user asked to. */
const MAX_BACKGROUND = 2;
// The mini page's size: a closed app lays itself out as that page on every client.
const HIDDEN_SIZE = { width: 348, height: 220 };
const TOAST_MS = 6_000;

/**
 * The thread's pinned widgets above the message box. A tap opens one; a long press shows its news,
 * its app's commands and its options.
 */
export function ThreadWidgetStrip(props: { readonly threadRef: ScopedThreadRef | null }) {
  const { threadRef } = props;
  const m = useMessages();
  const pins = useThreadWidgetPins(threadRef);
  const preferences = useWidgetPreferences();
  if (threadRef === null || pins.length === 0) return null;
  const awake = pins.filter((pin) => preferences[pin.id]?.background).slice(0, MAX_BACKGROUND);
  return (
    <View accessibilityLabel={m(WIDGET_COPY.toolbar)}>
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
        contentContainerClassName="gap-2 px-4 py-2"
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
  const gt = useGT();
  const m = useMessages();
  const { status, commands = [] } = useWidgetLive(widgetKey(threadRef, pin.id));
  const preference = useWidgetPreferences()[pin.id];
  const { open, openNotification, runCommand } = useOpenWidget();
  const canUnpin = useCanPinWidgets(threadRef.environmentId);
  const unread = unreadNotifications(pin);
  const count = unread.length;
  const news =
    count > 0
      ? gt`${plural(
          { count },
          { one: "1 new notification", other: part`${{ count }} new notifications` },
        )}`
      : pin.badge;
  return (
    <Menu
      shouldOpenOnLongPress
      title={pin.name}
      actions={[
        ...unread.slice(0, 3).map((entry) => ({
          id: `news:${entry.id}`,
          title: entry.title,
          ...(entry.body === undefined ? {} : { subtitle: entry.body }),
          image: "bell.badge",
        })),
        ...commands.map(({ id, title }) => ({ id: `command:${id}`, title, image: "play" })),
        {
          id: "mute",
          title: gt`Pop-up notifications`,
          state: preference?.muted ? ("off" as const) : ("on" as const),
        },
        {
          id: "background",
          title: m(WIDGET_COPY.background),
          state: runs ? ("on" as const) : ("off" as const),
          ...(full
            ? {
                attributes: { disabled: true },
                subtitle: m(WIDGET_COPY.backgroundLimit(MAX_BACKGROUND)),
              }
            : {}),
        },
        ...(canUnpin
          ? [
              {
                id: "unpin",
                title: m(WIDGET_COPY.unpin),
                image: "pin.slash",
                attributes: { destructive: true },
              },
            ]
          : []),
      ]}
      onPressAction={({ nativeEvent: { event } }) => {
        const entry = unread.find(({ id }) => event === `news:${id}`);
        const command = commands.find(({ id }) => event === `command:${id}`);
        if (entry) openNotification(threadRef, pin.id, entry);
        else if (command) runCommand(threadRef, pin.id, command);
        else if (event === "mute") setWidgetPreference(pin.id, { muted: !preference?.muted });
        else if (event === "background") {
          setWidgetPreference(pin.id, { background: !runs });
        } else if (event === "unpin") {
          threadWidgets
            .edit(threadRef, pin.id, { type: "remove" }, m)
            .catch((error: unknown) =>
              Dialog.alert(
                m(WIDGET_COPY.unpin),
                error instanceof Error ? error.message : undefined,
              ),
            );
        }
      }}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={[pin.name, news, status?.text].filter(Boolean).join(", ")}
        className="active:opacity-70"
        hitSlop={4}
        onPress={() => open(threadRef, pin.id)}
      >
        <WidgetIcon pin={pin} unread={count > 0} status={status} />
      </Pressable>
    </Menu>
  );
}

function BackgroundWidget(props: { readonly threadRef: ScopedThreadRef; readonly pin: WidgetPin }) {
  const { threadRef, pin } = props;
  // Its own screen runs the app again, and one page at a time may answer for the widget.
  if (useWidgetLive(widgetKey(threadRef, pin.id)).open) return null;
  return (
    <View
      pointerEvents="none"
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      className="absolute opacity-0"
      style={HIDDEN_SIZE}
    >
      <WidgetApp
        key={pin.app.attachmentId}
        {...props}
        view="hidden"
        {...HIDDEN_SIZE}
        onScreen={false}
        onClose={() => undefined}
        onDraft={() => false}
      />
    </View>
  );
}

interface News {
  readonly pin: WidgetPin;
  readonly entry: ThreadWidgetNotification;
}

/** Pops up what a widget reports while its thread is on screen. It stays on the icon until opened. */
export function ThreadWidgetNews(props: { readonly threadRef: ScopedThreadRef | null }) {
  const { threadRef } = props;
  // Keyed, as the screen stays mounted when a different thread is picked beside it.
  return threadRef === null ? null : (
    <ThreadNews key={scopedThreadKey(threadRef)} threadRef={threadRef} />
  );
}

function ThreadNews(props: { readonly threadRef: ScopedThreadRef }) {
  const { threadRef } = props;
  const gt = useGT();
  const pins = useThreadWidgetPins(threadRef);
  const [shown, setShown] = useState<News | null>(null);
  const { openNotification } = useOpenWidget();
  const top = useBarInset() + 8;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- takes the pop-up away after a while
  useEffect(() => {
    if (shown === null) return;
    const timer = setTimeout(() => setShown(null), TOAST_MS);
    return () => clearTimeout(timer);
  }, [shown]);
  return (
    <>
      {pins.map((pin) => (
        <WidgetNewsReader key={pin.id} pin={pin} onNews={(entry) => setShown({ pin, entry })} />
      ))}
      {shown === null ? null : (
        <View className="absolute inset-x-3 z-[100]" style={{ top }} pointerEvents="box-none">
          <Toast
            key={`${shown.entry.id}:${shown.entry.at}`}
            message={shown.entry.title}
            description={shown.entry.body ?? shown.pin.name}
            tone={shown.entry.tone === "info" ? "default" : TOAST_TONE[shown.entry.tone]}
            {...(shown.entry.tone === "info" ? { icon: "bell.badge" as const } : {})}
            dismissMode="swipe"
            onDismiss={() => setShown(null)}
            action={{
              label: gt({ context: "verb, opens an app" })`Open`,
              onPress: () => {
                setShown(null);
                openNotification(threadRef, shown.pin.id, shown.entry);
              },
            }}
          />
        </View>
      )}
    </>
  );
}

const TOAST_TONE = { success: "success", warning: "warning", error: "danger" } as const;

function WidgetNewsReader(props: {
  readonly pin: WidgetPin;
  readonly onNews: (entry: ThreadWidgetNotification) => void;
}) {
  const { pin } = props;
  const focused = useIsFocused();
  const active = useAppActive();
  const muted = useWidgetPreferences()[pin.id]?.muted === true;
  const [readNews] = useState(makeWidgetNewsReader);
  const present = useEffectEvent((entry: ThreadWidgetNotification) => {
    if (focused && active && !muted && takeWidgetPopup(pin.id, Date.now())) props.onNews(entry);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pops up news the server pushes, from an agent or the app
  useEffect(() => {
    readNews(pin).forEach((entry) => present(entry));
  }, [pin, readNews]);
  return null;
}
