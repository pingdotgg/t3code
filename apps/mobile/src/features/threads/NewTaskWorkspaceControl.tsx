import { useAtomValue } from "@effect/atom-react";
import type { MenuAction } from "@react-native-menu/menu";
import { useGT } from "gt-react-native";
import { useState, type ReactNode } from "react";
import { Platform } from "react-native";

import { ComposerInlineControl } from "../../components/ComposerToolbar";
import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import * as Dialog from "../../components/ui/Dialog";
import { Menu } from "../../components/ui/Menu";
import {
  cancelSandboxOperation,
  dismissSandboxOperation,
  sandboxOperationAtom,
} from "../../state/sandbox";
import { useNewTaskSandbox } from "../sandboxes/useNewTaskSandbox";
import { useSandboxProfileNote } from "../sandboxes/useSandboxProfileNote";

const NEW_SANDBOX_PREFIX = "sandbox:";

/**
 * Where the new thread works: the current checkout, a new worktree, or a new sandbox on the
 * project's last used (else default) profile. A sandbox made from here shows its progress here.
 */
export function NewTaskWorkspaceControl(props: {
  readonly label: string;
  readonly renderIcon: (size: number) => ReactNode;
  readonly workspaceMode: "local" | "worktree";
  readonly canUseWorktree: boolean;
  readonly disabled: boolean;
  readonly onSetWorkspaceMode: (mode: "local" | "worktree") => void;
  readonly onChooseSandbox: () => void;
}) {
  const gt = useGT();
  const sandbox = useNewTaskSandbox({ skipInsideSandbox: true });
  const profileNote = useSandboxProfileNote(sandbox.profileReason);
  const operation = useAtomValue(sandboxOperationAtom);
  // The operation atom is app-wide; only a sandbox started from this chip takes it over.
  const [startedHere, setStartedHere] = useState(false);

  if (startedHere && operation && operation.kind === "create") {
    const failed = operation.phase === "failed";
    return (
      <ComposerInlineControl
        accessibilityHint={failed ? gt`Shows what went wrong` : gt`Offers to cancel`}
        {...(failed
          ? { icon: "exclamationmark.triangle" as const, tone: "warning" as const }
          : { renderIcon: () => <AppActivityIndicator size="small" /> })}
        label={failed ? gt`Sandbox failed` : operation.message}
        maxWidth="100%"
        showChevron={false}
        onPress={() =>
          failed
            ? Dialog.alert(gt`Sandbox failed`, operation.message, [
                {
                  text: gt`Dismiss`,
                  onPress: () => {
                    setStartedHere(false);
                    dismissSandboxOperation();
                  },
                },
              ])
            : Dialog.alert(operation.message, operation.logs.slice(-6).join("\n") || undefined, [
                { text: gt`Keep going`, style: "cancel" },
                {
                  text: gt`Cancel`,
                  style: "destructive",
                  onPress: () => {
                    setStartedHere(false);
                    cancelSandboxOperation();
                  },
                },
              ])
        }
      />
    );
  }

  const create = async (profile: string) => {
    setStartedHere(true);
    // A failure stays on the chip until dismissed; success moves the draft away.
    if (await sandbox.createSandbox(profile)) setStartedHere(false);
  };

  const profile = sandbox.profile;
  const offersSandbox = sandbox.available && !sandbox.draftInSandbox;
  const createDisabled = !sandbox.canCreate || sandbox.busy;
  const otherProfiles = sandbox.profiles.filter((candidate) => candidate.name !== profile);

  const sandboxActions: MenuAction[] = !offersSandbox
    ? []
    : [
        ...(profile === null
          ? []
          : [
              {
                id: `${NEW_SANDBOX_PREFIX}${profile}`,
                title: gt`New sandbox`,
                subtitle: [profile, profileNote(profile)].filter(Boolean).join(" · "),
                image: "plus",
                attributes: { disabled: createDisabled },
              },
              ...(otherProfiles.length > 0
                ? [
                    {
                      id: "other-profiles",
                      title: gt`Another profile`,
                      image: "ellipsis",
                      subactions: otherProfiles.map((candidate) => ({
                        id: `${NEW_SANDBOX_PREFIX}${candidate.name}`,
                        title: candidate.name,
                        subtitle: [candidate.provider, profileNote(candidate.name)]
                          .filter(Boolean)
                          .join(" · "),
                        attributes: { disabled: createDisabled },
                      })),
                    },
                  ]
                : []),
            ]),
        ...(sandbox.sandboxes.length > 0
          ? [{ id: "existing", title: gt`Existing sandbox…`, image: "cube" }]
          : []),
      ];

  const actions: MenuAction[] = [
    {
      id: "local",
      title: gt`Current checkout`,
      image: "folder",
      state: props.workspaceMode === "local" ? "on" : "off",
    },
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
    // Android's menu has no inline sections: an untitled group would show as a blank drill-in.
    ...(sandboxActions.length === 0
      ? []
      : Platform.OS === "android"
        ? sandboxActions
        : [{ id: "sandboxes", title: "", displayInline: true, subactions: sandboxActions }]),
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
        else if (id === "existing") props.onChooseSandbox();
        else if (id.startsWith(NEW_SANDBOX_PREFIX)) {
          void create(id.slice(NEW_SANDBOX_PREFIX.length));
        }
      }}
    >
      {control}
    </Menu>
  );
}
