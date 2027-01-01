import { useAtomMount, useAtomValue } from "@effect/atom-react";
import { WIDGET_COPY } from "@t3tools/client-runtime/thread-widgets/copy";
import {
  widgetKey,
  type WidgetPin,
  widgetThreadInfo,
  widgetThreadRef,
  widgetThreadReply,
} from "@t3tools/client-runtime/thread-widgets/pins";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { msg } from "gt-i18n";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { Text, TextInput, type TextInputRef, View, type ViewRef } from "nitro-ui-renderer";
import { type Ref, useEffect, useEffectEvent, useLayoutEffect, useRef } from "react";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import {
  environmentThreadDetails,
  environmentThreadShells,
  threadFamilies,
} from "../../state/threads.ts";
import { ActivityIndicator } from "../../ui/ActivityIndicator.tsx";
import { useBottomInset } from "../../ui/bottomInsets.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { alert } from "../../ui/uikit.ts";
import { openThreadLink } from "../thread/MessageMarkdown.tsx";
import { setWidgetLive, threadWidgets, useWidgetLive } from "./threadWidgets.ts";

/** T3's own message box under a widget. What is typed here goes to the widget's thread. */
export function WidgetMessageBox(props: {
  readonly ref: Ref<ViewRef>;
  readonly threadRef: ScopedThreadRef;
  readonly pin: WidgetPin;
  /** Runs after each commit here, any of which can change how much room is left for the app. */
  readonly onCommit: () => () => void;
}) {
  const { threadRef, pin, onCommit } = props;
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const bottomInset = useBottomInset();
  const key = widgetKey(threadRef, pin.id);
  const { draft = "", context } = useWidgetLive(key);
  const target = widgetThreadRef(threadRef, pin);
  // The shell leaves out older settled threads, which the widget can still send to.
  useAtomMount(threadFamilies.mountAtom(target.environmentId, target.threadId));
  const linked = useAtomValue(environmentThreadShells.quietThreadShellAtom(target));
  const thread = linked?.title ?? m(msg("Pick a thread"));
  const empty = draft.trim() === "";

  const input = useRef<TextInputRef>(null);
  const shown = useRef(draft);
  // `setText` waits for a composing word to end; the input then reports its old text once more.
  const replacing = useRef(false);
  const showDraft = useEffectEvent((next: string) => {
    if (next === shown.current) return;
    shown.current = next;
    replacing.current = input.current?.markedTextRange !== undefined;
    input.current?.setText(next);
    if (replacing.current) input.current?.blur();
  });
  useEffect(() => onCommit());
  // The native input owns its text, so a draft that is sent or comes back is pushed in.
  useLayoutEffect(() => showDraft(draft), [draft]);

  const submit = () =>
    threadWidgets
      .sendDraft(threadRef, pin, mNow)
      .catch((error: unknown) =>
        alert(mNow(msg("Message not sent")), error instanceof Error ? error.message : ""),
      );

  return (
    <View
      ref={props.ref}
      layout={{
        position: "absolute",
        left: 0,
        right: 0,
        bottom: bottomInset,
        padding: 8,
        paddingLeft: 12,
        paddingRight: 12,
      }}
      style={{ background: theme.screen }}
    >
      <View
        layout={{ position: "absolute", top: 0, left: 0, right: 0, height: 1 }}
        style={{ background: theme.border }}
      />
      <WidgetThreadActivity threadRef={threadRef} pin={pin} onCommit={onCommit} />
      <View
        layout={{ borderWidth: 1 }}
        style={{
          background: theme.inputBackground,
          borderColor: theme.inputBorder,
          cornerRadius: 16,
        }}
      >
        {context === undefined ? null : (
          <View
            layout={{ flexDirection: "row", paddingLeft: 12, paddingRight: 12, paddingTop: 10 }}
          >
            <View
              layout={{
                flexDirection: "row",
                alignItems: "center",
                flexShrink: 1,
                height: 28,
                paddingLeft: 10,
              }}
              style={{ background: theme.subtle, cornerRadius: 8 }}
            >
              <Text
                fontSize={12}
                color={theme.secondary}
                numberOfLines={1}
                layout={{ flexShrink: 1 }}
              >
                {context.label}
              </Text>
              <Pressable
                accessibilityTitle={m(msg`Remove ${{ label: context.label }}`)}
                onPress={() => setWidgetLive(key, "context", undefined)}
                layout={{ width: 32, height: 28, alignItems: "center", justifyContent: "center" }}
              >
                <Icon name="xmark" size={10} color={theme.muted} />
              </Pressable>
            </View>
          </View>
        )}
        <TextInput
          ref={input}
          multiline
          defaultValue={draft}
          placeholder={
            context === undefined
              ? m(msg`Ask about ${{ widget: pin.name }}`)
              : m(msg`Ask about ${{ item: context.label }}`)
          }
          onTextChanged={(change) => {
            if (replacing.current) {
              replacing.current = change.markedTextRange !== undefined;
              return;
            }
            shown.current = change.text;
            setWidgetLive(key, "draft", change.text);
          }}
          layout={{
            height: undefined,
            minHeight: 44,
            maxHeight: 130,
            paddingLeft: 14,
            paddingRight: 14,
            paddingTop: 12,
            paddingBottom: 8,
          }}
        />
        <View
          layout={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
            paddingLeft: 12,
            paddingRight: 6,
            paddingBottom: 6,
          }}
        >
          <Pressable
            accessibilityTitle={m(msg`Thread: ${{ title: thread }}`)}
            onPress={() =>
              navigation.navigate("ThreadWidgetThread", {
                environmentId: threadRef.environmentId,
                threadId: threadRef.threadId,
                widgetId: pin.id,
              })
            }
            layout={{
              flexDirection: "row",
              alignItems: "center",
              flexShrink: 1,
              gap: 6,
              height: 40,
            }}
          >
            <Icon name="bubble.left" size={14} color={theme.muted} />
            <Text fontSize={12} color={theme.muted} numberOfLines={1} layout={{ flexShrink: 1 }}>
              {thread}
            </Text>
            <Icon name="chevron.down" size={10} color={theme.muted} />
          </Pressable>
          <Pressable
            accessibilityTitle={m(WIDGET_COPY.send)}
            disabled={empty}
            onPress={() => void submit()}
            layout={{ width: 40, height: 40, alignItems: "center", justifyContent: "center" }}
            style={{
              background: empty ? theme.subtleStrong : theme.primary,
              cornerRadius: 20,
            }}
          >
            <Icon name="arrow.up" size={18} color={empty ? theme.muted : theme.primaryForeground} />
          </Pressable>
        </View>
      </View>
    </View>
  );
}

/** What the widget's thread is doing or last said, as that thread is not beside it on a phone. */
function WidgetThreadActivity(props: {
  readonly threadRef: ScopedThreadRef;
  readonly pin: WidgetPin;
  readonly onCommit: () => () => void;
}) {
  const { onCommit } = props;
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const target = widgetThreadRef(props.threadRef, props.pin);
  const shell = useAtomValue(environmentThreadShells.quietThreadShellAtom(target));
  const reply = useAtomValue(
    environmentThreadDetails.visibleTurnItemsAtom(target),
    widgetThreadReply,
  );
  useEffect(() => onCommit());
  if (shell === null) return null;
  const { status } = widgetThreadInfo(shell);
  const working = status === "working";
  const line = working
    ? m(msg`${{ title: shell.title }} is working`)
    : status === "needs-you"
      ? m(msg`${{ title: shell.title }} needs your answer`)
      : reply;
  if (line === "") return null;
  return (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        paddingLeft: 6,
        paddingRight: 6,
        paddingBottom: 6,
      }}
    >
      {working ? <ActivityIndicator layout={{ width: 16, height: 16 }} /> : null}
      <Text fontSize={12} color={theme.muted} numberOfLines={2} layout={{ flex: 1 }}>
        {line}
      </Text>
      <Pressable
        accessibilityTitle={m(msg`Open ${{ title: shell.title }}`)}
        onPress={() => openThreadLink(navigation, props.threadRef, target)}
        layout={{ flexDirection: "row", alignItems: "center", gap: 4, height: 32 }}
      >
        <Text fontSize={12} fontWeight="medium" color={theme.foreground}>
          {m(msg("Open thread"))}
        </Text>
        <Icon name="arrow.up.right" size={10} color={theme.foreground} />
      </Pressable>
    </View>
  );
}
