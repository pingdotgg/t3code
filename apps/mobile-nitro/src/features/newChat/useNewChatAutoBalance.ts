import { useAtomValue } from "@effect/atom-react";
import {
  canLoadBalanceProvider,
  createHostResourcesAtom,
  selectLoadBalancedEnvironment,
} from "@t3tools/client-runtime/load-balancing";
import {
  deriveLogicalProjectKeyFromSettings,
  isPickableProjectMember,
} from "@t3tools/client-runtime/state/project-grouping";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { AuthOrchestrationOperateScope, type EnvironmentId } from "@t3tools/contracts";
import { voiceInputBlocksSubmission } from "@t3tools/client-runtime/voice-input";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import { msg } from "gt-i18n";
import { Atom } from "effect/reactivity";
import { useEffect } from "react";

import { m as mNow } from "../../i18n/messages.ts";
import {
  isImportingDraftAttachments,
  readDraftAttachments,
  useDraftAttachments,
} from "../../state/composerAttachments.ts";
import { readComposerDraft } from "../../state/composerDrafts.ts";
import {
  defaultNewThreadModel,
  type NewChatDraft,
  newChatDraftAtom,
  updateNewChat,
} from "../../state/newChat.ts";
import { preferencesAtom } from "../../state/preferences.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { environmentSession, serverEnvironment, sessionHasScope } from "../../state/server.ts";
import { composerSettingsAtom, type ComposerSettings } from "../../state/threads.ts";
import { alert } from "../../ui/uikit.ts";
import { retargetModelPicker } from "../modelPicker/ModelPicker.tsx";
import { isModelSelectionUnavailable } from "../modelPicker/modelOptions.ts";
import { globalVoiceSession } from "../voice/voiceSession.ts";
import { newChatTargetsAtom, type useNewChatContext } from "./newChatContext.ts";

const hostResourcesAtom = createHostResourcesAtom(serverEnvironment);
const SAME_FOLDER = {
  sidebarProjectGroupingMode: "repository_path",
  sidebarProjectGroupingOverrides: {},
} as const;

const connectedConfigsAtom = Atom.make((get) =>
  get(newChatTargetsAtom).flatMap((target) => {
    if (!target.connected) return [];
    const session = get(environmentSession.sessionStateAtom(target.environmentId));
    // A machine this session cannot start threads on is no destination; one whose session
    // has not answered yet holds the pick until it does.
    const accessPending = session._tag === "Initial";
    return accessPending || sessionHasScope(session, AuthOrchestrationOperateScope)
      ? [
          [
            target.environmentId,
            {
              config: get(serverEnvironment.configValueAtom(target.environmentId)),
              accessPending,
            },
          ] as const,
        ]
      : [];
  }),
).pipe(Atom.withLabel("nitro:new-chat:connected-configs"));

const NO_SETTINGS = Atom.make<ComposerSettings>({});

export type AutoBalanceStatus = "checking" | "unavailable" | "balanced";

/** The composer of a draft on `environmentId`, keyed as the Composer keys it. */
const composerKey = (environmentId: string, draft: NewChatDraft) =>
  `${environmentId}:${draft.threadId}`;

/**
 * apps/mobile's Auto balance: moves a new draft once to the same project folder on the machine
 * with the most free resources, until the user picks a machine or branch. The composer is keyed
 * by machine, so a draft that already holds text or attachments stays where it is.
 */
export function useNewChatAutoBalance(
  draft: NewChatDraft,
  context: ReturnType<typeof useNewChatContext>,
  /**
   * The new-chat screen moves the draft and says whether a send is in flight (it cleared the
   * composer but belongs to this machine). Null only reads the status, as the machine picker does.
   */
  mover: { readonly submitting: boolean } | null,
) {
  const { environmentId, project, isScratchDraft, config } = context;
  const enabled = useAtomValue(preferencesAtom, (p) => p.loadBalancingEnabled);
  const weights = useAtomValue(preferencesAtom, (p) => p.loadBalancingWeights);
  const groupingMode = useAtomValue(preferencesAtom, (p) => p.projectGroupingMode);
  const configs = new Map(useAtomValue(connectedConfigsAtom));
  const attachments = useDraftAttachments(
    environmentId === null ? "" : composerKey(environmentId, draft),
  );
  const model = useAtomValue(
    environmentId === null
      ? NO_SETTINGS
      : composerSettingsAtom({ environmentId, threadId: draft.threadId }),
  ).modelSelection;

  // A copy shares the project's group as the thread list shows it, and its exact folder.
  const grouping = {
    sidebarProjectGroupingMode: groupingMode,
    sidebarProjectGroupingOverrides: {},
  };
  const keysOf = (entry: EnvironmentProject) =>
    `${deriveLogicalProjectKeyFromSettings(entry, grouping)}\n${deriveLogicalProjectKeyFromSettings(entry, SAME_FOLDER)}`;
  const folder = project === null ? null : keysOf(project);
  const copies = new Map<EnvironmentId, EnvironmentProject>();
  if (project !== null) copies.set(project.environmentId, project);
  for (const candidate of context.allProjects) {
    if (
      !copies.has(candidate.environmentId) &&
      isPickableProjectMember(candidate) &&
      keysOf(candidate) === folder
    ) {
      copies.set(candidate.environmentId, candidate);
    }
  }

  const canAutoBalance =
    enabled &&
    !isScratchDraft &&
    project !== null &&
    isPickableProjectMember(project) &&
    copies.size > 1 &&
    draft.pullRequestReference === undefined;
  const automatic = canAutoBalance && draft.environmentSelection === "auto";
  const needsBalancing =
    automatic &&
    draft.loadBalancedEnvironmentId === null &&
    draft.baseBranch === null &&
    draft.repositories === null &&
    attachments.length === 0 &&
    mover?.submitting !== true;
  const moves = mover !== null;
  const selectedModel = model ?? defaultNewThreadModel(config, project);
  const driver =
    config?.providers.find((provider) => provider.instanceId === selectedModel?.instanceId)
      ?.driver ?? null;
  const candidates = needsBalancing
    ? [...copies.values()]
        .filter((copy) => {
          const copyConfig = configs.get(copy.environmentId)?.config;
          return (
            (weights[copy.environmentId] ?? 50) > 0 &&
            copyConfig !== undefined &&
            canLoadBalanceProvider({
              providers: copyConfig?.providers,
              settings: copyConfig?.settings,
              projectId: copy.id,
              instanceId: selectedModel?.instanceId ?? null,
              driver,
            }) &&
            // The model itself must run there too (Antigravity lists models per machine).
            !isModelSelectionUnavailable(copyConfig, selectedModel, copy.id)
          );
        })
        .map((copy) => copy.environmentId)
    : [];
  const selection = selectLoadBalancedEnvironment(
    useAtomValue(hostResourcesAtom(candidates.join("\n"))),
    weights,
  );
  const accessPending = candidates.some(
    (candidate) => configs.get(candidate)?.accessPending === true,
  );
  const target =
    needsBalancing && !selection.pending && !accessPending && selection.environmentId
      ? copies.get(selection.environmentId)
      : undefined;

  // Moves the draft once the asynchronous host resource checks pick a machine.
  useEffect(() => {
    if (!target || environmentId === null || !moves) return;
    // A machine pick or send begun in this commit has not rendered yet.
    const live = appAtomRegistry.get(newChatDraftAtom);
    if (
      live === null ||
      live.threadId !== draft.threadId ||
      // The target was chosen for the project on screen at render.
      live.projectId !== draft.projectId ||
      live.environmentId !== draft.environmentId ||
      live.environmentSelection !== "auto" ||
      live.loadBalancedEnvironmentId !== null ||
      // A branch or repository picked since render belongs to this machine.
      live.baseBranch !== null ||
      live.repositories !== null
    ) {
      return;
    }
    // Text, attachments, and a pick, paste or dictation still filling them belong to this machine's
    // composer; they stay with it.
    const key = composerKey(environmentId, live);
    const voice = globalVoiceSession.getSnapshot();
    if (
      readComposerDraft(key).text.trim() !== "" ||
      readDraftAttachments(key).length > 0 ||
      isImportingDraftAttachments(key) ||
      (voice.ownerKey === key && voiceInputBlocksSubmission(voice.state))
    ) {
      updateNewChat({ environmentSelection: "manual" });
      return;
    }
    // The model and permissions picked so far are keyed by machine too; they move with the draft,
    // along with the default model the destination was checked against.
    const from = { environmentId, threadId: live.threadId };
    const to = { environmentId: target.environmentId, threadId: live.threadId };
    const settings = appAtomRegistry.get(composerSettingsAtom(from));
    // A model picked after render was not checked against the target; the next render will be.
    if (
      settings.modelSelection !== undefined &&
      (selectedModel === null || !modelSelectionsEqual(settings.modelSelection, selectedModel))
    ) {
      return;
    }
    appAtomRegistry.set(composerSettingsAtom(to), {
      ...settings,
      modelSelection: settings.modelSelection ?? selectedModel ?? undefined,
    });
    retargetModelPicker(from, to);
    updateNewChat({
      environmentId: target.environmentId,
      projectId: target.id,
      repositories: null,
      loadBalancedEnvironmentId: target.environmentId,
    });
  }, [
    target,
    environmentId,
    draft.threadId,
    draft.projectId,
    draft.environmentId,
    moves,
    selectedModel,
  ]);

  // A send clears the composer it belongs to; nothing is re-routed until it settles.
  const status: AutoBalanceStatus | null =
    !automatic || mover?.submitting === true
      ? null
      : draft.loadBalancedEnvironmentId !== null
        ? "balanced"
        : attachments.length > 0 || draft.baseBranch !== null || draft.repositories !== null
          ? null
          : selection.pending || accessPending || selection.environmentId !== null
            ? "checking"
            : "unavailable";

  const selectAutoBalance = () => {
    if (attachments.length > 0) {
      alert(
        mNow(msg("Keep attachments on this machine")),
        mNow(
          msg(
            "Remove attachments before choosing automatic routing, then attach them on the selected machine.",
          ),
        ),
      );
      return false;
    }
    for (const copyEnvironmentId of copies.keys()) {
      appAtomRegistry.refresh(
        serverEnvironment.hostResources({ environmentId: copyEnvironmentId, input: {} }),
      );
    }
    updateNewChat({
      baseBranch: null,
      repositories: null,
      environmentSelection: "auto",
      loadBalancedEnvironmentId: null,
    });
    return true;
  };

  return { canAutoBalance, status, selectAutoBalance };
}
