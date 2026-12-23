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
import { foldSearchText } from "@t3tools/shared/path";
import {
  discoveredModelsForConfig,
  textGeneratorConfigKey,
  type DiscoveredTextGeneratorModels,
} from "@t3tools/client-runtime/text-generator-catalog";
import { AsyncResult } from "effect/reactivity";
import { formatEnvironmentQueryError } from "~/state/query";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { MoreVertical, PlusIcon, ServerIcon } from "lucide-react";
import { useId, useState } from "react";
import { msg, T, useGT, useMessages, Var, plural, part } from "gt-react";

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
const SECRET_REDACTED = "\u2022\u2022\u2022\u2022\u2022\u2022";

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
  const setting = useSearchableSetting();
  const gt = useGT();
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
              <T>Add generator</T>
            </Button>
          ) : null
        }
      >
        {generators.length === 0 ? (
          <SettingsRow
            title={gt`No text generators yet`}
            description={gt`Add a model API to write thread titles, commit messages, and other short text without starting a coding agent.`}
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
                  {config.enabled ? "" : gt`Off · `}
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
                            aria-label={gt`More actions for ${{ name }}`}
                          />
                        }
                      >
                        <MoreVertical />
                      </MenuTrigger>
                      <MenuPopup align="end">
                        <MenuItem onClick={() => setEditing({ id, config })}>
                          <T>Edit</T>
                        </MenuItem>
                        <MenuItem
                          disabled={!config.enabled}
                          onClick={() => setViewing({ id, config })}
                        >
                          <T>Show models</T>
                        </MenuItem>
                        <MenuItem variant="destructive" onClick={() => setRemoving(id)}>
                          <T>Remove</T>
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
                      aria-label={gt`Enable ${{ name }}`}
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
              <T>Remove</T>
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
  const messages = useMessages();
  const gt = useGT();
  const formId = useId();
  const existing = editing === "new" ? null : editing.config;
  const [step, setStep] = useState(0);
  const [preset, setPreset] = useState(TEXT_GENERATOR_PRESETS[0]!);
  const [baseUrl, setBaseUrl] = useState(existing?.baseUrl ?? preset.baseUrl);
  const [label, setLabel] = useState(existing?.label ?? "");
  const secretSources = useSecretSources(environmentId);
  const [keyDraft, setKeyDraft] = useState<string | SecretReference>(
    isSecretReference(existing?.apiKey) ? existing.apiKey : "",
  );
  const [keyValid, setKeyValid] = useState(true);
  const [checking, setChecking] = useState(false);
  const [discovering, setDiscovering] = useState(false);
  const [checkError, setCheckError] = useState<string | null>(null);
  const [discovered, setDiscovered] = useState<DiscoveredTextGeneratorModels | null>(null);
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
  const configValue = Option.isSome(config) ? config.value : null;
  const configKey = configValue === null ? null : textGeneratorConfigKey(configValue);
  const discoveredModels = discoveredModelsForConfig(discovered, configValue);
  const canReuseDiscovered =
    configValue !== null &&
    typeof configValue.apiKey === "string" &&
    configValue.apiKey !== SECRET_REDACTED &&
    configKey !== null &&
    discovered?.key === configKey;
  const name = Option.isSome(config)
    ? textGeneratorDisplayName(config.value, messages)
    : messages(preset.label);

  // Another client or an agent removed the saved generator; saving would add it back.
  const removed = savedId !== null && !Object.hasOwn(generators, savedId);

  const fetchModels = async () => {
    if (!canConnect || discovering || checking || removed || configKey === null) return;
    const id = savedId ?? newId(preset);
    setDiscovering(true);
    setCheckError(null);
    const result = await checkTextGeneratorConfig(environmentId, id, config.value);
    setDiscovering(false);
    if ("error" in result) {
      setDiscovered(null);
      setCheckError(result.error);
      return;
    }
    setDiscovered({ key: configKey, models: result.models });
  };

  const connect = async () => {
    if (!canConnect || checking || discovering || removed) return;
    const id = savedId ?? newId(preset);
    setChecking(true);
    setCheckError(null);
    // The form is disabled while this runs, so the checked config is the one saved below.
    const result = canReuseDiscovered
      ? { models: discovered.models }
      : await checkTextGeneratorConfig(environmentId, id, config.value);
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
              <fieldset disabled={checking || discovering} className="contents">
                {existing === null ? (
                  <div className="grid gap-1.5">
                    <span className="text-sm font-medium">
                      <T>Service</T>
                    </span>
                    <div
                      role="radiogroup"
                      aria-label={gt`Service`}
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
                            {candidate.id === "custom" ? gt`Custom` : candidate.label}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                ) : null}
                {showBaseUrl ? (
                  <div className="grid gap-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <Label htmlFor="text-generator-url">
                        <T>Base URL</T>
                      </Label>
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost-muted"
                        disabled={!canConnect || checking || discovering || removed}
                        onClick={() => void fetchModels()}
                      >
                        <RefreshIcon refreshing={discovering} />
                        {discovering ? gt`Fetching` : gt`Fetch models`}
                      </Button>
                    </div>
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
                    {discoveredModels !== null ? (
                      <div className="rounded-lg border bg-muted/20 p-2.5">
                        <p className="mb-2 text-xs text-muted-foreground">
                          {gt`${plural(
                            { count: discoveredModels.length },
                            {
                              one: part`${{ count: discoveredModels.length }} upstream model found`,
                              other: part`${{ count: discoveredModels.length }} upstream models found`,
                            },
                          )}`}
                        </p>
                        <TextGeneratorModelList models={discoveredModels} />
                      </div>
                    ) : null}
                  </div>
                ) : null}
                <div className="grid gap-1.5">
                  <Label htmlFor="text-generator-key">
                    {keyRequired ? gt`API key` : gt`API key (optional)`}
                  </Label>
                  <SecretSourceInput
                    id="text-generator-key"
                    aria-label={gt`API key`}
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
                  <Label htmlFor="text-generator-label">
                    <T>Name (optional)</T>
                  </Label>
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
                {gt`${plural(
                  { count: modelCount },
                  {
                    one: part`${{ name }} is connected and lists ${{ count: modelCount }} model. Switch any of these to it, or keep what they use now.`,
                    other: part`${{ name }} is connected and lists ${{ count: modelCount }} models. Switch any of these to it, or keep what they use now.`,
                  },
                )}`}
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
                <T>Back</T>
              </Button>
            ) : null
          }
        >
          {step === 0 ? (
            <>
              <Button variant="outline" onClick={onClose}>
                <T>Cancel</T>
              </Button>
              <Button
                type="submit"
                form={formId}
                disabled={!canConnect || checking || discovering || removed}
              >
                {checking ? <Spinner /> : null}
                {checking ? gt`Connecting` : existing ? gt`Save and continue` : gt`Connect`}
              </Button>
            </>
          ) : (
            // Connect's button unmounts here; without this, focus lands on the step list.
            <Button autoFocus onClick={onClose}>
              <T>Done</T>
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
            <T>
              <Var>{selection.model}</Var> answered. It works.
            </T>
          </span>
        ) : own === null ? (
          <span className="text-xs text-muted-foreground">
            <T>Follows the text generation model</T>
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
              <span className={testing ? "invisible" : undefined}>
                <T>Test</T>
              </span>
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

/** Searchable models. */
function TextGeneratorModelList({
  models,
}: {
  readonly models: ReadonlyArray<TextGeneratorModel>;
}) {
  const gt = useGT();
  const [query, setQuery] = useState("");
  const prepared = models.map((model) => ({
    model,
    parametersText:
      model.parameters === undefined ? null : (JSON.stringify(model.parameters, null, 2) ?? ""),
  }));
  const needle = foldSearchText(query.trim());
  const shown = needle
    ? prepared.filter(
        ({ model, parametersText }) =>
          foldSearchText(model.id).includes(needle) ||
          foldSearchText(model.name).includes(needle) ||
          foldSearchText(parametersText ?? "").includes(needle),
      )
    : prepared;
  return (
    <div className="grid gap-2">
      {models.length > 8 ? (
        // Native search inputs clear on Escape even during IME composition.
        <Input
          type="text"
          role="searchbox"
          enterKeyHint="search"
          placeholder={gt`Search models`}
          aria-label={gt`Search models`}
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
          <p className="px-3 py-2 text-sm text-muted-foreground">
            <T>No models match.</T>
          </p>
        ) : (
          <ul role="list" aria-label={gt`Models`}>
            {shown.map(({ model, parametersText }) => (
              <TextGeneratorModelRow key={model.id} model={model} parametersText={parametersText} />
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

function TextGeneratorModelRow({
  model,
  parametersText,
}: {
  readonly model: TextGeneratorModel;
  readonly parametersText: string | null;
}) {
  const gt = useGT();
  const [expanded, setExpanded] = useState(false);
  return (
    <li>
      <div className="grid gap-2 px-3 py-2 text-sm">
        <span className="grid min-w-0 flex-1">
          <span className="truncate">{model.name}</span>
          {model.name !== model.id ? (
            <span className="truncate font-mono text-xs text-muted-foreground">{model.id}</span>
          ) : null}
        </span>
        {parametersText !== null ? (
          <details className="min-w-0" onToggle={(event) => setExpanded(event.currentTarget.open)}>
            <summary
              aria-label={gt`View ${{ name: model.name }} parameters`}
              className="cursor-pointer text-xs font-medium text-muted-foreground"
            >
              <T>Parameters</T>
            </summary>
            {expanded ? (
              <pre className="mt-2 max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-md bg-muted/40 p-2 font-mono text-2xs leading-relaxed">
                {parametersText}
              </pre>
            ) : null}
          </details>
        ) : null}
      </div>
    </li>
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
  const gt = useGT();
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
        title: gt`Couldn't load ${{ name }} models`,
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
          <DialogTitle>{gt`${{ name }} models`}</DialogTitle>
          <DialogDescription>
            {models === null
              ? error
                ? gt`The model list couldn't load.`
                : gt`Loading the model list.`
              : gt`${plural(
                  { count: models.length },
                  {
                    one: part`${{ count: models.length }} model available. Pick one in a text generation model picker.`,
                    other: part`${{ count: models.length }} models available. Pick one in a text generation model picker.`,
                  },
                )}`}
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
            <T>Refresh</T>
          </Button>
          <Button onClick={onClose}>
            <T>Done</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
