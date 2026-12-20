import { delegationProfileSlug } from "@t3tools/contracts";
import { Checkbox } from "../ui/checkbox";
import { Badge } from "../ui/badge";
import { NativeSubagentDefaultsSettings } from "./NativeSubagentDefaultsSettings";
import {
  ProviderSubagentProfilesSettings,
  SubagentDelegationModeSettings,
} from "./ProviderSubagentProfilesSettings";
import { useAtomValue } from "@effect/atom-react";
import type {
  DelegationProfile,
  EnvironmentId,
  ModelSelection,
  SelectProviderOptionDescriptor,
  ServerSettingsPatch,
} from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import { MoreVerticalIcon, PlusIcon } from "lucide-react";
import { useId, useRef, useState } from "react";

import { randomUUID } from "../../lib/utils";
import { useEnvironmentSettings } from "../../hooks/useSettings";
import { getCustomModelOptionsByInstance } from "../../modelSelection";
import {
  deriveProviderInstanceEntries,
  isProviderInstancePickerReady,
} from "../../providerInstances";
import { useEnvironments, usePrimaryEnvironmentId } from "../../state/environments";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import {
  ComposerEffortColumn,
  ComposerPickerFooter,
  describeComposerEffort,
} from "../chat/ComposerModelEffort";
import type { TraitsSelectionInput } from "../chat/TraitsPicker";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Textarea } from "../ui/textarea";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { isConnectedWithConfig } from "./scopedSettings";
import {
  SETTINGS_PICKER_TRIGGER_CLASSNAME,
  SettingsPageContainer,
  SettingsSection,
} from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";

import { SubagentDisplaySettings } from "./SubagentDisplaySettings";

export function DelegationProfilesSettings() {
  const { environment: scopedEnvironment, search } = useSettingsScope();
  const { environments } = useEnvironments();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const gt = useGT();
  const connectedEnvironments = environments.filter(isConnectedWithConfig);
  const environment =
    scopedEnvironment ??
    (search?.machine !== undefined
      ? (connectedEnvironments.find((entry) => entry.environmentId === search.machine) ?? null)
      : (connectedEnvironments.find((entry) => entry.environmentId === primaryEnvironmentId) ??
        connectedEnvironments[0] ??
        null));
  const config = environment?.serverConfig;
  const delegationMode = config?.settings.subagentDelegationMode ?? "mcp";
  return (
    <SettingsPageContainer>
      {environment != null && config != null ? (
        <>
          <SubagentDelegationModeSettings
            environmentId={environment.environmentId}
            mode={delegationMode}
          />
          {delegationMode === "mcp" ? (
            <ProviderSubagentProfilesSettings
              environmentId={environment.environmentId}
              profiles={config.settings.delegationProfiles}
            />
          ) : (
            <NativeSubagentDefaultsSettings environmentId={environment.environmentId} />
          )}
        </>
      ) : null}
      {environment == null || config == null ? (
        <p className="text-sm text-muted-foreground">
          {gt`Connect an environment to manage agent profiles.`}
        </p>
      ) : (
        <DelegationProfilesEditor
          key={environment.environmentId}
          environmentId={environment.environmentId}
          label={environment.label}
          profiles={config.settings.delegationProfiles}
        />
      )}
      <SubagentDisplaySettings />
    </SettingsPageContainer>
  );
}

function DelegationProfilesEditor(props: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly profiles: readonly DelegationProfile[];
}) {
  const gt = useGT();
  const formId = useId();
  const messages = useMessages();
  const nameRef = useRef<HTMLInputElement>(null);
  const openerRef = useRef<HTMLButtonElement | null>(null);
  const addRef = useRef<HTMLButtonElement>(null);
  const [draft, setDraft] = useState<{
    id: string;
    name: string;
    prompt?: string;
    slug?: string;
    description?: string;
    capabilities?: DelegationProfile["capabilities"];
    modelMode: "inherit" | "override";
    modelSelection: ModelSelection | null;
  } | null>(null);
  const [removing, setRemoving] = useState<DelegationProfile | null>(null);
  const [saving, setSaving] = useState(false);
  const update = useAtomCommand(serverEnvironment.updateSettings, "agent profiles");
  const permitted = useAtomValue(
    serverEnvironment.updateSettings.permissionAtom(props.environmentId),
  );
  const providers =
    useAtomValue(serverEnvironment.providersValueAtom(props.environmentId)) ??
    EMPTY_SERVER_PROVIDERS;
  const entries = deriveProviderInstanceEntries(providers);
  const settings = useEnvironmentSettings(props.environmentId);
  const modelOptions = new Map(
    getCustomModelOptionsByInstance(
      settings,
      providers,
      draft?.modelSelection?.instanceId,
      draft?.modelSelection?.model,
    ),
  );
  const selectedProvider = entries.find(
    (entry) => entry.instanceId === draft?.modelSelection?.instanceId,
  );
  const model = selectedProvider?.models.find(
    (model) => model.slug === draft?.modelSelection?.model,
  );
  if (selectedProvider && model) {
    const options = modelOptions.get(selectedProvider.instanceId) ?? [];
    if (!options.some((option) => option.slug === model.slug)) {
      modelOptions.set(selectedProvider.instanceId, [model, ...options]);
    }
  }
  const inheritsParentModel = draft?.modelMode === "inherit";
  const modelAvailable =
    inheritsParentModel ||
    (selectedProvider !== undefined &&
      isProviderInstancePickerReady(selectedProvider) &&
      model !== undefined);
  const optionDescriptors =
    model?.capabilities?.optionDescriptors?.filter(
      (descriptor): descriptor is SelectProviderOptionDescriptor =>
        descriptor.type === "select" && descriptor.role !== "mode",
    ) ?? [];
  const selectedOptions = draft?.modelSelection?.options?.filter((option) =>
    optionDescriptors.some(
      (descriptor) =>
        descriptor.id === option.id &&
        descriptor.options.some((choice) => choice.id === option.value),
    ),
  );
  const traits: TraitsSelectionInput | null =
    selectedProvider && model && draft?.modelSelection
      ? {
          provider: selectedProvider.driverKind,
          instanceId: selectedProvider.instanceId,
          models: [
            {
              ...model,
              capabilities: { ...model.capabilities, optionDescriptors },
            },
          ],
          model: draft.modelSelection.model,
          modelOptions: selectedOptions,
          allowPromptInjectedEffort: false,
          onModelOptionsChange: (options) => {
            if (saving || !permitted || !draft.modelSelection) return;
            const { options: _previous, ...selection } = draft.modelSelection;
            setDraft({
              ...draft,
              modelSelection: { ...selection, ...(options ? { options } : {}) },
            });
          },
        }
      : null;
  const effort = describeComposerEffort(traits, "label", "sm", messages);
  const first = entries.find(
    (entry) =>
      isProviderInstancePickerReady(entry) &&
      modelOptions.get(entry.instanceId)?.some((model) => !model.isUnavailable),
  );
  const globalProfiles = props.profiles.filter(
    (profile) => profile.providerInstanceId === undefined,
  );
  const activeInstanceId = draft?.modelSelection?.instanceId ?? first?.instanceId;
  const editing = globalProfiles.some((profile) => profile.id === draft?.id);
  const slugConflict =
    !!draft?.slug?.trim() &&
    globalProfiles.some(
      (profile) =>
        profile.id !== draft.id && profile.slug?.toLowerCase() === draft.slug?.trim().toLowerCase(),
    );
  const canSave = permitted && !saving && !!draft?.name.trim() && modelAvailable && !slugConflict;
  const write = async (change: NonNullable<ServerSettingsPatch["updateDelegationProfile"]>) => {
    if (!permitted || saving) return;
    setSaving(true);
    const result = await update({
      environmentId: props.environmentId,
      input: { patch: { updateDelegationProfile: change } },
    });
    setSaving(false);
    if (result._tag === "Success") {
      setDraft(null);
      setRemoving(null);
    }
  };
  const finalFocus = () => (openerRef.current?.isConnected ? openerRef.current : addRef.current);
  return (
    <>
      <SettingsSection
        id="delegation-profiles"
        title={
          <span className="inline-flex items-center gap-2">
            <span>{gt`Agent profiles`}</span>
            <span className="text-sm font-normal tabular-nums text-muted-foreground">
              {globalProfiles.length}
            </span>
          </span>
        }
        headerAction={
          <SharedTooltipTrigger
            label={gt`Add agent profile`}
            render={
              <Button
                ref={addRef}
                size="icon-sm"
                variant="ghost-muted"
                aria-label={gt`Add agent profile`}
                disabled={!permitted || saving}
                onClick={(event) => {
                  openerRef.current = event.currentTarget;
                  setDraft({
                    id: randomUUID(),
                    name: "",
                    modelMode: "override",
                    modelSelection: null,
                  });
                }}
              />
            }
          >
            <PlusIcon aria-hidden strokeWidth="1.5" className="size-[18px]" />
          </SharedTooltipTrigger>
        }
      >
        {globalProfiles.length === 0 ? (
          <p className="px-3 py-5 text-sm text-muted-foreground sm:px-4">
            {gt`No agent profiles yet.`}
          </p>
        ) : (
          <ul className="divide-y divide-border">
            {globalProfiles.map((profile) => (
              <li
                key={profile.id}
                className="group flex min-w-0 items-center gap-4 px-3 py-3.5 sm:px-4"
              >
                <div className="grid min-w-0 flex-1 gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <h3 className="wrap-anywhere text-sm font-medium">{profile.name}</h3>
                    {profile.slug ? (
                      <Badge variant="outline" render={<code />}>
                        {profile.slug}
                      </Badge>
                    ) : null}
                  </div>
                  {profile.description ? (
                    <p className="line-clamp-2 text-sm text-muted-foreground">
                      {profile.description}
                    </p>
                  ) : null}
                  <div className="flex flex-wrap gap-2 text-xs text-muted-foreground">
                    {profile.capabilities?.mcpDelegate !== false ? (
                      <Badge variant="outline">{gt`MCP delegate_task`}</Badge>
                    ) : (
                      <Badge variant="secondary">
                        {gt({ context: "agent profile status" })`Disabled`}
                      </Badge>
                    )}
                  </div>
                  <p className="wrap-anywhere text-sm text-muted-foreground">
                    {profile.modelSelection === undefined
                      ? gt`Inherit parent model`
                      : [
                          entries.find(
                            (provider) =>
                              provider.instanceId === profile.modelSelection?.instanceId,
                          )?.displayName ?? profile.modelSelection.instanceId,
                          profile.modelSelection.model,
                          ...(profile.modelSelection.options?.map((option) => option.value) ?? []),
                        ].join(" · ")}
                  </p>
                </div>
                <div className="shrink-0 sm:opacity-0 sm:group-hover:opacity-100 sm:group-focus-within:opacity-100 pointer-coarse:opacity-100 has-[[data-popup-open]]:opacity-100">
                  <Menu>
                    <MenuTrigger
                      render={
                        <Button
                          size="icon-sm"
                          variant="ghost-muted"
                          disabled={!permitted || saving}
                          aria-label={gt`Actions for ${{ name: profile.name }}`}
                        />
                      }
                      onClick={(event) => {
                        openerRef.current = event.currentTarget;
                      }}
                    >
                      <MoreVerticalIcon aria-hidden strokeWidth="1.5" className="size-[18px]" />
                    </MenuTrigger>
                    <MenuPopup align="end">
                      <MenuItem
                        onClick={() =>
                          setDraft({
                            ...profile,
                            modelMode:
                              profile.modelSelection === undefined ? "inherit" : "override",
                            modelSelection: profile.modelSelection ?? null,
                          })
                        }
                      >
                        {gt`Edit`}
                      </MenuItem>
                      <MenuItem variant="destructive" onClick={() => setRemoving(profile)}>
                        {gt`Delete`}
                      </MenuItem>
                    </MenuPopup>
                  </Menu>
                </div>
              </li>
            ))}
          </ul>
        )}
      </SettingsSection>
      <Dialog
        open={draft !== null}
        onOpenChange={(open) => {
          if (!open && !saving) setDraft(null);
        }}
      >
        <DialogPopup initialFocus={nameRef} finalFocus={finalFocus}>
          <DialogHeader>
            <DialogTitle>{editing ? gt`Edit agent profile` : gt`Add agent profile`}</DialogTitle>
            <DialogDescription>{gt`Saved on ${{ environment: props.label }}`}</DialogDescription>
          </DialogHeader>
          {draft === null ? null : (
            <DialogPanel>
              <form
                id={formId}
                className="grid gap-6"
                onSubmit={(event) => {
                  event.preventDefault();
                  if (!canSave || (draft.modelMode === "override" && draft.modelSelection === null))
                    return;
                  void write({
                    type: "save",
                    profile: {
                      id: draft.id,
                      name: draft.name.trim(),
                      ...(draft.slug?.trim() ? { slug: draft.slug.trim() } : {}),
                      ...(draft.description?.trim()
                        ? { description: draft.description.trim() }
                        : {}),
                      ...(draft.capabilities ? { capabilities: draft.capabilities } : {}),
                      ...(draft.prompt?.trim() ? { prompt: draft.prompt.trim() } : {}),
                      ...(draft.modelMode === "override" && draft.modelSelection !== null
                        ? {
                            modelSelection: {
                              instanceId: draft.modelSelection.instanceId,
                              model: draft.modelSelection.model,
                              ...(selectedOptions?.length ? { options: selectedOptions } : {}),
                            },
                          }
                        : {}),
                    },
                  });
                }}
              >
                <div className="grid gap-2">
                  <Label htmlFor={formId + "-name"}>{gt`Agent profile name`}</Label>
                  <Input
                    ref={nameRef}
                    id={formId + "-name"}
                    value={draft.name}
                    maxLength={80}
                    autoComplete="off"
                    disabled={saving || !permitted}
                    onChange={(event) => setDraft({ ...draft, name: event.target.value })}
                  />
                </div>
                <div className="grid gap-2">
                  <Label htmlFor={formId + "-slug"}>{gt`Slug`}</Label>
                  <Input
                    id={formId + "-slug"}
                    value={draft.slug ?? ""}
                    maxLength={80}
                    placeholder={delegationProfileSlug({ name: draft.name })}
                    disabled={saving || !permitted}
                    onChange={(event) => setDraft({ ...draft, slug: event.target.value })}
                  />
                  {slugConflict ? (
                    <p role="alert" className="text-sm text-destructive">
                      {gt`This slug is already in use.`}
                    </p>
                  ) : null}
                </div>
                <div className="grid gap-2">
                  <Label htmlFor={formId + "-description"}>{gt`Description`}</Label>
                  <Input
                    id={formId + "-description"}
                    value={draft.description ?? ""}
                    maxLength={500}
                    disabled={saving || !permitted}
                    onChange={(event) => setDraft({ ...draft, description: event.target.value })}
                  />
                </div>
                <div className="grid gap-3">
                  <Label className="flex items-center">
                    <Checkbox
                      checked={draft.capabilities?.mcpDelegate !== false}
                      disabled={saving || !permitted}
                      onCheckedChange={(mcpDelegate) =>
                        setDraft({ ...draft, capabilities: { ...draft.capabilities, mcpDelegate } })
                      }
                    />
                    {gt`MCP delegate_task`}
                  </Label>
                </div>
                <div className="grid gap-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <Label render={<span />}>{gt`Provider and model`}</Label>
                    {!inheritsParentModel && selectedOptions?.length ? (
                      <Button
                        size="xs"
                        variant="ghost-muted"
                        disabled={saving || !permitted}
                        onClick={() => {
                          if (!draft.modelSelection) return;
                          const { instanceId, model } = draft.modelSelection;
                          setDraft({ ...draft, modelSelection: { instanceId, model } });
                        }}
                      >
                        {gt`Use model defaults`}
                      </Button>
                    ) : null}
                  </div>
                  <Select
                    value={draft.modelMode}
                    disabled={saving || !permitted}
                    onValueChange={(value) => {
                      if (value !== "inherit" && value !== "override") return;
                      setDraft({
                        ...draft,
                        modelMode: value,
                        ...(value === "inherit" ? { modelSelection: null } : {}),
                      });
                    }}
                  >
                    <SelectTrigger aria-label={gt`Agent profile model mode`}>
                      <SelectValue>
                        {draft.modelMode === "inherit"
                          ? gt`Inherit parent model`
                          : gt`Custom model`}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectPopup>
                      <SelectItem value="inherit">{gt`Inherit parent model`}</SelectItem>
                      <SelectItem value="override">{gt`Custom model`}</SelectItem>
                    </SelectPopup>
                  </Select>
                  {inheritsParentModel ? null : activeInstanceId === undefined ? (
                    <p className="text-sm text-muted-foreground">
                      {gt`No available models. Set up a provider first.`}
                    </p>
                  ) : (
                    <ProviderModelPicker
                      environmentId={props.environmentId}
                      activeInstanceId={activeInstanceId}
                      model={draft.modelSelection?.model ?? ""}
                      {...(draft.modelSelection === null ? { triggerLabel: gt`Choose model` } : {})}
                      triggerAriaLabel={gt`Provider and model`}
                      triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME + " w-full sm:max-w-none"}
                      lockedProvider={null}
                      instanceEntries={entries}
                      modelOptionsByInstance={modelOptions}
                      isComposerOwned={false}
                      triggerSuffix={effort.suffix}
                      triggerDetail={effort.detail}
                      effortColumn={<ComposerEffortColumn traits={traits} />}
                      footer={<ComposerPickerFooter traits={traits} />}
                      disabled={saving || !permitted}
                      onInstanceModelChange={(instanceId, model) =>
                        setDraft({
                          ...draft,
                          modelSelection:
                            draft.modelSelection?.instanceId === instanceId &&
                            draft.modelSelection.model === model
                              ? draft.modelSelection
                              : { instanceId, model },
                        })
                      }
                    />
                  )}
                  {!inheritsParentModel && draft.modelSelection !== null && !modelAvailable ? (
                    <p role="alert" className="text-sm text-destructive">
                      {gt`This model is unavailable. Choose another model.`}
                    </p>
                  ) : null}
                  {!inheritsParentModel && first === undefined ? (
                    <Link
                      to="/settings/providers"
                      search={{ machine: props.environmentId }}
                      className="w-fit text-sm underline"
                    >
                      {gt`Manage providers`}
                    </Link>
                  ) : null}
                </div>
                <div className="grid gap-2">
                  <Label htmlFor={formId + "-prompt"}>{gt`Subagent prompt`}</Label>
                  <Textarea
                    id={formId + "-prompt"}
                    value={draft.prompt ?? ""}
                    maxLength={32000}
                    rows={6}
                    disabled={saving || !permitted}
                    onChange={(event) => setDraft({ ...draft, prompt: event.target.value })}
                  />
                </div>
              </form>
            </DialogPanel>
          )}
          <DialogFooter variant="bare">
            <Button variant="outline" disabled={saving} onClick={() => setDraft(null)}>
              {gt`Cancel`}
            </Button>
            <Button type="submit" form={formId} disabled={!canSave}>
              {saving ? <Spinner /> : null}
              {saving ? gt`Saving…` : editing ? gt`Save changes` : gt`Add agent profile`}
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
      <AlertDialog
        open={removing !== null}
        onOpenChange={(open) => {
          if (!open && !saving) setRemoving(null);
        }}
      >
        <AlertDialogPopup finalFocus={finalFocus}>
          <AlertDialogHeader>
            <AlertDialogTitle>{gt`Delete agent profile?`}</AlertDialogTitle>
            <AlertDialogDescription>
              {gt`Delete ${{ name: removing?.name ?? "" }}? Existing delegated tasks will keep running.`}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" disabled={saving} />}>
              {gt`Cancel`}
            </AlertDialogClose>
            <Button
              variant="destructive"
              disabled={saving || !permitted}
              onClick={() => {
                if (removing) void write({ type: "remove", id: removing.id });
              }}
            >
              {saving ? <Spinner /> : null}
              {gt`Delete`}
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </>
  );
}
