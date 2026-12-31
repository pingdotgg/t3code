import { RegistryContext, useAtomValue } from "@effect/atom-react";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/models";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  compileContext,
  type RunScope,
  type Section,
  type SpecWorkspace,
} from "@t3tools/shared/sakuban";
import { useNavigate } from "@tanstack/react-router";
import { Plural, T, Var, useGT } from "gt-react";
import { PlayIcon, SquarePenIcon, XIcon } from "lucide-react";
import { useContext, useEffect, useRef, useState } from "react";

import { ComposerEffortColumn } from "~/components/chat/ComposerModelEffort";
import { ModelPickerContent } from "~/components/chat/ModelPickerContent";
import { modelPickerModelKey } from "~/components/chat/modelPickerKeys";
import { ProviderInstanceIcon } from "~/components/chat/ProviderInstanceIcon";
import { DockedPickerContext } from "~/components/chat/ProviderModelPicker";
import type { TraitsSelectionInput } from "~/components/chat/TraitsPicker";
import { Button } from "~/components/ui/button";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { Toggle, ToggleGroup } from "~/components/ui/toggle-group";
import { cn } from "~/lib/utils";
import { resolveProviderInstanceInitials, shouldShowInstanceBadge } from "~/providerInstances";
import { sakubanEnvironment } from "~/state/sakuban";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { useSakubanModels } from "./sakubanModels";
import { SakubanHostResourceSummary, SakubanSelectedModelsUsage } from "./SakubanRunTelemetry";

export function SakubanLaunchPopover({
  environmentId,
  project,
  workspace,
  specDir,
  saving = false,
  launching,
  launchingSectionTitle,
  section,
  scope,
  onScopeChange,
  onStart,
  onClose,
  onOpenComposer,
}: {
  readonly environmentId: EnvironmentId;
  readonly project: EnvironmentProject;
  readonly workspace: SpecWorkspace;
  readonly specDir?: string | null | undefined;
  readonly saving?: boolean;
  readonly launching: boolean;
  readonly launchingSectionTitle?: string | null | undefined;
  readonly section: Section;
  readonly scope: RunScope;
  readonly onScopeChange: (scope: RunScope) => void;
  readonly onStart: (input: {
    readonly sectionRef: string;
    readonly sectionTitle: string;
    readonly scope: RunScope;
    readonly models: ReadonlyArray<ModelSelection>;
    readonly expectedRevision?: string | undefined;
  }) => void;
  readonly onClose: () => void;
  readonly onOpenComposer: (compiledText: string) => void;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const registry = useContext(RegistryContext);
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders, {
    reportFailure: false,
  });
  const {
    instanceEntries,
    modelOptionsByInstance,
    selected,
    inspected,
    activeInstanceId,
    activeModel,
    setInspectedKey,
    setModelOptions,
    toggleModel,
    removeModel,
    clearModels,
  } = useSakubanModels(environmentId, project);
  const [focusInstanceSignal, setFocusInstanceSignal] = useState<{
    readonly instanceId: ProviderInstanceId;
    readonly seq: number;
  } | null>(null);
  const canPrepareLaunch = useAtomValue(
    sakubanEnvironment.prepareLaunch.permissionAtom(environmentId),
  );
  const canLaunchThread = useAtomValue(
    sakubanEnvironment.launchThread.permissionAtom(environmentId),
  );
  const canLaunch = canPrepareLaunch && canLaunchThread;
  const rootRef = useRef<HTMLDivElement | null>(null);
  const startRef = useRef<HTMLButtonElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const effortColumnRef = useRef<HTMLDivElement | null>(null);
  const compiled = compileContext(workspace, section.ref, scope, specDir ? { specDir } : undefined);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- refreshes provider model catalog when opening the Run panel
  useEffect(() => {
    const config = registry.get(serverEnvironment.configValueAtom(environmentId));
    if (config?.environment.capabilities.modelCatalogRefresh !== true) return;
    void refreshProviders({ environmentId, input: { modelCatalogOnly: true } });
  }, [environmentId, refreshProviders, registry]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- moves DOM focus to Start (or search input) on open before SakubanAuxPanel's fallback focus runs
  useEffect(() => {
    const root = rootRef.current;
    const target =
      startRef.current && !startRef.current.disabled
        ? startRef.current
        : (searchInputRef.current ?? root);
    target?.focus({ preventScroll: true });
  }, []);

  const focusEffort = () => {
    const container = effortColumnRef.current;
    if (!container) return;
    const target =
      container.querySelector<HTMLElement>(
        '[data-effort-level][aria-checked="true"]:not(:disabled)',
      ) ??
      container.querySelector<HTMLElement>("[data-effort-level]:not(:disabled)") ??
      container.querySelector<HTMLElement>("[data-effort-row]:not(:disabled)");
    target?.focus();
  };

  const handleStart = () => {
    if (launching || saving || !canLaunch || selected.length === 0) return;
    onStart({
      sectionRef: section.ref,
      sectionTitle: section.title,
      scope,
      models: selected.map((item) => item.selection),
      expectedRevision: compiled?.revision,
    });
  };

  const handleRemoveModel = (key: string) => {
    removeModel(key);
    window.requestAnimationFrame(() => {
      const root = rootRef.current;
      if (!root) return;
      const active = root.ownerDocument.activeElement;
      if (active === root.ownerDocument.body || !root.contains(active)) {
        const target =
          startRef.current && !startRef.current.disabled
            ? startRef.current
            : (searchInputRef.current ?? root);
        target.focus({ preventScroll: true });
      }
    });
  };

  const handleClearModels = () => {
    clearModels();
    window.requestAnimationFrame(() => {
      const root = rootRef.current;
      if (!root) return;
      const target = searchInputRef.current ?? root;
      target.focus({ preventScroll: true });
    });
  };

  const controlsDisabled = launching || saving || !canLaunch;
  const displayTitle = launching && launchingSectionTitle ? launchingSectionTitle : section.title;
  const modelEffortLabels = new Map<string, string>();
  for (const item of selected) {
    if (item.effortLabel !== null) {
      modelEffortLabels.set(
        modelPickerModelKey(item.selection.instanceId, item.selection.model),
        item.effortLabel,
      );
    }
  }
  const inspectedModelKey = inspected
    ? modelPickerModelKey(inspected.selection.instanceId, inspected.selection.model)
    : null;
  const traitsInput: TraitsSelectionInput | null = inspected
    ? {
        provider: inspected.entry.driverKind,
        instanceId: inspected.entry.instanceId,
        models: inspected.entry.models,
        model: inspected.selection.model,
        modelOptions: inspected.selection.options,
        promptUltrathink: "none",
        allowPromptInjectedEffort: false,
        onModelOptionsChange: (nextOptions) =>
          setModelOptions(inspected.selection.instanceId, inspected.selection.model, nextOptions),
      }
    : null;

  return (
    <div
      ref={rootRef}
      tabIndex={-1}
      data-sakuban="run-panel"
      className="flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-background focus:outline-none"
    >
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/60 px-4 py-3">
        <div className="flex min-w-0 items-center gap-1.5">
          <PlayIcon className="size-3.5 shrink-0 text-muted-foreground" />
          <h2 className="min-w-0 truncate text-sm font-semibold text-foreground">
            <T context="verb, start agents on this spec section">Run</T> · {displayTitle}
          </h2>
        </div>
        <Button size="icon-xs" variant="ghost-muted" aria-label={gt`Close`} onClick={onClose}>
          <XIcon />
        </Button>
      </div>

      <div className="flex shrink-0 flex-col gap-2.5 border-b border-border/60 px-4 py-3">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          <ToggleGroup
            aria-label={gt`Run scope`}
            disabled={controlsDisabled}
            value={[scope]}
            onValueChange={(next) => {
              const value = next[0];
              if (value === "slice" || value === "chain") onScopeChange(value);
            }}
          >
            <SharedTooltipTrigger render={<Toggle value="slice" />} label={<T>This section</T>}>
              <T context="run scope: one section only">Slice</T>
            </SharedTooltipTrigger>
            <SharedTooltipTrigger
              render={<Toggle value="chain" />}
              label={<T>This section and everything beneath it</T>}
            >
              <T context="run scope: a section and all its subsections">Chain</T>
            </SharedTooltipTrigger>
          </ToggleGroup>
          {compiled ? (
            <span className="text-xs text-muted-foreground tabular-nums">
              <T>
                <Plural
                  n={compiled.includedRefs.length}
                  one={
                    <>
                      <Var>{compiled.includedRefs.length}</Var> section
                    </>
                  }
                >
                  <Var>{compiled.includedRefs.length}</Var> sections
                </Plural>
              </T>
            </span>
          ) : null}
        </div>

        {selected.length > 0 ? (
          <div className="flex max-h-24 flex-wrap items-center gap-1 overflow-y-auto">
            {selected.map((item) => {
              const showBadge = shouldShowInstanceBadge(item.entry, instanceEntries);
              const badgeText = showBadge
                ? resolveProviderInstanceInitials(item.entry, instanceEntries)
                : undefined;
              const accessibleModelName = showBadge
                ? `${item.label} (${item.entry.displayName})`
                : item.label;
              const configureModelName = item.effortLabel
                ? `${accessibleModelName}, ${item.effortLabel}`
                : accessibleModelName;
              const isInspected = item.key === inspected?.key;
              return (
                <span
                  key={item.key}
                  className={cn(
                    "inline-flex max-w-full items-center gap-1 rounded-md border py-0.5 ps-1.5 pe-1 text-xs text-foreground",
                    isInspected
                      ? "border-primary/50 bg-primary/10"
                      : "border-border/70 bg-muted/40",
                  )}
                >
                  <button
                    type="button"
                    disabled={controlsDisabled}
                    onClick={() => {
                      setInspectedKey(item.key);
                      setFocusInstanceSignal((prev) => ({
                        instanceId: item.selection.instanceId,
                        seq: (prev?.seq ?? 0) + 1,
                      }));
                      window.requestAnimationFrame(focusEffort);
                    }}
                    aria-label={gt`Configure ${{ model: configureModelName }}`}
                    className="inline-flex min-w-0 items-center gap-1 rounded-sm text-left transition-colors hover:text-foreground/80 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-40"
                  >
                    <ProviderInstanceIcon
                      driverKind={item.entry.driverKind}
                      displayName={item.entry.displayName}
                      accentColor={item.entry.accentColor}
                      acpRegistryAgentId={item.entry.acpRegistryAgentId}
                      acpRegistryIconUrl={item.entry.acpRegistryIconUrl}
                      showBadge={showBadge}
                      badgeText={badgeText}
                      size="compact"
                      indicatorBackground="var(--muted)"
                      className="size-3.5"
                      iconClassName="size-3.5"
                    />
                    <span className="truncate">{item.label}</span>
                    {item.effortLabel ? (
                      <span className="shrink-0 text-muted-foreground">· {item.effortLabel}</span>
                    ) : null}
                  </button>
                  <button
                    type="button"
                    disabled={controlsDisabled}
                    onClick={() => handleRemoveModel(item.key)}
                    aria-label={gt`Remove ${{ model: accessibleModelName }}`}
                    className="inline-flex size-4 shrink-0 items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-40"
                  >
                    <XIcon className="size-3" />
                  </button>
                </span>
              );
            })}
            {selected.length > 1 ? (
              <Button
                size="xs"
                variant="ghost-muted"
                disabled={controlsDisabled}
                onClick={handleClearModels}
              >
                <T context="verb, clears the selected models">Clear</T>
              </Button>
            ) : null}
          </div>
        ) : (
          <p className="text-xs text-muted-foreground">
            <T>Select one or more models below.</T>
          </p>
        )}
      </div>

      <div className="@container flex min-h-0 flex-1 flex-col overflow-y-auto">
        {activeInstanceId === null ? (
          <div className="flex flex-1 items-center justify-center p-4 text-center text-xs text-muted-foreground">
            <T>No models available on this machine.</T>
          </div>
        ) : (
          <DockedPickerContext value={{ modelLabel: inspected?.label ?? "" }}>
            <div className="flex min-h-100 flex-1 flex-col @md:min-h-72 @md:flex-row">
              <div className="flex min-h-48 min-w-0 flex-1 flex-col overflow-hidden">
                <ModelPickerContent
                  inline
                  multiSelect
                  searchInputRef={searchInputRef}
                  environmentId={environmentId}
                  workspaceCwd={project.workspaceRoot}
                  activeInstanceId={activeInstanceId}
                  model={activeModel}
                  selectedModels={selected.map((item) => item.selection)}
                  inspectedModelKey={inspectedModelKey}
                  modelEffortLabels={modelEffortLabels}
                  focusInstanceSignal={focusInstanceSignal}
                  onToggleModel={toggleModel}
                  onInspectModel={(instanceId, model) => setInspectedKey(`${instanceId}:${model}`)}
                  onInstanceModelChange={toggleModel}
                  onFocusEffort={focusEffort}
                  onRequestClose={onClose}
                  lockedProvider={null}
                  instanceEntries={instanceEntries}
                  modelOptionsByInstance={modelOptionsByInstance}
                  terminalOpen={false}
                  getModelDisabledReason={() =>
                    controlsDisabled ? gt`Model picker is disabled` : null
                  }
                  onOpenProviderSetup={(instanceId) =>
                    void navigate({
                      to: "/settings/providers",
                      search: { environmentId, instanceId },
                    })
                  }
                />
              </div>
              <div
                ref={effortColumnRef}
                data-model-picker-effort
                className="flex min-h-0 shrink-0 flex-col border-t border-border/70 bg-muted/40 max-h-52 @md:max-h-none @md:w-44 @md:border-t-0 @md:border-l"
                onKeyDown={(event) => {
                  if (event.key !== "ArrowLeft" || event.altKey || event.ctrlKey || event.metaKey) {
                    return;
                  }
                  event.preventDefault();
                  event.stopPropagation();
                  searchInputRef.current?.focus();
                }}
              >
                <ComposerEffortColumn traits={traitsInput} />
              </div>
            </div>
          </DockedPickerContext>
        )}
        <div className="flex shrink-0 flex-col gap-2.5 divide-y divide-border/50 border-t border-border/60 px-4 py-3 empty:hidden [&>*:not(:first-child)]:pt-2.5">
          <SakubanSelectedModelsUsage
            environmentId={environmentId}
            workspaceCwd={project.workspaceRoot}
            selected={selected}
          />
          <SakubanHostResourceSummary environmentId={environmentId} />
        </div>
      </div>

      <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-t border-border/60 px-4 py-3">
        <Button
          ref={startRef}
          size="xs"
          disabled={controlsDisabled || selected.length === 0}
          onClick={handleStart}
        >
          <PlayIcon />
          {launching ? (
            <T>Starting…</T>
          ) : selected.length > 1 ? (
            <T>
              Start <Var>{selected.length}</Var> runs
            </T>
          ) : (
            <T context="button: start one agent run">Start</T>
          )}
        </Button>
        {compiled ? (
          <Button
            size="xs"
            variant="ghost"
            disabled={launching || saving}
            onClick={() => onOpenComposer(compiled.text)}
          >
            <SquarePenIcon />
            <T>Open in composer</T>
          </Button>
        ) : null}
      </div>
    </div>
  );
}
