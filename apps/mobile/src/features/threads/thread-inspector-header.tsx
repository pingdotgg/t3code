import { useGT } from "gt-react-native";

import { AppBar } from "../../components/ui/AppBar";
import type { AppBarAction } from "../../components/ui/AppBar.types";
import { SheetHeader } from "../../components/ui/SheetHeader";
import type { SideChatTabsConfig } from "./SideChatTabsBar";

/** A thread shown outside its route: in the inspector pane, or presented full screen with a close. */
export type ThreadInspectorPresentation =
  | {
      readonly onMaximize: () => void;
      /** Offered on a side chat beside its parent, which forks the parent again. */
      readonly onNewSideChat?: () => void;
      /** Shown beneath the inspector bar when viewing a side chat of the parent thread. */
      readonly sideChatTabs?: SideChatTabsConfig;
    }
  | { readonly onClose: () => void };

export function ThreadInspectorHeader(
  props: ThreadInspectorPresentation & { readonly title: string; readonly subtitle?: string },
) {
  const gt = useGT();
  if ("onMaximize" in props) {
    return (
      <AppBar
        title={props.title}
        subtitle={props.subtitle}
        actions={[
          ...(props.onNewSideChat
            ? [
                {
                  accessibilityLabel: gt("New side chat"),
                  icon: "plus",
                  onPress: props.onNewSideChat,
                } satisfies AppBarAction,
              ]
            : []),
          {
            accessibilityLabel: gt("Maximize thread"),
            icon: "arrow.up.left.and.arrow.down.right",
            onPress: props.onMaximize,
          },
        ]}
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
