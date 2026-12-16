import { useUiTranslation } from "~/hooks/useUiTranslation";
import {
  type EnvironmentId,
  isSecretReference,
  type ProviderInstanceId,
  type SecretReference,
  type ServerProvider,
  TextGeneratorConfig,
  type TextGeneratorModel,
  type TextGeneratorUpdate,
} from "@t3tools/contracts";
import { pickModelSelection } from "@t3tools/shared/model";
import { AsyncResult } from "effect/reactivity";
import { formatEnvironmentQueryError } from "~/state/query";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { CheckIcon, MoreVertical, PlusIcon, ServerIcon } from "lucide-react";
import { useId, useState } from "react";
import { msg, T, useGT, useMessages, Var } from "gt-react";

import { useEnvironmentSettings, useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { useServerConfigs } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import {
  checkTextGeneratorConfig,
  rereadTextGeneratorModels,
  nextTextGeneratorId,
  refreshTextGeneratorModels,
  testTextGeneratorModel,
  useTextGenerationTargets,
  useTextGeneratorModels,
  TEXT_GENERATOR_PRESETS,
  type TextGeneratorPreset,
  textGeneratorBrand,
  textGeneratorDisplayName,
} from "../../textGenerators";
import { getTextGenerationModelOptionsByInstance } from "../../modelSelection";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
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
import { RefreshIcon } from "../ui/refresh-icon";
import { toastManager } from "../ui/toast";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { Label } from "../ui/label";
import { Spinner } from "../ui/spinner";
import { Switch } from "../ui/switch";
import { WizardFooter, WizardHeader, WizardPanel, WizardPopup, WizardSteps } from "../ui/wizard";
import { SecretSourceInput, useSecretSources } from "./SecretSourceInput";
import { useSearchableSetting } from "./settingsSearch";
import { SETTINGS_PICKER_TRIGGER_CLASSNAME, SettingsRow, SettingsSection } from "./settingsLayout";

const decodeTextGenerator = Schema.decodeUnknownOption(TextGeneratorConfig);

type Saved = { readonly id: ProviderInstanceId; readonly config: TextGeneratorConfig };
type Editing = Saved | "new";

/** Rows that list, add, edit, and remove one environment's text generators. */
export function TextGeneratorsSettings({
  environmentId,
  environmentLabel,
  providers,
  readOnly,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly readOnly: boolean;
}) {
  const t = useUiTranslation();
  const setting = useSearchableSetting();
  const messages = useMessages();
  const settings = useEnvironmentSettings(environmentId);
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const acceptsUpdates =
    useServerConfigs().get(environmentId)?.environment.capabilities.textGeneratorUpdates === true;
  const [editing, setEditing] = useState<Editing | null>(null);
  const [removing, setRemoving] = useState<ProviderInstanceId | null>(null);
  const [viewing, setViewing] = useState<Saved | null>(null);
  const generators = Object.entries(settings.textGenerators) as Array<
    [ProviderInstanceId, TextGeneratorConfig]
  >;
  const removingConfig = removing === null ? undefined : settings.textGenerators[removing];

  return (
    <>
      <SettingsSection
        {...setting("text-generators")}
        headerAction={
          !readOnly ? (
            <Button size="xs" variant="outline" onClick={() => setEditing("new")}>
              <PlusIcon className="size-3" aria-hidden />
              {t("Add generator")}
            </Button>
          ) : null
        }
      >
        {generators.length === 0 ? (
          <SettingsRow
            title={t("No text generators yet")}
            description={t(
              "Add a model API to write thread titles, commit messages, and other short text without starting a coding agent.",
            )}
          />
        ) : null}
        {generators.map(([id, config]) => {
          const name = textGeneratorDisplayName(config, messages);
          return (
            <SettingsRow
              key={id}
              title={
                <span className="inline-flex items-center gap-2.5">
                  <ProviderInstanceIcon
                    driverKind={textGeneratorBrand(config)}
                    displayName={name}
                    badgeContent="none"
                  />
                  {name}
                </span>
              }
              description={
                // Indented past the icon so it lines up with the name.
                <span className="block truncate ps-7.5">
                  {config.enabled ? "" : `${t("Off")} · `}
                  {config.baseUrl.replace(/^https?:\/\//, "")}
                </span>
              }
              control={
                readOnly ? null : (
                  <div className="flex items-center gap-2">
                    <Menu>
                      <MenuTrigger
                        render={
                          <Button
                            size="icon-sm"
                            variant="ghost-muted"
                            aria-label={t("More actions for {name}", { name })}
                          />
                        }
                      >
                        <MoreVertical />
                      </MenuTrigger>
                      <MenuPopup align="end">
                        <MenuItem onClick={() => setEditing({ id, config })}>{t("Edit")}</MenuItem>
                        <MenuItem
                          disabled={!config.enabled}
                          onClick={() => setViewing({ id, config })}
                        >
                          {t("Show models")}
                        </MenuItem>
                        <MenuItem variant="destructive" onClick={() => setRemoving(id)}>
                          {t("Remove")}
                        </MenuItem>
                      </MenuPopup>
                    </Menu>
                    <Switch
                      checked={config.enabled}
                      onCheckedChange={(enabled) => {
                        const next = { ...config, enabled };
                        updateSettings({
                          textGenerators: { [id]: acceptsUpdates ? { update: next } : next },
                        });
                      }}
                      aria-label={t("Enable {name}", { name })}
                    />
                  </div>
                )
              }
            />
          );
        })}
      </SettingsSection>
      {editing !== null ? (
        <TextGeneratorWizard
          environmentId={environmentId}
          editing={editing}
          generators={settings.textGenerators}
          providers={providers}
          onClose={() => setEditing(null)}
          onSave={(id, entry) =>
            updateSettings(
              // Older servers reject `{ update }`; they keep the plain upsert they always took.
              {
                textGenerators: {
                  [id]: "update" in entry && !acceptsUpdates ? entry.update : entry,
                },
              },
              { onSaved: () => rereadTextGeneratorModels(environmentId, id) },
            )
          }
          newId={(preset) => nextTextGeneratorId(preset.id, settings, providers)}
        />
      ) : null}
      {viewing !== null ? (
        <TextGeneratorModelsDialog
          environmentId={environmentId}
          saved={viewing}
          onClose={() => setViewing(null)}
        />
      ) : null}
      <AlertDialog
        open={removingConfig !== undefined}
        onOpenChange={(open) => {
          if (!open) setRemoving(null);
        }}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              <T>
                Remove{" "}
                <Var>
                  {removingConfig ? textGeneratorDisplayName(removingConfig, messages) : ""}
                </Var>
                ?
              </T>
            </AlertDialogTitle>
            <AlertDialogDescription>
              <T>
                This deletes the API key stored on <Var>{environmentLabel}</Var>. Anything set to
                use this generator falls back to the text generation model.
              </T>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" />}>
              <T>Cancel</T>
            </AlertDialogClose>
            <Button
              variant="destructive"
              onClick={() => {
                if (removing !== null) updateSettings({ textGenerators: { [removing]: null } });
                setRemoving(null);
              }}
            >
              {t("Remove")}
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </>
  );
}

const STEPS = [msg({ context: "wizard step" })`Connect`, msg("Use it")] as const;

/** Text tasks a generator can write, in the order the settings pages show them. */
const TASKS = [
  { key: "textGenerationModelSelection", label: msg("Thread titles and other generated text") },
  {
    key: "sourceControlWriterModelSelection",
    label: msg("Commit messages, pull requests, and branch names"),
  },
  { key: "speechPostProcessingModelSelection", label: msg("Voice transcript cleanup") },
] as const;

/**
 * Connect checks the settings by listing the service's models and saves the generator; Use it then
 * shows each text task's model picker, so any of them can switch to it. The key goes once to the
 * environment's secret storage; settings keep only a redaction marker.
 */
function TextGeneratorWizard({
  environmentId,
  editing,
  generators,
  providers,
  onClose,
  onSave,
  newId,
}: {
  readonly environmentId: EnvironmentId;
  readonly editing: Editing;
  readonly generators: Readonly<Record<ProviderInstanceId, TextGeneratorConfig>>;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly onClose: () => void;
  readonly onSave: (
    id: ProviderInstanceId,
    entry: TextGeneratorConfig | TextGeneratorUpdate,
  ) => void;
  readonly newId: (preset: TextGeneratorPreset) => ProviderInstanceId;
}) {
  const t = useUiTranslation();
  const messages = useMessages();
  const gt = useGT();
  const formId = useId();
  const existing = editing === "new" ? null : editing.config;
  const [step, setStep] = useState(0);
  const [preset, setPreset] = useState(TEXT_GENERATOR_PRESETS[0]!);
  const [baseUrl, setBaseUrl] = useState(existing?.baseUrl ?? preset.baseUrl);
  const [label, setLabel] = useState(existing?.label ?? "");
  const [model, setModel] = useState(existing?.model ?? "");
  const secretSources = useSecretSources(environmentId);
  const [keyDraft, setKeyDraft] = useState<string | SecretReference>(
    isSecretReference(existing?.apiKey) ? existing.apiKey : "",
  );
  const [keyValid, setKeyValid] = useState(true);
  const [checking, setChecking] = useState(false);
  const [checkError, setCheckError] = useState<string | null>(null);
  const [modelCount, setModelCount] = useState(0);
  // Fixed once saved, so editing the form again after Back updates the same generator.
  const [savedId, setSavedId] = useState<ProviderInstanceId | null>(
    editing === "new" ? null : editing.id,
  );

  // A saved literal key arrives redacted; sending the marker back keeps it.
  const storedKey = typeof existing?.apiKey === "string" ? existing.apiKey : "";
  const apiKey = typeof keyDraft === "string" ? keyDraft.trim() || storedKey : keyDraft;
  const kind = existing?.kind ?? preset.kind;
  const config = decodeTextGenerator({
    kind,
    ...(label.trim() ? { label: label.trim() } : {}),
    baseUrl: baseUrl.trim(),
    ...(model.trim() ? { model: model.trim() } : {}),
    apiKey,
    enabled: existing?.enabled ?? true,
  });
  const keyRequired = existing === null && preset.id !== "custom";
  // Presets know their URL; only a custom endpoint, or one already saved as such, asks for it.
  const showBaseUrl =
    existing === null
      ? preset.id === "custom"
      : !["openai", "anthropic", "openrouter"].includes(textGeneratorBrand(existing));
  const canConnect = keyValid && Option.isSome(config) && (!keyRequired || apiKey !== "");
  const name = Option.isSome(config)
    ? textGeneratorDisplayName(config.value, messages)
    : messages(preset.label);

  // Another client or an agent removed the saved generator; saving would add it back.
  const removed = savedId !== null && !Object.hasOwn(generators, savedId);

  const connect = async () => {
    if (!canConnect || checking || removed) return;
    const id = savedId ?? newId(preset);
    setChecking(true);
    setCheckError(null);
    // The form is disabled while this runs, so the checked config is the one saved below.
    const result = await checkTextGeneratorConfig(environmentId, id, config.value);
    setChecking(false);
    if ("error" in result) {
      setCheckError(result.error);
      return;
    }
    // A removal can land during the check, after this render read `generators`.
    const latest = appAtomRegistry.get(serverEnvironment.settingsValueAtom(environmentId));
    if (savedId !== null && latest !== null && !Object.hasOwn(latest.textGenerators, savedId)) {
      return;
    }
    onSave(id, savedId === null ? config.value : { update: config.value });
    setSavedId(id);
    setModelCount(result.models.length);
    setStep(1);
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <WizardPopup>
        <WizardHeader
          title={
            existing
              ? gt`Edit ${{ name: textGeneratorDisplayName(existing, messages) }}`
              : gt`Add a text generator`
          }
          description={gt`Writes thread titles, commit messages, and other short text without starting a coding agent. Your API key is stored on this environment.`}
        >
          <WizardSteps
            steps={STEPS.map((step) => messages(step))}
            currentStep={step}
            isStepDisabled={(index) => index > step}
            onStepChange={setStep}
          />
        </WizardHeader>
        <WizardPanel>
          {step === 0 ? (
            <form
              id={formId}
              className="grid gap-4"
              onSubmit={(event) => {
                event.preventDefault();
                void connect();
              }}
            >
              <fieldset disabled={checking} className="contents">
                {existing === null ? (
                  <div className="grid gap-1.5">
                    <span className="text-sm font-medium">{t("Service")}</span>
                    <div
                      role="radiogroup"
                      aria-label={t("Service")}
                      className="grid grid-cols-2 gap-2 sm:grid-cols-4"
                    >
                      {TEXT_GENERATOR_PRESETS.map((candidate) => {
                        const selected = candidate.id === preset.id;
                        return (
                          <button
                            key={candidate.id}
                            type="button"
                            role="radio"
                            aria-checked={selected}
                            className={
                              selected
                                ? "flex flex-col items-center gap-2 rounded-lg border border-primary bg-primary/5 px-2 py-3 text-sm font-medium text-foreground ring-1 ring-primary ring-inset outline-none focus-visible:ring-2 focus-visible:ring-inset forced-colors:outline-2 forced-colors:outline-solid forced-colors:-outline-offset-2 forced-colors:focus-visible:outline-4 forced-colors:focus-visible:outline-double forced-colors:focus-visible:-outline-offset-4"
                                : "flex flex-col items-center gap-2 rounded-lg border bg-background px-2 py-3 text-sm text-muted-foreground outline-none hover:bg-accent/50 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset forced-colors:focus-visible:outline-2 forced-colors:focus-visible:outline-dashed forced-colors:focus-visible:-outline-offset-2"
                            }
                            onClick={() => {
                              setPreset(candidate);
                              setBaseUrl(candidate.baseUrl);
                              setCheckError(null);
                            }}
                          >
                            {candidate.id === "custom" ? (
                              <ServerIcon className="size-5" aria-hidden />
                            ) : (
                              <ProviderInstanceIcon
                                driverKind={textGeneratorBrand(candidate)}
                                displayName={candidate.label}
                                badgeContent="none"
                              />
                            )}
                            {candidate.id === "custom" ? t("Custom") : candidate.label}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                ) : null}
                {showBaseUrl ? (
                  <div className="grid gap-1.5">
                    <Label htmlFor="text-generator-url">{t("Base URL")}</Label>
                    <Input
                      id="text-generator-url"
                      placeholder="http://localhost:11434/v1"
                      value={baseUrl}
                      onChange={(event) => {
                        setBaseUrl(event.target.value);
                        setCheckError(null);
                      }}
                      spellCheck={false}
                      autoFocus={existing === null && preset.id === "custom"}
                    />
                  </div>
                ) : null}
                <div className="grid gap-1.5">
                  <Label htmlFor="text-generator-key">
                    {keyRequired ? t("API key") : t("API key (optional)")}
                  </Label>
                  <SecretSourceInput
                    id="text-generator-key"
                    aria-label={t("API key")}
                    value={keyDraft}
                    configured={storedKey !== ""}
                    sources={secretSources}
                    onChange={(event) => {
                      setKeyDraft(event.target.value);
                      setCheckError(null);
                    }}
                    onSecretChange={(secret) => setKeyDraft(secret ?? "")}
                    autoFocus={existing === null && preset.id !== "custom"}
                    onValidityChange={setKeyValid}
                  />
                </div>
                <div className="grid gap-1.5">
                  <Label htmlFor="text-generator-model">{t("Model ID (optional)")}</Label>
                  <Input
                    id="text-generator-model"
                    placeholder="deepseek-v4.1-flash"
                    value={model}
                    onChange={(event) => {
                      setModel(event.target.value);
                      setCheckError(null);
                    }}
                    spellCheck={false}
                  />
                </div>
                <div className="grid gap-1.5">
                  <Label htmlFor="text-generator-label">{t("Name (optional)")}</Label>
                  <Input
                    id="text-generator-label"
                    placeholder={
                      existing !== null
                        ? textGeneratorDisplayName(existing, messages)
                        : preset.id === "custom"
                          ? gt`e.g. My local model`
                          : messages(preset.label)
                    }
                    value={label}
                    onChange={(event) => setLabel(event.target.value)}
                  />
                </div>
                {removed ? (
                  <p role="alert" className="text-sm text-destructive">
                    <T>This text generator no longer exists.</T>
                  </p>
                ) : null}
                {checkError ? (
                  <p role="alert" className="text-sm text-destructive">
                    {checkError}
                  </p>
                ) : null}
              </fieldset>
            </form>
          ) : (
            <div className="grid gap-4">
              <p className="text-sm text-muted-foreground">
                {modelCount === 1
                  ? t(
                      "{name} is connected and lists 1 model. Switch any of these to it, or keep what they use now.",
                      { name },
                    )
                  : t(
                      "{name} is connected and lists {count} models. Switch any of these to it, or keep what they use now.",
                      { name, count: modelCount },
                    )}
              </p>
              {/* One grid for all rows, so pickers and Test buttons line up in columns. */}
              <div className="grid grid-cols-[minmax(0,1fr)_auto_auto] items-center gap-x-2 gap-y-4">
                {TASKS.map((task) => (
                  <TextGenerationTaskPicker
                    key={task.key}
                    environmentId={environmentId}
                    providers={providers}
                    settingKey={task.key}
                    label={messages(task.label)}
                  />
                ))}
              </div>
            </div>
          )}
        </WizardPanel>
        <WizardFooter
          leading={
            step > 0 ? (
              <Button variant="ghost" onClick={() => setStep(0)}>
                {t("Back")}
              </Button>
            ) : null
          }
        >
          {step === 0 ? (
            <>
              <Button variant="outline" onClick={onClose}>
                {t("Cancel")}
              </Button>
              <Button type="submit" form={formId} disabled={!canConnect || checking || removed}>
                {checking ? <Spinner /> : null}
                {checking ? t("Connecting") : existing ? t("Save and continue") : t("Connect")}
              </Button>
            </>
          ) : (
            // Connect's button unmounts here; without this, focus lands on the step list.
            <Button autoFocus onClick={onClose}>
              {t("Done")}
            </Button>
          )}
        </WizardFooter>
      </WizardPopup>
    </Dialog>
  );
}

/** One text task's model, saved as it changes, with every text generation target to pick from. */
function TextGenerationTaskPicker({
  environmentId,
  providers,
  settingKey,
  label,
}: {
  readonly environmentId: EnvironmentId;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly settingKey: (typeof TASKS)[number]["key"];
  readonly label: string;
}) {
  const t = useUiTranslation();
  const settings = useEnvironmentSettings(environmentId);
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const own = settings[settingKey];
  // Source control and voice follow the text generation model until they get their own.
  const selection = own ?? settings.textGenerationModelSelection;
  const targets = useTextGenerationTargets({
    environmentId,
    settings,
    providers: providers.filter((provider) => provider.supportsTextGeneration !== false),
    projectId: null,
    selections: [selection],
  });
  // Only a text generator's model can be tried cheaply; agents start a whole session.
  const testable = Object.hasOwn(settings.textGenerators, selection.instanceId);
  const testKey = `${selection.instanceId}:${selection.model}`;
  const [testing, setTesting] = useState(false);
  const [result, setResult] = useState<{
    readonly key: string;
    readonly error: string | null;
  } | null>(null);
  const shown = result?.key === testKey ? result : null;
  const test = async () => {
    setTesting(true);
    const error = await testTextGeneratorModel(
      environmentId,
      selection.instanceId,
      selection.model,
    );
    setTesting(false);
    setResult({ key: testKey, error });
  };
  return (
    <>
      <div className="grid min-w-0 gap-0.5 pe-2">
        <span className="text-sm">{label}</span>
        {shown?.error ? (
          <span role="alert" className="text-xs text-destructive">
            {shown.error}
          </span>
        ) : shown ? (
          <span role="status" className="text-xs text-muted-foreground">
            {t("{model} answered. It works.", { model: selection.model })}
          </span>
        ) : own === null ? (
          <span className="text-xs text-muted-foreground">
            {t("Follows the text generation model")}
          </span>
        ) : null}
      </div>
      <div className="justify-self-end">
        <ProviderModelPicker
          environmentId={environmentId}
          activeInstanceId={selection.instanceId}
          model={selection.model}
          lockedProvider={null}
          instanceEntries={targets.entries}
          modelOptionsByInstance={getTextGenerationModelOptionsByInstance(
            settings,
            targets.providers,
            selection.instanceId,
            selection.model,
          )}
          triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
          onInstanceModelChange={(instanceId, model) =>
            updateSettings({ [settingKey]: pickModelSelection(selection, instanceId, model) })
          }
        />
      </div>
      <div className="justify-self-end">
        {testable ? (
          <Button
            size="xs"
            variant="outline"
            aria-busy={testing}
            disabled={testing}
            onClick={() => void test()}
          >
            {/* Keeps the label's width while testing, so the row never reflows. */}
            <span className="relative">
              <span className={testing ? "invisible" : undefined}>{t("Test")}</span>
              {testing ? (
                <span className="absolute inset-0 flex items-center justify-center">
                  <Spinner />
                </span>
              ) : null}
            </span>
          </Button>
        ) : null}
      </div>
    </>
  );
}

/** Searchable models; selectable when `onSelect` is given. */
function TextGeneratorModelList({
  models,
  selected,
  onSelect,
}: {
  readonly models: ReadonlyArray<TextGeneratorModel>;
  readonly selected?: string | null;
  readonly onSelect?: (id: string) => void;
}) {
  const t = useUiTranslation();
  const [query, setQuery] = useState("");
  const needle = query.trim().toLowerCase();
  const shown = needle
    ? models.filter(
        (model) =>
          model.id.toLowerCase().includes(needle) || model.name.toLowerCase().includes(needle),
      )
    : models;
  return (
    <div className="grid gap-2">
      {models.length > 8 ? (
        // Native search inputs clear on Escape even during IME composition.
        <Input
          type="text"
          role="searchbox"
          enterKeyHint="search"
          placeholder={t("Search models")}
          aria-label={t("Search models")}
          autoFocus
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.keyCode === 229) return;
            if (event.key === "Escape" && (query || event.repeat)) {
              event.preventDefault();
              event.stopPropagation();
              setQuery("");
            }
          }}
        />
      ) : null}
      <div className="max-h-80 overflow-y-auto rounded-lg border divide-y divide-border/60">
        {shown.length === 0 ? (
          <p className="px-3 py-2 text-sm text-muted-foreground">{t("No models match.")}</p>
        ) : (
          <ul role={onSelect ? "listbox" : "list"} aria-label={t("Models")}>
            {shown.map((model) => {
              const isSelected = model.id === selected;
              const label = (
                <>
                  <span className="grid min-w-0 flex-1">
                    <span className="truncate">{model.name}</span>
                    {model.name !== model.id ? (
                      <span className="truncate font-mono text-xs text-muted-foreground">
                        {model.id}
                      </span>
                    ) : null}
                  </span>
                  {isSelected ? <CheckIcon className="size-4 shrink-0 text-primary" /> : null}
                </>
              );
              return (
                <li
                  key={model.id}
                  role={onSelect ? "option" : undefined}
                  aria-selected={onSelect ? isSelected : undefined}
                >
                  {onSelect ? (
                    <button
                      type="button"
                      className="flex w-full items-center gap-2 px-3 py-2 text-left text-sm hover:bg-accent focus-visible:bg-accent focus-visible:outline-none"
                      onClick={() => onSelect(model.id)}
                    >
                      {label}
                    </button>
                  ) : (
                    <div className="flex items-center gap-2 px-3 py-2 text-sm">{label}</div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </div>
  );
}

/** A saved generator's models, with a refresh that asks the API again. */
function TextGeneratorModelsDialog({
  environmentId,
  saved,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly saved: Saved;
  readonly onClose: () => void;
}) {
  const t = useUiTranslation();
  const messages = useMessages();
  const name = textGeneratorDisplayName(saved.config, messages);
  const result = useTextGeneratorModels(environmentId, saved.id, saved.config);
  const [refreshing, setRefreshing] = useState(false);
  const refresh = async () => {
    setRefreshing(true);
    const outcome = await refreshTextGeneratorModels(environmentId, saved.id);
    setRefreshing(false);
    if ("error" in outcome) {
      toastManager.add({
        type: "error",
        title: t("Could not load {name} models", { name }),
        description: outcome.error,
      });
    }
  };
  const models = AsyncResult.isSuccess(result) ? result.value : null;
  const error =
    result._tag === "Failure" ? formatEnvironmentQueryError(result.cause, messages) : undefined;
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>{t("{name} models", { name })}</DialogTitle>
          <DialogDescription>
            {models === null
              ? error
                ? t("The model list could not load.")
                : t("Loading the model list.")
              : t("{count} models available. Pick one in a text generation model picker.", {
                  count: models.length,
                })}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          {error ? (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          ) : models === null ? (
            <Spinner tone="muted" />
          ) : (
            <TextGeneratorModelList models={models} />
          )}
        </DialogPanel>
        <DialogFooter variant="bare">
          <Button
            variant="outline"
            aria-busy={refreshing}
            disabled={refreshing}
            onClick={() => void refresh()}
          >
            <RefreshIcon refreshing={refreshing} />
            {t("Refresh")}
          </Button>
          <Button onClick={onClose}>{t("Done")}</Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
