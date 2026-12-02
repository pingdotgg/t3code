import { useAtomValue } from "@effect/atom-react";
import { msg } from "gt-i18n";
import { Text, View } from "nitro-ui-renderer";

import { forgeListAtom } from "../features/forge/forgeList.tsx";
import { useMessages } from "../i18n/messages.ts";
import { beginNewChat } from "../state/newChat.ts";
import { workspaceConnections } from "../state/threadList.ts";
import { Button } from "../ui/Button.tsx";
import { Icon } from "../ui/Icon.tsx";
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
  return (
    <EmptyDetailFrame
      icon="sidebar.left"
      title={m(msg("Select a thread"))}
      detail={m(msg("Choose a thread from the sidebar or start a new thread."))}
      actionLabel={environments.length > 0 ? m(msg("New thread")) : undefined}
      onAction={
        environments.length > 0
          ? () => {
              beginNewChat();
              openNewChatWithDraft();
            }
          : undefined
      }
    />
  );
}

function ForgeEmptyDetail() {
  const m = useMessages();
  const list = useAtomValue(forgeListAtom);
  if (list === "workflows") {
    return (
      <EmptyDetailFrame
        icon="sidebar.left"
        title={m(msg("Select a workflow run"))}
        detail={m(msg("Choose a workflow run from the sidebar to inspect it."))}
      />
    );
  }
  if (list === "issues") {
    return <SimpleEmptyDetail kind="issues" />;
  }
  return (
    <EmptyDetailFrame
      icon="sidebar.left"
      title={m(msg("Select a pull request"))}
      detail={m(msg("Choose a pull request from the sidebar to review it."))}
    />
  );
}

function SimpleEmptyDetail(props: { readonly kind: "issues" | "settings" }) {
  const m = useMessages();
  if (props.kind === "settings") {
    return (
      <EmptyDetailFrame
        icon="sidebar.left"
        title={m(msg("Select a setting"))}
        detail={m(msg("Choose a page from the sidebar."))}
      />
    );
  }
  return (
    <EmptyDetailFrame
      icon="sidebar.left"
      title={m(msg("Select an issue"))}
      detail={m(msg("Choose an issue from the sidebar to read it."))}
    />
  );
}

function EmptyDetailFrame(props: {
  readonly icon: string;
  readonly title: string;
  readonly detail: string;
  readonly actionLabel?: string;
  readonly onAction?: () => void;
}) {
  const theme = useTheme();
  return (
    <View
      layout={{
        flex: 1,
        alignItems: "center",
        justifyContent: "center",
        paddingLeft: 40,
        paddingRight: 40,
      }}
      style={{ background: theme.screen }}
    >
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
