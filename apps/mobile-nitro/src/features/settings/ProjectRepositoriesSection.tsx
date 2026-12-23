import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import {
  appendTrackedFolders,
  suggestedTrackedFolders,
} from "@t3tools/client-runtime/state/projects";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { AuthFilesystemReadScope, AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { PROJECT_TRACKED_FOLDERS_MAX, type ProjectTrackedFolder } from "@t3tools/contracts/project";
import type { WorkspaceFolderState } from "@t3tools/contracts/workspaceFolders";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { msg, type Msg } from "gt-i18n";
import { useState } from "react";
import { Text } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { filesystemEnvironment } from "../../state/filesystem.ts";
import { projectEnvironment } from "../../state/projects.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { useEnvironmentScope } from "../../state/server.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { alert, confirmAlert } from "../../ui/uikit.ts";
import { TextBlock } from "./controls.tsx";

const FOLDER_STATE_LABELS: Record<WorkspaceFolderState, string | Msg> = {
  git: msg("Git repository"),
  plain: msg({ context: "a plain folder that is not a Git repository" })`Folder`,
  missing: msg({ context: "folder state: not found on disk" })`Missing`,
};

const NO_RESULT = Atom.make(AsyncResult.initial<never, never>(false)).pipe(
  Atom.withLabel("nitro:project-repositories:none"),
);

/** Tracked folders are paths on one environment, so each checkout gets its own section. */
export function ProjectRepositoriesSection(props: {
  readonly member: EnvironmentProject;
  readonly title: string;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { member } = props;
  const tracked = member.trackedFolders ?? [];
  const canEdit = useEnvironmentScope(member.environmentId, AuthOrchestrationOperateScope);
  const canReadFiles = useEnvironmentScope(member.environmentId, AuthFilesystemReadScope);
  // Read from disk: the project's own copy of the list can be a moment behind a clone.
  const listAtom = canReadFiles
    ? filesystemEnvironment.listFolders({
        environmentId: member.environmentId,
        input: { projectId: member.id },
      })
    : NO_RESULT;
  const listResult = useAtomValue(listAtom);
  const refreshList = useAtomRefresh(listAtom);
  const folders: ReadonlyArray<ProjectTrackedFolder & { state?: WorkspaceFolderState }> =
    AsyncResult.getOrElse(listResult, () => null)?.folders ?? tracked;
  // Only a workspace file's folders are offered: the rest is found without asking.
  const scanResult = useAtomValue(
    canReadFiles
      ? filesystemEnvironment.scanFolders({
          environmentId: member.environmentId,
          input: { workspaceRoot: member.workspaceRoot },
        })
      : NO_RESULT,
  );
  const suggested = suggestedTrackedFolders(
    folders,
    AsyncResult.getOrElse(scanResult, () => null)?.folders ?? [],
  );
  const [isSaving, setIsSaving] = useState(false);
  // A save builds on the listed folders, so it waits for the list that follows the last one.
  const isBusy = isSaving || (canReadFiles && listResult.waiting);
  const added = folders.filter((folder) => folder.discovered !== true);

  // One folder in or out: the server applies it to its own list, which another client may have
  // changed while a confirmation was open here.
  const save = async (
    change: { readonly track: ProjectTrackedFolder } | { readonly untrack: string },
  ) => {
    setIsSaving(true);
    const result = await runAtomCommand(
      appAtomRegistry,
      projectEnvironment.update,
      {
        environmentId: member.environmentId,
        input: {
          projectId: member.id,
          ...("track" in change
            ? { trackFolders: [{ path: change.track.path, name: change.track.name }] }
            : { untrackFolders: [change.untrack] }),
        },
      },
      { reportFailure: false },
    );
    setIsSaving(false);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        alert(
          mNow(msg("Failed to update repositories")),
          error instanceof Error ? error.message : mNow(msg("An error occurred.")),
        );
      }
      return;
    }
    refreshList();
  };

  const remove = (folder: ProjectTrackedFolder) =>
    void confirmAlert({
      title: m(msg("Remove folder")),
      message: m(
        msg`Agents in this project stop working in ${{ name: folder.name }}. Files on disk are not touched.`,
      ),
      confirmTitle: m(msg({ context: "verb, removes a folder from the project" })`Remove`),
      destructive: true,
    }).then((confirmed) => {
      if (confirmed) void save({ untrack: folder.path });
    });

  const add = (folder: ProjectTrackedFolder) => {
    if (appendTrackedFolders(added, [folder]) === null) {
      alert(
        m(msg("Too many folders")),
        m(msg`A project can cover up to ${{ max: PROJECT_TRACKED_FOLDERS_MAX }} folders.`),
      );
      return;
    }
    void save({ track: folder });
  };

  if (folders.length === 0 && suggested.length === 0) {
    return (
      <GroupedSection title={props.title}>
        <TextBlock
          lines={[
            m(
              msg(
                "Repositories inside this project's folder are part of it as soon as they are there.",
              ),
            ),
          ]}
        />
      </GroupedSection>
    );
  }

  const inert = !canEdit || isBusy;
  return (
    <GroupedSection title={props.title}>
      {[
        ...folders.map((folder) => (
          <GroupedRow
            key={folder.path}
            icon="folder"
            title={folder.name}
            subtitle={
              folder.state === undefined
                ? folder.path
                : `${folder.path}\n${m(FOLDER_STATE_LABELS[folder.state])}`
            }
            {...(folder.state === "missing" ? { iconColor: theme.warningForeground } : {})}
            accessory={
              // A repository inside the project folder is there for as long as it is on disk.
              folder.discovered === true ? undefined : (
                <Pressable
                  onPress={() => {
                    if (!inert) remove(folder);
                  }}
                  layout={{ paddingLeft: 12, paddingRight: 12, paddingTop: 6, paddingBottom: 6 }}
                  style={{
                    background: theme.card,
                    cornerRadius: 14,
                    opacity: inert ? 0.4 : 1,
                  }}
                >
                  <Text fontSize={12} fontWeight="medium" color={theme.danger}>
                    {m(msg({ context: "verb, removes a folder from the project" })`Remove`)}
                  </Text>
                </Pressable>
              )
            }
          />
        )),
        ...suggested.map((folder) => (
          <GroupedRow
            key={folder.path}
            icon="plus"
            title={m(msg`Add ${{ name: folder.name }}`)}
            subtitle={m(msg`Listed in the workspace file · ${{ path: folder.path }}`)}
            {...(inert ? { tint: theme.tertiary } : { onPress: () => add(folder) })}
          />
        )),
      ]}
    </GroupedSection>
  );
}
