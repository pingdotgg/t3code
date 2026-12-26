import { useGT } from "gt-react-native";

import { AppBar, type AppBarMenu } from "../../components/ui/AppBar";
import { SheetHeader } from "../../components/ui/SheetHeader";

/** A thread shown beside the main conversation or presented full screen. */
export type ThreadInspectorPresentation =
  | { readonly onMaximize: () => void; readonly onBack?: () => void; readonly onOpenMain?: never }
  | { readonly onClose: () => void; readonly onOpenMain?: () => void };

export function ThreadInspectorHeader(
  props: ThreadInspectorPresentation & {
    readonly title: string;
    readonly subtitle?: string;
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
      onClose={props.onClose}
      menus={menus}
      presentation={props.onOpenMain ? "inline" : "native"}
      accessibilityLabel={props.onOpenMain ? gt`Close pane` : gt`Close thread`}
      actions={
        props.onOpenMain
          ? [
              {
                accessibilityLabel: gt`Open in main view`,
                icon: "arrow.up.left.and.arrow.down.right",
                onPress: props.onOpenMain,
              },
            ]
          : undefined
      }
    />
  );
}
