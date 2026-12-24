import {
  environmentFormFixedNote,
  environmentFormProblem,
  settleFormSave,
  startFormSave,
} from "@t3tools/client-runtime/environment-form";
import {
  addProviderTo,
  applyNewProviderInstance,
  chooseAcpAgent,
  chooseNewProvider,
  updateNewProviderArguments,
  newProviderCloseQuestion,
  newProviderLateFailure,
  newProviderVariable,
  newProviderVariablePage,
  type NewProviderVariable,
  updateNewProviderVariable,
  hasSignedInAccount,
  MULTIPLE_ACCOUNTS_FAQ_URL,
  type NewProviderOption,
  type NewProviderForm,
  newProviderEnvironmentNote,
  newProviderForm,
  newProviderOptions,
  newProviderAwaitsSignIn,
  newProviderSignIn,
  type NewProviderProblem,
  newProviderView,
  type NewProviderView,
  sameSentProvider,
  toggleNewProviderEnvironment,
  newProviderSecret,
  type SentProvider,
  updateNewProvider,
  updateNewProviderSecret,
  updateNewProviderText,
} from "@t3tools/client-runtime/new-provider";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { type ProviderSecretSetting } from "@t3tools/client-runtime/provider-secret-forms";
import type { ProvidersEnvironment } from "@t3tools/client-runtime/providers-matrix";
import { normalizeProviderAccentColor } from "@t3tools/client-runtime/state/provider-instance-display";
import type { AcpRegistrySearchAgent, EnvironmentId } from "@t3tools/contracts";
import { acpAgentChoices, acpAgentSearchKey } from "@t3tools/client-runtime/acp-agents";
import { useAtomValue } from "@effect/atom-react";
import { useDebouncedValue } from "../../state/queries";
import { acpAgentSearchAtom } from "./providers";
import { useGT, useMessages } from "gt-react-native";
import { Fragment, useState } from "react";
import { Keyboard, View } from "react-native";

import { EnvironmentMachineSymbol } from "../../components/EnvironmentMachineSymbol";
import { ProviderIcon } from "../../components/ProviderIcon";
import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { ListInputRow } from "../../components/ui/ListInputRow";
import { ListRow } from "../../components/ui/ListRow";
import { ListSection } from "../../components/ui/ListSection";
import { Sheet } from "../../components/ui/Sheet";
import type { SheetPage } from "../../components/ui/Sheet.types";
import { type SheetFormHandle, SheetFormScrollView } from "../../components/ui/SheetFormScrollView";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { appAtomRegistry } from "../../state/atom-registry";
import { uuidv4 } from "../../lib/uuid";
import { serverEnvironment } from "../../state/server";
import { MatrixListRow } from "./components/EnvironmentMatrix";
import { ProviderConfigSections } from "./ProviderFields";
import { ProviderVariableSections, SecretValueSections } from "./ProviderSecretSheets";
import { ProviderAccount } from "./ProviderAccount";
import { AccentSwatches } from "./SettingsProviderRouteScreen";

type Step = "environments" | "agent" | "details" | "sign-in";
type DetailsScroller = ReturnType<typeof detailsScroller>;

type SaveOutcome = Awaited<ReturnType<typeof addProviderTo>>;

/** Finds the save that ends after its sheet was closed, or while closing it is being confirmed. */
function sheetClosing() {
  let closed = false;
  let sinceAsked: SaveOutcome | null = null;
  return {
    asked: () => {
      sinceAsked = null;
    },
    /** What was saved since the question, which the sheet no longer gets to show. */
    close: (): SaveOutcome | null => {
      closed = true;
      return sinceAsked;
    },
    /** Whether the sheet is still there to show the outcome. */
    settled: (outcome: SaveOutcome): boolean => {
      sinceAsked = outcome;
      return !closed;
    },
  };
}

/** Brings the first problem of the details into view, or their top. */
function detailsScroller() {
  let view: SheetFormHandle | null = null;
  const tops = new Map<NewProviderProblem, number>();
  return {
    attach: (next: SheetFormHandle | null) => {
      view = next;
    },
    place: (id: NewProviderProblem, top: number) => {
      tops.set(id, top);
    },
    show: (id: NewProviderProblem | undefined) =>
      view?.scrollToSection(id === undefined ? 0 : (tops.get(id) ?? 0)),
  };
}

type UpdateForm = (update: (form: NewProviderForm) => NewProviderForm) => void;

/** Adds a provider: which one, where, its details, then signing in. */
export function AddProviderSheet(props: {
  /** The environments the Settings filter counts, offline ones included. */
  readonly environments: ReadonlyArray<ProvidersEnvironment>;
  /** Runs once the sheet has left, with where the provider was added if the user got that far. */
  readonly onClose: (
    added: SentProvider | null,
    environmentIds: ReadonlyArray<EnvironmentId>,
  ) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { environments } = props;
  const [form, setForm] = useState(() => newProviderForm(environments));
  const [steps, setSteps] = useState<ReadonlyArray<Step>>([]);
  const [secret, setSecret] = useState<{ readonly id: string; readonly checked: boolean } | null>(
    null,
  );
  const [discarded, setDiscarded] = useState(false);
  const [variable, setVariable] = useState<{
    readonly id: number;
    readonly checked: boolean;
  } | null>(null);
  const [scroller] = useState(detailsScroller);
  const [closing] = useState(sheetClosing);
  const [finished, setFinished] = useState(false);
  const [landedShown, setLandedShown] = useState(false);
  const view = newProviderView(form, environments, m);
  const saving = form.choice.saving.size > 0;
  // A save whose reply was lost completes when its environment reconnects and reports the provider.
  const landed = view !== null && view.targets.complete && view.targets.landed;
  if (landed && !landedShown) {
    setLandedShown(true);
    if (steps.at(-1) === "details") setSteps([...steps, "sign-in"]);
  }

  const choose = (option: NewProviderOption) => {
    setForm((current) => chooseNewProvider(current, option, uuidv4, m));
    setLandedShown(false);
    setSteps([environments.length > 1 ? "environments" : option.searches ? "agent" : "details"]);
  };
  const back = (step: Step) => () => setSteps((current) => current.slice(0, current.indexOf(step)));
  // Both a reply and the environment's own report can say it was added.
  const showSignIn = () =>
    setSteps((open) => {
      if (open.at(-1) === "sign-in") return open;
      // Also when the user went back a page while it was saved.
      return [
        ...(environments.length > 1 ? (["environments"] as const) : []),
        ...(form.option?.searches ? (["agent"] as const) : []),
        "details",
        "sign-in",
      ];
    });
  const reportFailure = (outcome: SaveOutcome, title: string) => {
    const failure = newProviderLateFailure(outcome, title, m);
    if (failure !== null) Dialog.alert(failure.title, failure.message);
  };
  const save = async (current: NewProviderView) => {
    Keyboard.dismiss();
    if (saving) return;
    const { sent, targets } = current;
    if (targets.complete) {
      showSignIn();
      return;
    }
    if (sent === null || targets.chosen.length === 0) {
      setForm((latest) => ({ ...latest, attempted: true }));
      scroller.show(current.problems[0]);
      return;
    }
    setForm((latest) => ({
      ...latest,
      attempted: true,
      choice: startFormSave(latest.choice, targets.chosen),
    }));
    const outcome = await addProviderTo(
      targets.chosen,
      sent,
      (environmentId) =>
        appAtomRegistry.get(serverEnvironment.settingsValueAtom(environmentId))?.providerInstances,
      (environmentId, providerInstanceMutation) =>
        runAtomCommand(
          appAtomRegistry,
          serverEnvironment.mutateProviderInstance,
          { environmentId, input: { patch: {}, providerInstanceMutation } },
          // A failure's cause can hold what was typed, so it's shown and not logged.
          { reportFailure: false, reportDefect: false },
        ),
      (environmentId, agentId) =>
        runAtomCommand(
          appAtomRegistry,
          serverEnvironment.prepareAcpRegistryAgent,
          { environmentId, input: { agentId } },
          { reportFailure: false, reportDefect: false },
        ),
    );
    if (!closing.settled(outcome)) {
      reportFailure(outcome, current.title);
      return;
    }
    setForm((latest) => ({
      ...latest,
      choice: settleFormSave(latest.choice, sent, targets.reached, outcome, sameSentProvider),
    }));
    if (outcome.failed.length === 0 && targets.waiting.length === 0) {
      showSignIn();
    } else {
      scroller.show(undefined);
    }
  };

  const opened =
    secret === null || view === null || steps.at(-1) !== "details"
      ? null
      : newProviderSecret(view, secret.id, m);
  const environmentsPage: SheetPage | null =
    view === null || !steps.includes("environments")
      ? null
      : {
          key: "environments",
          title: gt("Where to add it"),
          onBack: back("environments"),
          confirm: {
            label: gt("Next"),
            forward: true,
            disabled: !view.targets.listed.some(({ picked }) => picked),
            onPress: () => setSteps(["environments", view.option.searches ? "agent" : "details"]),
          },
          children: (
            <SheetFormScrollView>
              <EnvironmentChoices view={view} form={form} onChange={setForm} />
            </SheetFormScrollView>
          ),
        };
  const agentPage: SheetPage | null =
    view === null || !steps.includes("agent")
      ? null
      : {
          key: "agent",
          title: gt("Choose an agent"),
          onBack: back("agent"),
          children: (
            <AgentChoices
              environments={view.searched}
              disabled={saving}
              onChoose={(agent) => {
                setForm((current) => chooseAcpAgent(current, agent));
                setSteps((open) => [...open, "details"]);
              }}
            />
          ),
        };
  const detailsPage: SheetPage | null =
    view === null || !steps.includes("details")
      ? null
      : {
          key: "details",
          title: view.title,
          onBack: back("details"),
          confirm: {
            label: view.targets.complete
              ? gt("Next")
              : gt("Add provider", { $context: "verb, adds a provider" }),
            forward: view.targets.complete,
            disabled: view.targets.stuck,
            loading: saving,
            onPress: () => void save(view),
          },
          children: (
            <ProviderDetails
              view={view}
              form={form}
              saving={saving}
              onChange={setForm}
              scroller={scroller}
              onOpenSecret={({ id }) => setSecret({ id, checked: false })}
              onOpenVariable={({ id, form: typed }) => {
                setForm((current) => updateNewProviderVariable(current, id, typed));
                setVariable({ id, checked: false });
              }}
            />
          ),
        };
  const signInPage: SheetPage | null =
    view === null || !steps.includes("sign-in")
      ? null
      : {
          key: "sign-in",
          title: gt("Sign in"),
          onBack: back("sign-in"),
          confirm: { label: gt("Done"), onPress: () => setFinished(true) },
          children: <SignInPage view={view} />,
        };
  const secretPage: SheetPage | null =
    secret === null || opened === null
      ? null
      : {
          key: "secret",
          title: opened.setting.label,
          onBack: () => setSecret(null),
          confirm: {
            label: gt("Done"),
            onPress: () =>
              setSecret(opened.problem === undefined ? null : { id: secret.id, checked: true }),
          },
          children: (
            <SheetFormScrollView>
              <SecretValueSections
                setting={opened.setting}
                draft={opened.draft}
                sources={opened.sources}
                problem={secret.checked || form.attempted ? opened.problem : undefined}
                saving={false}
                onChange={(draft) => {
                  setSecret({ id: secret.id, checked: false });
                  setForm((current) => updateNewProviderSecret(current, secret.id, draft));
                }}
              />
            </SheetFormScrollView>
          ),
        };
  const openedVariable =
    variable === null || view === null || steps.at(-1) !== "details"
      ? null
      : newProviderVariablePage(view, variable.id, m);
  const variablePage: SheetPage | null =
    variable === null || openedVariable === null
      ? null
      : {
          key: "variable",
          title: gt("Environment variable"),
          onBack: () => setVariable(null),
          confirm: {
            label: gt("Done"),
            onPress: () =>
              setVariable(
                openedVariable.problem === undefined ? null : { id: variable.id, checked: true },
              ),
          },
          children: (
            <SheetFormScrollView>
              <ProviderVariableSections
                original={null}
                form={openedVariable.form}
                sources={openedVariable.sources}
                problem={variable.checked || form.attempted ? openedVariable.problem : undefined}
                saving={false}
                onChange={(patch) => {
                  setVariable({ id: variable.id, checked: false });
                  setForm((current) =>
                    updateNewProviderVariable(current, variable.id, {
                      ...openedVariable.form,
                      ...patch,
                    }),
                  );
                }}
              />
              <ListSection>
                <ListActionRow
                  icon="trash"
                  tone="danger"
                  label={gt("Remove variable")}
                  onPress={() => {
                    setForm((current) => updateNewProviderVariable(current, variable.id, null));
                    setVariable(null);
                  }}
                />
              </ListSection>
            </SheetFormScrollView>
          ),
        };
  const question = newProviderCloseQuestion(form, view, environments);
  const askToClose =
    question === null
      ? undefined
      : () => {
          closing.asked();
          Dialog.alert(
            m(question.title),
            m(question.message),
            [
              { text: m(question.stay), style: "cancel" },
              {
                text: m(question.leave),
                style: "destructive",
                onPress: () => {
                  const missed = closing.close();
                  setDiscarded(true);
                  if (missed !== null && view !== null) reportFailure(missed, view.title);
                },
              },
            ],
            { cancelable: true },
          );
        };
  const { featured, more, agents } = newProviderOptions(environments);

  return (
    <Sheet
      title={gt("Add provider", { $context: "verb, adds a provider" })}
      fullHeight
      open={!finished && !discarded}
      onCloseRequest={askToClose}
      // An agent can take minutes to download, and is still added after the sheet has closed.
      dismissDisabled={saving && view?.downloads !== true}
      pages={[
        ...(environmentsPage === null ? [] : [environmentsPage]),
        ...(agentPage === null ? [] : [agentPage]),
        ...(detailsPage === null ? [] : [detailsPage]),
        ...(signInPage === null ? [] : [signInPage]),
        ...(secretPage === null ? [] : [secretPage]),
        ...(variablePage === null ? [] : [variablePage]),
      ]}
      onClose={() =>
        props.onClose(
          finished ? (view?.sent ?? null) : null,
          (view?.added ?? []).map(({ environmentId }) => environmentId),
        )
      }
    >
      <SheetFormScrollView>
        <ProviderChoices options={featured} disabled={saving} onChoose={choose} />
        {more.length === 0 ? null : (
          <ProviderChoices
            title={gt("More providers")}
            options={more}
            disabled={saving}
            onChoose={choose}
          />
        )}
        {agents.length === 0 ? null : (
          <ProviderChoices
            title={gt("Other agents")}
            options={agents}
            disabled={saving}
            onChoose={choose}
          />
        )}
      </SheetFormScrollView>
    </Sheet>
  );
}

function ProviderChoices(props: {
  readonly title?: string;
  readonly options: ReadonlyArray<NewProviderOption>;
  readonly disabled: boolean;
  readonly onChoose: (option: NewProviderOption) => void;
}) {
  const m = useMessages();
  return (
    <ListSection separated title={props.title}>
      {props.options.map((option) => (
        <MatrixListRow
          key={option.key}
          leading={<ProviderIcon provider={option.driverKind} size={22} />}
          title={m(option.label)}
          note={option.note === undefined ? null : { tone: "muted", text: m(option.note) }}
          {...(option.badgeLabel ? { value: option.badgeLabel } : {})}
          chevron
          disabled={props.disabled}
          onPress={() => props.onChoose(option)}
        />
      ))}
    </ListSection>
  );
}

/** Searches the ACP Registry for what runs on the chosen environments. */
function AgentChoices(props: {
  readonly environments: ReadonlyArray<ProvidersEnvironment>;
  readonly disabled: boolean;
  readonly onChoose: (agent: AcpRegistrySearchAgent) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const [query, setQuery] = useState("");
  const online = props.environments.filter(({ config }) => config !== null);
  const searches = useAtomValue(
    acpAgentSearchAtom(acpAgentSearchKey(online, useDebouncedValue(query, 300))),
  );
  const { choices, more, pending, problem } = acpAgentChoices(searches, online, m);
  return (
    <SheetFormScrollView>
      <ListSection>
        <ListInputRow
          accessibilityLabel={gt("Search ACP Registry")}
          placeholder={gt("Search agents…")}
          value={query}
          keyboard="verbatim"
          onChangeText={setQuery}
        />
      </ListSection>
      <ListSection
        separated
        problem={problem ?? undefined}
        footer={more ? gt("Search to see more agents.") : undefined}
      >
        {choices.map(({ agent, note, added }) => (
          <MatrixListRow
            key={agent.id}
            leading={<ProviderIcon provider="acpRegistry" iconUrl={agent.icon} size={22} />}
            title={agent.name}
            note={{ tone: "muted", text: note === null ? agent.description : m(note) }}
            {...(added ? { value: gt("Added") } : {})}
            disabled={added || props.disabled}
            chevron={!added}
            onPress={() => props.onChoose(agent)}
          />
        ))}
        {choices.length > 0 || problem !== null ? null : (
          <MatrixListRow
            key="empty"
            dimmed
            title={
              online.length === 0
                ? gt("None of these environments is connected. What you entered is kept.")
                : pending
                  ? gt("Searching the registry...")
                  : gt("No compatible agents found")
            }
          />
        )}
      </ListSection>
    </SheetFormScrollView>
  );
}

function EnvironmentChoices(props: {
  readonly view: NewProviderView;
  readonly form: NewProviderForm;
  readonly onChange: UpdateForm;
}) {
  const gt = useGT();
  const m = useMessages();
  const { view, form, onChange } = props;
  const { targets } = view;
  const saving = form.choice.saving.size > 0;
  const fixedNote = environmentFormFixedNote(targets);
  return (
    <ListSection
      separated
      title={gt("Environments")}
      problem={environmentFormProblem(targets, form.attempted && !saving, m)}
      footer={fixedNote === null ? undefined : m(fixedNote)}
    >
      {targets.listed.map((entry) => {
        const { environment, picked, saved, blocked } = entry;
        const note = newProviderEnvironmentNote(view, entry);
        return (
          <ListChoiceRow
            key={environment.environmentId}
            multiple
            label={environment.label}
            leading={
              <EnvironmentMachineSymbol
                kind={environment.machine}
                size={22}
                tintColorClassName="accent-icon-muted"
              />
            }
            {...(note === null ? {} : { description: m(note) })}
            {...(blocked === null ? {} : { dimmed: true })}
            selected={saved || picked}
            // One that can't take it can still be let go of.
            disabled={saving || saved || (blocked !== null && !picked)}
            onPress={() =>
              onChange((current) =>
                toggleNewProviderEnvironment(current, environment.environmentId),
              )
            }
          />
        );
      })}
    </ListSection>
  );
}

function ProviderDetails(props: {
  readonly view: NewProviderView;
  readonly form: NewProviderForm;
  readonly saving: boolean;
  readonly onChange: UpdateForm;
  readonly scroller: DetailsScroller;
  readonly onOpenSecret: (setting: ProviderSecretSetting) => void;
  readonly onOpenVariable: (variable: NewProviderVariable) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { view, form, saving, onChange, scroller } = props;
  const { chatGpt, provider, description, draft, targets, texts, several } = view;
  const { fixed } = targets;
  const problems = new Set<NewProviderProblem>(form.attempted ? view.problems : []);
  const environmentProblem = environmentFormProblem(targets, form.attempted && !saving, m);
  const color = normalizeProviderAccentColor(draft.accentColor);
  if (description === undefined) {
    return (
      <SheetFormScrollView>
        <Text className="px-2 text-base text-foreground-muted">
          {several
            ? gt("None of these environments is connected. What you entered is kept.")
            : gt("The environment is not connected. Reconnect it and try again.")}
        </Text>
      </SheetFormScrollView>
    );
  }
  const agentUrl = view.agent?.website || view.agent?.repository || null;
  const notes = [
    fixed ? undefined : view.programNote === null ? undefined : m(view.programNote),
    draft.driver === "claudeAgent" && !fixed
      ? gt("To use an account that is already signed in, enter its config folder below.")
      : undefined,
    chatGpt ? gt("AgentVela downloads and manages Codex for you.") : undefined,
    !view.downloads || fixed
      ? undefined
      : view.picked.length === 1
        ? gt("Adding it downloads the agent onto {environment}, which can take a few minutes.", {
            environment: view.picked[0]!.label,
          })
        : gt(
            "Adding it downloads the agent onto each environment you chose, which can take a few minutes.",
          ),
  ].filter((note) => note !== undefined);
  return (
    <SheetFormScrollView ref={(next) => scroller.attach(next)}>
      {several && (fixed || environmentProblem !== undefined) ? (
        <EnvironmentChoices view={view} form={form} onChange={onChange} />
      ) : null}
      <View onLayout={({ nativeEvent }) => scroller.place("accentColor", nativeEvent.layout.y)}>
        <ListSection
          separated
          problem={
            problems.has("name")
              ? (view.nameProblem ?? undefined)
              : problems.has("accentColor")
                ? gt("Enter a color as six hex digits, such as {example}.", { example: "#2563eb" })
                : several
                  ? undefined
                  : environmentProblem
          }
          footer={notes.length === 0 ? undefined : notes.join("\n")}
        >
          <ListInputRow
            label={gt("Name")}
            accessibilityLabel={gt("Display name")}
            placeholder={gt("Name, e.g. Work")}
            value={draft.label}
            keyboard="verbatim"
            disabled={fixed}
            onChangeText={(label) => onChange((current) => updateNewProvider(current, { label }))}
          />
          {chatGpt
            ? null
            : [
                <AccentSwatches
                  key="swatches"
                  value={color}
                  disabled={fixed}
                  onPick={(accentColor) =>
                    onChange((current) => updateNewProvider(current, { accentColor }))
                  }
                />,
                <ListInputRow
                  key="color"
                  label={gt("Hex color")}
                  accessibilityLabel={gt("Custom hex accent color")}
                  placeholder="#2563eb"
                  value={draft.accentColor}
                  keyboard="verbatim"
                  disabled={fixed}
                  onChangeText={(accentColor) =>
                    onChange((current) => updateNewProvider(current, { accentColor }))
                  }
                />,
              ]}
        </ListSection>
      </View>
      {agentUrl === null ? null : (
        <ListSection>
          <ListActionRow
            icon="globe"
            label={gt("About {name}", { name: view.title })}
            onPress={() => void tryOpenExternalUrl(agentUrl, "external-link")}
          />
        </ListSection>
      )}
      {hasSignedInAccount(view.picked, draft.driver) ? (
        <ListSection>
          <ListActionRow
            icon="globe"
            label={gt("More info")}
            description={gt(
              "We do not recommend managing multiple {provider} accounts in AgentVela.",
              { provider },
            )}
            onPress={() => void tryOpenExternalUrl(MULTIPLE_ACCOUNTS_FAQ_URL, "external-link")}
          />
        </ListSection>
      ) : null}
      {chatGpt ? null : (
        <>
          <View onLayout={({ nativeEvent }) => scroller.place("id", nativeEvent.layout.y)}>
            <ListSection
              problem={problems.has("id") ? (view.idProblem ?? undefined) : undefined}
              footer={gt("Letters, digits, '-', or '_'.")}
            >
              <ListInputRow
                label={gt("Instance ID")}
                value={view.instanceId}
                keyboard="verbatim"
                disabled={fixed}
                onChangeText={(instanceIdOverride) =>
                  onChange((current) => updateNewProvider(current, { instanceIdOverride }))
                }
              />
            </ListSection>
          </View>
          {view.hasOwnSettings ? (
            <ProviderConfigSections
              description={description}
              locked={fixed}
              disabled={fixed}
              draft={texts}
              problems={
                new Set(
                  [...problems].filter((id) => id !== "id" && id !== "name" && id !== "variables"),
                )
              }
              onPlaceSection={scroller.place}
              onOpenSecret={props.onOpenSecret}
              onChangeText={(id, text) =>
                onChange((current) =>
                  updateNewProviderText(current, description.instance, id, text),
                )
              }
              onChangeArguments={(rows) =>
                onChange((current) =>
                  updateNewProviderArguments(current, description.instance, rows),
                )
              }
              onApply={(next) => onChange((current) => applyNewProviderInstance(current, next))}
            />
          ) : null}
          {view.takesVariables ? (
            <VariableRows
              view={view}
              attempted={form.attempted}
              onOpen={props.onOpenVariable}
              onPlace={scroller.place}
            />
          ) : null}
        </>
      )}
    </SheetFormScrollView>
  );
}

/** A command's environment variables, each edited on its own page. */
function VariableRows(props: {
  readonly view: NewProviderView;
  readonly attempted: boolean;
  readonly onOpen: (variable: NewProviderVariable) => void;
  readonly onPlace: (id: NewProviderProblem, top: number) => void;
}) {
  const gt = useGT();
  const { listedVariables, variableProblems, targets } = props.view;
  const [problem] = props.attempted ? variableProblems.values() : [];
  return (
    <View onLayout={({ nativeEvent }) => props.onPlace("variables", nativeEvent.layout.y)}>
      <ListSection
        separated
        title={gt("Environment variables")}
        problem={problem}
        footer={gt("Sensitive values are stored separately and never returned to the app.")}
      >
        {listedVariables.map((variable) => (
          <ListRow
            key={variable.id}
            label={variable.form.name.trim() || gt("Unnamed")}
            detail={variable.form.sensitive ? gt("Secret") : variable.form.value.text}
            tone={props.attempted && variableProblems.has(variable.id) ? "danger" : "default"}
            disabled={targets.fixed}
            onPress={() => props.onOpen(variable)}
          />
        ))}
        <ListActionRow
          icon="plus"
          label={gt("Add variable")}
          disabled={targets.fixed}
          onPress={() => props.onOpen(newProviderVariable())}
        />
      </ListSection>
    </View>
  );
}

/** Signing in to the new account on each environment, which can also wait for its own page. */
function SignInPage({ view }: { readonly view: NewProviderView }) {
  const gt = useGT();
  const m = useMessages();
  const { added, sent, several } = view;
  if (sent === null) return null;
  return (
    <SheetFormScrollView>
      {added.map((environment) => {
        const { environmentId, label } = environment;
        const { account, status } = newProviderSignIn(environment, sent, m);
        const title = several ? label : undefined;
        return (
          <Fragment key={environmentId}>
            {status === null ? null : (
              <ListSection title={title}>
                <MatrixListRow
                  title={status.title}
                  note={status.detail === null ? null : { tone: status.tone, text: status.detail }}
                />
              </ListSection>
            )}
            {account === null ? null : (
              <ProviderAccount
                environment={environment}
                provider={account}
                title={status === null ? title : undefined}
              />
            )}
          </Fragment>
        );
      })}
      {newProviderAwaitsSignIn(added, sent) ? (
        <Text textRole="footnote" className="px-4 text-foreground-muted">
          {gt("You can also sign in later from the provider's page.")}
        </Text>
      ) : null}
    </SheetFormScrollView>
  );
}
