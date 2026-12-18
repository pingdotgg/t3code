import { useGT } from "gt-react-native";

import { AppBar, type AppBarMenu } from "../../components/ui/AppBar";
import { SheetHeader } from "../../components/ui/SheetHeader";
import type { SideChatsControl } from "./sideChatsControl";

/** A thread shown outside its route: in the inspector pane, or presented full screen with a close. */
export type ThreadInspectorPresentation =
  | { readonly onMaximize: () => void; readonly onBack?: () => void }
  | { readonly onClose: () => void };

export function ThreadInspectorHeader(
  props: ThreadInspectorPresentation & {
    readonly title: string;
    readonly subtitle?: string;
    readonly activityMenu?: AppBarMenu | null;
    readonly sideChatsControl?: SideChatsControl | null;
  },
) {
  const gt = useGT();
  const sideChatsActions =
    props.sideChatsControl?.kind === "action" ? [props.sideChatsControl.action] : [];
  const menus = [
    ...(props.sideChatsControl?.kind === "menu" ? [props.sideChatsControl.menu] : []),
    ...(props.activityMenu ? [props.activityMenu] : []),
  ];
  if ("onMaximize" in props) {
    return (
      <AppBar
        title={props.title}
        subtitle={props.subtitle}
        onBack={props.onBack}
        menus={menus}
        actions={[
          ...sideChatsActions,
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
      onClose={props.onClose}
      actions={sideChatsActions}
      menus={menus}
      accessibilityLabel={gt`Close thread`}
    />
  );
}
