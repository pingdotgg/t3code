import { useAtomValue } from "@effect/atom-react";
import { displaySandboxName } from "@t3tools/shared/sandbox/sandboxNames";
import { useGT, useMessages } from "gt-react-native";
import { Platform, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Menu } from "../../components/ui/Menu";
import { sandboxNameScriptAtom } from "../../state/preferences";
import { SelectionRow } from "../../components/ui/SelectionRow";
import { useNewTaskFlow } from "../threads/new-task-flow-provider";
import { SandboxOperationCard } from "./SandboxOperationCard";
import { sandboxSourceLabel, sandboxStatusLabel } from "./sandbox-presentation";
import { useSandboxConnections } from "./useSandboxActions";
import { useNewTaskSandbox } from "./useNewTaskSandbox";
import { useSandboxProfileNote } from "./useSandboxProfileNote";

/**
 * Sandboxes as places to run a new thread, under the machines in the draft's environment
 * picker. Picking one wakes and connects it, then moves the draft into its workspace.
 */
export function NewTaskSandboxSection(props: { readonly onPicked: () => void }) {
  const gt = useGT();
  const m = useMessages();
  const flow = useNewTaskFlow();
  const sandbox = useNewTaskSandbox();
  const connectionOf = useSandboxConnections();
  const profileNote = useSandboxProfileNote(sandbox.profileReason);
  const sandboxNameScript = useAtomValue(sandboxNameScriptAtom);

  if (!sandbox.available) return null;
  const { profile, profiles, sandboxes, repo } = sandbox;
  const disabled = !sandbox.canOperate || sandbox.busy;
  const createDisabled = disabled || !sandbox.canCreate;
  // From inside a sandbox, new ones are made from the machine the project came from.
  const offersNew = !sandbox.draftInSandbox;
  const otherProfiles = offersNew ? profiles.filter((candidate) => candidate.name !== profile) : [];

  const create = async (profileName: string) => {
    if (await sandbox.createSandbox(profileName)) props.onPicked();
  };

  const note = profile === null ? null : profileNote(profile);
  const newSubtitle =
    profile === null
      ? gt`No sandbox profile is configured`
      : [repo ? gt`Clones this project` : gt`An empty sandbox`, note].filter(Boolean).join(" · ");

  return (
    <View className="gap-3 pt-6">
      <Text textRole="footnote" className="px-2 font-t3-medium text-foreground-muted">
        {gt`Sandboxes`}
      </Text>
      <SandboxOperationCard />
      <View
        className={
          Platform.OS === "android"
            ? "overflow-hidden rounded-[28px] bg-grouped-card"
            : "overflow-hidden rounded-2xl bg-grouped-card"
        }
      >
        {offersNew ? (
          <SelectionRow
            isFirst
            isLast={otherProfiles.length === 0 && sandboxes.length === 0}
            icon="plus"
            title={profile === null ? gt`New sandbox` : gt`New sandbox on ${{ profile }}`}
            subtitle={newSubtitle}
            selected={false}
            disabled={createDisabled || profile === null}
            onPress={() => {
              if (profile !== null) void create(profile);
            }}
          />
        ) : null}
        {otherProfiles.length > 0 ? (
          <Menu
            accessibilityLabel={gt`New sandbox on another profile`}
            actions={otherProfiles.map((candidate) => ({
              id: candidate.name,
              title: candidate.name,
              subtitle: [candidate.provider, profileNote(candidate.name)]
                .filter(Boolean)
                .join(" · "),
              attributes: { disabled: createDisabled },
            }))}
            onPressAction={({ nativeEvent }) => void create(nativeEvent.event)}
          >
            <SelectionRow
              isLast={sandboxes.length === 0}
              icon="ellipsis"
              title={gt`Another profile`}
              subtitle={otherProfiles.map((candidate) => candidate.name).join(", ")}
              selected={false}
              disabled={createDisabled}
              onPress={() => undefined}
            />
          </Menu>
        ) : null}
        {sandboxes.map((entry, index) => {
          const connection = connectionOf(entry);
          return (
            <SelectionRow
              key={entry.name}
              isFirst={!offersNew && index === 0}
              isLast={index === sandboxes.length - 1}
              icon="cube"
              title={displaySandboxName(entry.name, sandboxNameScript)}
              subtitle={[sandboxStatusLabel(entry, m), sandboxSourceLabel(entry)].join(" · ")}
              selected={
                connection.environmentId !== null &&
                connection.environmentId === flow.selectedEnvironmentId
              }
              disabled={disabled}
              onPress={() =>
                void sandbox.openExisting(entry).then((opened) => {
                  if (opened) props.onPicked();
                })
              }
            />
          );
        })}
      </View>
    </View>
  );
}
