import { useAtomValue } from "@effect/atom-react";
import { msg } from "gt-i18n";
import { Platform } from "nitro-ui-core";
import { Text, View } from "nitro-ui-renderer";

import { forgeListAtom } from "../features/forge/forgeList.tsx";
import { useMessages } from "../i18n/messages.ts";
import { beginNewChat } from "../state/newChat.ts";
import { workspaceConnections } from "../state/threadList.ts";
import { Button } from "../ui/Button.tsx";
import { isDuoUnfoldedPosture, useIOSChromePosture } from "../ui/chromePosture.ts";
import { Icon } from "../ui/Icon.tsx";
import { NavigationBar } from "../ui/NavigationBar.tsx";
import { useSafeArea } from "../ui/safeArea.ts";
import { useTheme } from "../ui/theme.ts";
import { openNewChatWithDraft } from "./rootNavigation.ts";
import { useOptionalSplitView } from "./splitView.ts";

export type SplitEmptyDetailKind = "chats" | "forge" | "issues" | "settings";

/**
 * Empty detail column shown beside a split sidebar when no item is selected, matching
 * apps/mobile's `WorkspaceEmptyDetail`. Returns `null` while collapsed so compact phones mount
 * nothing.
 */
export function SplitEmptyDetail(props: { readonly kind: SplitEmptyDetailKind }) {
  const split = useOptionalSplitView();
  if (split === null || split.isCollapsed) return null;
  if (props.kind === "chats") return <ChatsEmptyDetail />;
  if (props.kind === "forge") return <ForgeEmptyDetail />;
  return <SimpleEmptyDetail kind={props.kind} />;
}

function ChatsEmptyDetail() {
  const m = useMessages();
  const environments = useAtomValue(workspaceConnections.environmentsAtom);
  const posture = useIOSChromePosture();
  const duoDetailCompose = Platform.OS === "ios" && isDuoUnfoldedPosture(posture);
  // Matches apps/mobile's WorkspaceEmptyDetail: unfolded Duo provides compose in the detail bar;
  // iPad keeps the empty-state New thread action.
  const showAction = Platform.OS !== "android" && !duoDetailCompose && environments.length > 0;
  return (
    <EmptyDetailFrame
      headerTitle={m(msg("Threads"))}
      icon="sidebar.left"
      title={m(msg("Select a thread"))}
      detail={m(msg("Choose a thread from the sidebar or start a new thread."))}
      railCompose={duoDetailCompose && environments.length > 0}
      actionLabel={showAction ? m(msg("New thread")) : undefined}
      onAction={
        showAction
          ? () => {
              beginNewChat();
              openNewChatWithDraft();
            }
          : undefined
      }
    />
  );
}

function useDuoEmptyDetailCompose() {
  const environments = useAtomValue(workspaceConnections.environmentsAtom);
  const posture = useIOSChromePosture();
  return Platform.OS === "ios" && isDuoUnfoldedPosture(posture) && environments.length > 0;
}

function ForgeEmptyDetail() {
  const m = useMessages();
  const list = useAtomValue(forgeListAtom);
  const railCompose = useDuoEmptyDetailCompose();
  if (list === "workflows") {
    return (
      <EmptyDetailFrame
        headerTitle={m(msg({ context: "navigation tab, durable workflow runs" })`Workflows`)}
        icon="sidebar.left"
        title={m(msg("Select a workflow run"))}
        detail={m(msg("Choose a workflow run from the sidebar to inspect it."))}
        railCompose={railCompose}
      />
    );
  }
  if (list === "issues") {
    return <SimpleEmptyDetail kind="issues" />;
  }
  return (
    <EmptyDetailFrame
      headerTitle={m(msg("Pull requests"))}
      icon="sidebar.left"
      title={m(msg("Select a pull request"))}
      detail={m(msg("Choose a pull request from the sidebar to review it."))}
      railCompose={railCompose}
    />
  );
}

function SimpleEmptyDetail(props: { readonly kind: "issues" | "settings" }) {
  const m = useMessages();
  const railCompose = useDuoEmptyDetailCompose();
  if (props.kind === "settings") {
    return (
      <EmptyDetailFrame
        headerTitle={m(msg("Settings"))}
        icon="sidebar.left"
        title={m(msg("Select a setting"))}
        detail={m(msg("Choose a page from the sidebar."))}
        railCompose={railCompose}
      />
    );
  }
  return (
    <EmptyDetailFrame
      headerTitle={m(msg({ context: "screen title, list of issues" })`Issues`)}
      icon="sidebar.left"
      title={m(msg("Select an issue"))}
      detail={m(msg("Choose an issue from the sidebar to read it."))}
      railCompose={railCompose}
    />
  );
}

function EmptyDetailFrame(props: {
  readonly headerTitle: string;
  readonly icon: string;
  readonly title: string;
  readonly detail: string;
  readonly railCompose?: boolean;
  readonly actionLabel?: string;
  readonly onAction?: () => void;
}) {
  const theme = useTheme();
  const split = useOptionalSplitView();
  const insets = useSafeArea("left", "right");
  // An iOS overlay sidebar (350 pt on Duo portrait) leaves safeAreaInsets.left at 0; clear it so
  // the empty placeholder centers in the visible detail strip instead of clipping behind the edge.
  const overlaySidebar =
    Platform.OS === "ios" && split?.displayMode === "sidebarOverDetail" && insets.left === 0;
  const sidePad = overlaySidebar ? 24 : 40;
  return (
    <View
      layout={{
        flex: 1,
        alignItems: "center",
        justifyContent: "center",
        paddingLeft: (overlaySidebar ? 350 : insets.left) + sidePad,
        paddingRight: insets.right + sidePad,
      }}
      style={{ background: theme.screen }}
    >
      {Platform.OS === "android" ? (
        <NavigationBar title={{ text: props.headerTitle }} />
      ) : props.railCompose === true ? (
        <NavigationBar railCompose />
      ) : null}
      <View layout={{ maxWidth: 360, alignItems: "center", gap: 12 }}>
        <Icon name={props.icon} size={34} color={theme.iconMuted} />
        <Text
          fontSize={20}
          fontWeight="bold"
          color={theme.foreground}
          textAlign="center"
          numberOfLines={0}
        >
          {props.title}
        </Text>
        <Text fontSize={16} color={theme.secondary} textAlign="center" numberOfLines={0}>
          {props.detail}
        </Text>
        {props.actionLabel !== undefined && props.onAction !== undefined ? (
          <View layout={{ marginTop: 8 }}>
            <Button label={props.actionLabel} tone="primary" onPress={props.onAction} />
          </View>
        ) : null}
      </View>
    </View>
  );
}
