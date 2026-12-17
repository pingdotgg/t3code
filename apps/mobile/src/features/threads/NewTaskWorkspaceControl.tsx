import type { MenuAction } from "@react-native-menu/menu";
import { useGT } from "gt-react-native";
import type { ReactNode } from "react";
import { ComposerInlineControl } from "../../components/ComposerToolbar";
import { Menu } from "../../components/ui/Menu";
import { useNewTaskSandbox } from "../sandboxes/useNewTaskSandbox";

export function NewTaskSandboxControl(props: {
  readonly disabled: boolean;
  readonly onPress: () => void;
}) {
  const gt = useGT();
  const sandbox = useNewTaskSandbox({ skipInsideSandbox: true });
  if (!sandbox.available || sandbox.draftInSandbox) return null;
  return (
    <ComposerInlineControl
      icon="cube"
      label={gt`New sandbox`}
      chevronDirection="right"
      disabled={props.disabled}
      onPress={props.onPress}
    />
  );
}

export function NewTaskWorkspaceControl(props: {
  readonly label: string;
  readonly renderIcon: (size: number) => ReactNode;
  readonly workspaceMode: "local" | "worktree";
  readonly forceWorktree: boolean;
  readonly sandbox: ReturnType<typeof useNewTaskSandbox>;
  readonly canUseWorktree: boolean;
  readonly disabled: boolean;
  readonly onSetWorkspaceMode: (mode: "local" | "worktree") => void;
  readonly onChooseSandbox: (tab: "new" | "connections") => void;
}) {
  const gt = useGT();
  const { sandbox } = props;
  const offersSandbox = sandbox.available && !sandbox.draftInSandbox;
  const actions: MenuAction[] = [
    ...(props.forceWorktree
      ? []
      : [
          {
            id: "local",
            title: gt`Current checkout`,
            image: "folder",
            state: props.workspaceMode === "local" ? ("on" as const) : ("off" as const),
          },
        ]),
    ...(props.canUseWorktree
      ? [
          {
            id: "worktree",
            title: gt`New worktree`,
            image: "arrow.triangle.branch",
            state: props.workspaceMode === "worktree" ? ("on" as const) : ("off" as const),
          },
        ]
      : []),
    ...(offersSandbox
      ? [
          {
            id: "new",
            title: gt`New sandbox`,
            image: "cube",
            ...(sandbox.profile ? { subtitle: sandbox.profile } : {}),
          },
          ...(sandbox.sandboxes.length
            ? [{ id: "connections", title: gt`Existing sandbox…`, image: "server.rack" }]
            : []),
        ]
      : []),
  ];
  const interactive = actions.length > 1 && !props.disabled;

  const control = (
    <ComposerInlineControl
      accessibilityLabel={gt`Workspace: ${{ workspace: props.label }}`}
      {...(interactive ? { accessibilityHint: gt`Chooses where the new thread works` } : {})}
      disabled={props.disabled}
      static={!interactive}
      renderIcon={props.renderIcon}
      label={props.label}
      maxWidth="100%"
      chevronDirection="down"
      showChevron={interactive}
    />
  );
  if (!interactive) return control;

  return (
    <Menu
      accessible
      accessibilityLabel={gt`Workspace: ${{ workspace: props.label }}`}
      accessibilityHint={gt`Chooses where the new thread works`}
      accessibilityRole="button"
      actions={actions}
      onPressAction={({ nativeEvent }) => {
        const id = nativeEvent.event;
        if (id === "local" || id === "worktree") props.onSetWorkspaceMode(id);
        else if (id === "new" || id === "connections") props.onChooseSandbox(id);
      }}
    >
      {control}
    </Menu>
  );
}
