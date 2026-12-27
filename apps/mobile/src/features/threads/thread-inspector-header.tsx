import type { ReactElement } from "react";
import { useGT } from "gt-react-native";

import { AppBar, type AppBarMenu } from "../../components/ui/AppBar";
import { SheetHeader } from "../../components/ui/SheetHeader";

/** A thread shown outside its route: in the inspector pane, or presented full screen with a close. */
export type ThreadInspectorPresentation =
  | { readonly onMaximize: () => void; readonly onBack?: () => void }
  | { readonly onClose: () => void };

export function ThreadInspectorHeader(
  props: ThreadInspectorPresentation & {
    readonly title: string;
    readonly subtitle?: string;
    readonly agentsButton?: ReactElement | null;
    readonly activityMenu?: AppBarMenu | null;
  },
) {
  const gt = useGT();
  const menus = props.activityMenu ? [props.activityMenu] : [];
  if ("onMaximize" in props) {
    return (
      <AppBar
        title={props.title}
        subtitle={props.subtitle}
        onBack={props.onBack}
        pinnedAction={props.agentsButton}
        menus={menus}
        actions={[
          {
            accessibilityLabel: gt`Maximize thread`,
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
      trailing={props.agentsButton}
      onClose={props.onClose}
      menus={menus}
      accessibilityLabel={gt`Close thread`}
    />
  );
}
