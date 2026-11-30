import { useAtomValue } from "@effect/atom-react";
import { AuthFilesystemReadScope, type OrchestrationMessageContext } from "@t3tools/contracts";
import { msg } from "gt-i18n";
import { useEffect, useState } from "react";
import { type StackNavigationProp, useNavigation } from "react-nitro-navigation";
import { Text, View } from "react-nitro-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import type { DraftAttachment } from "../../state/composerAttachments.ts";
import { readEnvironmentReady } from "../../state/threadOutbox.ts";
import {
  type NewChatDraft,
  newChatDraftAtom,
  startNewChat,
  updateNewChat,
} from "../../state/newChat.ts";
import { projectCloneAtom } from "../../state/projectClones.ts";
import { useEnvironmentScope } from "../../state/server.ts";
import { Button } from "../../ui/Button.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { KeyboardInset } from "../../ui/KeyboardInset.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { chooseOption, dismissKeyboard } from "../../ui/uikit.ts";
import { Composer } from "../thread/Composer.tsx";
import { useNewChatContext } from "./newChatContext.ts";
import { ProjectCloneBanner } from "./ProjectCloneBanner.tsx";
import { useSafeArea } from "../../ui/safeArea.ts";

// What RN's heading splits on to underline the project in the middle of its sentence.
const HEADING_PROJECT_SLOT = "\uE000";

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

function NewChatContent(props: { readonly draft: NewChatDraft }) {
  const { draft } = props;
  const theme = useTheme();
  const m = useMessages();
  const insets = useSafeArea("bottom", "left", "right", "top");
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const [submitting, setSubmitting] = useState(false);
  const context = useNewChatContext(draft);
  const { targets, allProjects, target, environmentId, projects, fallbackProject, project } =
    context;
  const { branchesResult, branchList, isGitRepo, currentBranch, workspaceMode, baseBranch } =
    context;
  const canReadFiles = useEnvironmentScope(environmentId, AuthFilesystemReadScope);
  const clone = useAtomValue(projectCloneAtom(environmentId, project?.id ?? null));
  const cloning = clone !== null && clone !== "pending" && clone.phase !== "done";
  // The model chip and picker read the draft's project for its default model.
  useEffect(() => {
    if (draft.projectId === null && fallbackProject !== null) {
      updateNewChat({ projectId: fallbackProject.id });
    }
  }, [draft.projectId, fallbackProject]);

  const effective: NewChatDraft = {
    ...draft,
    environmentId,
    projectId: project?.id ?? null,
    workspaceMode,
    baseBranch,
  };
  const threadRef = environmentId === null ? null : { environmentId, threadId: draft.threadId };

  const addProject = () => {
    dismissKeyboard();
    navigation.push("AddProject", environmentId === null ? undefined : { environmentId });
  };
  const chooseProject = () => {
    dismissKeyboard();
    void chooseOption(m(msg("Choose project")), [
      ...projects.map((entry) => ({ title: entry.title, selected: entry.id === project?.id })),
      { title: m(msg("Add project…")), selected: false },
    ]).then((index) => {
      const chosen = projects[index];
      if (chosen) updateNewChat({ projectId: chosen.id, baseBranch: null, repositories: null });
      else if (index === projects.length) addProject();
    });
  };
  const chooseEnvironment = () => {
    dismissKeyboard();
    void chooseOption(
      m(msg("Environment")),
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
        repositories: null,
      });
    });
  };
  const openPicker = (screen: "NewChatBranch" | "NewChatRepositories") => {
    dismissKeyboard();
    navigation.push(screen, undefined);
  };
  const openFiles = () => {
    if (environmentId === null) return;
    dismissKeyboard();
    navigation.push("ThreadFiles", { environmentId, threadId: draft.threadId });
  };

  // Offline, the thread waits in the outbox (listed as Unsent) and its refs stay unread.
  const send = async (
    text: string,
    attachments: ReadonlyArray<DraftAttachment>,
    mentions: OrchestrationMessageContext | undefined,
  ) => {
    if (submitting) return m(msg("Starting the thread…"));
    if (cloning) return m(msg("Wait for the project clone to finish."));
    const ready = environmentId !== null && readEnvironmentReady(environmentId);
    if (ready && branchesResult._tag === "Initial" && project !== null)
      return m(msg("Still reading the project's branches."));
    setSubmitting(true);
    const result = await startNewChat({
      draft: effective,
      text,
      attachments,
      mentions,
      currentBranch,
      isGitRepo: branchList === null && !ready ? null : isGitRepo,
      tracksGitRepositories: context.tracksGitRepositories,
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
      title: text.split("\n")[0]!.slice(0, 60) || mNow(msg("New thread")),
      subtitle: project?.title ?? "",
    });
    return null;
  };

  const [headingBefore = "", headingAfter = ""] = m(
    msg("What should we build in {project}?", { project: HEADING_PROJECT_SLOT }),
  ).split(HEADING_PROJECT_SLOT);

  const accessory =
    project === null ? null : (
      <View layout={{ gap: 0, paddingLeft: 4, paddingRight: 4 }}>
        <View layout={{ flexDirection: "row", alignItems: "center" }}>
          <InlineControl icon="folder" label={project.title} onPress={chooseProject} chevron />
          <InlineControl
            icon={target?.connected === false ? "wifi.slash" : "desktopcomputer"}
            label={target?.label ?? m(msg("Environment"))}
            {...(targets.length > 1 ? { onPress: chooseEnvironment } : {})}
            chevron
          />
        </View>
        {context.canWorktree ? (
          <View layout={{ flexDirection: "row", alignItems: "center" }}>
            <InlineControl
              icon={workspaceMode === "worktree" ? "plus.square.on.square" : "laptopcomputer"}
              label={
                workspaceMode === "worktree" ? m(msg("New worktree")) : m(msg("Current checkout"))
              }
              onPress={() =>
                updateNewChat({ workspaceMode: workspaceMode === "local" ? "worktree" : "local" })
              }
            />
            {workspaceMode === "worktree" && (context.repositoryChoices?.length ?? 0) > 0 ? (
              <InlineControl
                icon="folder.badge.plus"
                label={context.repositorySelection.label}
                onPress={() => openPicker("NewChatRepositories")}
                chevron
              />
            ) : null}
            {isGitRepo ? (
              <InlineControl
                icon="arrow.triangle.branch"
                label={
                  workspaceMode === "worktree"
                    ? m(msg("From {branchName}", { branchName: baseBranch ?? "HEAD" }))
                    : (currentBranch ?? m(msg("Detached HEAD")))
                }
                onPress={() => openPicker("NewChatBranch")}
                chevron
              />
            ) : workspaceMode === "worktree" ? (
              <InlineControl
                icon="arrow.triangle.branch"
                label={m(msg("Each from its default branch"))}
              />
            ) : null}
          </View>
        ) : null}
      </View>
    );

  return (
    <KeyboardInset layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar
        {...(project !== null && canReadFiles && project.workspaceRoot !== ""
          ? {
              actions: {
                items: [{ id: "files", title: m(msg("Files")), systemImage: "folder" }],
                onSelect: openFiles,
              },
            }
          : {})}
      />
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
            {m(msg("Connect an environment in Settings to start a thread."))}
          </Text>
        ) : project === null ? (
          <View layout={{ alignItems: "center", gap: 16 }}>
            <Text fontSize={17} color={theme.secondary} numberOfLines={0}>
              {m(msg("{environment} has no projects yet.", { environment: target.label }))}
            </Text>
            <Button label={m(msg("Add project"))} icon="plus" tone="primary" onPress={addProject} />
          </View>
        ) : (
          <>
            <Text fontSize={24} fontWeight="medium" color={theme.foreground}>
              {headingBefore.trimEnd()}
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
                {headingAfter}
              </Text>
            </View>
          </>
        )}
      </View>
      {cloning && project !== null ? (
        <View
          layout={{
            paddingLeft: insets.left + 12,
            paddingRight: insets.right + 12,
            paddingBottom: 8,
          }}
        >
          <ProjectCloneBanner
            clone={clone}
            project={project}
            onRemoved={() =>
              updateNewChat({ projectId: null, baseBranch: null, repositories: null })
            }
          />
        </View>
      ) : null}
      {threadRef === null || project === null ? null : (
        <Composer
          threadRef={threadRef}
          bottomInset={insets.bottom}
          placeholder={m(msg("Ask anything"))}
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
