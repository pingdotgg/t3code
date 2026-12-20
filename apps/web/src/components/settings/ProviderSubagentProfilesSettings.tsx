import { useAtomValue } from "@effect/atom-react";
import {
  createDefaultProviderDelegationProfile,
  delegationProfileSlug,
  type DelegationProfile,
  type DelegationProfileTier,
  type EnvironmentId,
  type ModelSelection,
  type SelectProviderOptionDescriptor,
  type SubagentDelegationMode,
} from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";
import { ChevronDownIcon, PlusIcon, Trash2Icon } from "lucide-react";
import { useId, useRef, useState } from "react";

import { useEnvironmentSettings } from "../../hooks/useSettings";
import { cn, randomUUID } from "../../lib/utils";
import { getCustomModelOptionsByInstance } from "../../modelSelection";
import {
  deriveProviderInstanceEntries,
  isProviderInstancePickerReady,
  type ProviderInstanceEntry,
} from "../../providerInstances";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  ComposerEffortColumn,
  ComposerPickerFooter,
  describeComposerEffort,
} from "../chat/ComposerModelEffort";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import type { TraitsSelectionInput } from "../chat/TraitsPicker";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";
import { SETTINGS_PICKER_TRIGGER_CLASSNAME, SettingsRow, SettingsSection } from "./settingsLayout";

interface TierDraft {
  readonly id: string;
  readonly name: string;
  readonly slug: string;
  readonly description: string;
  readonly modelMode: "inherit" | "override";
  readonly modelSelection: ModelSelection | null;
  readonly prompt: string;
}

function tierToDraft(tier: DelegationProfileTier): TierDraft {
  return {
    id: tier.id,
    name: tier.name,
    slug: tier.slug,
    description: tier.description ?? "",
    modelMode: tier.modelSelection === undefined ? "inherit" : "override",
    modelSelection: tier.modelSelection ?? null,
    prompt: tier.prompt ?? "",
  };
}

function resolvedTierSlug(draft: TierDraft): string {
  const explicit = draft.slug.trim();
  if (explicit) return explicit;
  return delegationProfileSlug({ name: draft.name });
}

function normalizeTierDraft(draft: TierDraft): DelegationProfileTier {
  const slug = resolvedTierSlug(draft);
  const name = draft.name.trim();
  const description = draft.description.trim();
  const prompt = draft.prompt.trim();
  return {
    id: draft.id,
    slug,
    name,
    ...(description ? { description } : {}),
    ...(draft.modelMode === "override" && draft.modelSelection
      ? { modelSelection: draft.modelSelection }
      : {}),
    ...(prompt ? { prompt } : {}),
  };
}

export function SubagentDelegationModeSettings({
  environmentId,
  mode,
}: {
  readonly environmentId: EnvironmentId;
  readonly mode: SubagentDelegationMode;
}) {
  const gt = useGT();
  const id = useId();
  const [saving, setSaving] = useState(false);
  const update = useAtomCommand(serverEnvironment.updateSettings, "subagent delegation mode");
  const permitted = useAtomValue(serverEnvironment.updateSettings.permissionAtom(environmentId));

  const handleModeChange = async (next: string | null) => {
    if ((next !== "mcp" && next !== "native") || next === mode || !permitted || saving) return;
    setSaving(true);
    await update({
      environmentId,
      input: { patch: { subagentDelegationMode: next } },
    });
    setSaving(false);
  };

  return (
    <SettingsSection id="subagent-delegation-mode" title={gt`Subagent delegation`}>
      <SettingsRow
        title={<label htmlFor={id + "-mode"}>{gt`Delegation mode`}</label>}
        description={
          mode === "mcp"
            ? gt`All providers delegate subagents through MCP delegate_task using the configured subagents below. Codex and Claude native subagent tools are disabled.`
            : gt`Codex and Claude prefer their built-in native subagents. MCP delegate_task is still used for cross-provider or explicit profile delegation.`
        }
        control={
          <div className="w-full sm:w-64">
            <Select
              value={mode}
              onValueChange={(value) => void handleModeChange(value)}
              disabled={saving || !permitted}
            >
              <SelectTrigger
                id={id + "-mode"}
                size="sm"
                className="w-full min-w-0"
                aria-label={gt`Subagent delegation mode`}
              >
                <SelectValue>
                  {mode === "mcp"
                    ? gt`Unified MCP (delegate_task)`
                    : gt`Provider native (Codex / Claude)`}
                </SelectValue>
              </SelectTrigger>
              <SelectPopup align="end" alignItemWithTrigger={false}>
                <SelectItem value="mcp">{gt`Unified MCP (delegate_task)`}</SelectItem>
                <SelectItem value="native">{gt`Provider native (Codex / Claude)`}</SelectItem>
              </SelectPopup>
            </Select>
          </div>
        }
      />
    </SettingsSection>
  );
}

export function ProviderSubagentProfilesSettings({
  environmentId,
  profiles,
}: {
  readonly environmentId: EnvironmentId;
  readonly profiles: readonly DelegationProfile[];
}) {
  const gt = useGT();
  const providers =
    useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? EMPTY_SERVER_PROVIDERS;
  const allEntries = deriveProviderInstanceEntries(providers);
  const enabledEntries = allEntries.filter((entry) => entry.snapshot.enabled);

  return (
    <SettingsSection id="provider-subagent-profiles" title={gt`Provider subagents`}>
      <div className="divide-y divide-border">
        {enabledEntries.length === 0 ? (
          <p className="px-3 py-6 text-sm text-muted-foreground sm:px-4">
            {gt`Enable a provider to configure its subagents.`}
          </p>
        ) : (
          enabledEntries.map((entry) => {
            const savedProfile = profiles.find(
              (profile) => profile.providerInstanceId === entry.instanceId,
            );
            return (
              <ProviderSubagentRow
                key={environmentId + ":" + entry.instanceId}
                environmentId={environmentId}
                entry={entry}
                allEntries={allEntries}
                savedProfile={savedProfile}
              />
            );
          })
        )}
      </div>
    </SettingsSection>
  );
}

function ProviderSubagentRow({
  environmentId,
  entry,
  allEntries,
  savedProfile,
}: {
  readonly environmentId: EnvironmentId;
  readonly entry: ProviderInstanceEntry;
  readonly allEntries: readonly ProviderInstanceEntry[];
  readonly savedProfile: DelegationProfile | undefined;
}) {
  const gt = useGT();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const update = useAtomCommand(serverEnvironment.updateSettings, "provider subagents");
  const permitted = useAtomValue(serverEnvironment.updateSettings.permissionAtom(environmentId));

  const defaultProfile = createDefaultProviderDelegationProfile({
    instanceId: entry.instanceId,
    name: entry.displayName,
  });
  const effectiveProfile = savedProfile ?? defaultProfile;
  const savedTiers = effectiveProfile.tiers ?? [];
  const savedKey = JSON.stringify(savedTiers);
  const [syncedKey, setSyncedKey] = useState(savedKey);
  const [drafts, setDrafts] = useState<readonly TierDraft[]>(() => savedTiers.map(tierToDraft));
  // Another client can save this provider's subagents while the row is open.
  if (syncedKey !== savedKey) {
    setSyncedKey(savedKey);
    setDrafts(savedTiers.map(tierToDraft));
  }

  const normalizedDraftTiers = drafts.map(normalizeTierDraft);
  const isDirty = JSON.stringify(normalizedDraftTiers) !== savedKey;
  const isDefault = JSON.stringify(savedTiers) === JSON.stringify(defaultProfile.tiers ?? []);

  const slugCounts = new Map<string, number>();
  for (const draft of drafts) {
    const slug = resolvedTierSlug(draft).toLowerCase();
    if (slug) slugCounts.set(slug, (slugCounts.get(slug) ?? 0) + 1);
  }

  const draftValid = drafts.every((draft) => {
    const name = draft.name.trim();
    const slug = resolvedTierSlug(draft);
    if (!name || !slug) return false;
    if ((slugCounts.get(slug.toLowerCase()) ?? 0) > 1) return false;
    if (draft.modelMode === "override") {
      if (!draft.modelSelection) return false;
      const savedTier = savedTiers.find((tier) => tier.id === draft.id);
      const keepsUnavailableSaved =
        savedTier?.modelSelection?.instanceId === draft.modelSelection.instanceId &&
        savedTier?.modelSelection?.model === draft.modelSelection.model;
      const targetProvider = allEntries.find(
        (candidate) => candidate.instanceId === draft.modelSelection?.instanceId,
      );
      const targetModel = targetProvider?.models.find(
        (candidate) => candidate.slug === draft.modelSelection?.model,
      );
      if (
        !keepsUnavailableSaved &&
        (targetProvider === undefined ||
          !isProviderInstancePickerReady(targetProvider) ||
          targetModel === undefined)
      ) {
        return false;
      }
    }
    return true;
  });

  const savedSummary =
    savedTiers.length === 0
      ? gt`No subagents`
      : savedTiers
          .map((tier) => {
            if (!tier.modelSelection) {
              return gt`${{ name: tier.name }}: Inherit parent model`;
            }
            const targetProvider = allEntries.find(
              (candidate) => candidate.instanceId === tier.modelSelection?.instanceId,
            );
            const targetModelName =
              targetProvider?.models.find(
                (candidate) => candidate.slug === tier.modelSelection?.model,
              )?.name ?? tier.modelSelection.model;
            const label =
              targetProvider && targetProvider.instanceId !== entry.instanceId
                ? `${targetProvider.displayName} / ${targetModelName}`
                : targetModelName;
            return `${tier.name}: ${label}`;
          })
          .join(" · ");

  const showSave = permitted && (isDirty || saving);
  const showReset = permitted && (isDirty || !isDefault || saving);

  const saveProfile = async (tiers: readonly DelegationProfileTier[]) => {
    setSaving(true);
    const nextProfile: DelegationProfile = {
      id: effectiveProfile.id,
      name: entry.displayName.slice(0, 80),
      providerInstanceId: entry.instanceId,
      capabilities: { mcpDelegate: true },
      tiers: [...tiers],
    };
    const result = await update({
      environmentId,
      input: {
        patch: {
          updateDelegationProfile: {
            type: "save",
            profile: nextProfile,
          },
        },
      },
    });
    if (result._tag === "Success") {
      setDrafts(tiers.map(tierToDraft));
    }
    setSaving(false);
  };

  return (
    <Collapsible open={open} onOpenChange={setOpen}>
      <div className="@container/provider-subagent-row">
        <CollapsibleTrigger
          ref={triggerRef}
          className="flex min-h-12 w-full items-center gap-3 rounded-lg px-3 py-2 text-left outline-none transition-colors hover:bg-muted/40 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:px-4"
        >
          <span className="flex size-6 shrink-0 items-center justify-center">
            <ProviderInstanceIcon driverKind={entry.driverKind} displayName={entry.displayName} />
          </span>
          <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-0.5">
            <span className="min-w-0 wrap-anywhere text-sm font-medium text-foreground">
              {entry.displayName}
            </span>
            {isDirty ? (
              <Badge variant="warning" size="sm">
                {gt`Unsaved changes`}
              </Badge>
            ) : null}
            <span className="min-w-0 basis-full wrap-anywhere text-xs text-muted-foreground @min-[30rem]/provider-subagent-row:ms-auto @min-[30rem]/provider-subagent-row:basis-auto @min-[30rem]/provider-subagent-row:text-right">
              {savedSummary}
            </span>
          </span>
          <ChevronDownIcon
            aria-hidden
            className={cn(
              "size-4 shrink-0 text-muted-foreground transition-transform duration-150 motion-reduce:transition-none",
              open && "rotate-180",
            )}
          />
        </CollapsibleTrigger>
        <CollapsiblePanel>
          <div className="grid gap-4 px-3 pt-1 pb-5 sm:px-4">
            <p className="text-xs text-muted-foreground">
              {gt`Configure one or more subagents for ${{ name: entry.displayName }} (for example by complexity like Simple / Complex, or by role like Frontend / Backend). The main agent picks the best fit from context.`}
            </p>
            {drafts.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                {gt`No subagents configured for this provider. Add one or reset to the default.`}
              </p>
            ) : (
              <div className="grid gap-3">
                {drafts.map((tier, index) => {
                  const slug = resolvedTierSlug(tier);
                  const duplicateSlug =
                    Boolean(slug) && (slugCounts.get(slug.toLowerCase()) ?? 0) > 1;
                  return (
                    <ProviderSubagentTierCard
                      key={tier.id}
                      environmentId={environmentId}
                      ownerEntry={entry}
                      allEntries={allEntries}
                      tier={tier}
                      savedTier={savedTiers.find((candidate) => candidate.id === tier.id)}
                      duplicateSlug={duplicateSlug}
                      disabled={saving || !permitted}
                      onChange={(nextTier) =>
                        setDrafts(drafts.map((item, i) => (i === index ? nextTier : item)))
                      }
                      onRemove={() => setDrafts(drafts.filter((_, i) => i !== index))}
                    />
                  );
                })}
              </div>
            )}
            <div className="flex flex-wrap items-center justify-between gap-2">
              <Button
                size="sm"
                variant="outline"
                disabled={saving || !permitted}
                onClick={() =>
                  setDrafts([
                    ...drafts,
                    {
                      id: randomUUID(),
                      name: "",
                      slug: "",
                      description: "",
                      modelMode: "inherit",
                      modelSelection: null,
                      prompt: "",
                    },
                  ])
                }
              >
                <PlusIcon aria-hidden className="size-4" />
                {gt`Add subagent`}
              </Button>
              {showSave || showReset ? (
                <div className="flex items-center gap-2">
                  {showReset ? (
                    <Button
                      size="sm"
                      variant="ghost-muted"
                      disabled={saving || !permitted || (isDefault && !isDirty)}
                      onClick={async () => {
                        triggerRef.current?.focus({ preventScroll: true });
                        if (isDefault) {
                          setDrafts(savedTiers.map(tierToDraft));
                          return;
                        }
                        await saveProfile(defaultProfile.tiers ?? []);
                      }}
                    >
                      {gt`Reset`}
                    </Button>
                  ) : null}
                  {showSave ? (
                    <Button
                      size="sm"
                      disabled={saving || !permitted || !draftValid || !isDirty}
                      onClick={async () => {
                        triggerRef.current?.focus({ preventScroll: true });
                        await saveProfile(normalizedDraftTiers);
                      }}
                    >
                      {saving ? gt`Saving…` : gt`Save changes`}
                    </Button>
                  ) : null}
                </div>
              ) : null}
            </div>
          </div>
        </CollapsiblePanel>
      </div>
    </Collapsible>
  );
}

function ProviderSubagentTierCard({
  environmentId,
  ownerEntry,
  allEntries,
  tier,
  savedTier,
  duplicateSlug,
  disabled,
  onChange,
  onRemove,
}: {
  readonly environmentId: EnvironmentId;
  readonly ownerEntry: ProviderInstanceEntry;
  readonly allEntries: readonly ProviderInstanceEntry[];
  readonly tier: TierDraft;
  readonly savedTier: DelegationProfileTier | undefined;
  readonly duplicateSlug: boolean;
  readonly disabled: boolean;
  readonly onChange: (next: TierDraft) => void;
  readonly onRemove: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const id = useId();
  const settings = useEnvironmentSettings(environmentId);
  const providers =
    useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? EMPTY_SERVER_PROVIDERS;
  const modelOptions = new Map(
    getCustomModelOptionsByInstance(
      settings,
      providers,
      tier.modelSelection?.instanceId ?? ownerEntry.instanceId,
      tier.modelSelection?.model,
    ),
  );
  const selectedProvider = allEntries.find(
    (candidate) => candidate.instanceId === tier.modelSelection?.instanceId,
  );
  const selectedModel = selectedProvider?.models.find(
    (candidate) => candidate.slug === tier.modelSelection?.model,
  );
  if (selectedProvider && selectedModel) {
    const options = modelOptions.get(selectedProvider.instanceId) ?? [];
    if (!options.some((option) => option.slug === selectedModel.slug)) {
      modelOptions.set(selectedProvider.instanceId, [selectedModel, ...options]);
    }
  }
  const optionDescriptors =
    selectedModel?.capabilities?.optionDescriptors?.filter(
      (descriptor): descriptor is SelectProviderOptionDescriptor =>
        descriptor.type === "select" && descriptor.role !== "mode",
    ) ?? [];
  const selectedOptions = tier.modelSelection?.options?.filter((option) =>
    optionDescriptors.some(
      (descriptor) =>
        descriptor.id === option.id &&
        descriptor.options.some((choice) => choice.id === option.value),
    ),
  );
  const traits: TraitsSelectionInput | null =
    selectedProvider && selectedModel && tier.modelSelection
      ? {
          provider: selectedProvider.driverKind,
          instanceId: selectedProvider.instanceId,
          models: [
            {
              ...selectedModel,
              capabilities: { ...selectedModel.capabilities, optionDescriptors },
            },
          ],
          model: tier.modelSelection.model,
          modelOptions: selectedOptions,
          allowPromptInjectedEffort: false,
          onModelOptionsChange: (options) => {
            if (disabled || !tier.modelSelection) return;
            const { options: _previous, ...selection } = tier.modelSelection;
            onChange({
              ...tier,
              modelSelection: { ...selection, ...(options ? { options } : {}) },
            });
          },
        }
      : null;
  const effort = describeComposerEffort(traits, "label", "sm", messages);
  const fallbackInstanceId =
    tier.modelSelection?.instanceId ??
    (isProviderInstancePickerReady(ownerEntry) ? ownerEntry.instanceId : undefined) ??
    allEntries.find((candidate) => isProviderInstancePickerReady(candidate))?.instanceId;
  const keepsUnavailableSaved =
    savedTier?.modelSelection?.instanceId === tier.modelSelection?.instanceId &&
    savedTier?.modelSelection?.model === tier.modelSelection?.model;
  const slugPlaceholder = delegationProfileSlug({ name: tier.name }) || "default";
  const resolvedSlug = resolvedTierSlug(tier);
  const missingSlug = Boolean(tier.name.trim()) && !resolvedSlug;

  return (
    <div className="grid gap-3 rounded-lg border border-border/70 bg-muted/20 p-3.5">
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="wrap-anywhere text-sm font-medium text-foreground">
            {tier.name.trim() || gt`New subagent`}
          </span>
          {resolvedSlug ? (
            <Badge variant="outline" render={<code />}>
              {resolvedSlug}
            </Badge>
          ) : null}
        </div>
        <Button
          size="icon-xs"
          variant="ghost-muted"
          aria-label={gt`Remove subagent ${{ name: tier.name.trim() || resolvedSlug || gt`New subagent` }}`}
          disabled={disabled}
          onClick={onRemove}
        >
          <Trash2Icon aria-hidden className="size-3.5" />
        </Button>
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="grid gap-1.5">
          <Label htmlFor={id + "-name"}>{gt`Name`}</Label>
          <Input
            id={id + "-name"}
            value={tier.name}
            maxLength={80}
            placeholder={gt`e.g. Default, Simple, Frontend`}
            disabled={disabled}
            onChange={(event) => onChange({ ...tier, name: event.target.value })}
          />
        </div>
        <div className="grid gap-1.5">
          <Label htmlFor={id + "-slug"}>{gt`Slug`}</Label>
          <Input
            id={id + "-slug"}
            value={tier.slug}
            maxLength={80}
            placeholder={slugPlaceholder}
            aria-invalid={duplicateSlug || missingSlug}
            disabled={disabled}
            onChange={(event) => onChange({ ...tier, slug: event.target.value })}
          />
          {duplicateSlug ? (
            <p role="alert" className="text-xs text-destructive">
              {gt`This slug is already used by another subagent on this provider.`}
            </p>
          ) : missingSlug ? (
            <p role="alert" className="text-xs text-destructive">
              {gt`Enter an ASCII slug (letters, numbers, hyphens) for this subagent.`}
            </p>
          ) : null}
        </div>
      </div>
      <div className="grid gap-1.5">
        <Label htmlFor={id + "-description"}>{gt`When to use`}</Label>
        <Input
          id={id + "-description"}
          value={tier.description}
          maxLength={500}
          placeholder={gt`Describe when the main agent should delegate to this subagent`}
          disabled={disabled}
          onChange={(event) => onChange({ ...tier, description: event.target.value })}
        />
      </div>
      <div className="grid gap-3 sm:grid-cols-[minmax(0,11rem)_minmax(0,1fr)] sm:items-end">
        <div className="grid gap-1.5">
          <Label htmlFor={id + "-model-mode"}>{gt`Model`}</Label>
          <Select
            value={tier.modelMode}
            disabled={disabled}
            onValueChange={(value) => {
              if (value !== "inherit" && value !== "override") return;
              onChange({
                ...tier,
                modelMode: value,
                ...(value === "inherit" ? { modelSelection: null } : {}),
              });
            }}
          >
            <SelectTrigger id={id + "-model-mode"} aria-label={gt`Subagent model mode`}>
              <SelectValue>
                {tier.modelMode === "inherit" ? gt`Inherit parent model` : gt`Custom model`}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup>
              <SelectItem value="inherit">{gt`Inherit parent model`}</SelectItem>
              <SelectItem value="override">{gt`Custom model`}</SelectItem>
            </SelectPopup>
          </Select>
        </div>
        {tier.modelMode === "override" ? (
          <div className="grid gap-1.5">
            {fallbackInstanceId === undefined ? (
              <p className="text-xs text-muted-foreground">
                {gt`No available models. Set up a provider first.`}
              </p>
            ) : (
              <ProviderModelPicker
                environmentId={environmentId}
                activeInstanceId={fallbackInstanceId}
                model={tier.modelSelection?.model ?? ""}
                {...(tier.modelSelection === null
                  ? { triggerLabel: gt`Choose model` }
                  : selectedModel === undefined
                    ? { triggerLabel: tier.modelSelection.model }
                    : {})}
                triggerAriaLabel={gt`Subagent model`}
                triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME + " h-8 w-full sm:max-w-none"}
                lockedProvider={null}
                instanceEntries={allEntries}
                modelOptionsByInstance={modelOptions}
                isComposerOwned={false}
                triggerSuffix={effort.suffix}
                triggerDetail={effort.detail}
                effortColumn={<ComposerEffortColumn traits={traits} />}
                footer={<ComposerPickerFooter traits={traits} />}
                disabled={disabled}
                onInstanceModelChange={(instanceId, model) =>
                  onChange({
                    ...tier,
                    modelSelection:
                      tier.modelSelection?.instanceId === instanceId &&
                      tier.modelSelection.model === model
                        ? tier.modelSelection
                        : { instanceId, model },
                  })
                }
              />
            )}
            {tier.modelSelection !== null &&
            !keepsUnavailableSaved &&
            (selectedProvider === undefined ||
              !isProviderInstancePickerReady(selectedProvider) ||
              selectedModel === undefined) ? (
              <p role="alert" className="text-xs text-destructive">
                {gt`This model is unavailable. Choose another model.`}
              </p>
            ) : null}
          </div>
        ) : null}
      </div>
      <div className="grid gap-1.5">
        <Label htmlFor={id + "-prompt"}>{gt`Subagent prompt`}</Label>
        <Textarea
          id={id + "-prompt"}
          value={tier.prompt}
          maxLength={32000}
          rows={3}
          placeholder={gt`Optional instructions prepended to tasks delegated to this subagent`}
          disabled={disabled}
          onChange={(event) => onChange({ ...tier, prompt: event.target.value })}
        />
      </div>
    </div>
  );
}
