import { useAtomValue } from "@effect/atom-react";
import { Radio as RadioPrimitive } from "@base-ui/react/radio";
import { acpRegistryAgentConfig } from "@t3tools/client-runtime/acp-agents";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  acpManualProblems,
  defaultNewProviderName,
  holdsClaudeAccount,
  NEW_PROVIDER_DEFINITIONS,
  newClaudeAccountConfig,
  newProviderInstance,
  newProviderInstanceId,
  newProviderInstanceIdProblem,
  newProviderNameProblem,
  takenProviderInstanceIds,
  withoutGeneratedClaudeFolder,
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
import { AlertTriangleIcon, CheckIcon, ChevronRightIcon, ExternalLinkIcon } from "lucide-react";
import { type FormEvent, type KeyboardEvent, useEffect, useId, useRef, useState } from "react";
import { flushSync } from "react-dom";

import {
  useEnvironmentSettings,
  usePersistEnvironmentProviderInstanceMutation,
} from "../../hooks/useSettings";
import { cn, randomUUID } from "../../lib/utils";
import { useManagedPolicy } from "../../state/managedPolicy";
import { providersIgnoringCheckedAtAtom } from "../../state/server";
import { readEnvironmentScope, useEnvironmentScope } from "../../state/session";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "../ui/alert";
import { Badge } from "../ui/badge";
import { Button, InlineButton } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { Dialog } from "../ui/dialog";
import { Input } from "../ui/input";
import { RadioGroup } from "../ui/radio-group";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import { WizardFooter, WizardHeader, WizardPanel, WizardPopup, WizardSteps } from "../ui/wizard";
import { AcpRegistrySearchStep, useAcpRegistrySearch } from "./AcpRegistrySearchStep";
import { AddManagedCodexAccountDialog } from "./CodexSetupSection";
import { MultipleAccountsNote } from "./MultipleAccountsNote";
import { ProviderAccentColorPicker } from "./ProviderAccentColorPicker";
import { providerClients } from "./providerDriverMeta";
import { ProviderEnvironmentSection } from "./ProviderEnvironmentSection";
import { ProviderSettingsForm } from "./ProviderSettingsForm";
import { ProviderWizardAuthenticationStep } from "./ProviderWizardAuthenticationStep";
import { useSecretSources } from "./SecretSourceInput";
import { SettingsGroup } from "./SettingsGroup";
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
  value,
  disabled,
  onValueChange,
}: {
  readonly options: ReadonlyArray<ProviderClientDefinition>;
  readonly added: ReadonlySet<string>;
  readonly value: ProviderDriverKind | null;
  readonly disabled: boolean;
  readonly onValueChange: (value: string) => void;
}) {
  const gt = useGT();
  return (
    <RadioGroup
      aria-label={gt({ context: "wizard step" })`Provider`}
      disabled={disabled}
      value={value}
      onValueChange={(next) => {
        if (next !== null) onValueChange(next);
      }}
      className="grid grid-cols-1 sm:grid-cols-2"
    >
      {options.map((option) => (
        <RadioPrimitive.Root
          key={option.driverKind}
          value={option.driverKind}
          className="relative flex min-h-11 cursor-pointer items-center gap-3 rounded-lg bg-card px-3 py-2 text-left text-muted-foreground outline-none ring-1 ring-black/5 hover:bg-muted focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-checked:bg-primary/8 data-checked:text-foreground data-checked:ring-2 data-checked:ring-inset data-checked:ring-primary data-checked:hover:bg-primary/8 dark:bg-white/3 dark:ring-white/5 dark:hover:bg-white/5 dark:data-checked:bg-primary/15 dark:data-checked:ring-primary dark:data-checked:hover:bg-primary/15"
        >
          <ProviderInstanceIcon
            driverKind={option.driverKind}
            displayName={option.label}
            iconClassName="size-4"
          />
          <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">
            {option.label}
          </span>
          {option.badgeLabel ? (
            <Badge variant="warning" size="sm">
              {option.badgeLabel}
            </Badge>
          ) : null}
          {added.has(option.driverKind) ? (
            <span className="text-xs text-muted-foreground">
              {gt({ context: "provider is already set up" })`Added`}
            </span>
          ) : null}
          <RadioPrimitive.Indicator
            className="grid size-5 shrink-0 place-items-center rounded-full bg-primary text-primary-foreground"
            aria-hidden
          >
            <CheckIcon className="size-3.5 shrink-0" />
          </RadioPrimitive.Indicator>
        </RadioPrimitive.Root>
      ))}
    </RadioGroup>
  );
}

/** Codex runs on the CLI. The ChatGPT connection stays reachable, as the limited choice it is. */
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
  return value === "cli" ? (
    <p className="text-xs text-muted-foreground">
      {gt`Uses the Codex CLI on ${{ environment: environmentLabel }} and its sign-in.`}{" "}
      <InlineButton onClick={() => onChange("chatgpt")}>
        <T>Connect a ChatGPT account instead</T>
      </InlineButton>
    </p>
  ) : (
    <Alert variant="warning" role="note">
      <AlertTriangleIcon />
      <AlertTitle>
        <span className="text-foreground">
          <T>Use Codex CLI instead</T>
        </span>
      </AlertTitle>
      <AlertDescription>
        <p className="text-muted-foreground">
          <T>
            With a ChatGPT account, T3 Code installs its own copy of Codex and signs it in with your
            browser.
          </T>
        </p>
      </AlertDescription>
      <AlertAction>
        <Button size="xs" variant="outline" onClick={() => onChange("cli")}>
          <T>Use the Codex CLI</T>
        </Button>
      </AlertAction>
    </Alert>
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
          <ExternalLinkIcon aria-hidden />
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
          <ExternalLinkIcon aria-hidden />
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
    driver:
      (options.find((option) => !addedDrivers.has(option.driverKind)) ?? options[0])?.driverKind ??
      CODEX_DRIVER_KIND,
  }));
  // The tile Back returns to after an agent was opened from the list below the tiles.
  const [selectedDriver, setSelectedDriver] = useState(
    choice.kind === "provider" ? choice.driver : CODEX_DRIVER_KIND,
  );
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [claudeAccountId, setClaudeAccountId] = useState(randomUUID);
  const [unconfirmedClaude, setUnconfirmedClaude] = useState<ProviderInstanceId | null>(null);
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

  const changeInstanceId = (instanceIdOverride: string) => {
    if (driver === "claudeAgent" && unconfirmedClaude && instanceIdOverride !== unconfirmedClaude) {
      setUnconfirmedClaude(null);
      setClaudeAccountId(randomUUID());
      updateDraft({
        instanceIdOverride,
        config: withoutGeneratedClaudeFolder(draft.config, claudeAccountId),
      });
    } else {
      updateDraft({ instanceIdOverride });
    }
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
      // The server rejects a second create under this ID, even before settings catch up.
      instanceIdOverride:
        (driver === "claudeAgent" ? unconfirmedClaude : null) ?? draft.instanceIdOverride,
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

  const driverLocks = managedInstanceLocks(managedPolicy, driver, m);
  const homeLocked = driverLocks?.configKeys.has("homePath");
  const config =
    driver === "claudeAgent"
      ? newClaudeAccountConfig(claudeAccountId, draft.config, homeLocked)
      : draft.config;
  // A policy that owns this driver's launch settings also rules out ChatGPT's own runtime.
  const choosesCodexAccount =
    driver === CODEX_DRIVER_KIND &&
    offerChatGptAccount &&
    !driverLocks?.configKeys.has("setupMode");
  const usesChatGpt = choosesCodexAccount && codexAccount === "chatgpt";

  const confirmed =
    unconfirmedClaude &&
    !isSaving &&
    driver === "claudeAgent" &&
    step === 1 &&
    holdsClaudeAccount(settings.providerInstances[unconfirmedClaude], claudeAccountId)
      ? unconfirmedClaude
      : null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a settings push can confirm a create whose reply was lost
  useEffect(() => {
    if (!confirmed || closed.current) return;
    closed.current = true;
    onCreated?.(confirmed, driver);
    onOpenChange(false);
  }, [confirmed, driver, onCreated, onOpenChange]);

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
    setStep(0);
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
    const instance = newProviderInstance({ ...draft, driver, label, config });
    const result = await persistProviderInstance({ operation: "create", instanceId: id, instance });
    setIsSaving(false);
    if (result._tag === "Failure") {
      if (holdsClaudeAccount(instance, claudeAccountId)) {
        setUnconfirmedClaude(id);
      }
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
  const setConfig = (next: Record<string, unknown> | undefined) => {
    // The form omits cleared fields. Remember an explicit choice to share the CLI default.
    const cleared = driver === "claudeAgent" && !homeLocked && next?.homePath === undefined;
    updateDraft({ config: cleared ? { ...next, homePath: "" } : next });
  };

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
        initialFocus={(openType) =>
          openType === "touch"
            ? popupRef.current
            : ((showMoreProviders
                ? searchRef.current
                : popupRef.current?.querySelector<HTMLElement>('[role="radio"][data-checked]')) ??
              true)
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
              title={gt`Add provider`}
              description={
                <T>
                  Add an account or configure a provider on <Var>{environmentLabel}</Var>.
                </T>
              }
            >
              <WizardSteps
                steps={[
                  gt({ context: "wizard step" })`Provider`,
                  gt({ context: "wizard step" })`Details`,
                ]}
                currentStep={step}
                summaries={[choiceName, null]}
                showSummaries
                isStepDisabled={(index) =>
                  isSaving || isPreparingAgent || (index === 1 && options.length === 0)
                }
                onStepChange={(next) => {
                  if (next === step) return;
                  if (next === 0) goBack();
                  else openDetails({ kind: "provider", driver: selectedDriver });
                }}
              />
            </WizardHeader>

            <WizardPanel>
              {step === 0 ? (
                <div className="grid gap-6">
                  {options.length > 0 ? (
                    <ProviderOptionGrid
                      options={options}
                      added={addedDrivers}
                      value={selectedDriver}
                      disabled={isPreparingAgent}
                      onValueChange={(value) => setSelectedDriver(ProviderDriverKind.make(value))}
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
                className={cn("grid scroll-mt-5 gap-4", step === 0 && "hidden")}
                onSubmit={handleSubmit}
                onKeyDown={handleFormKeyDown}
              >
                {choice.kind === "agent" ? (
                  <div className="flex items-center justify-between gap-3">
                    <div className="min-w-0">
                      <p dir="auto" className="truncate text-sm font-medium text-foreground">
                        {choice.agent.name}
                      </p>
                      <p className="mt-0.5 text-xs text-muted-foreground">
                        <T>
                          Version <Var>{choice.agent.version}</Var>
                        </T>
                      </p>
                    </div>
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
                    <SettingsGroup>
                      <SettingsRow
                        title={
                          <label htmlFor="add-provider-label">
                            {gt({ context: "noun, display name" })`Name`}
                          </label>
                        }
                        status={
                          shownNameProblem ? (
                            <span
                              id="add-provider-label-error"
                              role="alert"
                              className="text-destructive"
                            >
                              {shownNameProblem}
                            </span>
                          ) : undefined
                        }
                        control={
                          <Input
                            ref={nameRef}
                            id="add-provider-label"
                            aria-describedby={
                              shownNameProblem ? "add-provider-label-error" : undefined
                            }
                            aria-invalid={shownNameProblem !== null}
                            size="sm"
                            className="w-full @min-[32rem]/settings-row:w-56"
                            placeholder={gt`e.g. Work`}
                            value={label}
                            onChange={(event) => updateDraft({ label: event.target.value })}
                          />
                        }
                      />
                      {choice.kind === "command" || choice.kind === "agentId" ? (
                        // The problem goes under the command, above its arguments.
                        <div
                          data-required
                          className="flex flex-col [&>[data-slot=settings-row]:nth-child(2)]:order-2 [&>[data-slot=settings-row]:nth-child(2)]:border-t [&>[data-slot=settings-row]:nth-child(2)]:border-border/50"
                        >
                          <ProviderSettingsForm
                            definition={choice.kind === "command" ? ACP_COMMAND_FORM : ACP_ID_FORM}
                            value={draft.config}
                            idPrefix={`add-provider-${key}`}
                            onChange={setConfig}
                            environmentId={environmentId}
                          />
                          {attempted && requiredProblem ? (
                            <p
                              role="alert"
                              className="order-1 px-3 pb-3 text-xs text-destructive sm:px-4"
                            >
                              {requiredProblem}
                            </p>
                          ) : null}
                        </div>
                      ) : null}
                      <SettingsRow
                        title={gt`Accent color`}
                        description={gt`Optional marker shown in the picker.`}
                        control={
                          <ProviderAccentColorPicker
                            displayName={label || definition.label}
                            value={draft.accentColor || undefined}
                            onCommit={(accentColor) => updateDraft({ accentColor })}
                            layout="inline"
                          />
                        }
                      />
                    </SettingsGroup>

                    <Collapsible
                      data-advanced
                      open={advancedOpen}
                      onOpenChange={(next) => setAdvancedOpen(next)}
                    >
                      <CollapsibleTrigger
                        render={<Button size="sm" variant="ghost" className="w-fit" />}
                      >
                        <ChevronRightIcon
                          aria-hidden
                          className={cn("transition-transform", advancedOpen && "rotate-90")}
                        />
                        {gt({ context: "section of optional provider settings" })`Advanced`}
                      </CollapsibleTrigger>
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
                                className="w-full @min-[32rem]/settings-row:w-56"
                                spellCheck={false}
                                value={instanceId}
                                disabled={isSaving && driver === "claudeAgent"}
                                onChange={(event) => changeInstanceId(event.target.value)}
                              />
                            }
                          />
                          {choice.kind === "provider" &&
                          deriveProviderSettingsFields(definition, undefined, m).length > 0 ? (
                            <ProviderSettingsForm
                              definition={definition}
                              value={config}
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
                  </>
                )}
              </form>
            </WizardPanel>

            {saveError !== null || !canManageProviders ? (
              <div className="px-6 pt-4">
                {saveError !== null ? (
                  <Alert variant="error">
                    <AlertDescription>{saveError}</AlertDescription>
                  </Alert>
                ) : (
                  <Alert variant="info" role="note">
                    <AlertDescription>
                      {gt`This session can view providers but can't change their settings.`}
                    </AlertDescription>
                  </Alert>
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
              ) : options.length > 0 ? (
                <Button
                  key="next"
                  size="sm"
                  disabled={isPreparingAgent}
                  onClick={() => openDetails({ kind: "provider", driver: selectedDriver })}
                >
                  <T>Next</T>
                </Button>
              ) : null}
            </WizardFooter>
          </>
        )}
      </WizardPopup>
    </Dialog>
  );
}
