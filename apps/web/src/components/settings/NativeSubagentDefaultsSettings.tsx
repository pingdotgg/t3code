import { useAtomValue } from "@effect/atom-react";
import type {
  EnvironmentId,
  NativeSubagentPolicy,
  SelectProviderOptionDescriptor,
} from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";
import { ChevronDownIcon } from "lucide-react";
import { useId, useRef, useState } from "react";
import { useEnvironmentSettings } from "../../hooks/useSettings";
import { getCustomModelOptionsByInstance } from "../../modelSelection";
import { deriveProviderInstanceEntries, type ProviderInstanceEntry } from "../../providerInstances";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import {
  ComposerEffortColumn,
  ComposerPickerFooter,
  describeComposerEffort,
} from "../chat/ComposerModelEffort";
import type { TraitsSelectionInput } from "../chat/TraitsPicker";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { Button } from "../ui/button";
import { Badge } from "../ui/badge";
import { Checkbox } from "../ui/checkbox";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { cn } from "../../lib/utils";
import { SettingsSection, SETTINGS_PICKER_TRIGGER_CLASSNAME } from "./settingsLayout";

const PANEL_GRID_CLASSNAME =
  "grid gap-x-4 gap-y-3 @min-[26rem]/native-subagent-row:grid-cols-[minmax(0,10rem)_minmax(0,1fr)] @min-[26rem]/native-subagent-row:items-center";
const PANEL_CONTROL_CLASSNAME = "@min-[26rem]/native-subagent-row:col-start-2";

function normalizeNativeSubagentPolicy(
  policy: NativeSubagentPolicy,
  driverKind: ProviderInstanceEntry["driverKind"],
): NativeSubagentPolicy {
  const mode = policy.mode;
  const model = mode === "override" ? policy.model?.trim() : undefined;
  const options =
    mode === "override" && driverKind === "codex" && policy.options?.length
      ? policy.options
      : undefined;
  const forceAll =
    mode === "override" && driverKind === "claudeAgent" && policy.forceAll === true
      ? true
      : undefined;
  const enabled = driverKind === "codex" && policy.enabled === false ? false : undefined;
  const maxConcurrent =
    driverKind === "codex" && policy.maxConcurrent !== undefined ? policy.maxConcurrent : undefined;
  return {
    mode,
    ...(model ? { model } : {}),
    ...(options ? { options } : {}),
    ...(forceAll !== undefined ? { forceAll } : {}),
    ...(enabled !== undefined ? { enabled } : {}),
    ...(maxConcurrent !== undefined ? { maxConcurrent } : {}),
  };
}

export function NativeSubagentDefaultsSettings({
  environmentId,
}: {
  readonly environmentId: EnvironmentId;
}) {
  const gt = useGT();
  const providers =
    useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? EMPTY_SERVER_PROVIDERS;
  const settings = useEnvironmentSettings(environmentId);
  const entries = deriveProviderInstanceEntries(providers).filter(
    (entry) =>
      entry.snapshot.enabled &&
      (entry.driverKind === "codex" || entry.driverKind === "claudeAgent"),
  );
  return (
    <SettingsSection id="native-subagent-defaults" title={gt`Native subagent defaults`}>
      <div className="divide-y divide-border">
        {entries.length === 0 ? (
          <p className="px-3 py-6 text-sm text-muted-foreground sm:px-4">
            {gt`Enable a Codex or Claude provider to configure native subagents.`}
          </p>
        ) : (
          entries.map((entry) => (
            <NativeSubagentRow
              key={environmentId + ":" + entry.instanceId}
              environmentId={environmentId}
              entry={entry}
              policy={settings.nativeSubagentDefaults?.[entry.instanceId] ?? { mode: "inherit" }}
            />
          ))
        )}
      </div>
    </SettingsSection>
  );
}

function NativeSubagentRow({
  environmentId,
  entry,
  policy,
}: {
  readonly environmentId: EnvironmentId;
  readonly entry: ProviderInstanceEntry;
  readonly policy: NativeSubagentPolicy;
}) {
  const gt = useGT();
  const messages = useMessages();
  const id = useId();
  const settings = useEnvironmentSettings(environmentId);
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [draft, setDraft] = useState<NativeSubagentPolicy>(policy);
  const policyKey = JSON.stringify(policy);
  const [syncedPolicyKey, setSyncedPolicyKey] = useState(policyKey);
  // Another client can save this policy while the row is open; the draft follows the saved
  // value, but the row keeps its expanded state.
  if (syncedPolicyKey !== policyKey) {
    setSyncedPolicyKey(policyKey);
    setDraft(policy);
  }
  const [saving, setSaving] = useState(false);
  const update = useAtomCommand(serverEnvironment.updateSettings, "native subagent defaults");
  const permitted = useAtomValue(serverEnvironment.updateSettings.permissionAtom(environmentId));
  const model = entry.models.find((candidate) => candidate.slug === draft.model);
  // Only Codex exposes a dedicated native subagent reasoning override (`agents.default_subagent_reasoning_effort`).
  const descriptors =
    entry.driverKind === "codex"
      ? (model?.capabilities?.optionDescriptors?.filter(
          (descriptor): descriptor is SelectProviderOptionDescriptor =>
            descriptor.type === "select" && descriptor.id === "reasoningEffort",
        ) ?? [])
      : [];
  const traits: TraitsSelectionInput | null =
    model && descriptors.length > 0
      ? {
          provider: entry.driverKind,
          instanceId: entry.instanceId,
          models: [
            { ...model, capabilities: { ...model.capabilities, optionDescriptors: descriptors } },
          ],
          model: model.slug,
          modelOptions: draft.options,
          allowPromptInjectedEffort: false,
          onModelOptionsChange: (options) => {
            const { options: _options, ...rest } = draft;
            setDraft({ ...rest, ...(options ? { options } : {}) });
          },
        }
      : null;
  const effort = describeComposerEffort(traits, "label", "sm", messages);
  const modelOptions = new Map(
    getCustomModelOptionsByInstance(settings, [entry.snapshot], entry.instanceId, draft.model),
  );
  if (model) {
    const options = modelOptions.get(entry.instanceId) ?? [];
    if (!options.some((option) => option.slug === model.slug)) {
      modelOptions.set(entry.instanceId, [model, ...options]);
    }
  }
  const normalizedDraft = normalizeNativeSubagentPolicy(draft, entry.driverKind);
  const normalizedPolicy = normalizeNativeSubagentPolicy(policy, entry.driverKind);
  const isDirty = JSON.stringify(normalizedDraft) !== JSON.stringify(normalizedPolicy);
  const isDefault =
    normalizedPolicy.mode === "inherit" &&
    normalizedPolicy.enabled === undefined &&
    normalizedPolicy.maxConcurrent === undefined &&
    normalizedPolicy.forceAll === undefined;
  // A saved model can be missing from entry.models while its CLI is offline or refreshing; the
  // other runtime controls must stay saveable without clearing it.
  const keepsUnavailableSavedModel = Boolean(draft.model?.trim()) && draft.model === policy.model;
  const valid = draft.mode === "inherit" || model !== undefined || keepsUnavailableSavedModel;
  const maxConcurrentInvalid =
    draft.maxConcurrent !== undefined &&
    (!Number.isInteger(draft.maxConcurrent) || draft.maxConcurrent < 1 || draft.maxConcurrent > 32);
  const savedModelName =
    entry.models.find((candidate) => candidate.slug === policy.model)?.name ?? policy.model;
  const driverLabel = entry.driverKind === "codex" ? "Codex" : "Claude";
  const savedSummary = [
    policy.mode === "override"
      ? [
          savedModelName,
          ...(entry.driverKind === "codex"
            ? (policy.options?.map((option) => option.value) ?? [])
            : []),
        ]
          .filter(Boolean)
          .join(" · ") || gt`Custom model`
      : gt`Inherit parent model`,
    ...(entry.driverKind === "codex" && policy.enabled === false ? [gt`Disabled`] : []),
    ...(entry.driverKind === "codex" && policy.maxConcurrent !== undefined
      ? [gt`Max ${{ count: policy.maxConcurrent }}`]
      : []),
  ]
    .filter(Boolean)
    .join(" · ");
  const showSave = permitted && (isDirty || saving);
  const showReset = permitted && (isDirty || !isDefault || saving);
  return (
    <Collapsible open={open} onOpenChange={setOpen}>
      <div className="@container/native-subagent-row">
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
            {entry.snapshot.customModelsOnly ||
            entry.displayName.trim().toLowerCase() !== driverLabel.toLowerCase() ? (
              <span className="text-xs text-muted-foreground">
                {entry.snapshot.customModelsOnly ? "BYOK" : driverLabel}
              </span>
            ) : null}
            {isDirty ? (
              <Badge variant="warning" size="sm">
                {gt`Unsaved changes`}
              </Badge>
            ) : null}
            <span className="min-w-0 basis-full wrap-anywhere text-xs text-muted-foreground @min-[30rem]/native-subagent-row:ms-auto @min-[30rem]/native-subagent-row:basis-auto @min-[30rem]/native-subagent-row:text-right">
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
          <div className={cn(PANEL_GRID_CLASSNAME, "px-3 pt-1 pb-5 sm:px-4")}>
            <Label htmlFor={id + "-mode"}>{gt`Native subagent model`}</Label>
            <Select
              value={draft.mode}
              onValueChange={(mode) => {
                if (mode === "inherit" || mode === "override") setDraft({ ...draft, mode });
              }}
              disabled={saving || !permitted}
            >
              <SelectTrigger
                id={id + "-mode"}
                aria-label={gt`Native subagent model for ${{ name: entry.displayName }}`}
                className={PANEL_CONTROL_CLASSNAME}
              >
                <SelectValue>
                  {draft.mode === "inherit" ? gt`Inherit parent model` : gt`Custom model`}
                </SelectValue>
              </SelectTrigger>
              <SelectPopup>
                <SelectItem value="inherit">{gt`Inherit parent model`}</SelectItem>
                <SelectItem value="override">{gt`Custom model`}</SelectItem>
              </SelectPopup>
            </Select>
            {draft.mode === "override" ? (
              <>
                <Label>{gt`Model`}</Label>
                <ProviderModelPicker
                  environmentId={environmentId}
                  activeInstanceId={entry.instanceId}
                  model={draft.model ?? ""}
                  triggerAriaLabel={gt`Native subagent model`}
                  {...(draft.model
                    ? model === undefined
                      ? { triggerLabel: draft.model }
                      : {}
                    : { triggerLabel: gt`Choose model` })}
                  triggerClassName={
                    SETTINGS_PICKER_TRIGGER_CLASSNAME +
                    " h-8 w-full sm:max-w-none " +
                    PANEL_CONTROL_CLASSNAME
                  }
                  lockedProvider={entry.driverKind}
                  instanceEntries={[entry]}
                  modelOptionsByInstance={modelOptions}
                  isComposerOwned={false}
                  triggerSuffix={effort.suffix}
                  triggerDetail={effort.detail}
                  effortColumn={<ComposerEffortColumn traits={traits} />}
                  footer={<ComposerPickerFooter traits={traits} />}
                  disabled={saving || !permitted}
                  onInstanceModelChange={(_instanceId, model) => {
                    const { options: _options, ...rest } = draft;
                    setDraft({ ...rest, model });
                  }}
                />
              </>
            ) : null}
            {entry.driverKind === "claudeAgent" ? (
              <>
                {entry.snapshot.customModelsOnly ? (
                  <p
                    className={cn(
                      "wrap-anywhere text-xs text-muted-foreground",
                      PANEL_CONTROL_CLASSNAME,
                    )}
                  >
                    {gt`Inherit uses the main model. Custom overrides CLAUDE_CODE_SUBAGENT_MODEL.`}
                  </p>
                ) : null}
                {draft.mode === "override" ? (
                  <Label className={cn("flex items-center", PANEL_CONTROL_CLASSNAME)}>
                    <Checkbox
                      checked={draft.forceAll ?? false}
                      disabled={saving || !permitted}
                      onCheckedChange={(forceAll) => setDraft({ ...draft, forceAll })}
                    />
                    {gt`Force override built-in subagents (Explore/Plan)`}
                  </Label>
                ) : null}
              </>
            ) : (
              <>
                <Label className={cn("flex items-center", PANEL_CONTROL_CLASSNAME)}>
                  <Checkbox
                    checked={draft.enabled ?? true}
                    disabled={saving || !permitted}
                    onCheckedChange={(enabled) => setDraft({ ...draft, enabled })}
                  />
                  {gt`Enable native subagents`}
                </Label>
                <Label htmlFor={id + "-max-concurrent"}>{gt`Max concurrent threads`}</Label>
                <div className={cn("flex items-center gap-2", PANEL_CONTROL_CLASSNAME)}>
                  <div className="w-24">
                    <Input
                      id={id + "-max-concurrent"}
                      type="number"
                      min={1}
                      max={32}
                      aria-invalid={maxConcurrentInvalid}
                      aria-describedby={maxConcurrentInvalid ? id + "-error" : undefined}
                      placeholder="1-32"
                      value={draft.maxConcurrent ?? ""}
                      disabled={saving || !permitted}
                      onChange={(event) => {
                        const { maxConcurrent: _max, ...rest } = draft;
                        const value = event.target.value;
                        setDraft({
                          ...rest,
                          ...(value === "" ? {} : { maxConcurrent: Number(value) }),
                        });
                      }}
                    />
                  </div>
                  {maxConcurrentInvalid ? (
                    <p id={id + "-error"} role="alert" className="text-sm text-destructive">
                      {gt`Max concurrent threads must be a whole number between 1 and 32.`}
                    </p>
                  ) : null}
                </div>
              </>
            )}
            {showSave || showReset ? (
              <div className={cn("flex items-center justify-end gap-2", PANEL_CONTROL_CLASSNAME)}>
                {showReset ? (
                  <Button
                    size="sm"
                    variant="ghost-muted"
                    disabled={saving || !permitted || (isDefault && !isDirty)}
                    onClick={async () => {
                      triggerRef.current?.focus({ preventScroll: true });
                      // The server already stores the default; only the draft needs resetting.
                      if (isDefault) {
                        setDraft(policy);
                        return;
                      }
                      setSaving(true);
                      const result = await update({
                        environmentId,
                        input: {
                          patch: { nativeSubagentDefaults: { [entry.instanceId]: null } },
                        },
                      });
                      if (result._tag === "Success") {
                        setDraft({ mode: "inherit" });
                      }
                      setSaving(false);
                    }}
                  >
                    {gt`Reset`}
                  </Button>
                ) : null}
                {showSave ? (
                  <Button
                    size="sm"
                    disabled={saving || !permitted || !valid || !isDirty || maxConcurrentInvalid}
                    onClick={async () => {
                      triggerRef.current?.focus({ preventScroll: true });
                      setSaving(true);
                      await update({
                        environmentId,
                        input: {
                          patch: {
                            nativeSubagentDefaults: { [entry.instanceId]: normalizedDraft },
                          },
                        },
                      });
                      setSaving(false);
                    }}
                  >
                    {saving ? gt`Saving…` : gt`Save changes`}
                  </Button>
                ) : null}
              </div>
            ) : null}
          </div>
        </CollapsiblePanel>
      </div>
    </Collapsible>
  );
}
