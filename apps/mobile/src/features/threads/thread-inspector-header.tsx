import { useGT } from "gt-react-native";

import { AppBar } from "../../components/ui/AppBar";
import type { AppBarAction } from "../../components/ui/AppBar.types";
import { ScreenHeaderButton } from "../../components/ui/ScreenHeaderButton";
import { SheetHeader } from "../../components/ui/SheetHeader";

export interface SideChatInspectorActions {
  readonly listOpen: boolean;
  readonly onToggleList: () => void;
  readonly onNewSideChat?: () => void;
}

/** A thread shown outside its route: in the inspector pane, or presented full screen with a close. */
export type ThreadInspectorPresentation =
  | {
      readonly onMaximize: () => void;
      readonly sideChats?: SideChatInspectorActions;
    }
  | { readonly onClose: () => void };

export function ThreadInspectorHeader(
  props: ThreadInspectorPresentation & { readonly title: string; readonly subtitle?: string },
) {
  const gt = useGT();
  if ("onMaximize" in props) {
    const maximize = {
      accessibilityLabel: gt("Maximize thread"),
      icon: "arrow.up.left.and.arrow.down.right",
      onPress: props.onMaximize,
    } satisfies AppBarAction;
    const { sideChats } = props;
    const listAction: AppBarAction | undefined = sideChats && {
      accessibilityLabel: sideChats.listOpen ? gt("Show conversation") : gt("Show side chats"),
      icon: sideChats.listOpen ? "bubble.left.and.bubble.right" : "line.3.horizontal",
      selected: sideChats.listOpen,
      separateBackground: false,
      onPress: sideChats.onToggleList,
    };
    return (
      <AppBar
        title={props.title}
        subtitle={props.subtitle}
        actions={[listAction ?? maximize]}
        // Keep all side-chat tools in the bar, including on narrow Android panes.
        trailing={
          sideChats
            ? [
                sideChats.onNewSideChat ? (
                  <ScreenHeaderButton
                    key="new"
                    accessibilityLabel={gt("New side chat")}
                    icon="plus"
                    onPress={sideChats.onNewSideChat}
                  />
                ) : null,
                <ScreenHeaderButton key="maximize" {...maximize} />,
              ]
            : undefined
        }
        hideBottomBorder
      />
    );
  }
  return (
    <SheetHeader
      title={props.title}
      subtitle={props.subtitle}
      onClose={props.onClose}
      accessibilityLabel={gt("Close thread")}
    />
  );
}
