import {
  nextTextGeneratorId,
  TEXT_GENERATOR_PRESETS,
  type TextGeneratorPreset,
  textGeneratorBrand,
  textGeneratorDisplayName,
  textGeneratorKeyNote,
  textGeneratorKeyProblem,
} from "@t3tools/client-runtime/text-generators";
import { AuthProvidersManageScope, AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import { secretForUrl } from "@t3tools/client-runtime/secret-request";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { SecretReference } from "@t3tools/contracts/secretReference";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  TextGeneratorConfig,
  type TextGeneratorModel,
  type TextGeneratorUpdate,
} from "@t3tools/contracts/settings";
import { isSecretReference } from "@t3tools/contracts/settingsSecretValue";
import { pickModelSelection } from "@t3tools/shared/model";
import { foldSearchText } from "@t3tools/shared/path";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { formatEnvironmentQueryError } from "~/state/query";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { PlusIcon, ServerIcon } from "lucide-react";
import { type ReactNode, useId, useState } from "react";
import { msg, T, useGT, useMessages, Var, plural, part } from "gt-react";

import { useEnvironmentSettings, useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { useServerConfigs } from "../../state/entities";
import {
  useEnvironmentProvidersIgnoringCheckedAt,
  useEnvironments,
} from "../../state/environments";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "../../state/server";
import { useEnvironmentsWithScope } from "../../state/session";
import {
  checkTextGeneratorConfig,
  rereadTextGeneratorModels,
  refreshTextGeneratorModels,
  testTextGeneratorModel,
  useTextGenerationTargets,
  useTextGeneratorModels,
} from "../../textGenerators";
import { getTextGenerationModelOptionsByInstance } from "../../modelSelection";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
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
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { MenuItem } from "../ui/menu";
import { Label } from "../ui/label";
import { Spinner } from "../ui/spinner";
import { WizardFooter, WizardHeader, WizardPanel, WizardPopup, WizardSteps } from "../ui/wizard";
import { SecretSourceInput, useSecretSources } from "./SecretSourceInput";
import {
  FieldProblem,
  RemoveSettingsItemDialog,
  SettingsItemRow,
  useSaveEnvironmentSettings,
} from "./SettingsItemRow";
import { useSettingsScope } from "./SettingsScopeContext";
import { settingsScopeEnvironmentLabel } from "./settingsScopeAxis";
import { useSearchableSetting } from "./settingsSearch";
import { SETTINGS_TARGET_SUPPORT } from "./settingsTargetSupport";
import { ChoiceTile, ChoiceTileGroup } from "./ChoiceTile";
import { SettingsEmpty } from "./SettingsEmpty";
import { SettingsInset } from "./SettingsInset";
import { SettingsNote } from "./SettingsNote";
import { SETTINGS_PICKER_TRIGGER_CLASSNAME, SettingsSection } from "./settingsLayout";

const decodeTextGenerator = Schema.decodeUnknownOption(TextGeneratorConfig);

type Saved = { readonly id: ProviderInstanceId; readonly config: TextGeneratorConfig };
type Editing = Saved | "new";

/** Each machine keeps its own generators, so the section names the one it lists. */
export function MachineTextGenerators() {
  const gt = useGT();
  const { connectedEnvironments, environment } = useSettingsScope();
  const { environments } = useEnvironments();
  const providers = useEnvironmentProvidersIgnoringCheckedAt();
  const machines = connectedEnvironments.filter(SETTINGS_TARGET_SUPPORT["text-generators"].on);
  const manageableIds = useEnvironmentsWithScope(machines, AuthProvidersManageScope);
  const settingsWritableIds = useEnvironmentsWithScope(machines, AuthSettingsWriteScope);
  const [picked, setPicked] = useState<string | null>(null);
  const shown =
    machines.find(({ environmentId }) => environmentId === picked) ??
    machines.find(({ environmentId }) => environmentId === environment?.environmentId) ??
    machines[0];
  if (!shown) return null;
  const label = settingsScopeEnvironmentLabel(shown, environments);
  return (
    <TextGeneratorsSettings
      key={shown.environmentId}
      environmentId={shown.environmentId}
      environmentLabel={label}
      providers={providers.get(shown.environmentId) ?? EMPTY_SERVER_PROVIDERS}
      readOnly={!manageableIds.has(shown.environmentId)}
      canPickDefaults={settingsWritableIds.has(shown.environmentId)}
      machine={
        machines.length > 1 ? (
          <Select value={shown.environmentId} onValueChange={setPicked}>
            <SelectTrigger size="sm" className="w-60" aria-label={gt`Text generators on`}>
              <SelectValue>{label}</SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              {machines.map((machine) => (
                <SelectItem key={machine.environmentId} value={machine.environmentId}>
                  {settingsScopeEnvironmentLabel(machine, environments)}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        ) : environments.length > 1 ? (
          <span className="text-xs text-muted-foreground">{label}</span>
        ) : null
      }
    />
  );
}

/** Rows that list, add, edit, and remove one environment's text generators. */
function TextGeneratorsSettings({
  environmentId,
  environmentLabel,
  providers,
  readOnly,
  canPickDefaults,
  machine,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly readOnly: boolean;
  /** Whether this connection may switch the machine's text tasks to a generator. */
  readonly canPickDefaults: boolean;
  readonly machine: ReactNode;
}) {
  const setting = useSearchableSetting();
  const gt = useGT();
  const messages = useMessages();
  const settings = useEnvironmentSettings(environmentId);
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const saveSettings = useSaveEnvironmentSettings(environmentId);
  const acceptsUpdates =
    useServerConfigs().get(environmentId)?.environment.capabilities.textGeneratorUpdates === true;
  const [editing, setEditing] = useState<Editing | null>(null);
  const [removing, setRemoving] = useState<{
    readonly id: ProviderInstanceId;
    readonly name: string;
  } | null>(null);
  const [viewing, setViewing] = useState<Saved | null>(null);
  const generators = Object.entries(settings.textGenerators) as Array<
    [ProviderInstanceId, TextGeneratorConfig]
  >;

  return (
    <>
      <SettingsSection
        {...setting("text-generators")}
        description={gt`Model APIs that write titles, commit messages and other short text. Every project shares them.`}
        headerAction={
          <div className="flex items-center gap-2">
            {machine}
            {!readOnly ? (
              <Button size="sm" variant="outline" onClick={() => setEditing("new")}>
                <PlusIcon aria-hidden />
                <T>Add generator</T>
              </Button>
            ) : null}
          </div>
        }
      >
        {generators.length === 0 ? (
          <SettingsEmpty>
            <T>No generators yet. Your providers write these texts.</T>
          </SettingsEmpty>
        ) : null}
        {generators.map(([id, config]) => {
          const name = textGeneratorDisplayName(config, messages);
          return (
            <SettingsItemRow
              key={id}
              environmentId={environmentId}
              settingPath={`textGenerators.${id}`}
              icon={
                <ProviderInstanceIcon
                  driverKind={textGeneratorBrand(config)}
                  displayName={name}
                  badgeContent="none"
                />
              }
              name={name}
              detail={<bdi dir="ltr">{config.baseUrl.replace(/^https?:\/\//, "")}</bdi>}
              enabled={config.enabled}
              readOnly={readOnly}
              menuItems={
                config.enabled ? (
                  <MenuItem onClick={() => setViewing({ id, config })}>
                    <T>Show models</T>
                  </MenuItem>
                ) : null
              }
              onEnabledChange={(enabled) => {
                const next = { ...config, enabled };
                updateSettings({
                  textGenerators: { [id]: acceptsUpdates ? { update: next } : next },
                });
              }}
              onEdit={() => setEditing({ id, config })}
              onRemove={() => setRemoving({ id, name })}
            />
          );
        })}
      </SettingsSection>
      {editing !== null && !readOnly ? (
        <TextGeneratorWizard
          environmentId={environmentId}
          environmentLabel={environmentLabel}
          canPickDefaults={canPickDefaults}
          editing={editing}
          generators={settings.textGenerators}
          providers={providers}
          onClose={() => setEditing((current) => (current === editing ? null : current))}
          onSave={async (id, entry) => {
            const saved = await saveSettings({
              // Older servers reject `{ update }`; they keep the plain upsert they always took.
              textGenerators: {
                [id]: "update" in entry && !acceptsUpdates ? entry.update : entry,
              },
            });
            if (saved) rereadTextGeneratorModels(environmentId, id);
            return saved;
          }}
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
      {removing !== null && !readOnly ? (
        <RemoveSettingsItemDialog
          name={removing.name}
          description={
            <T>
              Anything set to use it falls back to the text generation model. Any key stored on{" "}
              <Var>{environmentLabel}</Var> is deleted.
            </T>
          }
          onRemove={() => saveSettings({ textGenerators: { [removing.id]: null } })}
          onClose={() => setRemoving((current) => (current === removing ? null : current))}
        />
      ) : null}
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
  environmentLabel,
  canPickDefaults,
  editing,
  generators,
  providers,
  onClose,
  onSave,
  newId,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly canPickDefaults: boolean;
  readonly editing: Editing;
  readonly generators: Readonly<Record<ProviderInstanceId, TextGeneratorConfig>>;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly onClose: () => void;
  readonly onSave: (
    id: ProviderInstanceId,
    entry: TextGeneratorConfig | TextGeneratorUpdate,
  ) => Promise<boolean>;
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
  const [attempted, setAttempted] = useState(false);
  const [checking, setChecking] = useState(false);
  const [checkError, setCheckError] = useState<string | null>(null);
  const [modelCount, setModelCount] = useState(0);
  // Fixed once saved, so editing the form again after Back updates the same generator.
  const [savedId, setSavedId] = useState<ProviderInstanceId | null>(
    editing === "new" ? null : editing.id,
  );

  // The live entry, which also covers one this wizard just added and Back returned to.
  const current =
    savedId !== null && Object.hasOwn(generators, savedId) ? generators[savedId] : undefined;
  const key = secretForUrl(
    current === undefined ? null : { url: current.baseUrl, secret: current.apiKey },
    baseUrl.trim(),
    typeof keyDraft === "string" ? keyDraft.trim() : keyDraft,
  );
  const kind = existing?.kind ?? preset.kind;
  const config = decodeTextGenerator({
    kind,
    ...(label.trim() ? { label: label.trim() } : {}),
    baseUrl: baseUrl.trim(),
    apiKey: key.value,
    enabled: current?.enabled ?? existing?.enabled ?? true,
  });
  const keyRequired = existing === null && preset.id !== "custom";
  // Presets know their URL; only a custom endpoint, or one already saved as such, asks for it.
  const showBaseUrl =
    existing === null
      ? preset.id === "custom"
      : !["openai", "anthropic", "openrouter"].includes(textGeneratorBrand(existing));
  const urlProblem = Option.isNone(config) ? gt`Enter an http:// or https:// address.` : null;
  const keyProblem = !keyValid
    ? gt`Enter a valid secret reference.`
    : textGeneratorKeyProblem(key, keyRequired, messages);
  const name = Option.isSome(config)
    ? textGeneratorDisplayName(config.value, messages)
    : messages(preset.label);

  // Another client or an agent removed the saved generator; saving would add it back.
  const removed = savedId !== null && current === undefined;

  const connect = async () => {
    setAttempted(true);
    if (Option.isNone(config) || keyProblem !== null || checking || removed) return;
    const id = savedId ?? newId(preset);
    setChecking(true);
    setCheckError(null);
    // The form is disabled while this runs, so the checked config is the one saved below.
    const result = await checkTextGeneratorConfig(environmentId, id, config.value);
    if ("error" in result) {
      setChecking(false);
      setCheckError(result.error);
      return;
    }
    // A removal can land during the check, after this render read `generators`.
    const latest = appAtomRegistry.get(serverEnvironment.settingsValueAtom(environmentId));
    if (savedId !== null && latest !== null && !Object.hasOwn(latest.textGenerators, savedId)) {
      setChecking(false);
      return;
    }
    const saved = await onSave(id, savedId === null ? config.value : { update: config.value });
    setChecking(false);
    if (!saved) return;
    if (!config.value.enabled || !canPickDefaults) {
      // Pickers leave out a generator that is off, so there is nothing to switch to it.
      onClose();
      toastManager.add({ type: "success", title: gt`Saved ${{ name }}` });
      return;
    }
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
          description={gt`Your API key is stored on this environment.`}
        >
          {existing?.enabled === false || !canPickDefaults ? null : (
            <WizardSteps
              steps={STEPS.map((step) => messages(step))}
              currentStep={step}
              isStepDisabled={(index) => index > step}
              onStepChange={setStep}
            />
          )}
        </WizardHeader>
        <WizardPanel>
          {step === 0 ? (
            <form
              id={formId}
              className="grid gap-4"
              noValidate
              onSubmit={(event) => {
                event.preventDefault();
                void connect();
              }}
            >
              <fieldset disabled={checking} className="contents">
                {existing === null ? (
                  <div className="grid gap-1.5">
                    <span className="text-sm font-medium">
                      <T>Service</T>
                    </span>
                    <ChoiceTileGroup
                      label={gt`Service`}
                      value={preset.id}
                      disabled={checking}
                      onValueChange={(id) => {
                        const candidate = TEXT_GENERATOR_PRESETS.find((entry) => entry.id === id);
                        if (!candidate) return;
                        setPreset(candidate);
                        setBaseUrl(candidate.baseUrl);
                        setCheckError(null);
                        setAttempted(false);
                      }}
                    >
                      {TEXT_GENERATOR_PRESETS.map((candidate) => (
                        <ChoiceTile
                          key={candidate.id}
                          value={candidate.id}
                          icon={
                            candidate.id === "custom" ? (
                              <ServerIcon aria-hidden />
                            ) : (
                              <ProviderInstanceIcon
                                driverKind={textGeneratorBrand(candidate)}
                                displayName={candidate.label}
                                badgeContent="none"
                              />
                            )
                          }
                          title={candidate.id === "custom" ? gt`Custom` : candidate.label}
                        />
                      ))}
                    </ChoiceTileGroup>
                  </div>
                ) : null}
                {showBaseUrl ? (
                  <div className="grid gap-1.5">
                    <Label htmlFor="text-generator-url">
                      <T>Base URL</T>
                    </Label>
                    <Input
                      id="text-generator-url"
                      dir="ltr"
                      inputMode="url"
                      autoComplete="off"
                      placeholder="http://localhost:11434/v1"
                      value={baseUrl}
                      aria-invalid={attempted && urlProblem !== null}
                      onChange={(event) => {
                        setBaseUrl(event.target.value);
                        setCheckError(null);
                      }}
                      spellCheck={false}
                      autoFocus={existing === null && preset.id === "custom"}
                    />
                    <FieldProblem>{attempted ? urlProblem : null}</FieldProblem>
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
                    aria-invalid={attempted && keyProblem !== null}
                    configured={key.stored}
                    sources={secretSources}
                    environmentId={environmentId}
                    onChange={(event) => {
                      setKeyDraft(event.target.value);
                      setCheckError(null);
                    }}
                    onSecretChange={(secret) => setKeyDraft(secret ?? "")}
                    autoFocus={existing === null && preset.id !== "custom"}
                    onValidityChange={setKeyValid}
                  />
                  {attempted && keyProblem !== null ? (
                    <FieldProblem>{keyProblem}</FieldProblem>
                  ) : key.leftBehind && keyDraft === "" ? (
                    <p className="text-xs text-muted-foreground">
                      {textGeneratorKeyNote(messages)}
                    </p>
                  ) : null}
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
                {removed || checkError ? (
                  <SettingsNote tone="danger">
                    {removed ? gt`This text generator no longer exists.` : checkError}
                  </SettingsNote>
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
              <p className="text-sm text-muted-foreground">
                {gt`These are the defaults for every project on ${{ environment: environmentLabel }}.`}
              </p>
              {/* One grid for all rows, so pickers and Test buttons line up in columns. */}
              <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2 gap-y-4 sm:grid-cols-[minmax(0,1fr)_auto_auto]">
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
              <Button variant="ghost" onClick={onClose}>
                <T>Cancel</T>
              </Button>
              <Button
                type="submit"
                form={formId}
                aria-busy={checking}
                disabled={checking || removed}
              >
                {checking ? <Spinner /> : null}
                {checking
                  ? gt`Connecting`
                  : existing === null
                    ? gt`Connect`
                    : existing.enabled && canPickDefaults
                      ? gt`Save and continue`
                      : gt`Save`}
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
      <div className="col-span-full -mb-2 grid min-w-0 gap-0.5 pe-2 sm:col-span-1 sm:mb-0">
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
      <div className="min-w-0 sm:justify-self-end">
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
            size="sm"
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
  const needle = foldSearchText(query.trim());
  const shown = needle
    ? models.filter(
        (model) =>
          foldSearchText(model.id).includes(needle) || foldSearchText(model.name).includes(needle),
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
      <SettingsInset divided scroll>
        {shown.length === 0 ? (
          <p className="px-3 py-2 text-sm text-muted-foreground">
            <T>No models match.</T>
          </p>
        ) : (
          <ul role="list" aria-label={gt`Models`} className="divide-y divide-border/50">
            {shown.map((model) => (
              <li key={model.id}>
                <div className="flex items-center gap-2 px-3 py-2 text-sm">
                  <span className="grid min-w-0 flex-1">
                    <span className="truncate">{model.name}</span>
                    {model.name !== model.id ? (
                      <span className="truncate font-mono text-xs text-muted-foreground">
                        {model.id}
                      </span>
                    ) : null}
                  </span>
                </div>
              </li>
            ))}
          </ul>
        )}
      </SettingsInset>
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
            <SettingsNote tone="danger">{error}</SettingsNote>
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
