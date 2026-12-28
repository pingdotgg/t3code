import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { botFailure } from "@t3tools/client-runtime/state/bots";
import {
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import type { Bot, BotMutationResult, BotUpsertInput } from "@t3tools/contracts/bots";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { UnifiedSettings } from "@t3tools/contracts/settings";
import { createModelSelection } from "@t3tools/shared/model";
import { useGT } from "gt-react";
import { ChevronDownIcon } from "lucide-react";
import { useState } from "react";

import { useComposerDraftStore } from "~/composerDraftStore";
import { useEnvironmentSettings } from "~/hooks/useSettings";
import { cn } from "~/lib/utils";
import { getCustomModelOptionsByInstance } from "~/modelSelection";
import { providerInstanceEntriesFor } from "~/providerInstances";
import { botsEnvironment } from "~/state/bots";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "~/state/server";
import { threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import {
  THREAD_DETAILS_PANEL_LOCKED_ROW_CLASS,
  THREAD_DETAILS_PANEL_ROW_CLASS,
} from "../chat/threadDetailsPanelStyles";
import {
  activeThreadModelSyncAction,
  botModelSelectionKey,
  botModelUpsertInput,
  botProviderSettingsProjectId,
  isSameBotModelSelection,
} from "./botDetailsModelPicker.logic";
import { botProviderAccess } from "./botGuardrails.logic";

type BotUpsertCommand = (args: {
  readonly environmentId: EnvironmentId;
  readonly input: BotUpsertInput;
}) => Promise<AtomCommandResult<BotMutationResult, unknown>>;

type SetThreadModelSelectionCommand = (args: {
  readonly environmentId: EnvironmentId;
  readonly input: { readonly threadId: ThreadId; readonly modelSelection: ModelSelection };
}) => Promise<AtomCommandResult<unknown, unknown>>;

export function BotDetailsModelPickerView({
  environmentId,
  bot,
  activeThreadRef,
  activeThreadModelSelection,
  canOperate,
  settings,
  providers,
  upsertBot,
  setThreadModelSelection,
  onError,
}: {
  readonly environmentId: EnvironmentId;
  readonly bot: Bot;
  readonly activeThreadRef: ScopedThreadRef | null;
  readonly activeThreadModelSelection: ModelSelection | null;
  readonly canOperate: boolean;
  readonly settings: UnifiedSettings;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly upsertBot: BotUpsertCommand;
  readonly setThreadModelSelection: SetThreadModelSelectionCommand;
  readonly onError?: (message: string | null) => void;
}) {
  const gt = useGT();
  const [saving, setSaving] = useState(false);
  const [optimisticSelection, setOptimisticSelection] = useState<{
    readonly forModelKey: string;
    readonly selection: ModelSelection;
  } | null>(null);

  const persistedModelKey = botModelSelectionKey(bot.id, bot.modelSelection);
  const activeSelection =
    optimisticSelection?.forModelKey === persistedModelKey
      ? optimisticSelection.selection
      : bot.modelSelection;
  const instanceEntries = providerInstanceEntriesFor(
    providers,
    settings,
    botProviderSettingsProjectId(bot),
  );
  const botProviders = instanceEntries.filter(
    (entry) => botProviderAccess(entry.snapshot, bot.kind) !== "disabled",
  );
  const unsupported = gt`This provider cannot enforce bot tool permissions.`;
  const activeProvider = instanceEntries.find(
    (entry) => entry.instanceId === activeSelection.instanceId,
  );
  const modelOptionsByInstance = getCustomModelOptionsByInstance(
    settings,
    providers,
    activeSelection.instanceId,
    activeSelection.model,
  );

  const handleInstanceModelChange = async (instanceId: ProviderInstanceId, model: string) => {
    if (!canOperate || saving) return;
    if (!botProviders.some((entry) => entry.instanceId === instanceId)) return;
    if (isSameBotModelSelection(activeSelection, instanceId, model)) return;

    const nextSelection = createModelSelection(instanceId, model);
    onError?.(null);
    setSaving(true);
    setOptimisticSelection({ forModelKey: persistedModelKey, selection: nextSelection });

    const result = await upsertBot({
      environmentId,
      input: botModelUpsertInput(bot, nextSelection),
    });
    setSaving(false);

    if (result._tag !== "Success") {
      setOptimisticSelection(null);
      onError?.(botFailure(squashAtomCommandFailure(result)) ?? gt`The request failed.`);
      return;
    }

    if (activeThreadRef !== null) {
      const store = useComposerDraftStore.getState();
      store.setModelSelection(activeThreadRef, nextSelection, {
        explicit: true,
        replaceOptions: true,
      });
      const storedPick =
        useComposerDraftStore.getState().draftsByThreadKey[scopedThreadKey(activeThreadRef)]
          ?.modelSelectionByProvider[nextSelection.instanceId];
      const syncAction = activeThreadModelSyncAction(activeThreadModelSelection, nextSelection);
      if (syncAction === "release") {
        if (storedPick !== undefined) {
          useComposerDraftStore.getState().releaseModelSelection(activeThreadRef, storedPick);
        }
      } else if (syncAction === "set") {
        const threadResult = await setThreadModelSelection({
          environmentId: activeThreadRef.environmentId,
          input: { threadId: activeThreadRef.threadId, modelSelection: nextSelection },
        });
        if (threadResult._tag === "Success" && storedPick !== undefined) {
          useComposerDraftStore.getState().releaseModelSelection(activeThreadRef, storedPick);
        }
      }
    }
  };

  return (
    <ProviderModelPicker
      environmentId={environmentId}
      disabled={saving || !canOperate}
      activeInstanceId={activeSelection.instanceId}
      model={activeSelection.model}
      lockedProvider={null}
      instanceEntries={instanceEntries}
      modelOptionsByInstance={modelOptionsByInstance}
      isComposerOwned={false}
      popupAlign="end"
      instanceIndicatorBackground="var(--popover)"
      triggerClassName={cn(
        THREAD_DETAILS_PANEL_LOCKED_ROW_CLASS,
        THREAD_DETAILS_PANEL_ROW_CLASS,
        "max-w-none sm:max-w-none text-start [&_svg]:mx-0 [&>span]:gap-2.5 data-popup-open:!bg-black/[0.035] dark:data-popup-open:!bg-white/[0.08]",
      )}
      triggerDetail={activeProvider?.displayName ?? null}
      triggerSuffix={
        <ChevronDownIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground/70" />
      }
      getModelDisabledReason={(instanceId) =>
        botProviders.some((entry) => entry.instanceId === instanceId) ? null : unsupported
      }
      getInstanceDisabledReason={(instanceId) =>
        botProviders.some((entry) => entry.instanceId === instanceId) ? null : unsupported
      }
      onInstanceModelChange={(instanceId, model) => {
        void handleInstanceModelChange(instanceId, model);
      }}
    />
  );
}

/**
 * Sidebar model selector for a bot: mirrors `BotEditorForm`'s shared `ProviderModelPicker`,
 * persists changes immediately via `bots.upsert`, and keeps the open bot thread ready for the
 * next turn without touching unrelated bot settings or failover configuration.
 */
export function BotDetailsModelPicker({
  environmentId,
  bot,
  activeThreadRef,
  activeThreadModelSelection,
  canOperate,
  onError,
}: {
  readonly environmentId: EnvironmentId;
  readonly bot: Bot;
  readonly activeThreadRef: ScopedThreadRef | null;
  readonly activeThreadModelSelection: ModelSelection | null;
  readonly canOperate: boolean;
  readonly onError?: (message: string | null) => void;
}) {
  const settings = useEnvironmentSettings(environmentId);
  const providers =
    useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? EMPTY_SERVER_PROVIDERS;
  const upsertBot = useAtomCommand(botsEnvironment.upsert, {
    label: "change bot model",
    reportFailure: false,
  });
  const setThreadModelSelection = useOrchestrationCommand(threadEnvironment.setModelSelection, {
    label: "change bot thread model",
    reportFailure: false,
  });

  return (
    <BotDetailsModelPickerView
      environmentId={environmentId}
      bot={bot}
      activeThreadRef={activeThreadRef}
      activeThreadModelSelection={activeThreadModelSelection}
      canOperate={canOperate}
      settings={settings}
      providers={providers}
      upsertBot={upsertBot}
      setThreadModelSelection={setThreadModelSelection}
      {...(onError !== undefined ? { onError } : {})}
    />
  );
}
