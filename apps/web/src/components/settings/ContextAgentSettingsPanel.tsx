import {
  AuthProvidersManageScope,
  type ContextAgentAccounts,
  ContextAgentAccountsUpdate,
  type ContextAgentAppSettings,
  ContextAgentAppSettingsCommand,
  ContextAgentAppSettingsUpdate,
  type ContextAgentGoalRole,
  type ContextAgentGoalSettings,
  type ContextAgentModelSelection,
  type EnvironmentId,
  type ProviderInstanceId,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { ArrowDownIcon, ArrowUpIcon } from "lucide-react";
import { Link } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { createContext, type ReactNode, useContext, useState } from "react";

import { contextAgentSettingsEnvironment } from "../../state/contextAgentSettings";
import { useEnvironmentProviders } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Spinner } from "../ui/spinner";
import { ConversationImportSection, MemorySections } from "./ContextAgentMemorySettings";
import { modelChoiceKey, modelChoiceLabel, modelSourceName } from "./contextAgentModelChoices";
import {
  type Controls,
  type RunCommand,
  toastCommandFailure,
  wholeNumber,
} from "./contextAgentSettingsControls";
import { ImprovementScanRows } from "./ContextAgentImprovementSettings";
import { ImageSections, ToolSections } from "./ContextAgentToolSettings";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

const isAvailableSettings = ContextAgentAppSettingsUpdate.guards.Available;
const isUnreachableApp = ContextAgentAppSettingsUpdate.guards.Unreachable;
const isAvailableAccounts = ContextAgentAccountsUpdate.guards.Available;

/** What every page of the app's settings works with, read once for all of them. */
interface AppSettingsContextValue {
  readonly target: {
    readonly environmentId: EnvironmentId;
    readonly input: { readonly instanceId: ProviderInstanceId };
  };
  readonly settings: ContextAgentAppSettings;
  readonly accounts: ContextAgentAccounts | null;
  readonly controls: Controls;
}

const AppSettingsContext = createContext<AppSettingsContextValue | null>(null);

/**
 * The context-agent app's own settings on one environment, around the page of them on screen: the
 * provider to change, whether this connection may, and the app's settings once read. The app keeps
 * every value; the pages read and change them through T3's server.
 */
export function ContextAgentSettingsPanel(props: {
  readonly environmentId: EnvironmentId;
  readonly instanceId?: ProviderInstanceId | undefined;
  readonly children: ReactNode;
}) {
  const gt = useGT();
  const providers = useEnvironmentProviders().get(props.environmentId) ?? [];
  const instances = providers.filter((provider) => provider.driver === "contextAgent");
  const canManage = useEnvironmentScope(props.environmentId, AuthProvidersManageScope);
  // Kept here, so moving between the pages keeps the provider chosen.
  const [chosen, setChosen] = useState(props.instanceId);
  const instance =
    instances.find((candidate) => candidate.instanceId === chosen) ?? instances[0] ?? null;

  const body: ReactNode = !canManage ? (
    <PageNotice>
      <T>This connection lacks permission to manage providers on this environment.</T>
    </PageNotice>
  ) : instance === null ? (
    <PageNotice>
      <T>This environment runs no context-agent provider. Add one in Providers first.</T>
    </PageNotice>
  ) : (
    <AppSettings
      key={instance.instanceId}
      environmentId={props.environmentId}
      instanceId={instance.instanceId}
    >
      {props.children}
    </AppSettings>
  );
  return (
    <SettingsPageContainer>
      {canManage && instances.length > 1 && instance !== null ? (
        <SettingsSection title={gt({ context: "context-agent provider instance" })`Provider`}>
          <SettingsRow
            title={gt`context-agent provider`}
            description={gt`Each context-agent provider runs on its own app.`}
            control={
              <Select
                value={instance.instanceId}
                onValueChange={(value) => {
                  if (value !== null) setChosen(value);
                }}
              >
                <SelectTrigger aria-label={gt`context-agent provider`} size="sm">
                  <SelectValue>{instance.displayName ?? instance.instanceId}</SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  {instances.map((candidate) => (
                    <SelectItem key={candidate.instanceId} value={candidate.instanceId}>
                      {candidate.displayName ?? candidate.instanceId}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            }
          />
        </SettingsSection>
      ) : null}
      {body}
    </SettingsPageContainer>
  );
}

function PageNotice(props: { readonly children: ReactNode }) {
  return <p className="flex items-center gap-2 text-sm text-muted-foreground">{props.children}</p>;
}

function AppSettings(props: {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  readonly children: ReactNode;
}) {
  const target = { environmentId: props.environmentId, input: { instanceId: props.instanceId } };
  const query = useEnvironmentQuery(contextAgentSettingsEnvironment.appSettings(target));
  // The models the pickers offer are the ones the app's accounts can run.
  const accountsQuery = useEnvironmentQuery(contextAgentSettingsEnvironment.accounts(target));
  const send = useAtomCommand(contextAgentSettingsEnvironment.appSettingsCommand, {
    reportFailure: false,
  });
  const [pending, setPending] = useState(false);

  const run: RunCommand = async (command, failureTitle) => {
    setPending(true);
    const result = await send({ ...target, input: { instanceId: props.instanceId, command } });
    setPending(false);
    toastCommandFailure(result, failureTitle);
    return AsyncResult.isSuccess(result);
  };

  const update = query.data;
  if (update === null || !isAvailableSettings(update))
    return (
      <PageNotice>
        {update === null ? (
          query.error === null ? (
            <>
              <Spinner size="sm" />
              <T>Reading the context-agent app's settings…</T>
            </>
          ) : (
            <T>Could not read the context-agent app's settings.</T>
          )
        ) : isUnreachableApp(update) ? (
          <T>
            The context-agent app did not answer. Check that it is running; this page follows it
            once it answers.
          </T>
        ) : (
          <T>No context-agent provider has this id any more.</T>
        )}
      </PageNotice>
    );
  return (
    <AppSettingsContext.Provider
      value={{
        target,
        settings: update.settings,
        accounts: isAvailableAccounts(accountsQuery.data) ? accountsQuery.data.accounts : null,
        controls: { run, disabled: pending },
      }}
    >
      {props.children}
    </AppSettingsContext.Provider>
  );
}

/** Renders a page's sections with the app's settings, once the panel around it has read them. */
function AppSettingsPage(props: {
  readonly children: (app: AppSettingsContextValue) => ReactNode;
}) {
  const app = useContext(AppSettingsContext);
  return app === null ? null : props.children(app);
}

/** How the app runs Goals: how many cards at once, which project first, and each role's model. */
export function ContextAgentGoalsPage() {
  return (
    <AppSettingsPage>
      {({ settings, accounts, controls }) => (
        <GoalsSection goals={settings.goals} accounts={accounts} controls={controls} />
      )}
    </AppSettingsPage>
  );
}

/** What the app remembers of conversations, how it searches that, and what it imports. */
export function ContextAgentMemoryPage() {
  return (
    <AppSettingsPage>
      {({ target, settings, controls }) => (
        <>
          <MemorySections settings={settings} controls={controls} />
          <ConversationImportSection environmentId={target.environmentId} />
        </>
      )}
    </AppSettingsPage>
  );
}

/**
 * The built-in tools the app's models and commands call: the skill search, Kagi's web search and
 * image generation. Upstream's Tools page lists MCP servers.
 */
export function ContextAgentToolsPage() {
  const gt = useGT();
  return (
    <AppSettingsPage>
      {({ settings, accounts, controls }) => (
        <>
          <SettingsSection title={gt`Skills`}>
            <ModelRow
              searchId="context-agent-skill-router"
              title={gt`Skill picker model`}
              description={gt`When a model searches skills, this model keeps only the results that fit the task. It is called once per search, for every project.`}
              unsetLabel={gt({ context: "skill picker model" })`Off`}
              selection={settings.goals.skillRouterModel}
              accounts={accounts}
              controls={controls}
              onChange={(selection) =>
                ContextAgentAppSettingsCommand.cases.SetSkillRouterModel.make({ selection })
              }
            />
          </SettingsSection>
          <ToolSections kagi={settings.kagi} controls={controls} />
          <ImageSections image={settings.image} controls={controls} />
        </>
      )}
    </AppSettingsPage>
  );
}

/** The scan for corrections and failures repeated in the open projects, and the model it runs. */
export function ContextAgentImprovementsPage() {
  const gt = useGT();
  return (
    <AppSettingsPage>
      {({ target, settings, accounts, controls }) => (
        <SettingsSection title={gt`Improvements`}>
          <ModelRow
            searchId="context-agent-improvement-model"
            title={gt`Improvement scan model`}
            description={gt`The model that reads a project and proposes improvements to it.`}
            unsetLabel={gt({ context: "the context-agent app's default model" })`Default model`}
            selection={settings.goals.improvementModel}
            accounts={accounts}
            controls={controls}
            onChange={(selection) =>
              ContextAgentAppSettingsCommand.cases.SetImprovementModel.make({ selection })
            }
          />
          <ImprovementScanRows target={target} />
        </SettingsSection>
      )}
    </AppSettingsPage>
  );
}

function GoalsSection(props: {
  readonly goals: ContextAgentGoalSettings;
  readonly accounts: ContextAgentAccounts | null;
  readonly controls: Controls;
}) {
  const gt = useGT();
  const roles: ReadonlyArray<{
    readonly role: ContextAgentGoalRole;
    readonly title: string;
    readonly description: string;
  }> = [
    {
      role: "planner",
      title: gt`Planner model`,
      description: gt`The model of the thread that holds a Goal and writes its next Plan.`,
    },
    {
      role: "executor",
      title: gt`Executor model`,
      description: gt`The model of the card agent that works on one card in that card's worktree.`,
    },
    {
      role: "verifier",
      title: gt`Verifier model`,
      description: gt`The model that judges finished cards and a Goal's branch before merging, changing nothing.`,
    },
  ];
  return (
    <SettingsSection
      title={gt`Goals`}
      headerAction={
        <Button size="xs" variant="outline" render={<Link to="/settings/providers" />}>
          <T>Manage providers &amp; local endpoints</T>
        </Button>
      }
    >
      <ConcurrencyRow goals={props.goals} controls={props.controls} />
      <ProjectOrderRow goals={props.goals} controls={props.controls} />
      {roles.map(({ role, title, description }, index) => (
        <ModelRow
          key={role}
          {...(index === 0 ? { searchId: "context-agent-role-models" as const } : {})}
          title={title}
          description={description}
          unsetLabel={gt({ context: "the context-agent app's default model" })`Default model`}
          selection={props.goals.roleModels[role]}
          accounts={props.accounts}
          controls={props.controls}
          onChange={(selection) =>
            ContextAgentAppSettingsCommand.cases.SetRoleModel.make({ role, selection })
          }
        />
      ))}
    </SettingsSection>
  );
}

function ConcurrencyRow(props: {
  readonly goals: ContextAgentGoalSettings;
  readonly controls: Controls;
}) {
  const gt = useGT();
  const searchable = useSearchableSetting();
  const { concurrency, effectiveConcurrency, concurrencyLimit } = props.goals;
  // Null follows the app's value; typing keeps the draft until it is saved.
  const [draft, setDraft] = useState<string | null>(null);
  const shown = draft ?? String(concurrency ?? effectiveConcurrency);
  const typed = wholeNumber(shown);
  const valid = typed !== null && typed >= 1 && typed <= concurrencyLimit;
  const save = async (value: number | null) => {
    if (
      await props.controls.run(
        ContextAgentAppSettingsCommand.cases.SetConcurrency.make({ concurrency: value }),
        gt`Could not change how many cards run at once`,
      )
    )
      setDraft(null);
  };
  return (
    <SettingsRow
      {...searchable("context-agent-concurrency")}
      description={gt`Cards from every Goal together run at most this many at once. Saving applies at once, and running cards keep going. Free slots go by the project order below, then by each board's thread order.`}
      status={
        concurrency === null
          ? gt`Now ${{ count: effectiveConcurrency }}, this device's default: half its CPU cores, 1 to 4.`
          : gt`Now ${{ count: effectiveConcurrency }}.`
      }
      control={
        <form
          className="flex items-center gap-1"
          onSubmit={(event) => {
            event.preventDefault();
            if (valid && typed !== concurrency) void save(typed);
          }}
        >
          <Input
            type="number"
            size="sm"
            className="w-20"
            min={1}
            max={concurrencyLimit}
            aria-label={gt`Cards at once`}
            value={shown}
            disabled={props.controls.disabled}
            onValueChange={setDraft}
          />
          <Button
            type="submit"
            size="xs"
            disabled={props.controls.disabled || !valid || typed === concurrency}
          >
            {gt({ context: "verb" })`Save`}
          </Button>
          <Button
            type="button"
            size="xs"
            variant="outline"
            disabled={props.controls.disabled || concurrency === null}
            onClick={() => void save(null)}
          >
            <T>Use default</T>
          </Button>
        </form>
      }
    />
  );
}

function ProjectOrderRow(props: {
  readonly goals: ContextAgentGoalSettings;
  readonly controls: Controls;
}) {
  const gt = useGT();
  const searchable = useSearchableSetting();
  const ordered = props.goals.projectOrder;
  const move = (projectId: string, before: string | null) =>
    void props.controls.run(
      ContextAgentAppSettingsCommand.cases.MoveProject.make({ projectId, before }),
      gt`Could not move the project`,
    );
  return (
    <SettingsRow
      {...searchable("context-agent-project-order")}
      description={gt`Cards of a project higher up run first. Within a project, the board's thread order decides.`}
    >
      {ordered.length === 0 ? (
        <p className="pb-2 text-xs text-muted-foreground">
          <T>The context-agent app has no projects yet.</T>
        </p>
      ) : (
        <ol className="flex flex-col pb-2">
          {ordered.map((project, index) => (
            <li
              key={project.id}
              aria-label={project.name}
              className="flex items-center gap-2 border-border/60 border-t py-1.5 first:border-t-0"
            >
              <span className="w-5 shrink-0 text-right text-xs text-muted-foreground tabular-nums">
                {index + 1}
              </span>
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm">{project.name}</span>
                <span className="block truncate text-xs text-muted-foreground">{project.root}</span>
              </span>
              <Button
                size="icon-xs"
                variant="ghost-muted"
                aria-label={gt`Move ${{ project: project.name }} up`}
                disabled={props.controls.disabled || index === 0}
                onClick={() => move(project.id, ordered[index - 1]?.id ?? null)}
              >
                <ArrowUpIcon />
              </Button>
              <Button
                size="icon-xs"
                variant="ghost-muted"
                aria-label={gt`Move ${{ project: project.name }} down`}
                disabled={props.controls.disabled || index === ordered.length - 1}
                onClick={() => move(project.id, ordered[index + 2]?.id ?? null)}
              >
                <ArrowDownIcon />
              </Button>
            </li>
          ))}
        </ol>
      )}
    </SettingsRow>
  );
}

const UNSET = "unset";
const SELECTED_ACCOUNT = "selected";

/** The key of the model a selection names, in the form the pickers list models by. */
const selectionKey = (selection: ContextAgentModelSelection) =>
  modelChoiceKey({
    provider: selection.provider,
    endpointId: selection.provider === "openai-compatible" ? selection.account : null,
    model: selection.model,
  });

/**
 * A model the app picks for one job: the model with where it runs, the account of a subscription,
 * and the reasoning effort. Each choice is sent at once.
 */
function ModelRow(props: {
  readonly searchId?:
    | "context-agent-role-models"
    | "context-agent-skill-router"
    | "context-agent-improvement-model";
  readonly title: string;
  readonly description: string;
  readonly unsetLabel: string;
  readonly selection: ContextAgentModelSelection | null;
  readonly accounts: ContextAgentAccounts | null;
  readonly controls: Controls;
  readonly onChange: (
    selection: ContextAgentModelSelection | null,
  ) => ContextAgentAppSettingsCommand;
}) {
  const gt = useGT();
  const searchable = useSearchableSetting();
  const { selection } = props;
  const choices = props.accounts?.defaultModelChoices ?? [];
  const endpoints = props.accounts?.endpoints ?? [];
  const current =
    selection === null
      ? undefined
      : choices.find((choice) => modelChoiceKey(choice) === selectionKey(selection));
  const subscription =
    current !== undefined && current.provider !== "openai-compatible"
      ? props.accounts?.subscriptions.find(({ provider }) => provider === current.provider)
      : undefined;
  const missingLabel =
    selection === null || current !== undefined
      ? null
      : gt`${{ model: selection.model }} · ${{
          source: modelSourceName(
            {
              provider: selection.provider,
              endpointId: selection.provider === "openai-compatible" ? selection.account : null,
            },
            endpoints,
          ),
        }} (not available now)`;
  const change = (next: ContextAgentModelSelection | null) =>
    void props.controls.run(props.onChange(next), gt`Could not change the model`);
  const label = current !== undefined ? modelChoiceLabel(current, endpoints) : missingLabel;
  return (
    <SettingsRow
      {...(props.searchId === undefined ? {} : searchable(props.searchId))}
      title={props.title}
      description={props.description}
      control={
        <div className="flex w-full flex-col gap-2 @min-[32rem]/settings-row:w-64">
          <Select
            value={selection === null ? UNSET : selectionKey(selection)}
            disabled={props.controls.disabled}
            onValueChange={(value) => {
              if (value === UNSET) {
                if (selection !== null) change(null);
                return;
              }
              const choice = choices.find((candidate) => modelChoiceKey(candidate) === value);
              // Choosing the model already set changes nothing, so it sends nothing.
              if (choice === undefined || choice === current) return;
              change({
                provider: choice.provider,
                account: choice.endpointId,
                model: choice.model,
                reasoningEffort: choice.defaultReasoningEffort,
              });
            }}
          >
            <SelectTrigger aria-label={props.title} className="w-full" size="sm">
              <SelectValue>{label ?? props.unsetLabel}</SelectValue>
            </SelectTrigger>
            <SelectPopup>
              <SelectItem value={UNSET}>{props.unsetLabel}</SelectItem>
              {selection !== null && missingLabel !== null ? (
                <SelectItem value={selectionKey(selection)} disabled>
                  {missingLabel}
                </SelectItem>
              ) : null}
              {choices.map((choice) => (
                <SelectItem key={modelChoiceKey(choice)} value={modelChoiceKey(choice)}>
                  {modelChoiceLabel(choice, endpoints)}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
          {selection !== null && subscription !== undefined && subscription.accounts.length > 0 ? (
            <Select
              value={selection.account ?? SELECTED_ACCOUNT}
              disabled={props.controls.disabled}
              onValueChange={(value) => {
                const account = value === SELECTED_ACCOUNT ? null : value;
                if (value !== null && account !== selection.account)
                  change({ ...selection, account });
              }}
            >
              <SelectTrigger
                aria-label={gt`${{ title: props.title }}'s account`}
                className="w-full"
                size="sm"
              >
                <SelectValue>
                  {subscription.accounts.find(({ id }) => id === selection.account)?.label ??
                    gt`The account in use`}
                </SelectValue>
              </SelectTrigger>
              <SelectPopup>
                <SelectItem value={SELECTED_ACCOUNT}>{gt`The account in use`}</SelectItem>
                {subscription.accounts.map((account) => (
                  <SelectItem key={account.id} value={account.id}>
                    {account.label}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          ) : null}
          {selection !== null && current !== undefined && current.reasoningEfforts.length > 1 ? (
            <Select
              value={selection.reasoningEffort}
              disabled={props.controls.disabled}
              onValueChange={(value) => {
                if (value !== null && value !== selection.reasoningEffort)
                  change({ ...selection, reasoningEffort: value });
              }}
            >
              <SelectTrigger
                aria-label={gt`${{ title: props.title }}'s reasoning effort`}
                className="w-full"
                size="sm"
              >
                <SelectValue>{selection.reasoningEffort}</SelectValue>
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
