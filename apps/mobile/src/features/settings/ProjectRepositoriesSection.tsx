import { useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import {
  checkoutKey,
  checkoutLabels,
  FOLDER_STATE_LABELS,
  type ProjectFolderRow,
  projectFolderRows,
} from "@t3tools/client-runtime/project-folders";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { PROJECT_TRACKED_FOLDERS_MAX } from "@t3tools/contracts/project";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useGT, useMessages } from "gt-react-native";
import { Pressable } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListRow } from "../../components/ui/ListRow";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { Menu } from "../../components/ui/Menu";
import { projectDisk } from "../../state/filesystem";
import { formatEnvironmentQueryError } from "../../state/query";
import { useEnvironmentsWithScope } from "../../state/session";
import { ProblemRow } from "./components/ProblemRow";
import { SettingsSection } from "./components/SettingsSection";
import { useProjectFolderChange } from "./useProjectFolderChange";
import type { useSelectedProject } from "./useSelectedProject";

/** The folders a project's agents work in, each once over its checkouts. */
export function ProjectRepositoriesSection({
  project,
}: {
  readonly project: NonNullable<ReturnType<typeof useSelectedProject>>;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const { members } = project;
  const writable = useEnvironmentsWithScope(members, AuthOrchestrationOperateScope);
  const disk = useAtomValue(projectDisk.foldersOf(members));
  const { change, saving } = useProjectFolderChange();
  const checkouts = members.map((checkout, index) => {
    const read = disk[index] ?? null;
    return {
      checkout,
      folders:
        (read === null ? null : AsyncResult.getOrElse(read.list, () => null))?.folders ??
        checkout.trackedFolders ??
        [],
      scanned: read?.scanned ?? [],
      // A change builds on the listed folders, so it waits for the list that follows the last one.
      ready: writable.has(checkout.environmentId) && read?.list.waiting !== true,
      failure: read?.list._tag === "Failure" ? read.list.cause : null,
    };
  });
  const labels = checkoutLabels(
    members,
    (checkout) =>
      project.targets.find((target) => target.environmentId === checkout.environmentId)?.label ??
      gt`Environment`,
  );
  const labelOf = (checkout: EnvironmentProject) => labels.get(checkout) ?? "";
  const editable = new Set(
    saving ? [] : checkouts.filter((entry) => entry.ready).map((entry) => entry.checkout),
  );
  const open = new Set(
    checkouts
      .filter((entry) => entry.folders.length < PROJECT_TRACKED_FOLDERS_MAX)
      .map((entry) => entry.checkout),
  );
  const addable = members.filter((member) => editable.has(member) && open.has(member));
  const failure = checkouts.find((entry) => entry.failure !== null)?.failure ?? null;
  const describe = (row: ProjectFolderRow<EnvironmentProject>) => ({
    ...(row.everywhere
      ? {}
      : { detail: row.copies.map(({ checkout }) => labelOf(checkout)).join(", ") }),
    oneLine: true,
  });
  const show = (row: ProjectFolderRow<EnvironmentProject>) => {
    const paths = row.copies.map(({ checkout, folder }) =>
      members.length > 1 ? `${labelOf(checkout)}: ${folder.path}` : folder.path,
    );
    const removable =
      row.kind === "added" && row.copies.every(({ checkout }) => editable.has(checkout));
    Dialog.alert(
      row.name,
      [
        paths.join("\n"),
        row.kind === "discovered"
          ? gt`It is inside the project folder, so it is always part of the project.`
          : gt`Agents in this project stop working in it when you remove it. Files on disk are not touched.`,
      ].join("\n\n"),
      [
        { text: gt`Close`, style: "cancel" },
        ...(removable
          ? [
              {
                text: gt({ context: "verb, removes a folder from the project" })`Remove`,
                style: "destructive" as const,
                onPress: () => void change(row.copies, "remove"),
              },
            ]
          : []),
      ],
    );
  };
  const add = (member: EnvironmentProject) =>
    navigation.navigate("SettingsProjectFolder", {
      environmentId: member.environmentId,
      projectId: member.id,
    });
  const [only] = members;
  return (
    <SettingsSection
      title={gt`Repositories`}
      footer={
        open.size === 0
          ? gt`A project can cover up to ${{ max: PROJECT_TRACKED_FOLDERS_MAX }} folders.`
          : gt`Repositories in the project folder are included. Add others from anywhere.`
      }
    >
      {projectFolderRows(checkouts).map((row) =>
        row.kind === "suggested" ? (
          <ListActionRow
            key={row.key}
            icon="plus"
            label={gt`Add ${{ name: row.name }}`}
            description={gt`In workspace file`}
            {...describe(row)}
            disabled={
              !row.copies.every(({ checkout }) => editable.has(checkout) && open.has(checkout))
            }
            onPress={() => void change(row.copies, "add")}
          />
        ) : (
          <ListRow
            key={row.key}
            icon="folder"
            label={row.name}
            {...(row.state === "missing"
              ? { problem: m(FOLDER_STATE_LABELS.missing) }
              : row.state === "plain"
                ? { description: m(FOLDER_STATE_LABELS.plain) }
                : {})}
            {...describe(row)}
            onPress={() => show(row)}
          />
        ),
      )}
      {members.length === 1 && only ? (
        <ListRow
          icon="folder.badge.plus"
          label={gt`Add folder`}
          disabled={addable.length === 0}
          onPress={() => add(only)}
        />
      ) : (
        <Menu
          actions={members.map((member) => ({
            id: checkoutKey(member),
            title: labelOf(member),
            attributes: { disabled: !addable.includes(member) },
          }))}
          onPressAction={({ nativeEvent }) => {
            const member = members.find((entry) => checkoutKey(entry) === nativeEvent.event);
            if (member) add(member);
          }}
        >
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt`Add folder`}
            className="active:opacity-70"
          >
            <ListRowLayout
              icon="folder.badge.plus"
              label={gt`Add folder`}
              disabled={addable.length === 0}
              accessory={
                <SymbolView
                  name="chevron.down"
                  size={14}
                  tintColorClassName="accent-chevron"
                  type="monochrome"
                />
              }
            />
          </Pressable>
        </Menu>
      )}
      {failure === null ? null : (
        <ProblemRow
          icon="exclamationmark.triangle"
          title={gt`Could not read the folders`}
          reason={formatEnvironmentQueryError(failure, m)}
        />
      )}
    </SettingsSection>
  );
}
