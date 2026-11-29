import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import type { EnvironmentId } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { useEffect, useState } from "react";
import { type StackNavigationProp, useNavigation } from "react-nitro-navigation";
import { Text, useSafeAreaInsets, View } from "react-nitro-renderer";

import type { DetailRoutes } from "../../routes.ts";
import type { DraftAttachment } from "../../state/composerAttachments.ts";
import { readEnvironmentReady } from "../../state/threadOutbox.ts";
import {
  defaultWorkspaceMode,
  type NewChatDraft,
  newChatDraftAtom,
  startNewChat,
  updateNewChat,
} from "../../state/newChat.ts";
import { serverEnvironment } from "../../state/server.ts";
import { workspaceConnections } from "../../state/threadList.ts";
import { environmentProjects, environmentThreadShells } from "../../state/threads.ts";
import { vcsEnvironment } from "../../state/vcs.ts";
import { Icon } from "../../ui/Icon.tsx";
import { KeyboardInset } from "../../ui/KeyboardInset.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { chooseOption, dismissKeyboard } from "../../ui/uikit.ts";
import { Composer } from "../thread/Composer.tsx";

const NO_REFS = Atom.make(AsyncResult.initial<never>());

/** Every enabled environment, as apps/mobile's new task offers; an offline one queues the thread. */
const newChatTargetsAtom = Atom.make((get) =>
  get(workspaceConnections.environmentsAtom).flatMap((environment) =>
    environment.isEnabled
      ? [
          {
            environmentId: environment.environmentId,
            label: environment.environmentLabel,
            connected: environment.connectionState === "connected",
          },
        ]
      : [],
  ),
).pipe(Atom.withLabel("nitro:new-chat-targets"));

/** A small inline control above the draft, like apps/mobile's ComposerInlineControl. */
function InlineControl(props: {
  readonly icon: string;
  readonly label: string;
  readonly onPress?: () => void;
  readonly chevron?: boolean;
}) {
  const theme = useTheme();
  const enabled = props.onPress !== undefined;
  return (
    <Pressable
      onPress={() => props.onPress?.()}
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 5,
        height: 30,
        paddingLeft: 8,
        paddingRight: 8,
        flexShrink: 1,
      }}
    >
      <Icon name={props.icon} size={13} color={theme.secondary} />
      <Text
        fontSize={14}
        color={enabled ? theme.foreground : theme.secondary}
        numberOfLines={1}
        ellipsizeMode="tail"
        layout={{ flexShrink: 1 }}
      >
        {props.label}
      </Text>
      {props.chevron && enabled ? (
        <Icon name="chevron.right" size={10} color={theme.tertiary} />
      ) : null}
    </Pressable>
  );
}

/** The project a draft opens on: the one with the latest thread, else the first listed. */
function useDefaultProject(
  environmentId: EnvironmentId | null,
  projects: ReadonlyArray<EnvironmentProject>,
) {
  const threads = useAtomValue(environmentThreadShells.navigationThreadShellsAtom);
  if (environmentId === null) return null;
  const latest = threads
    .filter((thread) => thread.environmentId === environmentId && thread.archivedAt === null)
    .toSorted((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt))[0];
  return projects.find((project) => project.id === latest?.projectId) ?? projects[0] ?? null;
}

function NewChatContent(props: { readonly draft: NewChatDraft }) {
  const { draft } = props;
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const [submitting, setSubmitting] = useState(false);
  const targets = useAtomValue(newChatTargetsAtom);
  const allProjects = useAtomValue(environmentProjects.projectsAtom);
  const target =
    targets.find((entry) => entry.environmentId === draft.environmentId) ??
    targets.find((entry) => entry.connected) ??
    targets[0] ??
    null;
  const environmentId = target?.environmentId ?? null;
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const projects = allProjects.filter(
    (project) =>
      project.environmentId === environmentId &&
      !isScratchProject(project, config?.scratchWorkspaceRoot),
  );
  const fallbackProject = useDefaultProject(environmentId, projects);
  const project = projects.find((entry) => entry.id === draft.projectId) ?? fallbackProject;
  // The model chip and picker read the draft's project for its default model.
  useEffect(() => {
    if (draft.projectId === null && fallbackProject !== null) {
      updateNewChat({ projectId: fallbackProject.id });
    }
  }, [draft.projectId, fallbackProject]);

  const branchesResult = useAtomValue(
    environmentId !== null && project !== null && project.workspaceRoot !== ""
      ? vcsEnvironment.listRefs({
          environmentId,
          input: { cwd: project.workspaceRoot, refKind: "local", limit: 100 },
        })
      : NO_REFS,
  );
  const branchList = AsyncResult.getOrElse(branchesResult, () => null);
  const isGitRepo = branchList?.isRepo ?? false;
  const currentBranch = branchList?.refs.find((branch) => branch.current)?.name ?? null;
  const defaultBranch = branchList?.refs.find((branch) => branch.isDefault)?.name ?? null;
  const workspaceMode = isGitRepo
    ? (draft.workspaceMode ?? defaultWorkspaceMode(config, project))
    : "local";
  const baseBranch = draft.baseBranch ?? currentBranch ?? defaultBranch;

  const effective: NewChatDraft = {
    ...draft,
    environmentId,
    projectId: project?.id ?? null,
    workspaceMode,
    baseBranch,
  };
  const threadRef = environmentId === null ? null : { environmentId, threadId: draft.threadId };

  const chooseProject = () => {
    dismissKeyboard();
    void chooseOption(
      "Project",
      projects.map((entry) => ({ title: entry.title, selected: entry.id === project?.id })),
    ).then((index) => {
      const chosen = projects[index];
      if (chosen) updateNewChat({ projectId: chosen.id, baseBranch: null });
    });
  };
  const chooseEnvironment = () => {
    dismissKeyboard();
    void chooseOption(
      "Environment",
      targets.map((entry) => ({
        title: entry.label,
        selected: entry.environmentId === environmentId,
      })),
    ).then((index) => {
      const chosen = targets[index];
      if (!chosen || chosen.environmentId === environmentId) return;
      // The same project on the other machine, matched by title as apps/mobile falls back to.
      const match = allProjects.find(
        (entry) => entry.environmentId === chosen.environmentId && entry.title === project?.title,
      );
      updateNewChat({
        environmentId: chosen.environmentId,
        projectId: match?.id ?? null,
        baseBranch: null,
      });
    });
  };
  const chooseBaseBranch = () => {
    const branches = branchList?.refs ?? [];
    if (branches.length === 0) return;
    dismissKeyboard();
    void chooseOption(
      "Base branch",
      branches.map((branch) => ({ title: branch.name, selected: branch.name === baseBranch })),
    ).then((index) => {
      const chosen = branches[index];
      if (chosen) updateNewChat({ baseBranch: chosen.name });
    });
  };

  // Offline, the thread waits in the outbox (listed as Unsent) and its refs stay unread.
  const send = async (text: string, attachments: ReadonlyArray<DraftAttachment>) => {
    if (submitting) return "Starting the thread…";
    const ready = environmentId !== null && readEnvironmentReady(environmentId);
    if (ready && branchesResult._tag === "Initial" && project !== null)
      return "Still reading the project's branches.";
    setSubmitting(true);
    const result = await startNewChat({
      draft: effective,
      text,
      attachments,
      currentBranch,
      isGitRepo: branchList === null && !ready ? null : isGitRepo,
    });
    setSubmitting(false);
    if (result.failure !== null) return result.failure;
    if (result.queued || environmentId === null) {
      navigation.goBack();
      return null;
    }
    navigation.replace("Thread", {
      environmentId,
      threadId: draft.threadId,
      title: text.split("\n")[0]!.slice(0, 60) || "New thread",
      subtitle: project?.title ?? "",
    });
    return null;
  };

  const accessory =
    project === null ? null : (
      <View layout={{ gap: 0, paddingLeft: 4, paddingRight: 4 }}>
        <View layout={{ flexDirection: "row", alignItems: "center" }}>
          <InlineControl icon="folder" label={project.title} onPress={chooseProject} chevron />
          <InlineControl
            icon={target?.connected === false ? "wifi.slash" : "desktopcomputer"}
            label={target?.label ?? "Environment"}
            {...(targets.length > 1 ? { onPress: chooseEnvironment } : {})}
            chevron
          />
        </View>
        {isGitRepo ? (
          <View layout={{ flexDirection: "row", alignItems: "center" }}>
            <InlineControl
              icon={workspaceMode === "worktree" ? "plus.square.on.square" : "laptopcomputer"}
              label={workspaceMode === "worktree" ? "New worktree" : "Current checkout"}
              onPress={() =>
                updateNewChat({ workspaceMode: workspaceMode === "local" ? "worktree" : "local" })
              }
            />
            <InlineControl
              icon="arrow.triangle.branch"
              label={
                workspaceMode === "worktree"
                  ? `From ${baseBranch ?? "HEAD"}`
                  : (currentBranch ?? "Detached")
              }
              {...(workspaceMode === "worktree" ? { onPress: chooseBaseBranch } : {})}
              chevron
            />
          </View>
        ) : null}
      </View>
    );

  return (
    <KeyboardInset layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar />
      <View
        layout={{
          flex: 1,
          alignItems: "center",
          paddingLeft: insets.left + 24,
          paddingRight: insets.right + 24,
          // Upper third, so it stays clear of the composer when the keyboard raises it: Nitro's
          // TextInput reports no focus to hide it with.
          paddingTop: insets.top + 140,
          gap: 6,
        }}
      >
        {target === null ? (
          <Text fontSize={17} color={theme.secondary} numberOfLines={0}>
            Connect an environment in Settings to start a thread.
          </Text>
        ) : project === null ? (
          <Text fontSize={17} color={theme.secondary} numberOfLines={0}>
            {`${target.label} has no projects yet.`}
          </Text>
        ) : (
          <>
            <Text fontSize={24} fontWeight="medium" color={theme.foreground}>
              What should we build in
            </Text>
            <View layout={{ flexDirection: "row", alignItems: "center" }}>
              <Pressable onPress={chooseProject} layout={{ maxWidth: 250 }}>
                <Text
                  fontSize={24}
                  fontWeight="medium"
                  color={theme.foreground}
                  numberOfLines={1}
                  ellipsizeMode="tail"
                >
                  {project.title}
                </Text>
                <View layout={{ height: 1 }} style={{ background: theme.secondary }} />
              </Pressable>
              <Text fontSize={24} fontWeight="medium" color={theme.foreground}>
                ?
              </Text>
            </View>
          </>
        )}
      </View>
      {threadRef === null || project === null ? null : (
        <Composer
          threadRef={threadRef}
          bottomInset={insets.bottom}
          placeholder="Describe a task"
          accessory={accessory}
          onSend={send}
        />
      )}
    </KeyboardInset>
  );
}

/** apps/mobile's new-task draft: pick where it runs, then the first message creates the thread. */
export function NewChatScreen() {
  const draft = useAtomValue(newChatDraftAtom);
  return draft === null ? null : <NewChatContent draft={draft} />;
}
