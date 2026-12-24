import {
  adoptNewThreadPlacement,
  balancedSendDeadline,
  draftBalanceAtom,
  newThreadPlacementAtom,
} from "@t3tools/client-runtime/load-balancing";
import { ensureLayoutCommandsApproved } from "@t3tools/client-runtime/worktree-layout-approval";
import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  executeAtomQuery,
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { AuthFilesystemReadScope } from "@t3tools/contracts/auth";
import type { OrchestrationMessageContext } from "@t3tools/contracts/composerContext";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";
import { truncate } from "@t3tools/shared/String";
import * as Atom from "effect/reactivity/Atom";
import { msg, part, select } from "gt-i18n";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { Platform } from "nitro-ui-core";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { useIsFocused } from "../../lib/screenState.ts";
import { onAppStateChange } from "../../platform/deviceSignals.ts";
import type { DetailRoutes } from "../../routes.ts";
import {
  type DraftAttachment,
  draftAttachmentsAtom,
  useDraftImportsPending,
} from "../../state/composerAttachments.ts";
import {
  composerDraftsAtom,
  forgetNewChatTarget,
  readComposerDraft,
  setNewChatTarget,
} from "../../state/composerDrafts.ts";
import { showWorktreeCommands } from "../settings/worktreeCommandsSheet.tsx";
import { vcsEnvironment } from "../../state/vcs.ts";
import { readEnvironmentReady } from "../../state/threadOutbox.ts";
import {
  balanceNewChat,
  copyNewChatSettings,
  defaultWorkspaceMode,
  draftStaysOnMachine,
  pickBalancedProject,
  type NewChatDraft,
  newChatDraftAtom,
  newChatReadyAtom,
  resetNewChat,
  sendNewChat,
  startNewChat,
  updateNewChat,
} from "../../state/newChat.ts";
import { projectCloneAtom } from "../../state/projectClones.ts";
import { projectEnvironment } from "../../state/projects.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { filesystemEnvironment } from "../../state/filesystem.ts";
import {
  readEnvironmentScope,
  serverEnvironment,
  useEnvironmentScope,
} from "../../state/server.ts";
import { type ComposerSettings, composerSettingsAtom } from "../../state/threads.ts";
import { Button } from "../../ui/Button.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { KeyboardInset } from "../../ui/KeyboardInset.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useIOSChromePosture } from "../../ui/chromePosture.ts";
import { useTheme } from "../../ui/theme.ts";
import { alert, dismissKeyboard } from "../../ui/uikit.ts";
import { ENVIRONMENT_MACHINE_SYMBOLS } from "../home/ThreadListRow.tsx";
import { changeRequestTermKind } from "../pull-requests/pullRequestPresentation.ts";
import { Composer } from "../thread/Composer.tsx";
import { useNewChatContext } from "./newChatContext.ts";
import { ProjectCloneBanner } from "./ProjectCloneBanner.tsx";
import { useDraftGitMenu } from "./useDraftGitMenu.ts";
import { useBottomInset } from "../../ui/bottomInsets.ts";
import { useSafeArea } from "../../ui/safeArea.ts";

const NO_SETTINGS = Atom.make<ComposerSettings>({});
// What RN's heading splits on to underline the project in the middle of its sentence.
const HEADING_PROJECT_SLOT = "\uE000";
// The hero sits a third of the way down the space above the composer, like apps/mobile; measured
// against it, the composer's own top margin adds a little to the third.
const HERO_RISE = 0.37;

/** apps/mobile's ComposerInlineControl: a quiet icon-and-label control above the draft. */
function InlineControl(props: {
  readonly icon: string | React.ReactNode;
  readonly label: string;
  readonly onPress?: () => void;
  readonly chevron?: boolean;
  readonly suffix?: React.ReactNode;
}) {
  const theme = useTheme();
  const enabled = props.onPress !== undefined;
  return (
    <Pressable
      onPress={() => props.onPress?.()}
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 6,
        height: 44,
        paddingLeft: 8,
        paddingRight: 8,
        flexShrink: 1,
      }}
      style={{ opacity: enabled ? 1 : 0.45 }}
    >
      {typeof props.icon === "string" ? (
        <Icon name={props.icon} size={16} color={theme.iconMuted} />
      ) : (
        props.icon
      )}
      <Text
        fontSize={14}
        fontWeight="medium"
        color={theme.muted}
        numberOfLines={1}
        iosRenderer="label"
        ellipsizeMode="tail"
        layout={{ flexShrink: 1 }}
      >
        {props.label}
      </Text>
      {props.chevron ? <Icon name="chevron.right" size={11} color={theme.iconMuted} /> : null}
      {props.suffix}
    </Pressable>
  );
}

/** apps/mobile's NewTaskWorkspaceIcon: a folder, badged with a branch unless it is the project checkout. */
function WorkspaceIcon(props: { readonly worktree: boolean }) {
  const theme = useTheme();
  const folder = <Icon name="folder" size={16} color={theme.iconMuted} />;
  if (!props.worktree) return folder;
  return (
    <View layout={{ width: 16, height: 16 }}>
      {folder}
      <View layout={{ position: "absolute", right: -4, bottom: -4 }}>
        <Icon name="arrow.triangle.branch" size={9} color={theme.iconMuted} />
      </View>
    </View>
  );
}

/** The first message on its way, where the thread shows it next. */
function SendingMessage(props: { readonly text: string }) {
  const theme = useTheme();
  const m = useMessages();
  return (
    <View layout={{ alignSelf: "stretch", alignItems: "flex-end", paddingLeft: 32, gap: 6 }}>
      <View
        layout={{ paddingLeft: 14, paddingRight: 14, paddingTop: 10, paddingBottom: 10 }}
        style={{ background: theme.userBubble, cornerRadius: 20 }}
      >
        <Text fontSize={16} color={theme.userBubbleForeground} numberOfLines={8}>
          {props.text}
        </Text>
      </View>
      <Text fontSize={12} fontWeight="medium" color={theme.secondary}>
        {m(msg("Sending…"))}
      </Text>
    </View>
  );
}

interface SendTarget {
  readonly project: EnvironmentProject;
  readonly draft: NewChatDraft;
  readonly workspaceMode: "local" | "worktree";
  readonly currentBranch: string | null;
  readonly isGitRepo: boolean;
  readonly tracksGitRepositories: boolean;
}

/** What starting `draft` on another machine's checkout needs to know, or null if it can't be read. */
async function readSendTarget(
  draft: NewChatDraft,
  project: EnvironmentProject,
): Promise<SendTarget | null> {
  const { environmentId } = project;
  const refs = await executeAtomQuery(
    appAtomRegistry,
    vcsEnvironment.listRefs({ environmentId, input: { cwd: project.workspaceRoot, limit: 100 } }),
    { reportFailure: false, signal: AbortSignal.timeout(2_000) },
  );
  if (refs._tag === "Failure") return null;
  const tracksGitRepositories = (project.trackedFolders?.length ?? 0) > 0;
  const isGitRepo = refs.value.isRepo;
  const currentBranch =
    refs.value.refs.find((branch) => !branch.isRemote && branch.current)?.name ?? null;
  const config = appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId));
  const workspaceMode =
    isGitRepo || tracksGitRepositories
      ? (draft.workspaceMode ?? defaultWorkspaceMode(config, project))
      : "local";
  return {
    project,
    draft: {
      ...draft,
      environmentId,
      projectId: project.id,
      workspaceMode,
      baseBranch: refs.value.refs.find((branch) => branch.isDefault)?.name ?? currentBranch,
    },
    workspaceMode,
    currentBranch,
    isGitRepo,
    tracksGitRepositories,
  };
}

function NewChatContent(props: { readonly draft: NewChatDraft }) {
  const { draft } = props;
  const theme = useTheme();
  const m = useMessages();
  const insets = useSafeArea("left", "right", "top");
  const bottomInset = useBottomInset();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const [submitting, setSubmitting] = useState(false);
  // The message while a send looks for a less busy machine, shown as sent in place of the hero.
  const [sendingText, setSendingText] = useState<string | null>(null);
  const [openingScratch, setOpeningScratch] = useState(false);
  // The Duo's keyboard (folded, or unfolded in landscape) leaves no room for the hero, so its pickers move above the draft
  // like apps/mobile. Taller screens keep the hero; the keyboard's height is not known here.
  const [focused, setFocused] = useState(false);
  const posture = useIOSChromePosture();
  // A sent draft keeps this layout until the thread replaces it, so the hero never returns.
  const editing =
    (focused || submitting) && (posture === "duo-folded" || posture === "duo-unfolded-landscape");
  const pendingScratchRef = useRef<AbortController | null>(null);
  useEffect(() => {
    const cancel = () => {
      if (pendingScratchRef.current === null) return;
      pendingScratchRef.current.abort();
      pendingScratchRef.current = null;
      setOpeningScratch(false);
    };
    const offBlur = navigation.addListener("blur", cancel);
    return () => {
      offBlur();
      pendingScratchRef.current?.abort();
      pendingScratchRef.current = null;
    };
  }, [navigation]);
  const context = useNewChatContext(draft);
  const {
    target,
    environmentId,
    projects,
    scratchOffered,
    scratchReady,
    isScratchDraft,
    fallbackProject,
    project,
    projectLabel,
  } = context;
  const { branchesResult, branchList, isGitRepo, currentBranch, workspaceMode, baseBranch } =
    context;
  const canReadFiles = useEnvironmentScope(environmentId, AuthFilesystemReadScope);
  const clone = useAtomValue(projectCloneAtom(environmentId, project?.id ?? null));
  const cloning = clone !== null && clone !== "pending" && clone.phase !== "done";
  const environmentReady = environmentId !== null && readEnvironmentReady(environmentId);
  const gitMenu = useDraftGitMenu(isScratchDraft ? null : project, navigation);
  const screenFocused = useIsFocused();
  // The model chip and picker read the draft's project for its default model. A pushed picker may
  // be choosing No project, so the fallback waits until this screen is focused again.
  useEffect(() => {
    if (draft.projectId === null && fallbackProject !== null && screenFocused && !openingScratch) {
      updateNewChat({
        environmentId: fallbackProject.environmentId,
        projectId: fallbackProject.id,
      });
    }
  }, [draft.projectId, fallbackProject, screenFocused, openingScratch]);

  const placement = useAtomValue(newThreadPlacementAtom);
  const placed =
    screenFocused &&
    placement !== null &&
    placement.environmentId === draft.environmentId &&
    placement.projectId === draft.projectId;
  const adoptPlacement = useEffectEvent(() => {
    if (project === null || isScratchDraft) return;
    if (adoptNewThreadPlacement(appAtomRegistry, draft.threadId, project)) {
      void balanceNewChat(draft.threadId, project);
    }
  });
  // Asks the project's machines how busy they are once a draft the app placed is open.
  useEffect(() => {
    if (placed) adoptPlacement();
  }, [placed]);

  const projectId = project?.id;
  const draftKey = `${environmentId}:${draft.threadId}`;
  const hasText = useAtomValue(composerDraftsAtom, (drafts) =>
    Boolean(drafts[draftKey]?.text.trim()),
  );
  const attachments = useAtomValue(draftAttachmentsAtom(draftKey));
  const settings = useAtomValue(
    environmentId === null
      ? NO_SETTINGS
      : composerSettingsAtom({ environmentId, threadId: draft.threadId }),
  );
  const importsPending = useDraftImportsPending(draftKey);
  const hasContent = hasText || attachments.length > 0 || importsPending;
  const draftReady = useAtomValue(newChatReadyAtom(draftKey));
  useEffect(() => {
    if (submitting || !draftReady) return;
    // An emptied draft leaves Unsent, so removed attachments do not return on relaunch.
    if (!hasContent) forgetNewChatTarget(draftKey);
    else if (environmentId !== null && projectId !== undefined) {
      setNewChatTarget({ ...draft, environmentId, projectId }, { ...settings, attachments });
    }
  }, [
    draft,
    draftKey,
    draftReady,
    environmentId,
    projectId,
    submitting,
    hasContent,
    settings,
    attachments,
  ]);

  // Also while the first read is in flight: its answer may predate the repository.
  const awaitsRepositoryChoice =
    !isScratchDraft &&
    (project?.trackedFolders?.length ?? 0) > 0 &&
    (context.repositoryChoices === null || context.repositoryChoices.length === 0);
  const offersNoRepositoryChoice =
    workspaceMode === "worktree" && context.repositoryChoices?.length === 0;
  const refreshRepositoryChoices = useEffectEvent(context.refreshRepositoryChoices);
  // A hidden repository picker has nothing to press; re-read when it is offered.
  useEffect(() => {
    if (offersNoRepositoryChoice) refreshRepositoryChoices();
  }, [offersNoRepositoryChoice]);
  // A tracked folder may have become a repository outside the app, whatever mode the draft holds.
  useEffect(() => {
    if (!awaitsRepositoryChoice) return;
    return onAppStateChange((state) => {
      if (state === "active") refreshRepositoryChoices();
    });
  }, [awaitsRepositoryChoice]);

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
    if (
      environmentId === null ||
      !scratchReady ||
      !navigation.isFocused() ||
      pendingScratchRef.current !== null ||
      appAtomRegistry.get(newChatDraftAtom) !== draft
    ) {
      return;
    }
    const request = new AbortController();
    pendingScratchRef.current = request;
    setOpeningScratch(true);
    const result = await runAtomCommand(
      appAtomRegistry,
      projectEnvironment.openScratch,
      { environmentId, input: {} },
      { reportFailure: false, signal: request.signal },
    );
    if (request.signal.aborted || pendingScratchRef.current !== request) return;
    pendingScratchRef.current = null;
    setOpeningScratch(false);
    if (!navigation.isFocused() || appAtomRegistry.get(newChatDraftAtom) !== draft) return;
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
  const openPicker = (
    screen: "NewChatBranch" | "NewChatEnvironment" | "NewChatProject" | "NewChatRepositories",
  ) => {
    dismissKeyboard();
    navigation.push(screen, undefined);
  };
  const chooseProject = () => openPicker("NewChatProject");
  const chooseEnvironment = () => openPicker("NewChatEnvironment");
  const openFiles = () => {
    if (environmentId === null) return;
    dismissKeyboard();
    navigation.push("ThreadFiles", { environmentId, threadId: draft.threadId });
  };

  // Where the send goes instead, when another machine has more room by then.
  const sendTargetRef = useRef<SendTarget | null>(null);
  const prepareSend = async (): Promise<string | false | null> => {
    sendTargetRef.current = null;
    if (
      environmentId === null ||
      project === null ||
      submitting ||
      cloning ||
      !readEnvironmentReady(environmentId)
    )
      return null;
    if (
      appAtomRegistry.get(draftBalanceAtom(draft.threadId)).auto &&
      !draftStaysOnMachine(draft.threadId, project)
    ) {
      setSendingText(readComposerDraft(draftKey).text.trim());
      const deadline = balancedSendDeadline();
      const target = await Promise.race([pickBalancedProject(draft.threadId, project), deadline]);
      sendTargetRef.current =
        target === null ? null : await Promise.race([readSendTarget(draft, target), deadline]);
    }
    const refusal = await approveWorktreeCommands(
      sendTargetRef.current?.project ?? project,
      sendTargetRef.current?.workspaceMode ?? workspaceMode,
    );
    if (refusal !== null) return refusal;
    // The project or environment can be switched while this waits; the send was for the old one.
    return appAtomRegistry.get(newChatDraftAtom) === draft
      ? null
      : mNow(msg("Draft changed while preparing this message. Review it and send again."));
  };
  // A project may set its worktrees up with its own commands, which need a yes to their text first.
  const approveWorktreeCommands = async (
    project: EnvironmentProject,
    workspaceMode: "local" | "worktree",
  ): Promise<string | false | null> => {
    if (workspaceMode !== "worktree") return null;
    const { environmentId } = project;
    const approval = await ensureLayoutCommandsApproved(
      {
        registry: appAtomRegistry,
        filesystem: filesystemEnvironment,
        environmentId,
        projectId: project.id,
        hasScope: readEnvironmentScope,
        readManagedPolicy: () =>
          appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId))?.managedPolicy,
        ask: async (commands) => {
          dismissKeyboard();
          const answer = await showWorktreeCommands({
            title: mNow(msg("Approve commands?")),
            intro: mNow(
              msg`${{ project: project.title }} sets up worktrees with these. They run on its machine with your permissions, outside any agent sandbox.`,
            ),
            commands,
            canApprove: true,
            canRevoke: false,
          });
          return answer === "approve";
        },
      },
      mNow,
    );
    if (approval.status === "proceed") return null;
    return approval.status === "blocked" ? approval.message : false;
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
    // An incoming share waits for this, so it never lands on the thread being sent.
    return sendNewChat(draft.threadId, async () => {
      const target = sendTargetRef.current;
      sendTargetRef.current = null;
      if (target !== null && environmentId !== null) {
        copyNewChatSettings(draft.threadId, environmentId, target.project.environmentId);
      }
      const sent = target?.draft ?? effective;
      const result = await startNewChat({
        draft: sent,
        text,
        attachments,
        mentions,
        currentBranch: target === null ? currentBranch : target.currentBranch,
        isGitRepo:
          target !== null
            ? target.isGitRepo
            : isScratchDraft
              ? false
              : branchList === null && !ready
                ? null
                : isGitRepo,
        tracksGitRepositories: target?.tracksGitRepositories ?? context.tracksGitRepositories,
      });
      if (result.failure !== null) {
        setSubmitting(false);
        if (result.discardDraft) {
          resetNewChat({ ...effective, environmentId: null, projectId: null });
          return null;
        }
        return result.failure;
      }
      if (result.queued || sent.environmentId === null) {
        navigation.goBack();
      } else {
        // The stack holds the replace while the draft's editor keeps the keyboard up.
        dismissKeyboard();
        navigation.replace("Thread", {
          environmentId: sent.environmentId,
          threadId: draft.threadId,
          title: truncate(text.split("\n")[0]!, 60) || mNow(msg("New thread")),
          subtitle: isScratchDraft ? mNow(msg("No project")) : (project?.title ?? ""),
        });
      }
      resetNewChat(effective);
      return null;
    });
  };

  const [headingBefore = "", headingAfter = ""] = m(
    msg`What should we build in ${{ project: HEADING_PROJECT_SLOT }}?`,
  ).split(HEADING_PROJECT_SLOT);
  // The sentence breaks before its last word, so that word leads the project's line.
  const headingBreak = headingBefore.trimEnd().lastIndexOf(" ");
  const headingFirstLine = headingBreak < 0 ? headingBefore : headingBefore.slice(0, headingBreak);
  const headingLead = headingBreak < 0 ? "" : headingBefore.slice(headingBreak + 1);
  const contextProjectLabel = isScratchDraft ? m(msg("No project")) : (projectLabel ?? "");
  const environmentLabel = target?.label ?? m(msg("Environment"));
  const machineIcon = ENVIRONMENT_MACHINE_SYMBOLS[resolveEnvironmentMachineKind(context.config)];
  const offlineDot =
    target?.connected === false ? (
      <View
        layout={{ width: 6, height: 6 }}
        style={{ background: theme.danger, cornerRadius: 3 }}
      />
    ) : null;

  const worktree = workspaceMode === "worktree";
  const pullRequest =
    worktree && draft.pullRequestReference
      ? sourceControlClients.parseChangeRequestUrl(draft.pullRequestReference)
      : null;
  const shownBranch = worktree ? baseBranch : currentBranch;
  const branchLabel =
    pullRequest !== null
      ? m(
          msg`${select(
            { term: changeRequestTermKind(pullRequest.definition.changeRequest.singular) },
            {
              mr: part`From MR #${{ number: pullRequest.link.number }}`,
              cr: part`From change request #${{ number: pullRequest.link.number }}`,
              other: part`From PR #${{ number: pullRequest.link.number }}`,
            },
          )}`,
        )
      : shownBranch === null
        ? environmentReady && branchesResult._tag === "Initial"
          ? m(msg("Loading branches…"))
          : m(msg("Choose branch"))
        : !worktree
          ? shownBranch
          : context.startFromOrigin
            ? m(msg`From ${{ branchName: shownBranch }} (remote)`)
            : m(msg`From ${{ branchName: shownBranch }}`);
  // Unread refs count as a repository, like apps/mobile, so the controls do not flash disabled.
  const gitRepo = branchList === null ? !isScratchDraft : isGitRepo;

  const environmentControl = (
    <Pressable
      onPress={chooseEnvironment}
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 6,
        paddingLeft: 12,
        paddingRight: 12,
        paddingTop: 8,
        paddingBottom: 8,
      }}
    >
      <Icon name={machineIcon} size={13} color={theme.iconMuted} />
      <Text
        fontSize={14}
        color={theme.muted}
        numberOfLines={1}
        iosRenderer="label"
        ellipsizeMode="tail"
        layout={{ flexShrink: 1 }}
      >
        {m(msg`on ${{ label: environmentLabel }}`)}
      </Text>
      <Icon name="chevron.right" size={11} color={theme.iconMuted} />
      {offlineDot}
    </Pressable>
  );

  const contextControls = (
    <View layout={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
      <InlineControl icon="folder" label={contextProjectLabel} onPress={chooseProject} chevron />
      <InlineControl
        icon={machineIcon}
        label={environmentLabel}
        onPress={chooseEnvironment}
        chevron
        suffix={offlineDot}
      />
    </View>
  );
  const workspaceControls = (
    <View layout={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", columnGap: 2 }}>
      <InlineControl
        icon={<WorkspaceIcon worktree={worktree} />}
        label={worktree ? m(msg("New worktree")) : m(msg("Current checkout"))}
        {...(context.canWorktree
          ? {
              onPress: () => updateNewChat({ workspaceMode: worktree ? "local" : "worktree" }),
            }
          : {})}
      />
      {worktree && (context.repositoryChoices?.length ?? 0) > 0 ? (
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
      {worktree && !gitRepo ? (
        <View layout={{ height: 44, justifyContent: "center", paddingLeft: 8, paddingRight: 8 }}>
          <Text
            fontSize={14}
            color={theme.muted}
            numberOfLines={1}
            iosRenderer="label"
            ellipsizeMode="tail"
          >
            {m(msg("Each repository starts from its own default branch"))}
          </Text>
        </View>
      ) : (
        <InlineControl
          icon="arrow.triangle.branch"
          label={branchLabel}
          {...(gitRepo ? { onPress: () => openPicker("NewChatBranch") } : {})}
          chevron
        />
      )}
    </View>
  );
  const accessory =
    project === null || sendingText !== null ? null : (
      // The composer stacks this 6pt above the bar; apps/mobile leaves 4.
      <View layout={{ paddingLeft: 7, paddingRight: 7, marginBottom: -2 }}>
        {editing ? contextControls : null}
        {isScratchDraft ? null : workspaceControls}
      </View>
    );
  const headingText = { fontSize: 24, fontWeight: "medium", color: theme.foreground } as const;
  return (
    <KeyboardInset
      contentRise={HERO_RISE}
      layout={{ flex: 1 }}
      style={{ background: theme.screen }}
    >
      <NavigationBar
        {...(project !== null && canReadFiles && project.workspaceRoot !== ""
          ? {
              actions: {
                items: [{ id: "files", title: m(msg("Open files")), systemImage: "folder" }],
                onSelect: openFiles,
              },
            }
          : {})}
        {...(gitMenu === null ? {} : { menus: [gitMenu] })}
        androidMenuButtons
        // Android lists Open files first; so does the menu the Duo's rail folds both into.
        menusFirst={Platform.OS === "ios" && !posture.startsWith("duo")}
      />
      <View
        layout={{
          flex: 1,
          alignItems: "center",
          paddingLeft: insets.left + 24,
          paddingRight: insets.right + 24,
          paddingTop: insets.top + 18,
          // The native inset raises this as the composer and keyboard cover the screen.
          paddingBottom: 24,
        }}
      >
        {sendingText === null ? <View layout={{ flexGrow: 1 }} /> : null}
        {sendingText !== null ? (
          <SendingMessage text={sendingText} />
        ) : target === null ? (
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
        ) : editing ? null : isScratchDraft ? (
          <View layout={{ alignItems: "center", gap: 8 }}>
            <Text {...headingText}>{m(msg("What should we work on?"))}</Text>
            <View layout={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
              <InlineControl
                icon="folder"
                label={m(msg("No project"))}
                onPress={chooseProject}
                chevron
              />
              {environmentControl}
            </View>
          </View>
        ) : (
          <View layout={{ alignItems: "center", gap: 24 }}>
            <View layout={{ alignItems: "center", gap: 9 }}>
              <Text {...headingText}>{headingFirstLine}</Text>
              <View layout={{ flexDirection: "row", alignItems: "center" }}>
                <Text {...headingText}>{headingLead}</Text>
                <Pressable onPress={chooseProject} layout={{ maxWidth: 250, flexShrink: 1 }}>
                  <Text {...headingText} numberOfLines={1} iosRenderer="label" ellipsizeMode="tail">
                    {projectLabel ?? project.title}
                  </Text>
                  <View layout={{ height: 1 }} style={{ background: theme.muted }} />
                </Pressable>
                <Text {...headingText}>{headingAfter}</Text>
              </View>
            </View>
            {environmentControl}
          </View>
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
          <ProjectCloneBanner clone={clone} project={project} />
        </View>
      ) : null}
      {threadRef === null || project === null ? null : (
        <Composer
          threadRef={threadRef}
          bottomInset={bottomInset}
          placeholder={m(msg("Ask anything"))}
          accessory={accessory}
          onFocusChange={setFocused}
          beforeSend={prepareSend}
          hidesDraft={sendingText !== null}
          onSendStopped={() => setSendingText(null)}
          onSend={send}
        />
      )}
    </KeyboardInset>
  );
}

/** apps/mobile's new-task draft: pick where it runs, then the first message creates the thread. */
export function NewChatScreen() {
  const draft = useAtomValue(newChatDraftAtom);
  return draft === null ? null : <NewChatContent key={draft.threadId} draft={draft} />;
}
