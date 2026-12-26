import { useAtomValue } from "@effect/atom-react";
import { acpRegistryAgentConfig } from "@t3tools/client-runtime/acp-agents";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  acpManualProblems,
  defaultNewProviderName,
  NEW_PROVIDER_DEFINITIONS,
  newProviderInstance,
  newProviderInstanceId,
  newProviderInstanceIdProblem,
  newProviderNameProblem,
  takenProviderInstanceIds,
} from "@t3tools/client-runtime/new-provider";
import {
  deriveProviderInstanceRows,
  managedInstanceLocks,
} from "@t3tools/client-runtime/provider-instance-settings";
import { deriveProviderSettingsFields } from "@t3tools/client-runtime/provider-settings-form";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { AcpRegistrySearchAgent } from "@t3tools/contracts/acpRegistry";
import { AuthProvidersManageScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { isManagedDriverAllowed } from "@t3tools/contracts/managedPolicy";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderInstanceEnvironmentVariable,
} from "@t3tools/contracts/providerInstance";
import type { ProviderClientDefinition } from "@t3tools/provider-core/client";
import * as Schema from "effect/Schema";
import { T, useGT, useMessages, Var } from "gt-react";
import { ChevronRightIcon } from "lucide-react";
import { type FormEvent, type KeyboardEvent, useId, useRef, useState } from "react";
import { flushSync } from "react-dom";

import {
  useEnvironmentSettings,
  usePersistEnvironmentProviderInstanceMutation,
} from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { useManagedPolicy } from "../../state/managedPolicy";
import { providersIgnoringCheckedAtAtom } from "../../state/server";
import { readEnvironmentScope, useEnvironmentScope } from "../../state/session";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { Button } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { Dialog } from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import { WizardFooter, WizardHeader, WizardPanel, WizardPopup } from "../ui/wizard";
import { AcpRegistrySearchStep, useAcpRegistrySearch } from "./AcpRegistrySearchStep";
import { ChoiceTile, ChoiceTileButton, ChoiceTileGroup } from "./ChoiceTile";
import { AddManagedCodexAccountDialog } from "./CodexSetupSection";
import { MultipleAccountsNote } from "./MultipleAccountsNote";
import { ProviderAccentColorPicker } from "./ProviderAccentColorPicker";
import { providerClients } from "./providerDriverMeta";
import { ProviderEnvironmentSection } from "./ProviderEnvironmentSection";
import { NewProviderPreview } from "./NewProviderPreview";
import { ProviderTitleIcon } from "./ProviderInstanceParts";
import { ProviderSettingsForm } from "./ProviderSettingsForm";
import { ProviderWizardAuthenticationStep } from "./ProviderWizardAuthenticationStep";
import { useSecretSources } from "./SecretSourceInput";
import { useSignInPlace } from "./ProviderAuthenticationSection";
import { SettingsGroup } from "./SettingsGroup";
import { SettingsNote } from "./SettingsNote";
import { SettingsRow } from "./settingsLayout";

const CODEX_DRIVER_KIND = ProviderDriverKind.make("codex");
const ACP_DRIVER_KIND = ProviderDriverKind.make("acpRegistry");
const ACP_DEFINITION = providerClients.get(ACP_DRIVER_KIND)!;
const PROVIDER_OPTIONS = [
  ...NEW_PROVIDER_DEFINITIONS.filter((option) => option.featured !== false),
  ...NEW_PROVIDER_DEFINITIONS.filter((option) => option.featured === false),
];

/** The agent form's fields that must be filled in, apart from the ones that go under Advanced. */
const pickAcpFields = (...keys: ReadonlyArray<string>) => ({
  driverKind: ACP_DRIVER_KIND,
  settingsSchema: Schema.Struct(
    Object.fromEntries(keys.map((key) => [key, ACP_DEFINITION.settingsSchema.fields[key]!])),
  ),
});
const ACP_COMMAND_FORM = pickAcpFields("commandPath");
const ACP_ID_FORM = pickAcpFields("agentId");
const ACP_ID_ADVANCED_FORM = pickAcpFields("commandPath", "authMethodId");

/** What is being added: a built-in provider, or one of the three ways to add another agent. */
type Choice =
  | { readonly kind: "provider"; readonly driver: ProviderDriverKind }
  | { readonly kind: "agent"; readonly agent: AcpRegistrySearchAgent }
  | { readonly kind: "command" }
  | { readonly kind: "agentId" };

const choiceKey = (choice: Choice): string =>
  choice.kind === "provider"
    ? choice.driver
    : choice.kind === "agent"
      ? `agent:${choice.agent.id}`
      : choice.kind;

interface Draft {
  /** Null while the name is the suggested one. */
  readonly label: string | null;
  readonly accentColor: string;
  /** Null while the ID follows the name. */
  readonly instanceIdOverride: string | null;
  readonly config: Record<string, unknown> | undefined;
  readonly environment: ReadonlyArray<ProviderInstanceEnvironmentVariable>;
}

const newDraft = (choice: Choice): Draft => ({
  label: null,
  accentColor: "",
  instanceIdOverride: null,
  config:
    choice.kind === "agent"
      ? acpRegistryAgentConfig(choice.agent)
      : choice.kind === "command"
        ? { source: "local", commandArgs: [] }
        : undefined,
  environment: [],
});

function ProviderOptionGrid({
  options,
  added,
  disabled,
  onChoose,
}: {
  readonly options: ReadonlyArray<ProviderClientDefinition>;
  readonly added: ReadonlySet<string>;
  readonly disabled: boolean;
  readonly onChoose: (driver: ProviderDriverKind) => void;
}) {
  const gt = useGT();
  return (
    <div className="grid gap-2 sm:grid-cols-2 md:grid-cols-3">
      {options.map((option) => (
        <ChoiceTileButton
          key={option.driverKind}
          data-provider-choice={option.driverKind}
          disabled={disabled}
          onClick={() => onChoose(option.driverKind)}
          icon={
            <ProviderInstanceIcon
              driverKind={option.driverKind}
              displayName={option.label}
              iconClassName="size-4.5 text-foreground"
            />
          }
          title={option.label}
          detail={
            added.has(option.driverKind)
              ? gt({ context: "provider is already set up" })`Added`
              : option.badgeLabel
          }
        />
      ))}
    </div>
  );
}

function CodexAccountChoice({
  value,
  environmentLabel,
  onChange,
}: {
  readonly value: "cli" | "chatgpt";
  readonly environmentLabel: string;
  readonly onChange: (value: "cli" | "chatgpt") => void;
}) {
  const gt = useGT();
  return (
    <ChoiceTileGroup label={gt`How to run Codex`} value={value} onValueChange={onChange}>
      <ChoiceTile
        value="cli"
        title={gt`Codex CLI`}
        detail={gt`Uses the Codex CLI on ${{ environment: environmentLabel }} and its sign-in.`}
      />
      <ChoiceTile
        value="chatgpt"
        title={gt`ChatGPT account`}
        detail={gt`T3 Code installs its own copy of Codex and signs it in with your browser.`}
      />
    </ChoiceTileGroup>
  );
}

function AgentLinks({ agent }: { readonly agent: AcpRegistrySearchAgent }) {
  const gt = useGT();
  return (
    <div className="flex shrink-0 flex-wrap justify-end gap-2">
      {agent.website ? (
        <Button
          size="sm"
          variant="outline"
          render={
            <a
              aria-label={gt`Open documentation for ${{ name: agent.name }} (${{ id: agent.id }})`}
              href={agent.website}
              rel="noreferrer"
              target="_blank"
            />
          }
        >
          <T>Docs</T>
        </Button>
      ) : null}
      {agent.repository ? (
        <Button
          size="sm"
          variant="outline"
          render={
            <a
              aria-label={gt`Open source for ${{ name: agent.name }} (${{ id: agent.id }})`}
              href={agent.repository}
              rel="noreferrer"
              target="_blank"
            />
          }
        >
          {gt({ context: "link to source code" })`Source`}
        </Button>
      ) : null}
    </div>
  );
}

interface AddProviderInstanceDialogProps {
  readonly open: boolean;
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly onOpenChange: (open: boolean) => void;
  readonly onCreated?: (instanceId: ProviderInstanceId, driver: ProviderDriverKind) => void;
  /** Opens at the agent search instead of the built-in providers. */
  readonly showMoreProviders?: boolean;
  /** False leaves out the choice to connect a ChatGPT account, as the Welcome page does. */
  readonly offerChatGptAccount?: boolean;
  /** False where `onCreated` opens the new provider's page, which has its own sign-in. */
  readonly signInAfterAdding?: boolean;
}

export function AddProviderInstanceDialog({
  open,
  environmentId,
  environmentLabel,
  onOpenChange,
  onCreated,
  showMoreProviders = false,
  offerChatGptAccount = true,
  signInAfterAdding = true,
}: AddProviderInstanceDialogProps) {
  const gt = useGT();
  const m = useMessages();
  const formId = useId();
  const settings = useEnvironmentSettings(environmentId);
  const secretSources = useSecretSources(environmentId);
  const persistProviderInstance = usePersistEnvironmentProviderInstanceMutation(environmentId);
  const canManageProviders = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const serverProviders = useAtomValue(providersIgnoringCheckedAtAtom(environmentId));
  // Drivers the administrator's policy leaves out are not offered at all.
  const managedPolicy = useManagedPolicy(environmentId);
  const options = PROVIDER_OPTIONS.filter((option) =>
    isManagedDriverAllowed(managedPolicy, option.driverKind),
  );
  const agentsAllowed = isManagedDriverAllowed(managedPolicy, ACP_DRIVER_KIND);
  const addedDrivers = new Set<string>(
    deriveProviderInstanceRows(settings, serverProviders).map((row) => row.driver),
  );

  const [step, setStep] = useState(0);
  const [choice, setChoice] = useState<Choice>(() => ({
    kind: "provider",
    driver: options[0]?.driverKind ?? CODEX_DRIVER_KIND,
  }));
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [codexAccount, setCodexAccount] = useState<"cli" | "chatgpt">("cli");
  const [addingChatGptAccount, setAddingChatGptAccount] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [attempted, setAttempted] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [created, setCreated] = useState<{
    readonly instanceId: ProviderInstanceId;
    readonly name: string;
  } | null>(null);

  const place = useSignInPlace(environmentId);
  const popupRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  // Closing doesn't stop a save on its way, so its result then goes to a toast.
  const closed = useRef(false);

  const registry = useAcpRegistrySearch(
    environmentId,
    agentsAllowed && step === 0 && !addingChatGptAccount,
  );
  const isPreparingAgent = registry.preparingId !== null;

  const key = choiceKey(choice);
  const driver = choice.kind === "provider" ? choice.driver : ACP_DRIVER_KIND;
  const definition = providerClients.get(driver) ?? ACP_DEFINITION;
  const draft = drafts[key] ?? newDraft(choice);
  const updateDraft = (patch: Partial<Draft>) => {
    setSaveError(null);
    setDrafts((existing) => ({
      ...existing,
      [key]: { ...(existing[key] ?? newDraft(choice)), ...patch },
    }));
  };

  const taken = takenProviderInstanceIds(settings);
  const suggestedLabel =
    choice.kind === "provider"
      ? defaultNewProviderName(driver, taken)
      : choice.kind === "agent"
        ? choice.agent.name
        : "";
  const label = draft.label ?? suggestedLabel;
  const instanceId = newProviderInstanceId(
    {
      driver,
      // The suggestion already carries the free number, which the ID would otherwise repeat.
      label: draft.label ?? (choice.kind === "provider" ? definition.label : suggestedLabel),
      instanceIdOverride: draft.instanceIdOverride,
    },
    taken,
  );
  const idProblem = newProviderInstanceIdProblem(instanceId, taken, m);
  const shownIdProblem = attempted || draft.instanceIdOverride !== null ? idProblem : null;
  const nameProblem =
    idProblem === null
      ? newProviderNameProblem({ driver, label }, ProviderInstanceId.make(instanceId), m)
      : label.trim() === ""
        ? gt`Enter a name.`
        : null;
  const shownNameProblem = attempted ? nameProblem : null;
  const requiredProblem =
    choice.kind === "command" || choice.kind === "agentId"
      ? acpManualProblems({ config: draft.config }).length === 0
        ? null
        : choice.kind === "command"
          ? gt`Enter the command that starts the agent.`
          : gt`Enter the agent's ID as the ACP Registry lists it, such as ${{ example: "devin" }}.`
      : null;

  // A policy that owns this driver's launch settings also rules out ChatGPT's own runtime.
  const driverLocks = managedInstanceLocks(managedPolicy, driver, m);
  const choosesCodexAccount =
    driver === CODEX_DRIVER_KIND &&
    offerChatGptAccount &&
    !driverLocks?.configKeys.has("setupMode");
  const usesChatGpt = choosesCodexAccount && codexAccount === "chatgpt";

  const close = () => {
    closed.current = true;
    onOpenChange(false);
  };

  const openDetails = (next: Choice) => {
    // Rendered before focusing: the name field exists only once the step shows.
    flushSync(() => {
      setChoice(next);
      if (choiceKey(next) !== key) {
        setAdvancedOpen(false);
        setAttempted(false);
      }
      setSaveError(null);
      setStep(1);
    });
    // From the top, so a narrow screen doesn't open past what comes before the name.
    formRef.current?.scrollIntoView({ block: "start" });
    nameRef.current?.focus({ preventScroll: true });
    nameRef.current?.select();
  };

  const goBack = () => {
    if (isSaving) return;
    flushSync(() => setStep(0));
    const chosen = choice.kind === "provider" ? choice.driver : null;
    (chosen === null
      ? searchRef.current
      : popupRef.current?.querySelector<HTMLElement>(`[data-provider-choice="${chosen}"]`)
    )?.focus();
  };

  const handleSave = async () => {
    if (!readEnvironmentScope(environmentId, AuthProvidersManageScope)) return;
    if (isSaving || created) return;
    if (usesChatGpt) {
      setAddingChatGptAccount(true);
      return;
    }
    const firstInvalid = () =>
      formRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]') ?? null;
    const hasProblem = idProblem !== null || nameProblem !== null || requiredProblem !== null;
    // A provider field keeps text it rejected to itself, so the page is asked for those.
    if (hasProblem || firstInvalid() !== null) {
      flushSync(() => {
        setAttempted(true);
        if (idProblem !== null || firstInvalid()?.closest("[data-advanced]")) setAdvancedOpen(true);
      });
      const requiredInput = formRef.current?.querySelector<HTMLElement>("[data-required] input");
      const target = nameProblem === null && requiredProblem !== null ? requiredInput : null;
      (target ?? firstInvalid())?.focus();
      return;
    }

    setIsSaving(true);
    setSaveError(null);
    const id = ProviderInstanceId.make(instanceId);
    const name = label.trim();
    const result = await persistProviderInstance({
      operation: "create",
      instanceId: id,
      instance: newProviderInstance({ ...draft, driver, label }),
    });
    setIsSaving(false);
    if (result._tag === "Failure") {
      const error = squashAtomCommandFailure(result);
      const message =
        error instanceof Error
          ? (thrownErrorMessage(error, m) ?? error.message)
          : gt`The settings update failed.`;
      if (closed.current) {
        toastManager.add({
          type: "error",
          title: gt`Could not add ${{ provider: name }}`,
          description: message,
        });
      } else {
        setSaveError(message);
      }
      return;
    }
    onCreated?.(id, driver);
    if (
      signInAfterAdding &&
      !closed.current &&
      (driver === CODEX_DRIVER_KIND || choice.kind === "agent" || choice.kind === "agentId")
    ) {
      setCreated({ instanceId: id, name });
      return;
    }
    toastManager.add({ type: "success", title: gt`${{ provider: name }} added` });
    if (!closed.current) close();
  };

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void handleSave();
  };
  // Fields that save on blur keep Enter to themselves. They have blurred by now, so once their text
  // is in the draft, Enter submits from them too.
  const handleFormKeyDown = (event: KeyboardEvent<HTMLFormElement>) => {
    const { target } = event;
    if (event.key !== "Enter" || !event.defaultPrevented || event.repeat) return;
    if (!(target instanceof HTMLInputElement) || !event.currentTarget.contains(target)) return;
    const form = event.currentTarget;
    flushSync(() => setSaveError(null));
    form.requestSubmit();
  };

  if (addingChatGptAccount) {
    return (
      <AddManagedCodexAccountDialog
        environmentId={environmentId}
        onClose={() => onOpenChange(false)}
        onAccountCreated={(id) => onCreated?.(id, CODEX_DRIVER_KIND)}
      />
    );
  }

  const choiceName =
    choice.kind === "provider"
      ? definition.label
      : choice.kind === "agent"
        ? choice.agent.name
        : choice.kind === "command"
          ? gt`Local command`
          : gt`Registry ID`;
  const managedFields = driverLocks && { keys: driverLocks.configKeys, reason: driverLocks.reason };
  const setConfig = (config: Record<string, unknown> | undefined) => updateDraft({ config });

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) close();
      }}
    >
      <WizardPopup
        ref={popupRef}
        size="wide"
        fixedHeight={
          step === 0 || created || advancedOpen || (choosesCodexAccount && !usesChatGpt)
            ? true
            : "short"
        }
        initialFocus={(openType) =>
          openType === "touch"
            ? popupRef.current
            : ((showMoreProviders ? searchRef.current : null) ?? true)
        }
      >
        {created ? (
          <>
            <WizardHeader title={gt`Sign in to ${{ provider: created.name }}`} />
            <ProviderWizardAuthenticationStep
              environmentId={environmentId}
              environmentLabel={environmentLabel}
              instanceId={created.instanceId}
              onFinish={close}
            />
          </>
        ) : (
          <>
            <WizardHeader
              title={step === 0 ? gt`Add provider` : gt`Add ${{ provider: choiceName }}`}
              identity={
                step === 0 ? undefined : (
                  // The dialog's title says the same to a screen reader.
                  <div aria-hidden className="flex min-w-0 items-center gap-3">
                    <span className="flex size-10 shrink-0 items-center justify-center rounded-lg border border-border/60">
                      <ProviderTitleIcon
                        instance={{
                          driver,
                          config: draft.config,
                        }}
                      />
                    </span>
                    <span dir="auto" className="min-w-0 truncate text-lg font-semibold">
                      {gt`Add ${{ provider: choiceName }}`}
                    </span>
                  </div>
                )
              }
              description={
                place === null ? undefined : (
                  <T>
                    It runs on <Var>{place}</Var>.
                  </T>
                )
              }
            />

            <WizardPanel>
              {step === 0 ? (
                <div className="grid gap-6">
                  {options.length > 0 ? (
                    <ProviderOptionGrid
                      options={options}
                      added={addedDrivers}
                      disabled={isPreparingAgent}
                      onChoose={(next) => openDetails({ kind: "provider", driver: next })}
                    />
                  ) : null}
                  {agentsAllowed ? (
                    <AcpRegistrySearchStep
                      environmentId={environmentId}
                      registry={registry}
                      providerInstances={settings.providerInstances}
                      onPrepared={(agent) => openDetails({ kind: "agent", agent })}
                      onManualConfiguration={() => openDetails({ kind: "agentId" })}
                      onLocalConfiguration={() => openDetails({ kind: "command" })}
                      searchInputRef={searchRef}
                    />
                  ) : null}
                </div>
              ) : null}

              {/* Stays mounted behind step one, so Back loses nothing, not even unfinished rows. */}
              <form
                key={key}
                id={formId}
                ref={formRef}
                noValidate
                className={cn("grid scroll-mt-5 gap-5", step === 0 && "hidden")}
                onSubmit={handleSubmit}
                onKeyDown={handleFormKeyDown}
              >
                {choice.kind === "agent" ? (
                  <div className="flex items-center justify-between gap-3">
                    <p className="min-w-0 text-xs text-muted-foreground [overflow-wrap:anywhere]">
                      <T>
                        Version <Var>{choice.agent.version}</Var>
                      </T>
                    </p>
                    <AgentLinks agent={choice.agent} />
                  </div>
                ) : null}
                {choosesCodexAccount ? (
                  <CodexAccountChoice
                    value={codexAccount}
                    environmentLabel={environmentLabel}
                    onChange={setCodexAccount}
                  />
                ) : null}
                <MultipleAccountsNote environmentId={environmentId} driver={driver} />

                {usesChatGpt ? null : (
                  <>
                    <div className="grid items-stretch gap-5 sm:grid-cols-[17rem_minmax(0,1fr)] sm:gap-7">
                      <NewProviderPreview
                        environmentId={environmentId}
                        driver={driver}
                        instanceId={instanceId}
                        name={label.trim() || choiceName}
                        brand={choiceName}
                        accentColor={draft.accentColor}
                        agentId={choice.kind === "agent" ? choice.agent.id : undefined}
                        iconUrl={
                          choice.kind === "agent" ? (choice.agent.icon ?? undefined) : undefined
                        }
                      />
                      <div className="flex min-w-0 flex-col gap-5 max-sm:order-first sm:justify-center sm:pb-6">
                        <div className="grid gap-1.5">
                          <Label htmlFor="add-provider-label">
                            {gt({ context: "noun, display name" })`Name`}
                          </Label>
                          <Input
                            ref={nameRef}
                            id="add-provider-label"
                            aria-describedby={
                              shownNameProblem
                                ? "add-provider-label-error"
                                : "add-provider-label-help"
                            }
                            aria-invalid={shownNameProblem !== null}
                            placeholder={gt`e.g. Work`}
                            value={label}
                            onChange={(event) => updateDraft({ label: event.target.value })}
                          />
                          {shownNameProblem ? (
                            <p
                              id="add-provider-label-error"
                              role="alert"
                              className="text-xs text-destructive"
                            >
                              {shownNameProblem}
                            </p>
                          ) : null}
                        </div>
                        <div className="grid gap-2">
                          <span className="text-sm font-medium">
                            <T>Color</T>
                          </span>
                          <ProviderAccentColorPicker
                            displayName={label || definition.label}
                            value={draft.accentColor || undefined}
                            onCommit={(accentColor) => updateDraft({ accentColor })}
                            layout="swatches"
                          />
                        </div>
                        <p id="add-provider-label-help" className="text-xs text-muted-foreground">
                          <T>The name and color tell this account apart in the model picker.</T>
                        </p>
                      </div>
                    </div>
                    {choice.kind === "command" || choice.kind === "agentId" ? (
                      <div>
                        <SettingsGroup data-required>
                          <ProviderSettingsForm
                            definition={choice.kind === "command" ? ACP_COMMAND_FORM : ACP_ID_FORM}
                            value={draft.config}
                            idPrefix={`add-provider-${key}`}
                            onChange={setConfig}
                            environmentId={environmentId}
                          />
                        </SettingsGroup>
                        {attempted && requiredProblem ? (
                          <p role="alert" className="text-xs text-destructive">
                            {requiredProblem}
                          </p>
                        ) : null}
                      </div>
                    ) : null}

                    <div className="border-t border-border/60 pt-3">
                      <Collapsible
                        data-advanced
                        open={advancedOpen}
                        onOpenChange={(next) => setAdvancedOpen(next)}
                      >
                        <CollapsibleTrigger
                          aria-describedby={`${formId}-advanced-help`}
                          className="flex cursor-pointer items-center gap-1.5 rounded-sm text-sm font-medium text-foreground outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                        >
                          {gt({ context: "section of optional provider settings" })`Advanced`}
                          <ChevronRightIcon
                            aria-hidden
                            className={cn(
                              "size-3.5 shrink-0 text-muted-foreground transition-transform duration-150 motion-reduce:transition-none",
                              advancedOpen && "rotate-90",
                            )}
                          />
                        </CollapsibleTrigger>
                        <p
                          id={`${formId}-advanced-help`}
                          className="mt-0.5 text-xs text-muted-foreground"
                        >
                          <T>Optional. The defaults work for most setups.</T>
                        </p>
                        {/* WizardPanel already animates its height, so the fold opens without its own. */}
                        <CollapsiblePanel animate={false} keepMounted>
                          <SettingsGroup className="mt-2">
                            <SettingsRow
                              title={
                                <label htmlFor="add-provider-instance-id">
                                  <T>Instance ID</T>
                                </label>
                              }
                              description={
                                <span id="add-provider-instance-id-description">
                                  <T>
                                    How settings files refer to this provider. It can't be changed
                                    later.
                                  </T>
                                </span>
                              }
                              status={
                                shownIdProblem ? (
                                  <span
                                    id="add-provider-instance-id-error"
                                    role="alert"
                                    className="text-destructive"
                                  >
                                    {shownIdProblem}
                                  </span>
                                ) : undefined
                              }
                              control={
                                <Input
                                  dir="ltr"
                                  id="add-provider-instance-id"
                                  aria-describedby={
                                    shownIdProblem
                                      ? "add-provider-instance-id-description add-provider-instance-id-error"
                                      : "add-provider-instance-id-description"
                                  }
                                  aria-invalid={shownIdProblem !== null}
                                  size="sm"
                                  className="w-full @min-[32rem]/settings-row:w-52"
                                  spellCheck={false}
                                  value={instanceId}
                                  onChange={(event) =>
                                    updateDraft({ instanceIdOverride: event.target.value })
                                  }
                                />
                              }
                            />
                            {choice.kind === "provider" &&
                            deriveProviderSettingsFields(definition, undefined, m).length > 0 ? (
                              <ProviderSettingsForm
                                definition={definition}
                                value={draft.config}
                                idPrefix={`add-provider-${key}`}
                                onChange={setConfig}
                                managed={managedFields}
                                environmentId={environmentId}
                              />
                            ) : null}
                            {choice.kind === "agentId" ? (
                              <ProviderSettingsForm
                                definition={ACP_ID_ADVANCED_FORM}
                                value={draft.config}
                                idPrefix={`add-provider-${key}`}
                                onChange={setConfig}
                                environmentId={environmentId}
                              />
                            ) : null}
                            {choice.kind === "command" ? (
                              <ProviderEnvironmentSection
                                environment={draft.environment}
                                onChange={(environment) => updateDraft({ environment })}
                                secretSources={secretSources}
                                environmentId={environmentId}
                              />
                            ) : null}
                          </SettingsGroup>
                        </CollapsiblePanel>
                      </Collapsible>
                    </div>
                  </>
                )}
              </form>
            </WizardPanel>

            {saveError !== null || !canManageProviders ? (
              <div className="px-6 pt-4">
                {saveError !== null ? (
                  <SettingsNote tone="danger">{saveError}</SettingsNote>
                ) : (
                  <SettingsNote>
                    {gt`This session can view providers but can't change their settings.`}
                  </SettingsNote>
                )}
              </div>
            ) : null}
            <WizardFooter>
              <Button
                size="sm"
                variant="ghost"
                disabled={isSaving}
                onClick={step === 0 ? close : goBack}
              >
                {step === 0 ? gt`Cancel` : gt`Back`}
              </Button>
              {step === 1 ? (
                <Button
                  key="add"
                  type="submit"
                  form={formId}
                  size="sm"
                  disabled={isSaving || !canManageProviders}
                >
                  {isSaving ? (
                    <>
                      <Spinner aria-hidden />
                      <T>Adding…</T>
                    </>
                  ) : usesChatGpt ? (
                    <T>Continue</T>
                  ) : (
                    <T>Add provider</T>
                  )}
                </Button>
              ) : null}
            </WizardFooter>
          </>
        )}
      </WizardPopup>
    </Dialog>
  );
}
