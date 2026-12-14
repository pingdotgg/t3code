import {
  AuthProvidersManageScope,
  ContextAgentAccountCommand,
  ContextAgentAccountCommandResult,
  type ContextAgentAccountProvider,
  type ContextAgentAccounts,
  ContextAgentAccountsUpdate,
  type ContextAgentDefaultModelChoice,
  type ContextAgentDiscoveredModel,
  type ContextAgentEndpoint,
  type ContextAgentEndpointModel,
  type ContextAgentEndpointModelInput,
  type ContextAgentSubscription,
  type EnvironmentId,
  type ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import * as Data from "effect/Data";
import { AsyncResult } from "effect/reactivity";
import { msg, T, useGT } from "gt-react";
import { type ReactNode, useState } from "react";

import { m } from "../../i18n/messages";
import { ensureLocalApi } from "../../localApi";
import { contextAgentSettingsEnvironment } from "../../state/contextAgentSettings";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Spinner } from "../ui/spinner";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import {
  type AccountSignIn,
  SignInProgress,
  type Subscription,
  useAccountSignIn,
} from "./ContextAgentAccountSignIn";
import { modelChoiceKey, modelChoiceLabel, SUBSCRIPTION_NAMES } from "./contextAgentModelChoices";
import { toastCommandFailure } from "./contextAgentSettingsControls";
import { SettingsRow, SettingsSection } from "./settingsLayout";

const isUnreachable = ContextAgentAccountsUpdate.guards.Unreachable;
const isUnknownInstance = ContextAgentAccountsUpdate.guards.UnknownInstance;

/** Runs one account command; a failure is told in a toast and answers null. */
type RunCommand = (
  command: ContextAgentAccountCommand,
  failureTitle: string,
) => Promise<ContextAgentAccountCommandResult | null>;

interface Controls {
  readonly run: RunCommand;
  /** No command can be sent: one is under way, or the user may not change providers. */
  readonly disabled: boolean;
}

/**
 * The accounts of the context-agent app this provider instance runs on: its subscription
 * accounts, its OpenAI-compatible endpoints with their models, and its default model. The app
 * keeps all of them. A subscription account is added through the provider's sign-in, which its
 * group starts and follows; an endpoint by its address and key.
 */
export function ContextAgentAccountsSection(props: {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  readonly readOnly: boolean;
  readonly enabled?: boolean;
  readonly provider?: ServerProvider | undefined;
}) {
  const gt = useGT();
  const canManage = useEnvironmentScope(props.environmentId, AuthProvidersManageScope);
  const enabled = props.enabled ?? true;
  const query = useEnvironmentQuery(
    canManage && enabled
      ? contextAgentSettingsEnvironment.accounts({
          environmentId: props.environmentId,
          input: { instanceId: props.instanceId },
        })
      : null,
  );
  const send = useAtomCommand(contextAgentSettingsEnvironment.accountCommand, {
    reportFailure: false,
  });
  const [pending, setPending] = useState(false);
  if (!canManage) return null;

  const run: RunCommand = async (command, failureTitle) => {
    setPending(true);
    const result = await send({
      environmentId: props.environmentId,
      input: { instanceId: props.instanceId, command },
    });
    setPending(false);
    toastCommandFailure(result, failureTitle);
    return AsyncResult.isSuccess(result) ? result.value : null;
  };
  const controls: Controls = { run, disabled: props.readOnly || pending };

  const update = query.data;
  const isPreparingEngine =
    props.provider !== undefined &&
    !props.provider.installed &&
    props.provider.status === "warning";
  const body: ReactNode = !enabled ? (
    <Notice>
      <T>
        Enable this provider to automatically download and start the context-agent engine, then
        connect a ChatGPT, Claude, or OpenAI-compatible account.
      </T>
    </Notice>
  ) : (update === null || isUnreachable(update)) && isPreparingEngine ? (
    <Notice>
      <Spinner size="sm" />
      <span>{props.provider?.message ?? gt`Preparing the context-agent engine…`}</span>
    </Notice>
  ) : update === null ? (
    <Notice>
      {query.error === null ? (
        <>
          <Spinner size="sm" />
          <T>Reading the context-agent app's accounts…</T>
        </>
      ) : (
        <T>Could not read the context-agent app's accounts.</T>
      )}
    </Notice>
  ) : isUnreachable(update) ? (
    <Notice>
      <T>
        The context-agent app did not answer or could not list its accounts. Check that it is
        running; this list follows it once it answers.
      </T>
    </Notice>
  ) : isUnknownInstance(update) ? null : (
    <AccountsBody
      environmentId={props.environmentId}
      instanceId={props.instanceId}
      accounts={update.accounts}
      controls={controls}
    />
  );
  if (body === null) return null;
  return (
    <SettingsSection
      title={gt({ context: "context-agent app accounts" })`Accounts`}
      headerAction={
        <Button
          size="xs"
          variant="outline"
          render={
            <Link to="/settings/context-agent/goals" search={{ instanceId: props.instanceId }} />
          }
        >
          <T>Open app settings</T>
        </Button>
      }
    >
      {body}
    </SettingsSection>
  );
}

function Notice(props: { readonly children: ReactNode }) {
  return (
    <div className="flex items-center gap-2 px-3 py-3 text-xs text-muted-foreground sm:px-4">
      {props.children}
    </div>
  );
}

function AccountsBody(props: {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  readonly accounts: ContextAgentAccounts;
  readonly controls: Controls;
}) {
  const signIn = useAccountSignIn(props);
  // A sign-in this page did not start, as one under way when it opened, shows under the first
  // group, where it can still be finished or cancelled.
  const signInUnder: Subscription | null =
    signIn.startedBy ??
    (signIn.active ? (props.accounts.subscriptions[0]?.provider ?? null) : null);
  return (
    <>
      {props.accounts.defaultModelChoices.length === 0 ? (
        <div className="border-b border-border/60 bg-muted/25 px-3 py-2.5 text-xs text-muted-foreground sm:px-4">
          <T>
            No models are connected yet. Add a ChatGPT or Claude account to sign in with your
            browser, or add an OpenAI-compatible endpoint (such as Ollama, vLLM, or LiteLLM) and
            register a model.
          </T>
        </div>
      ) : null}
      <DefaultModelRow accounts={props.accounts} controls={props.controls} />
      {props.accounts.subscriptions.map((subscription) => (
        <SubscriptionAccounts
          key={subscription.provider}
          subscription={subscription}
          controls={props.controls}
          signIn={signIn}
          signInHere={signInUnder === subscription.provider}
        />
      ))}
      <EndpointList endpoints={props.accounts.endpoints} controls={props.controls} />
    </>
  );
}

function DefaultModelRow(props: {
  readonly accounts: ContextAgentAccounts;
  readonly controls: Controls;
}) {
  const gt = useGT();
  const { defaultModel, defaultModelChoices, endpoints } = props.accounts;
  const current =
    defaultModel === null
      ? undefined
      : defaultModelChoices.find(
          (choice) => modelChoiceKey(choice) === modelChoiceKey(defaultModel),
        );
  const choiceLabel = (choice: ContextAgentDefaultModelChoice) =>
    modelChoiceLabel(choice, endpoints);
  const select = (choice: ContextAgentDefaultModelChoice, reasoningEffort: string) =>
    void props.controls.run(
      ContextAgentAccountCommand.cases.SelectDefaultModel.make({
        provider: choice.provider,
        endpointId: choice.endpointId,
        model: choice.model,
        reasoningEffort,
      }),
      gt`Could not change the default model`,
    );
  return (
    <SettingsRow
      title={gt`Default model`}
      description={gt`The model the context-agent app runs when a client names none, such as Zed or the command line.`}
      control={
        <div className="flex w-full flex-col gap-2 @min-[32rem]/settings-row:w-64">
          <Select
            value={current === undefined ? "" : modelChoiceKey(current)}
            disabled={props.controls.disabled || defaultModelChoices.length === 0}
            onValueChange={(value) => {
              const choice = defaultModelChoices.find(
                (candidate) => modelChoiceKey(candidate) === value,
              );
              // Choosing the model already set changes nothing, so it sends nothing.
              if (choice !== undefined && choice !== current)
                select(choice, choice.defaultReasoningEffort);
            }}
          >
            <SelectTrigger aria-label={gt`Default model`} className="w-full" size="sm">
              <SelectValue>
                {current !== undefined
                  ? choiceLabel(current)
                  : (defaultModel?.model ?? gt`Not chosen`)}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup>
              {defaultModelChoices.map((choice) => (
                <SelectItem key={modelChoiceKey(choice)} value={modelChoiceKey(choice)}>
                  {choiceLabel(choice)}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
          {current !== undefined && current.reasoningEfforts.length > 0 ? (
            <Select
              value={defaultModel?.reasoningEffort ?? ""}
              disabled={props.controls.disabled}
              onValueChange={(value) => {
                if (value !== null && value !== defaultModel?.reasoningEffort)
                  select(current, value);
              }}
            >
              <SelectTrigger
                aria-label={gt`Default model's reasoning effort`}
                className="w-full"
                size="sm"
              >
                <SelectValue>{defaultModel?.reasoningEffort}</SelectValue>
              </SelectTrigger>
              <SelectPopup>
                {current.reasoningEfforts.map((effort) => (
                  <SelectItem key={effort} value={effort}>
                    {effort}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          ) : null}
        </div>
      }
    />
  );
}

/** A name being changed in place, with the save and cancel it ends with. */
function RenameForm(props: {
  readonly label: string;
  readonly ariaLabel: string;
  readonly disabled: boolean;
  readonly onSave: (label: string) => Promise<boolean>;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const [label, setLabel] = useState(props.label);
  const save = async () => {
    if (await props.onSave(label.trim())) props.onClose();
  };
  return (
    <form
      className="flex min-w-0 flex-1 items-center gap-1"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      <Input
        size="sm"
        aria-label={props.ariaLabel}
        value={label}
        autoFocus
        disabled={props.disabled}
        onValueChange={setLabel}
      />
      <Button type="submit" size="xs" disabled={props.disabled || label.trim() === ""}>
        {gt({ context: "verb" })`Save`}
      </Button>
      <Button type="button" size="xs" variant="ghost-muted" onClick={props.onClose}>
        <T>Cancel</T>
      </Button>
    </form>
  );
}

/** Use, rename and remove: what every account and endpoint row offers. */
function AccountActions(props: {
  readonly provider: ContextAgentAccountProvider;
  readonly accountId: string;
  readonly label: string;
  readonly selected: boolean;
  readonly controls: Controls;
  readonly onRename: () => void;
  readonly children?: ReactNode;
}) {
  const gt = useGT();
  const remove = async () => {
    const confirmed = await ensureLocalApi().dialogs.confirm(
      gt`Remove "${{ label: props.label }}" from the context-agent app?`,
      { variant: "destructive" },
    );
    if (!confirmed) return;
    await props.controls.run(
      ContextAgentAccountCommand.cases.RemoveAccount.make({
        provider: props.provider,
        accountId: props.accountId,
      }),
      gt`Could not remove the account`,
    );
  };
  return (
    <div className="flex shrink-0 flex-wrap items-center justify-end gap-1">
      {props.selected ? null : (
        <Button
          type="button"
          size="xs"
          variant="outline"
          disabled={props.controls.disabled}
          onClick={() =>
            void props.controls.run(
              ContextAgentAccountCommand.cases.SelectAccount.make({
                provider: props.provider,
                accountId: props.accountId,
              }),
              gt`Could not switch accounts`,
            )
          }
        >
          {gt({ context: "verb, makes this account the one in use" })`Use`}
        </Button>
      )}
      {props.children}
      <Button
        type="button"
        size="xs"
        variant="ghost-muted"
        disabled={props.controls.disabled}
        onClick={props.onRename}
      >
        {gt`Rename`}
      </Button>
      <Button
        type="button"
        size="xs"
        variant="ghost-muted"
        disabled={props.controls.disabled}
        onClick={() => void remove()}
      >
        {gt`Remove`}
      </Button>
    </div>
  );
}

function InUse() {
  return (
    <Badge variant="success" size="sm">
      <T>In use</T>
    </Badge>
  );
}

function SubscriptionAccounts(props: {
  readonly subscription: ContextAgentSubscription;
  readonly controls: Controls;
  readonly signIn: AccountSignIn;
  /** The sign-in under way, or the one this page last started, belongs under this group. */
  readonly signInHere: boolean;
}) {
  const gt = useGT();
  const [renaming, setRenaming] = useState<string | null>(null);
  const { provider } = props.subscription;
  const name = SUBSCRIPTION_NAMES[provider];
  return (
    <SettingsRow
      title={gt`${{ name }} accounts`}
      description={
        props.subscription.accounts.length === 0
          ? gt`None yet. Add one to sign in to ${{ name }} in your browser.`
          : gt`${{ name }} runs use the account marked In use.`
      }
      control={
        <Button
          type="button"
          size="xs"
          variant="outline"
          aria-label={gt`Add a ${{ name }} account`}
          disabled={props.controls.disabled || props.signIn.busy || props.signIn.active}
          onClick={() => void props.signIn.start(provider)}
        >
          {gt({ context: "add a subscription account to the context-agent app" })`Add account`}
        </Button>
      }
    >
      {props.signInHere ? (
        <SignInProgress
          signIn={props.signIn}
          provider={provider}
          disabled={props.controls.disabled}
        />
      ) : null}
      {props.subscription.accounts.length > 0 ? (
        <div className="divide-y divide-border/60 border-y border-border/60">
          {props.subscription.accounts.map((account) => (
            <div
              key={account.id}
              role="group"
              aria-label={account.label}
              className="flex min-w-0 items-center justify-between gap-3 py-2"
            >
              {renaming === account.id ? (
                <RenameForm
                  label={account.label}
                  ariaLabel={gt`New name for ${{ label: account.label }}`}
                  disabled={props.controls.disabled}
                  onSave={async (label) =>
                    (await props.controls.run(
                      ContextAgentAccountCommand.cases.RenameAccount.make({
                        provider: props.subscription.provider,
                        accountId: account.id,
                        label,
                      }),
                      gt`Could not rename the account`,
                    )) !== null
                  }
                  onClose={() => setRenaming(null)}
                />
              ) : (
                <>
                  <div className="flex min-w-0 items-center gap-2">
                    <p className="truncate text-xs text-foreground">{account.label}</p>
                    {account.selected ? <InUse /> : null}
                  </div>
                  <AccountActions
                    provider={props.subscription.provider}
                    accountId={account.id}
                    label={account.label}
                    selected={account.selected}
                    controls={props.controls}
                    onRename={() => setRenaming(account.id)}
                  />
                </>
              )}
            </div>
          ))}
        </div>
      ) : null}
    </SettingsRow>
  );
}

function EndpointList(props: {
  readonly endpoints: ReadonlyArray<ContextAgentEndpoint>;
  readonly controls: Controls;
}) {
  const gt = useGT();
  const [adding, setAdding] = useState(false);
  return (
    <SettingsRow
      title={gt`OpenAI-compatible endpoints`}
      description={
        props.endpoints.length === 0
          ? gt`None yet. Add one by its address and key.`
          : gt`OpenAI-compatible runs use the endpoint marked In use.`
      }
      control={
        <Button
          type="button"
          size="xs"
          variant="outline"
          disabled={props.controls.disabled || adding}
          onClick={() => setAdding(true)}
        >
          <T>Add endpoint</T>
        </Button>
      }
    >
      {adding ? (
        <AddEndpointForm controls={props.controls} onClose={() => setAdding(false)} />
      ) : null}
      {props.endpoints.length > 0 ? (
        <div className="divide-y divide-border/60 border-y border-border/60">
          {props.endpoints.map((endpoint) => (
            <EndpointItem key={endpoint.id} endpoint={endpoint} controls={props.controls} />
          ))}
        </div>
      ) : null}
    </SettingsRow>
  );
}

type EndpointPanel = Data.TaggedEnum<{
  None: {};
  Rename: {};
  Connection: {};
  Model: { readonly model: ContextAgentEndpointModel | null };
}>;
const EndpointPanel = Data.taggedEnum<EndpointPanel>();
const isRenamePanel = EndpointPanel.$is("Rename");
const isConnectionPanel = EndpointPanel.$is("Connection");
const isModelPanel = EndpointPanel.$is("Model");

const NO_PANEL: EndpointPanel = EndpointPanel.None();

function EndpointItem(props: {
  readonly endpoint: ContextAgentEndpoint;
  readonly controls: Controls;
}) {
  const gt = useGT();
  const [panel, setPanel] = useState<EndpointPanel>(NO_PANEL);
  const { endpoint } = props;
  const close = () => setPanel(NO_PANEL);
  return (
    <div className="grid gap-2 py-2">
      <div
        role="group"
        aria-label={endpoint.label}
        className="flex min-w-0 items-center justify-between gap-3"
      >
        {isRenamePanel(panel) ? (
          <RenameForm
            label={endpoint.label}
            ariaLabel={gt`New name for ${{ label: endpoint.label }}`}
            disabled={props.controls.disabled}
            onSave={async (label) =>
              (await props.controls.run(
                ContextAgentAccountCommand.cases.RenameAccount.make({
                  provider: "openai-compatible",
                  accountId: endpoint.id,
                  label,
                }),
                gt`Could not rename the endpoint`,
              )) !== null
            }
            onClose={close}
          />
        ) : (
          <>
            <div className="min-w-0">
              <div className="flex min-w-0 items-center gap-2">
                <p className="truncate text-xs text-foreground">{endpoint.label}</p>
                {endpoint.selected ? <InUse /> : null}
              </div>
              <p className="truncate text-3xs text-muted-foreground">
                {endpoint.baseUrl} ·{" "}
                {endpoint.hasApiKey ? gt`Key saved` : gt({ context: "API key" })`No key`}
              </p>
            </div>
            <AccountActions
              provider="openai-compatible"
              accountId={endpoint.id}
              label={endpoint.label}
              selected={endpoint.selected}
              controls={props.controls}
              onRename={() => setPanel(EndpointPanel.Rename())}
            >
              <Button
                type="button"
                size="xs"
                variant="ghost-muted"
                disabled={props.controls.disabled}
                onClick={() => setPanel(EndpointPanel.Connection())}
              >
                {gt({ context: "an endpoint's address and key" })`Connection`}
              </Button>
            </AccountActions>
          </>
        )}
      </div>
      {isConnectionPanel(panel) ? (
        <ConnectionForm endpoint={endpoint} controls={props.controls} onClose={close} />
      ) : null}
      <div className="grid gap-1 ps-3">
        {endpoint.models.map((model) =>
          isModelPanel(panel) && panel.model?.id === model.id ? (
            <ModelForm
              key={model.id}
              endpointId={endpoint.id}
              model={model}
              controls={props.controls}
              onClose={close}
            />
          ) : (
            <ModelItem
              key={model.id}
              endpointId={endpoint.id}
              model={model}
              controls={props.controls}
              onEdit={() => setPanel(EndpointPanel.Model({ model }))}
            />
          ),
        )}
        {isModelPanel(panel) && panel.model === null ? (
          <ModelForm
            endpointId={endpoint.id}
            model={null}
            controls={props.controls}
            onClose={close}
          />
        ) : (
          <Button
            type="button"
            size="xs"
            variant="ghost-muted"
            className="w-fit"
            disabled={props.controls.disabled}
            onClick={() => setPanel(EndpointPanel.Model({ model: null }))}
          >
            <T>Add a model</T>
          </Button>
        )}
      </div>
    </div>
  );
}

function AddEndpointForm(props: { readonly controls: Controls; readonly onClose: () => void }) {
  const gt = useGT();
  const [label, setLabel] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [apiKey, setApiKey] = useState("");
  const add = async () => {
    const result = await props.controls.run(
      ContextAgentAccountCommand.cases.AddEndpoint.make({
        ...(label.trim() === "" ? {} : { label: label.trim() }),
        baseUrl: baseUrl.trim(),
        apiKey: apiKey === "" ? null : apiKey,
      }),
      gt`Could not add the endpoint`,
    );
    if (result !== null) props.onClose();
  };
  return (
    <form
      className="mb-2 grid gap-2 rounded-md border border-border/60 p-2"
      onSubmit={(event) => {
        event.preventDefault();
        void add();
      }}
    >
      <Input
        size="sm"
        aria-label={gt`New endpoint's name`}
        placeholder={gt`Name (the app names it when left empty)`}
        value={label}
        autoFocus
        disabled={props.controls.disabled}
        onValueChange={setLabel}
      />
      <Input
        size="sm"
        type="url"
        aria-label={gt`New endpoint's base URL`}
        placeholder="http://localhost:8080/v1"
        value={baseUrl}
        disabled={props.controls.disabled}
        onValueChange={setBaseUrl}
      />
      <Input
        size="sm"
        type="password"
        autoComplete="off"
        aria-label={gt`New endpoint's key`}
        placeholder={gt`Leave empty if the endpoint needs no key`}
        value={apiKey}
        disabled={props.controls.disabled}
        onValueChange={setApiKey}
      />
      <p className="text-3xs text-muted-foreground">
        <T>A key goes only to a context-agent app on this machine, and only into its keychain.</T>
      </p>
      <div className="flex items-center gap-1">
        <Button type="submit" size="xs" disabled={props.controls.disabled || baseUrl.trim() === ""}>
          {gt({ context: "verb, registers the endpoint" })`Add`}
        </Button>
        <Button type="button" size="xs" variant="ghost-muted" onClick={props.onClose}>
          <T>Cancel</T>
        </Button>
      </div>
    </form>
  );
}

function ConnectionForm(props: {
  readonly endpoint: ContextAgentEndpoint;
  readonly controls: Controls;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const [baseUrl, setBaseUrl] = useState(props.endpoint.baseUrl);
  const [apiKey, setApiKey] = useState("");
  const [removeKey, setRemoveKey] = useState(false);
  const save = async () => {
    const result = await props.controls.run(
      ContextAgentAccountCommand.cases.ConnectEndpoint.make({
        endpointId: props.endpoint.id,
        baseUrl: baseUrl.trim(),
        ...(removeKey ? { apiKey: null } : apiKey === "" ? {} : { apiKey }),
      }),
      gt`Could not save the connection`,
    );
    if (result !== null) props.onClose();
  };
  return (
    <form
      className="grid gap-2 rounded-md border border-border/60 p-2"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      <Input
        size="sm"
        type="url"
        aria-label={gt`Base URL of ${{ label: props.endpoint.label }}`}
        value={baseUrl}
        disabled={props.controls.disabled}
        onValueChange={setBaseUrl}
      />
      <Input
        size="sm"
        type="password"
        autoComplete="off"
        aria-label={gt`New key for ${{ label: props.endpoint.label }}`}
        placeholder={
          props.endpoint.hasApiKey
            ? gt`Leave empty to keep the saved key`
            : gt`Leave empty if the endpoint needs no key`
        }
        value={apiKey}
        disabled={props.controls.disabled || removeKey}
        onValueChange={setApiKey}
      />
      {props.endpoint.hasApiKey ? (
        <label className="flex items-center gap-2 text-xs text-muted-foreground">
          <Switch
            size="sm"
            checked={removeKey}
            disabled={props.controls.disabled}
            onCheckedChange={setRemoveKey}
          />
          <T>Remove the saved key</T>
        </label>
      ) : null}
      <p className="text-3xs text-muted-foreground">
        <T>A key goes only to a context-agent app on this machine, and only into its keychain.</T>
      </p>
      <div className="flex items-center gap-1">
        <Button type="submit" size="xs" disabled={props.controls.disabled || baseUrl.trim() === ""}>
          {gt({ context: "verb" })`Save`}
        </Button>
        <Button type="button" size="xs" variant="ghost-muted" onClick={props.onClose}>
          <T>Cancel</T>
        </Button>
      </div>
    </form>
  );
}

const effortsOf = (model: ContextAgentEndpointModel) =>
  model.userReasoning ?? model.publishedReasoning;

function ModelItem(props: {
  readonly endpointId: string;
  readonly model: ContextAgentEndpointModel;
  readonly controls: Controls;
  readonly onEdit: () => void;
}) {
  const gt = useGT();
  const { model } = props;
  const efforts = effortsOf(model);
  const details = [
    gt`${{ tokens: model.contextWindow.toLocaleString() }} token context`,
    model.toolCalling ? gt`tools` : gt`no tools`,
    ...(model.imageInput === true ? [gt`images`] : []),
    ...(efforts === undefined ? [] : [efforts.options.join("/")]),
  ];
  const remove = async () => {
    const confirmed = await ensureLocalApi().dialogs.confirm(
      gt`Remove the model "${{ model: model.id }}" from this endpoint?`,
      { variant: "destructive" },
    );
    if (!confirmed) return;
    await props.controls.run(
      ContextAgentAccountCommand.cases.RemoveEndpointModel.make({
        endpointId: props.endpointId,
        modelId: model.id,
      }),
      gt`Could not remove the model`,
    );
  };
  const test = async () => {
    const result = await props.controls.run(
      ContextAgentAccountCommand.cases.TestEndpointModel.make({
        endpointId: props.endpointId,
        modelId: model.id,
      }),
      gt`The model did not answer`,
    );
    if (result !== null) toastManager.add({ type: "success", title: gt`The model answered` });
  };
  return (
    <div
      role="group"
      aria-label={model.id}
      className="flex min-w-0 items-center justify-between gap-3 py-1"
    >
      <div className="min-w-0">
        <p className="truncate text-xs text-foreground">{model.id}</p>
        <p className="truncate text-3xs text-muted-foreground">{details.join(" · ")}</p>
      </div>
      <div className="flex shrink-0 items-center gap-1">
        <Button
          type="button"
          size="xs"
          variant="ghost-muted"
          disabled={props.controls.disabled}
          onClick={() => void test()}
        >
          {gt({ context: "verb, sends the model one small request" })`Test`}
        </Button>
        <Button
          type="button"
          size="xs"
          variant="ghost-muted"
          disabled={props.controls.disabled}
          onClick={props.onEdit}
        >
          {gt`Edit`}
        </Button>
        <Button
          type="button"
          size="xs"
          variant="ghost-muted"
          disabled={props.controls.disabled}
          onClick={() => void remove()}
        >
          {gt`Remove`}
        </Button>
      </div>
    </div>
  );
}

type ImageInput = "unset" | "yes" | "no";

interface ModelDraft {
  readonly id: string;
  readonly contextWindow: string;
  readonly outputBudget: string;
  readonly toolCalling: boolean;
  readonly imageInput: ImageInput;
  readonly efforts: string;
  readonly defaultEffort: string;
}

const draftOf = (model: ContextAgentEndpointModel | null): ModelDraft => ({
  id: model?.id ?? "",
  contextWindow: model === null ? "" : String(model.contextWindow),
  outputBudget: model?.outputBudget == null ? "" : String(model.outputBudget),
  toolCalling: model?.toolCalling ?? true,
  imageInput: model?.imageInput === undefined ? "unset" : model.imageInput ? "yes" : "no",
  efforts: model?.userReasoning?.options.join(", ") ?? "",
  defaultEffort: model?.userReasoning?.default ?? "",
});

const positiveInteger = (text: string) => {
  const value = Number(text.trim());
  return Number.isSafeInteger(value) && value > 0 ? value : null;
};

/** The model the draft describes, or what to fix first. */
function modelInput(
  draft: ModelDraft,
  existing: ContextAgentEndpointModel | null,
):
  | { readonly ok: true; readonly model: ContextAgentEndpointModelInput }
  | { readonly ok: false; readonly error: string } {
  const id = draft.id.trim();
  if (id === "") return { ok: false, error: m(msg("Enter the model's id.")) };
  const contextWindow = positiveInteger(draft.contextWindow);
  if (contextWindow === null)
    return { ok: false, error: m(msg("Enter the context window as a whole number of tokens.")) };
  const outputBudget =
    draft.outputBudget.trim() === "" ? null : positiveInteger(draft.outputBudget);
  if (draft.outputBudget.trim() !== "" && outputBudget === null)
    return { ok: false, error: m(msg("Enter the output budget as a whole number of tokens.")) };
  const options = draft.efforts
    .split(",")
    .map((effort) => effort.trim())
    .filter((effort) => effort !== "");
  const defaultEffort = draft.defaultEffort.trim();
  if (defaultEffort !== "" && !options.includes(defaultEffort))
    return { ok: false, error: m(msg("The default effort must be one of the efforts.")) };
  return {
    ok: true,
    model: {
      id,
      contextWindow,
      outputBudget,
      toolCalling: draft.toolCalling,
      ...(draft.imageInput === "unset" ? {} : { imageInput: draft.imageInput === "yes" }),
      // No efforts written: the endpoint's published ones apply.
      ...(options.length > 0
        ? {
            userReasoning: {
              options,
              ...(defaultEffort === "" ? {} : { default: defaultEffort }),
            },
          }
        : existing?.userReasoning !== undefined
          ? { userReasoning: null }
          : {}),
    },
  };
}

function ModelForm(props: {
  readonly endpointId: string;
  readonly model: ContextAgentEndpointModel | null;
  readonly controls: Controls;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const [draft, setDraft] = useState<ModelDraft>(() => draftOf(props.model));
  const [found, setFound] = useState<ReadonlyArray<ContextAgentDiscoveredModel> | null>(null);
  const change = (update: Partial<ModelDraft>) =>
    setDraft((current) => ({ ...current, ...update }));
  const discover = async () => {
    const result = await props.controls.run(
      ContextAgentAccountCommand.cases.DiscoverEndpointModels.make({
        endpointId: props.endpointId,
      }),
      gt`Could not read the endpoint's models`,
    );
    if (ContextAgentAccountCommandResult.guards.Discovered(result)) setFound(result.models);
  };
  const suggest = (model: ContextAgentDiscoveredModel) =>
    change({
      id: model.id,
      ...(model.contextWindow === undefined ? {} : { contextWindow: String(model.contextWindow) }),
      ...(model.imageInput === undefined ? {} : { imageInput: model.imageInput ? "yes" : "no" }),
    });
  const save = async () => {
    const input = modelInput(draft, props.model);
    if (!input.ok) {
      toastManager.add({ type: "error", title: gt`Check the model`, description: input.error });
      return;
    }
    const result = await props.controls.run(
      ContextAgentAccountCommand.cases.SaveEndpointModel.make({
        endpointId: props.endpointId,
        model: input.model,
      }),
      gt`Could not save the model`,
    );
    if (result !== null) props.onClose();
  };
  const imageLabels: Record<ImageInput, string> = {
    unset: gt`Images: as the endpoint lists`,
    yes: gt`Images: accepted`,
    no: gt`Images: not accepted`,
  };
  return (
    <form
      className="grid gap-2 rounded-md border border-border/60 p-2"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      {props.model === null ? (
        <div className="grid gap-1">
          <Button
            type="button"
            size="xs"
            variant="outline"
            className="w-fit"
            disabled={props.controls.disabled}
            onClick={() => void discover()}
          >
            <T>Find the endpoint's models</T>
          </Button>
          {found !== null ? (
            found.length === 0 ? (
              <p className="text-3xs text-muted-foreground">
                <T>The endpoint lists no models. Enter one by hand.</T>
              </p>
            ) : (
              <div className="flex flex-wrap gap-1">
                {found.map((model) => (
                  <Button
                    key={model.id}
                    type="button"
                    size="xs"
                    variant={draft.id === model.id ? "secondary" : "ghost-muted"}
                    onClick={() => suggest(model)}
                  >
                    {model.id}
                  </Button>
                ))}
              </div>
            )
          ) : null}
        </div>
      ) : null}
      <Input
        size="sm"
        aria-label={gt`Model id`}
        placeholder={gt`Model id`}
        value={draft.id}
        disabled={props.controls.disabled || props.model !== null}
        onValueChange={(id) => change({ id })}
      />
      <div className="grid gap-2 sm:grid-cols-2">
        <Input
          size="sm"
          inputMode="numeric"
          aria-label={gt`Context window in tokens`}
          placeholder={gt`Context window in tokens`}
          value={draft.contextWindow}
          disabled={props.controls.disabled}
          onValueChange={(contextWindow) => change({ contextWindow })}
        />
        <Input
          size="sm"
          inputMode="numeric"
          aria-label={gt`Output budget in tokens`}
          placeholder={gt`Output budget in tokens, empty for none`}
          value={draft.outputBudget}
          disabled={props.controls.disabled}
          onValueChange={(outputBudget) => change({ outputBudget })}
        />
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <label className="flex items-center gap-2 text-xs text-muted-foreground">
          <Switch
            size="sm"
            checked={draft.toolCalling}
            disabled={props.controls.disabled}
            onCheckedChange={(toolCalling) => change({ toolCalling })}
          />
          <T>Calls tools</T>
        </label>
        <Select
          value={draft.imageInput}
          disabled={props.controls.disabled}
          onValueChange={(value) => {
            if (value !== null) change({ imageInput: value as ImageInput });
          }}
        >
          <SelectTrigger aria-label={gt`Image input`} size="sm">
            <SelectValue>{imageLabels[draft.imageInput]}</SelectValue>
          </SelectTrigger>
          <SelectPopup>
            {(["unset", "yes", "no"] as const).map((value) => (
              <SelectItem key={value} value={value}>
                {imageLabels[value]}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      </div>
      <div className="grid gap-2 sm:grid-cols-2">
        <Input
          size="sm"
          aria-label={gt`Reasoning efforts`}
          placeholder={
            props.model?.publishedReasoning === undefined
              ? gt`Reasoning efforts, such as low, medium, high`
              : gt`Empty uses the endpoint's: ${{ efforts: props.model.publishedReasoning.options.join(", ") }}`
          }
          value={draft.efforts}
          disabled={props.controls.disabled}
          onValueChange={(efforts) => change({ efforts })}
        />
        <Input
          size="sm"
          aria-label={gt`Default reasoning effort`}
          placeholder={gt`Default effort`}
          value={draft.defaultEffort}
          disabled={props.controls.disabled || draft.efforts.trim() === ""}
          onValueChange={(defaultEffort) => change({ defaultEffort })}
        />
      </div>
      <div className="flex items-center gap-1">
        <Button type="submit" size="xs" disabled={props.controls.disabled}>
          {gt({ context: "verb" })`Save`}
        </Button>
        <Button type="button" size="xs" variant="ghost-muted" onClick={props.onClose}>
          <T>Cancel</T>
        </Button>
      </div>
    </form>
  );
}
