import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  replaceDescriptorCurrentValue,
  selectableProviderOptionChoices,
} from "@t3tools/client-runtime/model-traits";
import {
  BOT_ACTIVITY_TURN_ITEM_TAIL,
  findLatestActiveBotAssistantItemId,
  resolveBotAgentText,
  type BotTarget,
} from "@t3tools/client-runtime/state/bot";
import { deriveBotSyncPresentation } from "@t3tools/client-runtime/state/bot-sync";
import type { BotWorkTab } from "@t3tools/client-runtime/state/bot-work";
import {
  deriveLatestContextWindowSnapshot,
  latestProviderTurnTokenUsage,
} from "@t3tools/client-runtime/state/context-window";
import {
  resolveThreadWorkingStartedAt,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  formatModelSelectionEffort,
  presentProviderGoal,
  splitPendingBackgroundWork,
  threadLimitRecoveryOwnsSnooze,
} from "@t3tools/client-runtime/state/thread-execution";
import {
  effectiveSnoozed,
  isIndefiniteSnooze,
  isThreadWokeUnseen,
  snoozeWakeLabel,
  threadWokeAt,
} from "@t3tools/client-runtime/state/thread-settled";
import { resolveThreadListStatus } from "@t3tools/client-runtime/state/thread-status";
import {
  deriveThreadTurnSubagents,
  resolveSubagentPillSegment,
} from "@t3tools/client-runtime/state/thread-subagents";
import { threadSupportsProviderHandoff } from "@t3tools/client-runtime/state/thread-workflows";
import {
  AuthOrchestrationOperateScope,
  hasAnyThreadDeliveryStatus,
  type ModelSelection,
  type ProviderInstanceId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import {
  buildProviderOptionSelectionsFromDescriptors,
  createModelSelection,
  formatModelSlugName,
  normalizeSelectionOptions,
  resolveSelectableModel,
} from "@t3tools/shared/model";
import { useRouter } from "@tanstack/react-router";
import { msg, part, plural, useGT, useMessages } from "gt-react";
import {
  AlarmClockIcon,
  AlertTriangleIcon,
  CheckCircle2Icon,
  ChevronDownIcon,
  ChevronRightIcon,
  EllipsisIcon,
  FolderCogIcon,
  ListOrderedIcon,
  Maximize2Icon,
  Minimize2Icon,
  PanelRightIcon,
  SlidersHorizontalIcon,
  TargetIcon,
  TerminalIcon,
  UsersIcon,
  XIcon,
} from "lucide-react";
import { useRef, useState } from "react";

import { useEnvironmentSettings } from "../../hooks/useSettings";
import { useFormattingLocale } from "../../i18n/I18nProvider";
import { formatContextWindowTokens } from "../../lib/contextWindow";
import { cn, newMessageId } from "../../lib/utils";
import { getAppModelOptionsForInstance } from "../../modelSelection";
import { isProviderInstancePickerReady, providerInstanceEntriesFor } from "../../providerInstances";
import { botWorkspaceRootAtom, pairedBotTokensSupportedAtom } from "../../state/bot";
import { botSync } from "../../state/botSync";
import {
  useAssistantMessageText,
  useQuietThreadProjection,
  useQuietThreadShell,
  useThreadHasSubagents,
  useTimelineVisibleTurnItems,
} from "../../state/entities";
import { useEnvironmentProviders } from "../../state/environments";
import { useEnvironmentScope } from "../../state/session";
import { environmentThreadDetails, threadEnvironment } from "../../state/threads";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { useBotQuestions } from "../botWork/BotQuestions";
import { useBotTodos } from "../botWork/BotTodoClose";
import { getTriggerDisplayModelName } from "../chat/providerIconUtils";
import { MessageDeliveryStatusLabels } from "../chat/ThreadDeliveryStatusRefresh";
import { getTraitsSectionVisibility } from "../chat/TraitsPicker";
import { Button } from "../ui/button";
import {
  Menu,
  MenuCheckboxItem,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuRadioItemIndicator,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import {
  FloatingBotWorkCodingTab,
  PeerBotFamilyMount,
  useFloatingBotWorkAgents,
} from "./FloatingBotWorkCodingTab";
import { FloatingBotWorkQuestionsTab } from "./FloatingBotWorkQuestionsTab";
import { FloatingBotWorkTodosTab } from "./FloatingBotWorkTodosTab";
import { FloatingBotWorkTokensTab } from "./FloatingBotWorkTokensTab";
import { FloatingBotElapsedDuration, FloatingBotSegmentedBar } from "./floatingBotWorkPrimitives";

const EMPTY_PROVIDERS: ReadonlyArray<never> = [];
const TAB_ORDER: ReadonlyArray<BotWorkTab> = ["coding", "questions", "todos"];
const WORK_TAB_STORAGE_KEY = "t3code:floating-bot-work-tab:v1";
const CONTEXT_RING_RADIUS = 9.75;
const CONTEXT_RING_CIRCUMFERENCE = 2 * Math.PI * CONTEXT_RING_RADIUS;
const CONTEXT_OVERLOADED_PERCENTAGE = 90;

function readStoredWorkTab(): BotWorkTab {
  try {
    const saved = window.localStorage.getItem(WORK_TAB_STORAGE_KEY);
    if (saved === "coding" || saved === "questions" || saved === "todos" || saved === "tokens") {
      return saved;
    }
  } catch {}
  return "coding";
}

function writeStoredWorkTab(tab: BotWorkTab): void {
  try {
    window.localStorage.setItem(WORK_TAB_STORAGE_KEY, tab);
  } catch {}
}

function formatContextPercentage(value: number | null): string | null {
  if (value === null || !Number.isFinite(value)) return null;
  if (value < 10) return `${value.toFixed(1).replace(/\.0$/, "")}%`;
  return `${Math.round(value)}%`;
}

/**
 * Toggle button in the floating dock/composer modeled on mobile's `BotWorkButton`: shows waiting
 * count (`waitingQuestions + reviewTodos`) and a subtle status dot while the bot is working.
 */
export function FloatingBotWorkToggleButton({
  threadRef,
  open,
  onToggle,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly open: boolean;
  readonly onToggle: () => void;
}) {
  const gt = useGT();
  const botShell = useQuietThreadShell(threadRef);
  const waitingQuestions = useBotQuestions(threadRef).waiting;
  const reviewTodos = useBotTodos(threadRef).reviewCount;
  const count = waitingQuestions + reviewTodos;
  const listStatus = botShell === null ? "ready" : resolveThreadListStatus(botShell);
  const working = listStatus === "working" || listStatus === "preparing";

  const baseLabel = open ? gt`Hide work panel` : gt`Show work panel`;
  const countLabel =
    count === 0
      ? baseLabel
      : gt`${plural(
          { count },
          {
            one: part`${{ label: baseLabel }}, ${{ count }} waiting on you`,
            other: part`${{ label: baseLabel }}, ${{ count }} waiting on you`,
          },
        )}`;
  const accessibilityLabel = working ? gt`${{ label: countLabel }}, working` : countLabel;

  return (
    <SharedTooltipTrigger
      label={accessibilityLabel}
      side="top"
      render={
        <Button
          size="icon-xs"
          variant={open ? "secondary" : "ghost"}
          type="button"
          aria-pressed={open}
          aria-label={accessibilityLabel}
          onClick={onToggle}
          className="relative shrink-0"
        />
      }
    >
      <PanelRightIcon />
      {count > 0 ? (
        <span
          aria-hidden
          data-slot="floating-bot-work-badge"
          className="pointer-events-none absolute -top-1 -right-1 flex h-3.5 min-w-3.5 items-center justify-center rounded-full bg-primary px-0.5 text-4xs leading-none font-semibold text-primary-foreground tabular-nums"
        >
          {count > 99 ? "99+" : count}
        </span>
      ) : working ? (
        <span
          aria-hidden
          className="pointer-events-none absolute top-0.5 right-0.5 size-1.5 rounded-full bg-info motion-safe:animate-status-pulse"
        />
      ) : null}
    </SharedTooltipTrigger>
  );
}

/**
 * Right-hand work sidebar for the floating bot window, modeled on the phone's `BotWorkPanel`
 * (controls header, 4 segmented tabs, live status card, Coding / Questions / To-dos / Tokens)
 * rendered with the floating window's translucent Liquid Glass surface.
 */
export function FloatingBotWorkSidebar({
  target,
  layoutMode,
  onCloseSidebar,
  onOpenMain,
  onCloseBot,
  onJumpToMessage,
  onError,
}: {
  readonly target: BotTarget;
  readonly layoutMode: "wide" | "narrow";
  readonly onCloseSidebar: () => void;
  readonly onOpenMain: () => void;
  readonly onCloseBot: () => void;
  readonly onJumpToMessage: (itemId: string) => void;
  readonly onError: (message: string) => void;
}) {
  const gt = useGT();
  const botRef = scopeThreadRef(target.environmentId, target.threadId);
  const botShell = useQuietThreadShell(botRef);
  const { agents, botGroupIds, peers } = useFloatingBotWorkAgents(botRef);
  const todoState = useBotTodos(botRef);
  const questions = useBotQuestions(botRef);
  const servesTokens = useAtomValue(pairedBotTokensSupportedAtom(target));
  const tabs: ReadonlyArray<BotWorkTab> = servesTokens ? [...TAB_ORDER, "tokens"] : TAB_ORDER;

  const [storedTab, setStoredTab] = useState<BotWorkTab>(() => readStoredWorkTab());
  const tab: BotWorkTab = tabs.includes(storedTab) ? storedTab : "coding";
  const selectTab = (next: BotWorkTab) => {
    setStoredTab(next);
    writeStoredWorkTab(next);
  };

  const remotePeers = peers.filter(
    (peer) => peer.environmentId !== target.environmentId || peer.threadId !== target.threadId,
  );
  const needsYouCount = agents.filter((agent) => agent.group === "needsYou").length;
  const launchedThreads = agents.some(
    (agent) =>
      agent.kind === "thread" || (agent.kind === "synced" && agent.agent.kind === "thread"),
  );

  return (
    <aside
      aria-label={gt`Agents, questions, and to-dos`}
      data-slot="floating-bot-work-sidebar"
      data-layout-mode={layoutMode}
      data-floating-glass-rect="panel"
      data-floating-glass-radius="20"
      className="floating-bot-glass-island floating-bot-work-panel pointer-events-auto flex min-h-0 flex-1 flex-col overflow-hidden rounded-3xl select-text"
    >
      {remotePeers.map((peer) => (
        <PeerBotFamilyMount key={`${peer.environmentId}:${peer.threadId}`} peer={peer} />
      ))}

      <FloatingBotControlsHeader
        target={target}
        botRef={botRef}
        botShell={botShell}
        onCloseSidebar={onCloseSidebar}
        onOpenMain={onOpenMain}
        onCloseBot={onCloseBot}
        onError={onError}
      />

      <div className="shrink-0 px-3 pb-1.5">
        <FloatingBotSegmentedBar
          role="tablist"
          selected={tab}
          onSelect={selectTab}
          options={[
            {
              value: "coding",
              label:
                needsYouCount > 0
                  ? gt({
                      context:
                        "tab, the threads and tasks the bot started, with how many wait on the user",
                    })`Coding · ${{ count: needsYouCount }}`
                  : gt({ context: "tab, the threads and tasks the bot started" })`Coding`,
            },
            {
              value: "questions",
              label:
                questions.waiting > 0
                  ? gt({
                      context:
                        "tab, the bot's questions for the user, with how many wait on the user",
                    })`Questions · ${{ count: questions.waiting }}`
                  : gt({ context: "tab, the bot's questions for the user" })`Questions`,
            },
            {
              value: "todos",
              label:
                todoState.reviewCount > 0
                  ? gt({
                      context: "tab, the bot's to-do list, with how many wait for review",
                    })`To-dos · ${{ count: todoState.reviewCount }}`
                  : gt({ context: "tab, the bot's to-do list" })`To-dos`,
            },
            ...(servesTokens
              ? [
                  {
                    value: "tokens" as const,
                    label: gt({ context: "tab, the bot's token usage" })`Tokens`,
                  },
                ]
              : []),
          ]}
        />
      </div>

      <FloatingBotLiveStatusSection
        botRef={botRef}
        botShell={botShell}
        onSelectCoding={() => selectTab("coding")}
        onOpenMain={onOpenMain}
        onError={onError}
      />

      {/* Keep all tabs mounted so scroll positions and expanded sections persist across switches. */}
      <div className="relative min-h-0 flex-1 overflow-hidden">
        <div
          role="tabpanel"
          aria-hidden={tab !== "coding"}
          inert={tab !== "coding" || undefined}
          className={cn(
            "floating-bot-work-scroll absolute inset-0 overflow-y-auto overscroll-contain px-3",
            tab !== "coding" && "pointer-events-none invisible",
          )}
        >
          <FloatingBotWorkCodingTab
            botShell={botShell}
            agents={agents}
            botGroupIds={botGroupIds}
            peers={peers}
          />
        </div>

        <div
          role="tabpanel"
          aria-hidden={tab !== "questions"}
          inert={tab !== "questions" || undefined}
          className={cn(
            "absolute inset-0 flex flex-col",
            tab !== "questions" && "pointer-events-none invisible",
          )}
        >
          <FloatingBotWorkQuestionsTab
            botRef={botRef}
            botShell={botShell}
            questions={questions}
            onJumpToMessage={onJumpToMessage}
          />
        </div>

        <div
          role="tabpanel"
          aria-hidden={tab !== "todos"}
          inert={tab !== "todos" || undefined}
          className={cn(
            "absolute inset-0 flex flex-col",
            tab !== "todos" && "pointer-events-none invisible",
          )}
        >
          <FloatingBotWorkTodosTab botRef={botRef} botShell={botShell} todoState={todoState} />
        </div>

        {servesTokens ? (
          <div
            role="tabpanel"
            aria-hidden={tab !== "tokens"}
            inert={tab !== "tokens" || undefined}
            className={cn(
              "floating-bot-work-scroll absolute inset-0 overflow-y-auto overscroll-contain px-3",
              tab !== "tokens" && "pointer-events-none invisible",
            )}
          >
            <FloatingBotWorkTokensTab
              target={target}
              shown={tab === "tokens"}
              launchedThreads={launchedThreads}
            />
          </div>
        ) : null}
      </div>
    </aside>
  );
}

function FloatingBotControlsHeader({
  target,
  botRef,
  botShell,
  onCloseSidebar,
  onOpenMain,
  onCloseBot,
  onError,
}: {
  readonly target: BotTarget;
  readonly botRef: ScopedThreadRef;
  readonly botShell: EnvironmentThreadShell | null;
  readonly onCloseSidebar: () => void;
  readonly onOpenMain: () => void;
  readonly onCloseBot: () => void;
  readonly onError: (message: string) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const router = useRouter();
  const environmentId = target.environmentId;
  const projection = useQuietThreadProjection(botRef)?.projection ?? null;
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const providers = useEnvironmentProviders().get(environmentId) ?? EMPTY_PROVIDERS;
  const settings = useEnvironmentSettings(environmentId);
  const workspaceRoot = useAtomValue(botWorkspaceRootAtom(environmentId));
  const syncStatus = useAtomValue(botSync.statusValueAtom(environmentId));
  const syncPresentation = deriveBotSyncPresentation(syncStatus);

  const setModelSelection = useOrchestrationCommand(threadEnvironment.setModelSelection, {
    reportFailure: false,
  });
  const startTurn = useOrchestrationCommand(threadEnvironment.startTurn, { reportFailure: false });
  const [pendingModel, setPendingModel] = useState<ModelSelection | null>(null);
  const modelSwitchSeqRef = useRef(0);

  const selection = pendingModel ?? botShell?.modelSelection ?? null;
  const allInstanceEntries = providerInstanceEntriesFor(
    providers,
    settings,
    botShell?.projectId ?? null,
  );
  const canSwitchProviderInstance = botShell === null || threadSupportsProviderHandoff(projection);
  const visibleInstanceEntries = allInstanceEntries
    .filter((entry) => {
      if (!isProviderInstancePickerReady(entry)) return false;
      if (!canSwitchProviderInstance && botShell !== null) {
        return entry.instanceId === botShell.modelSelection.instanceId;
      }
      return true;
    })
    .map((entry) => ({
      ...entry,
      models: getAppModelOptionsForInstance(
        settings,
        entry,
        selection?.instanceId === entry.instanceId ? selection.model : null,
        { keepHiddenSelection: true },
      ),
    }))
    .filter((entry) => entry.models.length > 0);

  const activeProvider =
    selection === null
      ? null
      : (providers.find((entry) => entry.instanceId === selection.instanceId) ?? null);
  const activeEntry =
    selection === null
      ? null
      : (allInstanceEntries.find((entry) => entry.instanceId === selection.instanceId) ?? null);
  const resolvedModelSlug =
    selection === null || activeProvider === null
      ? null
      : resolveSelectableModel(activeProvider.driver, selection.model, activeProvider.models);
  const catalogModel =
    resolvedModelSlug === null || activeProvider === null
      ? null
      : (activeProvider.models.find((entry) => entry.slug === resolvedModelSlug) ?? null);
  const modelBase =
    selection === null
      ? gt`Model`
      : catalogModel !== null
        ? getTriggerDisplayModelName(catalogModel, activeEntry?.driverKind)
        : formatModelSlugName(selection.model);
  const effort =
    selection === null ? null : formatModelSelectionEffort(selection, activeProvider?.models);
  const modelLabel = effort ? `${modelBase} · ${effort}` : modelBase;

  const traits =
    selection !== null && activeProvider !== null
      ? getTraitsSectionVisibility({
          provider: activeProvider.driver,
          models: activeProvider.models,
          model: selection.model,
          modelOptions: selection.options,
          allowPromptInjectedEffort: false,
          includePlanAgent: false,
          resolve: m,
        })
      : null;

  const applySelection = async (nextSelection: ModelSelection) => {
    if (botShell === null) return;
    const seq = ++modelSwitchSeqRef.current;
    setPendingModel(nextSelection);
    const result = await setModelSelection({
      environmentId,
      input: { threadId: botRef.threadId, modelSelection: nextSelection },
    });
    if (seq !== modelSwitchSeqRef.current) return;
    setPendingModel(null);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const detail = thrownErrorMessage(squashAtomCommandFailure(result), m);
      onError(detail ?? m(msg("Could not switch model")));
    }
  };

  const handleSelectModel = (instanceId: ProviderInstanceId, modelSlug: string) => {
    const targetEntry = allInstanceEntries.find((entry) => entry.instanceId === instanceId);
    const targetModel = targetEntry?.models.find((model) => model.slug === modelSlug);
    const preservedOptions =
      targetEntry?.driverKind === activeEntry?.driverKind ? selection?.options : undefined;
    const nextSelection = normalizeSelectionOptions(
      createModelSelection(instanceId, modelSlug, preservedOptions),
      targetEntry?.driverKind,
      targetModel?.capabilities,
    );
    void applySelection(nextSelection);
  };

  const handleSelectOption = (descriptorId: string, nextValue: string | boolean) => {
    if (selection === null || activeProvider === null || traits === null) return;
    const updatedDescriptors = replaceDescriptorCurrentValue(
      traits.descriptors,
      descriptorId,
      nextValue,
    );
    const nextOptions = buildProviderOptionSelectionsFromDescriptors(updatedDescriptors);
    const nextSelection = normalizeSelectionOptions(
      createModelSelection(selection.instanceId, selection.model, nextOptions),
      activeProvider.driver,
      catalogModel?.capabilities,
    );
    void applySelection(nextSelection);
  };

  const listStatus = botShell === null ? "ready" : resolveThreadListStatus(botShell);
  const busy = listStatus === "working" || listStatus === "preparing";
  const compactSupported =
    activeProvider?.slashCommands.some((command) => command.name === "compact") ?? false;
  const compactDisabledReason = !canOperate
    ? gt`This connection cannot change threads.`
    : busy || botShell === null
      ? gt`Compacting is unavailable right now`
      : null;

  const compactContext = () => {
    if (botShell === null || !canOperate) return;
    void startTurn({
      environmentId,
      input: {
        threadId: botRef.threadId,
        message: {
          messageId: newMessageId(),
          role: "user",
          text: "/compact",
          attachments: [],
        },
        modelSelection: botShell.modelSelection,
        runtimeMode: botShell.runtimeMode,
        interactionMode: botShell.interactionMode,
        dispatchMode: "queue",
      },
    });
  };

  const selectedModelValue =
    selection !== null ? `${selection.instanceId}::${selection.model}` : "";

  return (
    <div className="flex shrink-0 items-center gap-1.5 px-3 pt-3 pb-2">
      <button
        type="button"
        aria-label={gt`Close agents, questions, and to-dos`}
        onClick={onCloseSidebar}
        className="inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-full bg-foreground/[0.06] text-foreground transition-colors hover:bg-foreground/[0.11] dark:bg-white/[0.08] dark:hover:bg-white/[0.15]"
      >
        <XIcon aria-hidden className="size-3.5" />
      </button>

      <Menu>
        <MenuTrigger
          disabled={!canOperate || botShell === null || visibleInstanceEntries.length === 0}
          render={
            <button
              type="button"
              aria-label={gt`Model & reasoning`}
              className="flex h-7 min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-full bg-foreground/[0.06] px-2.5 text-left transition-colors hover:bg-foreground/[0.11] disabled:cursor-default disabled:opacity-50 dark:bg-white/[0.08] dark:hover:bg-white/[0.15]"
            />
          }
        >
          <SlidersHorizontalIcon aria-hidden className="size-3 shrink-0 text-muted-foreground" />
          <span className="min-w-0 flex-1 truncate text-2xs font-medium text-foreground">
            {modelLabel}
          </span>
          <ChevronDownIcon aria-hidden className="size-3 shrink-0 text-muted-foreground/80" />
        </MenuTrigger>
        <MenuPopup side="bottom" align="start" className="max-h-80 max-w-[300px] overflow-y-auto">
          {traits !== null && traits.primarySelectDescriptor !== null ? (
            <>
              <MenuGroup>
                <MenuGroupLabel>{traits.primarySelectDescriptor.label}</MenuGroupLabel>
                <MenuRadioGroup
                  value={
                    typeof traits.primarySelectDescriptor.currentValue === "string"
                      ? traits.primarySelectDescriptor.currentValue
                      : ""
                  }
                  onValueChange={(value: string) =>
                    handleSelectOption(traits.primarySelectDescriptor!.id, value)
                  }
                >
                  {selectableProviderOptionChoices(traits.primarySelectDescriptor).map((choice) => (
                    <MenuRadioItem key={choice.id} value={choice.id} closeOnClick>
                      <span className="flex flex-1 items-center gap-2">
                        <span className="flex-1 truncate text-xs">{choice.label}</span>
                        <MenuRadioItemIndicator />
                      </span>
                    </MenuRadioItem>
                  ))}
                </MenuRadioGroup>
              </MenuGroup>
              {traits.fastModeDescriptor !== null ? (
                <MenuCheckboxItem
                  checked={traits.fastModeDescriptor.currentValue === true}
                  onCheckedChange={(checked) =>
                    handleSelectOption(traits.fastModeDescriptor!.id, checked)
                  }
                >
                  <span className="text-xs">{traits.fastModeDescriptor.label}</span>
                </MenuCheckboxItem>
              ) : null}
              <MenuSeparator />
            </>
          ) : null}
          <MenuRadioGroup
            value={selectedModelValue}
            onValueChange={(value: string) => {
              const sep = value.indexOf("::");
              if (sep <= 0) return;
              const instanceId = value.slice(0, sep) as ProviderInstanceId;
              const modelSlug = value.slice(sep + 2);
              handleSelectModel(instanceId, modelSlug);
            }}
          >
            {visibleInstanceEntries.map((entry, entryIndex) => (
              <div key={entry.instanceId}>
                {entryIndex > 0 ? <MenuSeparator /> : null}
                <MenuGroup>
                  <MenuGroupLabel>{entry.displayName}</MenuGroupLabel>
                  {entry.models.map((model) => {
                    const value = `${entry.instanceId}::${model.slug}`;
                    return (
                      <MenuRadioItem key={value} value={value} closeOnClick>
                        <span className="flex min-w-0 flex-1 items-center gap-2">
                          <span className="flex-1 truncate text-xs">
                            {getTriggerDisplayModelName(model, entry.driverKind)}
                          </span>
                          <MenuRadioItemIndicator />
                        </span>
                      </MenuRadioItem>
                    );
                  })}
                </MenuGroup>
              </div>
            ))}
          </MenuRadioGroup>
        </MenuPopup>
      </Menu>

      <FloatingBotContextWindowMeter
        threadRef={botRef}
        compactSupported={compactSupported}
        compactDisabledReason={compactDisabledReason}
        onCompact={compactContext}
      />

      <Menu>
        <MenuTrigger
          render={
            <button
              type="button"
              aria-label={gt`Bot options`}
              className="inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-full bg-foreground/[0.06] text-foreground transition-colors hover:bg-foreground/[0.11] dark:bg-white/[0.08] dark:hover:bg-white/[0.15]"
            />
          }
        >
          <EllipsisIcon aria-hidden className="size-3.5" />
        </MenuTrigger>
        <MenuPopup side="bottom" align="end">
          <MenuItem
            onClick={() =>
              void router.navigate({
                to: "/settings/worktrees",
                search: { machine: environmentId },
                hash: "storage-bot-location",
              })
            }
          >
            <FolderCogIcon aria-hidden className="size-3.5" />
            <span className="truncate text-xs">{workspaceRoot ?? gt`Bot folder`}</span>
          </MenuItem>
          {syncPresentation !== null ? (
            <MenuItem onClick={onOpenMain}>
              <AlertTriangleIcon
                aria-hidden
                className={cn(
                  "size-3.5",
                  syncPresentation.tone === "error"
                    ? "text-destructive-foreground"
                    : syncPresentation.tone === "warning"
                      ? "text-warning-foreground"
                      : "text-muted-foreground",
                )}
              />
              <span className="truncate text-xs">
                {syncPresentation.kind === "off"
                  ? gt`Sync off · Open in main window`
                  : syncPresentation.kind === "healthy-primary"
                    ? gt`Bot sync: Running here`
                    : syncPresentation.kind === "healthy-standby"
                      ? gt`Bot sync: Backup ready`
                      : gt`Bot sync needs attention`}
              </span>
            </MenuItem>
          ) : null}
          <MenuItem onClick={onOpenMain}>
            <Maximize2Icon aria-hidden className="size-3.5" />
            <span className="text-xs">{gt`Open in main window`}</span>
          </MenuItem>
          <MenuSeparator />
          <MenuItem onClick={onCloseBot}>
            <XIcon aria-hidden className="size-3.5" />
            <span className="text-xs">{gt`Close bot`}</span>
          </MenuItem>
        </MenuPopup>
      </Menu>
    </div>
  );
}

/** Ring context meter modeled on mobile's `ComposerContextWindowMeter`. */
function FloatingBotContextWindowMeter({
  threadRef,
  compactSupported,
  compactDisabledReason,
  onCompact,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly compactSupported: boolean;
  readonly compactDisabledReason: string | null;
  readonly onCompact: () => void;
}) {
  const gt = useGT();
  const locale = useFormattingLocale();
  const projection = useQuietThreadProjection(threadRef)?.projection ?? null;
  const turnItems = useTimelineVisibleTurnItems(threadRef);
  const activeProviderThread =
    projection?.providerThreads.find(
      (providerThread) => providerThread.id === projection.thread.activeProviderThreadId,
    ) ?? undefined;
  const usage =
    projection === null
      ? null
      : deriveLatestContextWindowSnapshot(
          turnItems,
          latestProviderTurnTokenUsage(projection.providerTurns, projection, activeProviderThread),
          activeProviderThread,
        );
  if (usage === null || usage.usedTokens === null) return null;

  const used = formatContextWindowTokens(usage.usedTokens, locale);
  const max =
    usage.maxTokens === null || usage.maxTokens === undefined
      ? null
      : formatContextWindowTokens(usage.maxTokens, locale);
  const percentage = formatContextPercentage(usage.usedPercentage ?? null);
  const fillPercentage = Math.max(0, Math.min(100, usage.usedPercentage ?? 0));
  const overloaded = fillPercentage > CONTEXT_OVERLOADED_PERCENTAGE;
  const usageLine =
    percentage === null || max === null
      ? gt`${{ used }} tokens`
      : `${percentage} · ${used} / ${max}`;
  const ariaLabel =
    percentage === null
      ? gt`Context window ${{ used }} tokens used`
      : gt`Context window ${{ percentage }} used`;

  return (
    <Menu>
      <MenuTrigger
        render={
          <button
            type="button"
            aria-label={ariaLabel}
            className="inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-full bg-foreground/[0.06] transition-colors hover:bg-foreground/[0.11] dark:bg-white/[0.08] dark:hover:bg-white/[0.15]"
          />
        }
      >
        <svg width="16" height="16" viewBox="0 0 24 24" className="-rotate-90" aria-hidden="true">
          <circle
            cx="12"
            cy="12"
            r={CONTEXT_RING_RADIUS}
            fill="none"
            stroke="currentColor"
            strokeOpacity="0.22"
            strokeWidth="3"
            className="text-muted-foreground"
          />
          <circle
            cx="12"
            cy="12"
            r={CONTEXT_RING_RADIUS}
            fill="none"
            stroke="currentColor"
            strokeOpacity={overloaded ? 1 : 0.78}
            strokeWidth="3"
            strokeLinecap="round"
            strokeDasharray={CONTEXT_RING_CIRCUMFERENCE}
            strokeDashoffset={CONTEXT_RING_CIRCUMFERENCE * (1 - fillPercentage / 100)}
            className={overloaded ? "text-destructive-foreground" : "text-foreground"}
          />
        </svg>
      </MenuTrigger>
      <MenuPopup side="bottom" align="end">
        <MenuGroup>
          <MenuGroupLabel>{gt`Context window`}</MenuGroupLabel>
          <MenuItem disabled>
            <span className="text-xs text-muted-foreground tabular-nums">{usageLine}</span>
          </MenuItem>
          {compactSupported ? (
            <MenuItem disabled={compactDisabledReason !== null} onClick={onCompact}>
              <Minimize2Icon aria-hidden className="size-3.5" />
              <span className="flex flex-col">
                <span className="text-xs">{gt`Compact context`}</span>
                {compactDisabledReason !== null ? (
                  <span className="text-3xs text-muted-foreground">{compactDisabledReason}</span>
                ) : null}
              </span>
            </MenuItem>
          ) : null}
        </MenuGroup>
      </MenuPopup>
    </Menu>
  );
}

/**
 * Modeled on mobile's `BotLiveStatusSection`: shown only while live activity, subagents, queue,
 * background work, provider goal, snooze/settle lifecycle, or delivery labels are active.
 */
function FloatingBotLiveStatusSection({
  botRef,
  botShell,
  onSelectCoding,
  onOpenMain,
  onError,
}: {
  readonly botRef: ScopedThreadRef;
  readonly botShell: EnvironmentThreadShell | null;
  readonly onSelectCoding: () => void;
  readonly onOpenMain: () => void;
  readonly onError: (message: string) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const locale = useFormattingLocale();
  const canOperate = useEnvironmentScope(botRef.environmentId, AuthOrchestrationOperateScope);
  const unsnoozeThread = useOrchestrationCommand(threadEnvironment.unsnooze, {
    reportFailure: false,
  });
  const unsettleThread = useOrchestrationCommand(threadEnvironment.unsettle, {
    reportFailure: false,
  });
  const visitThread = useOrchestrationCommand(threadEnvironment.visit, { reportFailure: false });
  const [lifecyclePending, setLifecyclePending] = useState(false);

  const listStatus = botShell === null ? "ready" : resolveThreadListStatus(botShell);
  const working = listStatus === "working" || listStatus === "preparing";
  const anyRunStop = useAtomValue(environmentThreadDetails.runStopAtom(botRef));
  const runStop =
    anyRunStop?.background && (botShell?.pendingBackgroundTasks.length ?? 0) === 0
      ? null
      : anyRunStop;

  const hasSubagents = useThreadHasSubagents(botRef);
  const projection = useQuietThreadProjection(botRef)?.projection ?? null;
  const turnSubagents =
    hasSubagents && projection !== null ? deriveThreadTurnSubagents(projection) : null;
  const agentsSegment = hasSubagents ? resolveSubagentPillSegment(turnSubagents, messages) : null;

  const queuedCount =
    useAtomValue(environmentThreadDetails.queueWorkflowAtom(botRef))?.queuedRuns.length ?? 0;
  const tasks = botShell?.pendingBackgroundTasks ?? [];
  const { background } = splitPendingBackgroundWork(tasks, messages);
  const hasDelivery = hasAnyThreadDeliveryStatus(botShell?.deliveryStatus);
  const goalPresentation =
    botShell?.goal != null ? presentProviderGoal(botShell.goal, working, messages, locale) : null;

  const [nowIso] = useState(() => new Date().toISOString());
  const snoozed = botShell !== null && effectiveSnoozed(botShell, { now: nowIso });
  const lifecycleSnoozed =
    snoozed && botShell !== null && !threadLimitRecoveryOwnsSnooze(botShell, Date.parse(nowIso));
  const settled = botShell !== null && botShell.settledOverride === "settled";
  const wokeAt = botShell !== null ? threadWokeAt(botShell, { now: nowIso }) : null;
  const woke =
    botShell !== null &&
    isThreadWokeUnseen({
      wokeAt,
      settled,
      lastVisitedAt: botShell.lastVisitedAt,
      latestRunCompletedAt: botShell.latestRun?.completedAt ?? null,
    });
  const hasLifecycle = lifecycleSnoozed || settled || woke;

  if (
    !working &&
    runStop === null &&
    agentsSegment === null &&
    queuedCount === 0 &&
    background === null &&
    !hasDelivery &&
    goalPresentation === null &&
    !hasLifecycle
  ) {
    return null;
  }

  const snoozedUntil = botShell?.snoozedUntil ?? null;
  const wakeLabel =
    lifecycleSnoozed &&
    snoozedUntil !== null &&
    !isIndefiniteSnooze(snoozedUntil) &&
    Date.parse(snoozedUntil) > Date.parse(nowIso)
      ? snoozeWakeLabel(snoozedUntil, { now: nowIso }, messages)
      : null;

  const runLifecycleAction = async () => {
    if (!canOperate || lifecyclePending) return;
    setLifecyclePending(true);
    const result = lifecycleSnoozed
      ? await unsnoozeThread({
          environmentId: botRef.environmentId,
          input: { threadId: botRef.threadId, reason: "user" },
        })
      : settled
        ? await unsettleThread({
            environmentId: botRef.environmentId,
            input: { threadId: botRef.threadId, reason: "user" },
          })
        : await visitThread({
            environmentId: botRef.environmentId,
            input: { threadId: botRef.threadId, visitedAt: wokeAt ?? nowIso },
          });
    setLifecyclePending(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      onError(
        thrownErrorMessage(squashAtomCommandFailure(result), messages) ??
          gt`Could not update thread`,
      );
    }
  };

  return (
    <div className="mx-3 mb-1.5 flex shrink-0 flex-col gap-1 rounded-2xl bg-foreground/[0.045] px-2.5 py-2 dark:bg-white/[0.055]">
      {working || runStop !== null ? (
        <BotWorkingStatusRow
          botRef={botRef}
          listStatus={listStatus}
          startedAt={botShell ? resolveThreadWorkingStartedAt(botShell) : null}
          stoppingLabel={
            runStop === null
              ? null
              : runStop.state === "unresponsive"
                ? gt`Not responding to Stop`
                : gt`Stopping…`
          }
        />
      ) : null}

      {agentsSegment !== null ? (
        <button
          type="button"
          onClick={onSelectCoding}
          className="flex min-h-6 w-full cursor-pointer items-center gap-1.5 rounded-md text-left transition-opacity hover:opacity-80"
        >
          <UsersIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
          <span className="min-w-0 flex-1 truncate text-2xs font-medium text-foreground">
            {gt`Agents`}
          </span>
          <span className="text-3xs font-medium text-muted-foreground tabular-nums">
            {agentsSegment.label}
          </span>
          <ChevronRightIcon aria-hidden className="size-3 shrink-0 text-muted-foreground/70" />
        </button>
      ) : null}

      {queuedCount > 0 ? (
        <button
          type="button"
          onClick={onOpenMain}
          className="flex min-h-6 w-full cursor-pointer items-center gap-1.5 rounded-md text-left transition-opacity hover:opacity-80"
        >
          <ListOrderedIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
          <span className="min-w-0 flex-1 truncate text-2xs font-medium text-foreground tabular-nums">
            {gt`${plural(
              { count: queuedCount },
              {
                other: part`${{ count: queuedCount }} queued`,
              },
            )}`}
          </span>
          <ChevronRightIcon aria-hidden className="size-3 shrink-0 text-muted-foreground/70" />
        </button>
      ) : null}

      {background !== null ? (
        <button
          type="button"
          onClick={onOpenMain}
          className="flex min-h-6 w-full cursor-pointer items-center gap-1.5 rounded-md text-left transition-opacity hover:opacity-80"
        >
          {background.waiting ? (
            <UsersIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
          ) : (
            <TerminalIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
          )}
          <span className="min-w-0 flex-1 truncate text-2xs font-medium text-foreground">
            {background.title}
          </span>
          <ChevronRightIcon aria-hidden className="size-3 shrink-0 text-muted-foreground/70" />
        </button>
      ) : null}

      {goalPresentation !== null ? (
        <div className="flex min-h-6 items-center gap-1.5">
          <TargetIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
          <span className="min-w-0 flex-1 truncate text-2xs font-medium text-foreground tabular-nums">
            {goalPresentation.title}
            {goalPresentation.usage !== null ? ` · ${goalPresentation.usage}` : ""}
          </span>
        </div>
      ) : null}

      {hasLifecycle ? (
        <div className="flex min-h-6 items-center gap-1.5">
          {settled && !lifecycleSnoozed ? (
            <CheckCircle2Icon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
          ) : (
            <AlarmClockIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
          )}
          <span className="min-w-0 flex-1 truncate text-2xs font-medium text-foreground">
            {lifecycleSnoozed
              ? wakeLabel === null
                ? gt({ context: "thread state" })`Snoozed`
                : gt`Snoozed, ${{ time: wakeLabel }} left`
              : settled
                ? gt({ context: "thread state" })`Settled`
                : gt`Woke from snooze`}
          </span>
          <button
            type="button"
            disabled={!canOperate || lifecyclePending}
            onClick={() => void runLifecycleAction()}
            className="shrink-0 cursor-pointer rounded-full bg-foreground/[0.08] px-2 py-0.5 text-3xs font-medium text-foreground transition-opacity hover:opacity-80 disabled:cursor-default disabled:opacity-45 dark:bg-white/[0.12]"
          >
            {lifecycleSnoozed
              ? gt`Wake now`
              : settled
                ? gt({ context: "verb, thread action" })`Un-settle`
                : gt`Dismiss`}
          </button>
        </div>
      ) : null}

      {hasDelivery && botShell?.deliveryStatus != null ? (
        <div className="pt-0.5">
          <MessageDeliveryStatusLabels threadRef={botRef} status={botShell.deliveryStatus} />
        </div>
      ) : null}
    </div>
  );
}

/** Mounted only while working so an idle sidebar never subscribes to streaming assistant text. */
function BotWorkingStatusRow({
  botRef,
  listStatus,
  startedAt,
  stoppingLabel,
}: {
  readonly botRef: ScopedThreadRef;
  readonly listStatus: ReturnType<typeof resolveThreadListStatus>;
  readonly startedAt: string | null;
  readonly stoppingLabel: string | null;
}) {
  const gt = useGT();
  const turnItems = useTimelineVisibleTurnItems(botRef);
  const tail = turnItems.slice(-BOT_ACTIVITY_TURN_ITEM_TAIL);
  const latestAssistantItemId = findLatestActiveBotAssistantItemId(tail);
  const liveAssistantText = useAssistantMessageText(botRef, latestAssistantItemId);
  const { text, hasReasoning } = resolveBotAgentText(
    tail,
    latestAssistantItemId,
    liveAssistantText,
  );
  const label =
    stoppingLabel ??
    text ??
    (hasReasoning ? gt`Thinking` : listStatus === "preparing" ? gt`Starting…` : gt`Thinking`);

  return (
    <div className="flex min-h-6 items-center gap-2">
      <span aria-hidden className="relative flex shrink-0 gap-0.5 text-muted-foreground">
        <span className="size-1 rounded-full bg-current opacity-50" />
        <span className="size-1 rounded-full bg-current opacity-50" />
        <span className="size-1 rounded-full bg-current opacity-50" />
        <span className="absolute top-0 left-0 size-1 rounded-full bg-foreground motion-safe:animate-floating-bot-working" />
      </span>
      <span className="min-w-0 flex-1 truncate text-2xs font-medium text-foreground">{label}</span>
      <FloatingBotElapsedDuration startedAt={startedAt} />
    </div>
  );
}
