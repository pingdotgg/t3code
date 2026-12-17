import { useGT } from "gt-react-native";
import { useWindowDimensions } from "react-native";

import { AppBar, type AppBarMenu, type AppBarMenuItem } from "../../components/ui/AppBar";
import {
  useAdaptiveWorkspaceLayout,
  useWorkspacePaneState,
} from "../layout/AdaptiveWorkspaceLayout";
import {
  buildThreadInspectorAppBarProps,
  type SideChatsControl,
  type ThreadInspectorPresentation,
} from "./sideChatsControl";

export type { ThreadInspectorPresentation };

export function ThreadInspectorHeader(
  props: ThreadInspectorPresentation & {
    readonly title: string;
    readonly subtitle?: string;
    readonly activityMenu?: AppBarMenu | null;
    readonly sideChatsControl?: SideChatsControl | null;
    readonly titleMenuItems?: ReadonlyArray<AppBarMenuItem>;
  },
) {
  const gt = useGT();
  const { width: windowWidth } = useWindowDimensions();
  const { nativeInspectorWidth } = useAdaptiveWorkspaceLayout();
  const { panes } = useWorkspacePaneState();
  const presentation: ThreadInspectorPresentation =
    "onMaximize" in props
      ? { onMaximize: props.onMaximize, onBack: props.onBack }
      : { onClose: props.onClose };
  const paneWidth =
    "onMaximize" in presentation
      ? (panes.auxiliaryPaneWidth ??
        (nativeInspectorWidth > 0 ? nativeInspectorWidth : windowWidth))
      : windowWidth;

  return (
    <AppBar
      {...buildThreadInspectorAppBarProps({
        presentation,
        title: props.title,
        subtitle: props.subtitle,
        activityMenu: props.activityMenu,
        sideChatsControl: props.sideChatsControl,
        titleMenuItems: props.titleMenuItems,
        paneWidth,
        maximizeLabel: gt`Maximize thread`,
        closeLabel: gt`Close thread`,
      })}
    />
  );
}
