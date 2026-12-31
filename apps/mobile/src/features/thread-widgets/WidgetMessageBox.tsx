import { useAtomMount, useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import { WIDGET_COPY } from "@t3tools/client-runtime/thread-widgets/copy";
import {
  widgetKey,
  type WidgetPin,
  widgetThreadInfo,
  widgetThreadRef,
  widgetThreadReply,
} from "@t3tools/client-runtime/thread-widgets/pins";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { T, useGT, useMessages, Var } from "gt-react-native";
import { Pressable, View } from "react-native";
import { useKeyboardState } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { IconButton } from "../../components/ui/IconButton";
import { useQuietThreadShell } from "../../state/entities";
import { environmentThreadDetails, threadFamilies } from "../../state/threads";
import { noteInputBesideApps } from "../threads/McpAppWebView";
import { useOpenLinkedThread } from "../threads/useOpenLinkedThread";
import { setWidgetLive, threadWidgets, useWidgetLive } from "./threadWidgets";

/** T3's own message box under a widget. What is typed here goes to the widget's thread. */
export function WidgetMessageBox(props: {
  readonly threadRef: ScopedThreadRef;
  readonly pin: WidgetPin;
}) {
  const { threadRef, pin } = props;
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const keyboardOpen = useKeyboardState((state) => state.height > 0);
  const key = widgetKey(threadRef, pin.id);
  const { draft = "", context } = useWidgetLive(key);
  const target = widgetThreadRef(threadRef, pin);
  // The shell leaves out older settled threads, which the widget can still send to.
  useAtomMount(threadFamilies.mountAtom(target.environmentId, target.threadId));
  const linked = useQuietThreadShell(target);
  const thread = linked?.title ?? gt`Pick a thread`;

  const submit = () =>
    threadWidgets
      .sendDraft(threadRef, pin, m)
      .catch((error: unknown) =>
        Dialog.alert(gt`Message not sent`, error instanceof Error ? error.message : undefined),
      );

  return (
    <View
      onTouchStart={noteInputBesideApps}
      className="border-t border-border bg-screen px-3 pt-2"
      style={{ paddingBottom: keyboardOpen ? 8 : Math.max(insets.bottom, 12) }}
    >
      <WidgetThreadActivity threadRef={threadRef} pin={pin} />
      <View className="rounded-2xl border border-input-border bg-input">
        {context === undefined ? null : (
          <View className="flex-row px-3 pt-2.5">
            <View className="shrink flex-row items-center gap-1 rounded-lg bg-subtle py-0.5 pl-2.5">
              <Text className="shrink text-xs text-foreground-secondary" numberOfLines={1}>
                {context.label}
              </Text>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={gt`Remove ${{ label: context.label }}`}
                hitSlop={10}
                className="px-2 py-1 active:opacity-70"
                onPress={() => setWidgetLive(key, "context", undefined)}
              >
                <SymbolView name="xmark" size={10} tintColorClassName="accent-foreground-muted" />
              </Pressable>
            </View>
          </View>
        )}
        <TextInput
          multiline
          className="max-h-32 min-h-11 border-0 bg-transparent"
          value={draft}
          onChangeText={(value) => {
            noteInputBesideApps();
            setWidgetLive(key, "draft", value);
          }}
          accessibilityLabel={gt`Message for ${{ widget: pin.name }}`}
          placeholder={
            context === undefined
              ? gt`Ask about ${{ widget: pin.name }}`
              : gt`Ask about ${{ item: context.label }}`
          }
        />
        <View className="flex-row items-center justify-between gap-2 pb-1.5 pl-3 pr-1.5">
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt`Thread: ${{ title: thread }}`}
            className="min-h-10 shrink flex-row items-center gap-1.5 active:opacity-70"
            onPress={() =>
              navigation.navigate("ThreadWidgetThread", {
                environmentId: String(threadRef.environmentId),
                threadId: String(threadRef.threadId),
                widgetId: pin.id,
              })
            }
          >
            <SymbolView name="bubble.left" size={14} tintColorClassName="accent-foreground-muted" />
            <Text className="shrink text-xs text-foreground-muted" numberOfLines={1}>
              {thread}
            </Text>
            <SymbolView
              name="chevron.down"
              size={10}
              tintColorClassName="accent-foreground-muted"
            />
          </Pressable>
          <IconButton
            icon="arrow.up"
            variant="primary"
            accessibilityLabel={m(WIDGET_COPY.send)}
            disabled={draft.trim() === ""}
            onPress={() => void submit()}
          />
        </View>
      </View>
    </View>
  );
}

/** What the widget's thread is doing or last said, as that thread is not beside it on a phone. */
function WidgetThreadActivity(props: {
  readonly threadRef: ScopedThreadRef;
  readonly pin: WidgetPin;
}) {
  const target = widgetThreadRef(props.threadRef, props.pin);
  const gt = useGT();
  const openThread = useOpenLinkedThread();
  const shell = useQuietThreadShell(target);
  const reply = useAtomValue(
    environmentThreadDetails.visibleTurnItemsAtom(target),
    widgetThreadReply,
  );
  if (shell === null) return null;
  const { status } = widgetThreadInfo(shell);
  const working = status === "working";
  const needsYou = status === "needs-you";
  if (!working && !needsYou && !reply) return null;
  return (
    <View className="flex-row items-center gap-2 px-1.5 pb-1.5">
      {working ? <AppActivityIndicator size="small" /> : null}
      <Text
        className="flex-1 text-xs text-foreground-muted"
        numberOfLines={2}
        accessibilityLiveRegion="polite"
      >
        {working ? (
          <T>
            <Var>{shell.title}</Var> is working
          </T>
        ) : needsYou ? (
          <T>
            <Var>{shell.title}</Var> needs your answer
          </T>
        ) : (
          reply
        )}
      </Text>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={gt`Open ${{ title: shell.title }}`}
        hitSlop={8}
        className="flex-row items-center gap-1 py-1 active:opacity-70"
        onPress={() =>
          openThread({
            environmentId: String(target.environmentId),
            threadId: String(target.threadId),
          })
        }
      >
        <Text className="font-t3-medium text-xs text-foreground">
          <T>Open thread</T>
        </Text>
        <SymbolView name="arrow.up.right" size={10} tintColorClassName="accent-foreground" />
      </Pressable>
    </View>
  );
}
