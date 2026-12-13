import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthFilesystemReadScope, type OrchestrationMessageContext } from "@t3tools/contracts";
import { msg } from "gt-i18n";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { onAppStateChange } from "../../platform/deviceSignals.ts";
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
import { projectEnvironment } from "../../state/projects.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { useEnvironmentScope } from "../../state/server.ts";
import { Button } from "../../ui/Button.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { KeyboardInset } from "../../ui/KeyboardInset.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { alert, chooseOption, dismissKeyboard } from "../../ui/uikit.ts";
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
  const [openingScratch, setOpeningScratch] = useState(false);
  const openingScratchRef = useRef(false);
  const context = useNewChatContext(draft);
  const {
    targets,
    allProjects,
    target,
    environmentId,
    projects,
    scratchOffered,
    scratchReady,
    isScratchDraft,
    fallbackProject,
    project,
  } = context;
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

  const offersNoRepositoryChoice =
    workspaceMode === "worktree" && context.repositoryChoices?.length === 0;
  const refreshRepositoryChoices = useEffectEvent(context.refreshRepositoryChoices);
  // A hidden repository picker has nothing to press; re-read on entry or app return.
  useEffect(() => {
    if (!offersNoRepositoryChoice) return;
    refreshRepositoryChoices();
    return onAppStateChange((state) => {
      if (state === "active") refreshRepositoryChoices();
    });
  }, [offersNoRepositoryChoice]);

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
  const selectScratch = async () => {
    if (environmentId === null || !scratchReady || openingScratchRef.current) return;
    openingScratchRef.current = true;
    setOpeningScratch(true);
    const result = await runAtomCommand(
      appAtomRegistry,
      projectEnvironment.openScratch,
      { environmentId, input: {} },
      { reportFailure: false },
    );
    openingScratchRef.current = false;
    setOpeningScratch(false);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        alert(
          mNow(msg("Could not start without a project")),
          errorDisplayMessage(error, mNow) ??
            mNow(msg("The folder for threads without a project could not be created.")),
        );
      }
      return;
    }
    updateNewChat({
      environmentId: result.value.environmentId,
      projectId: result.value.id,
      workspaceMode: "local",
      baseBranch: null,
      repositories: null,
    });
  };
  const chooseProject = () => {
    dismissKeyboard();
    const scratchIndex = scratchReady ? 0 : -1;
    const options = [
      ...(scratchReady ? [{ title: m(msg("No project")), selected: isScratchDraft }] : []),
      ...projects.map((entry) => ({
        title: entry.title,
        selected: !isScratchDraft && entry.id === project?.id,
      })),
      { title: m(msg("Add project…")), selected: false },
    ];
    void chooseOption(m(msg("Choose project")), options).then((index) => {
      if (index < 0) return;
      if (index === scratchIndex) {
        void selectScratch();
        return;
      }
      const projectIndex = scratchReady ? index - 1 : index;
      const chosen = projects[projectIndex];
      if (chosen) updateNewChat({ projectId: chosen.id, baseBranch: null, repositories: null });
      else if (projectIndex === projects.length) addProject();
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
    if (ready && branchesResult._tag === "Initial" && project !== null && !isScratchDraft)
      return m(msg("Still reading the project's branches."));
    setSubmitting(true);
    const result = await startNewChat({
      draft: effective,
      text,
      attachments,
      mentions,
      currentBranch,
      isGitRepo: isScratchDraft ? false : branchList === null && !ready ? null : isGitRepo,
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
      subtitle: isScratchDraft ? mNow(msg("No project")) : (project?.title ?? ""),
    });
    return null;
  };

  const isCodingDraft =
    !isScratchDraft &&
    project?.isCompany !== true &&
    (context.canWorktree || project?.repositoryIdentity != null);
  const [headingBefore = "", headingAfter = ""] = m(
    isCodingDraft
      ? msg`What should we build in ${{ project: HEADING_PROJECT_SLOT }}?`
      : msg`What should we work on in ${{ project: HEADING_PROJECT_SLOT }}?`,
  ).split(HEADING_PROJECT_SLOT);
  const projectLabel = isScratchDraft ? m(msg("No project")) : (project?.title ?? "");

  const accessory =
    project === null ? null : (
      <View layout={{ gap: 0, paddingLeft: 4, paddingRight: 4 }}>
        <View layout={{ flexDirection: "row", alignItems: "center" }}>
          <InlineControl icon="folder" label={projectLabel} onPress={chooseProject} chevron />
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
                onPress={() => {
                  context.refreshRepositoryChoices();
                  openPicker("NewChatRepositories");
                }}
                chevron
              />
            ) : null}
            {isGitRepo ? (
              <InlineControl
                icon="arrow.triangle.branch"
                label={
                  workspaceMode === "worktree"
                    ? m(msg`From ${{ branchName: baseBranch ?? "HEAD" }}`)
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
          paddingTop: insets.top + 24,
          paddingBottom: insets.bottom + 96,
          gap: 6,
        }}
      >
        <View layout={{ flexGrow: 1 }} />
        {target === null ? (
          <Text fontSize={17} color={theme.secondary} numberOfLines={0}>
            {m(msg("Connect an environment in Settings to start a thread."))}
          </Text>
        ) : project === null ? (
          projects.length > 0 ? (
            <View layout={{ alignItems: "center", gap: 16 }}>
              <Text fontSize={17} color={theme.secondary} numberOfLines={0}>
                {m(msg("Choose a project to start a new thread."))}
              </Text>
              <View layout={{ flexDirection: "row", gap: 10 }}>
                <Button
                  label={m(msg("Choose project"))}
                  icon="folder"
                  tone="primary"
                  onPress={chooseProject}
                />
                {scratchOffered ? (
                  <Button
                    label={openingScratch ? m(msg("Starting…")) : m(msg("No project"))}
                    icon="text.bubble"
                    tone="secondary"
                    disabled={!scratchReady || openingScratch}
                    onPress={() => void selectScratch()}
                  />
                ) : null}
              </View>
            </View>
          ) : (
            <View layout={{ alignItems: "center", gap: 16 }}>
              <Text fontSize={17} color={theme.secondary} numberOfLines={0}>
                {m(msg`${{ environment: target.label }} has no projects yet.`)}
              </Text>
              <View layout={{ flexDirection: "row", gap: 10 }}>
                <Button
                  label={m(msg("Add project"))}
                  icon="plus"
                  tone="primary"
                  onPress={addProject}
                />
                {scratchOffered ? (
                  <Button
                    label={openingScratch ? m(msg("Starting…")) : m(msg("No project"))}
                    icon="text.bubble"
                    tone="secondary"
                    disabled={!scratchReady || openingScratch}
                    onPress={() => void selectScratch()}
                  />
                ) : null}
              </View>
            </View>
          )
        ) : isScratchDraft ? (
          <>
            <Text fontSize={24} fontWeight="medium" color={theme.foreground}>
              {m(msg("What should we work on?"))}
            </Text>
            <View layout={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
              <InlineControl
                icon="folder"
                label={m(msg("No project"))}
                onPress={chooseProject}
                chevron
              />
              {targets.length > 1 ? (
                <InlineControl
                  icon={target.connected === false ? "wifi.slash" : "desktopcomputer"}
                  label={target.label}
                  onPress={chooseEnvironment}
                  chevron
                />
              ) : null}
            </View>
          </>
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
        <View layout={{ flexGrow: 2 }} />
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
