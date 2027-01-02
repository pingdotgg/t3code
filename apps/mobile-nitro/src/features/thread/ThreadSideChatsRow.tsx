import { resolveThreadRequest } from "@t3tools/client-runtime/state/thread-status";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { msg } from "gt-i18n";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { ScrollView, ScrollViewContent, Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { ContextMenu } from "../../ui/ContextMenu.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { confirmDeleteThread } from "../home/threadListActions.ts";
import { useThreadInspectorPreviewOpener } from "./threadInspectorContext.ts";

/** Also the scroll content's end padding, so at either end a fade covers only empty space. */
const FADE_WIDTH = 12;

/**
 * apps/mobile's ThreadSideChatsRow: the parent thread's side chats. Each opens as a normal thread
 * so its approvals and questions can be answered; a long press deletes one.
 */
export function ThreadSideChatsRow(props: {
  readonly sideChats: ReadonlyArray<EnvironmentThreadShell>;
  readonly onClose: (() => void) | null;
}) {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const openInspectorPreview = useThreadInspectorPreviewOpener();
  const { sideChats } = props;
  if (sideChats.length === 0) return null;

  return (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        paddingTop: 4,
        paddingBottom: 4,
        paddingLeft: 4,
      }}
      // Messages scroll behind this row, so the fades need a surface to fade into.
      style={{ background: theme.screen }}
    >
      <Icon name="bubble.left.and.bubble.right" size={12} color={theme.muted} />
      <Text fontSize={12} color={theme.muted}>
        {m(msg("Side chats"))}
      </Text>
      <View layout={{ flex: 1, flexDirection: "row", height: 28, marginLeft: -4 }}>
        <ScrollView
          showsHorizontalScrollIndicator={false}
          contentInsetAdjustmentBehavior="never"
          layout={{ flex: 1, flexDirection: "row" }}
        >
          <ScrollViewContent
            layout={{
              flexDirection: "row",
              alignItems: "center",
              gap: 6,
              paddingLeft: FADE_WIDTH,
              paddingRight: FADE_WIDTH,
              // The layout engine caps content at the viewport's width less its margins, so without
              // this the row is never wider than the viewport and cannot scroll.
              marginRight: -100_000,
            }}
          >
            {sideChats.map((sideChat) => {
              const needs = resolveThreadRequest(sideChat);
              return (
                <ContextMenu
                  key={sideChat.id}
                  items={[
                    {
                      id: "delete",
                      title: m(msg("Delete side chat")),
                      systemImage: "trash",
                      destructive: true,
                    },
                  ]}
                  onSelect={(id) => {
                    if (id === "delete") void confirmDeleteThread(sideChat);
                  }}
                >
                  <Pressable
                    onPress={() => {
                      props.onClose?.();
                      if (openInspectorPreview !== null) {
                        openInspectorPreview({
                          type: "thread",
                          environmentId: sideChat.environmentId,
                          threadId: sideChat.id,
                          title: sideChat.title,
                        });
                        return;
                      }
                      navigation.push("Thread", {
                        environmentId: sideChat.environmentId,
                        threadId: sideChat.id,
                        title: sideChat.title,
                        subtitle: "",
                      });
                    }}
                    layout={{
                      maxWidth: 192,
                      height: 26,
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 6,
                      paddingLeft: 10,
                      paddingRight: 10,
                    }}
                    style={{ background: theme.subtle, cornerRadius: 13 }}
                  >
                    {needs === null ? null : (
                      <View
                        layout={{ width: 6, height: 6 }}
                        style={{
                          background: needs === "approval" ? theme.warningForeground : theme.input,
                          cornerRadius: 3,
                        }}
                      />
                    )}
                    <Text
                      fontSize={12}
                      color={theme.foreground}
                      numberOfLines={1}
                      iosRenderer="label"
                      layout={{ flexShrink: 1 }}
                    >
                      {sideChat.title}
                    </Text>
                  </Pressable>
                </ContextMenu>
              );
            })}
          </ScrollViewContent>
        </ScrollView>
        <EdgeFade side="left" />
        <EdgeFade side="right" />
      </View>
      {props.onClose ? (
        <Pressable
          onPress={props.onClose}
          accessibilityTitle={m(msg("Close"))}
          layout={{ width: 32, height: 32, justifyContent: "center", alignItems: "center" }}
        >
          <Icon name="xmark" size={11} color={theme.secondary} />
        </Pressable>
      ) : null}
    </View>
  );
}

function EdgeFade(props: { readonly side: "left" | "right" }) {
  const theme = useTheme();
  const left = props.side === "left";
  return (
    <View
      isUserInteractionEnabled={false}
      layout={{
        position: "absolute",
        top: 0,
        bottom: 0,
        width: FADE_WIDTH,
        ...(left ? { left: 0 } : { right: 0 }),
      }}
      style={{
        background: {
          type: "linear-gradient",
          colors: left ? [theme.screen, theme.screenClear] : [theme.screenClear, theme.screen],
          start: { x: 0, y: 0.5 },
          end: { x: 1, y: 0.5 },
        },
      }}
    />
  );
}
