import {
  environmentFormFixedNote,
  environmentFormProblem,
  settleFormSave,
  startFormSave,
} from "@t3tools/client-runtime/environment-form";
import {
  addProviderTo,
  applyNewProviderInstance,
  chooseNewProvider,
  newProviderCloseQuestion,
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
import type { EnvironmentId } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Keyboard, View } from "react-native";

import { EnvironmentMachineSymbol } from "../../components/EnvironmentMachineSymbol";
import { ProviderIcon } from "../../components/ProviderIcon";
import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { ListInputRow } from "../../components/ui/ListInputRow";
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
import { SecretValueSections } from "./ProviderSecretSheets";
import { ProviderAccount } from "./ProviderAccount";
import { AccentSwatches } from "./SettingsProviderRouteScreen";

type Step = "environments" | "details" | "sign-in";
type DetailsScroller = ReturnType<typeof detailsScroller>;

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
  const [scroller] = useState(detailsScroller);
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
    setSteps([environments.length > 1 ? "environments" : "details"]);
  };
  const back = (step: Step) => () => setSteps((current) => current.slice(0, current.indexOf(step)));
  // Both a reply and the environment's own report can say it was added.
  const showSignIn = () =>
    setSteps((open) => {
      if (open.at(-1) === "sign-in") return open;
      // Also when the user went back a page while it was saved.
      return [
        ...(environments.length > 1 ? (["environments"] as const) : []),
        "details",
        "sign-in",
      ];
    });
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
    );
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
            onPress: () => setSteps(["environments", "details"]),
          },
          children: (
            <SheetFormScrollView>
              <EnvironmentChoices view={view} form={form} onChange={setForm} />
            </SheetFormScrollView>
          ),
        };
  const detailsPage: SheetPage | null =
    view === null || !steps.includes("details")
      ? null
      : {
          key: "details",
          title: view.option.label,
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
  const question = newProviderCloseQuestion(form, view, environments);
  const askToClose =
    question === null
      ? undefined
      : () =>
          Dialog.alert(m(question.title), m(question.message), [
            { text: m(question.stay), style: "cancel" },
            { text: m(question.leave), style: "destructive", onPress: () => setDiscarded(true) },
          ]);
  const { featured, more } = newProviderOptions(environments);

  return (
    <Sheet
      title={gt("Add provider", { $context: "verb, adds a provider" })}
      fullHeight
      open={!finished && !discarded}
      onCloseRequest={askToClose}
      dismissDisabled={saving}
      pages={[
        ...(environmentsPage === null ? [] : [environmentsPage]),
        ...(detailsPage === null ? [] : [detailsPage]),
        ...(signInPage === null ? [] : [signInPage]),
        ...(secretPage === null ? [] : [secretPage]),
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
          title={option.label}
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
  const notes = [
    fixed ? undefined : view.programNote === null ? undefined : m(view.programNote),
    draft.driver === "claudeAgent" && !fixed
      ? gt("To use an account that is already signed in, enter its config folder below.")
      : undefined,
    chatGpt ? gt("AgentVela downloads and manages Codex for you.") : undefined,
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
          <ProviderConfigSections
            description={description}
            locked={fixed}
            disabled={fixed}
            draft={texts}
            problems={new Set([...problems].filter((id) => id !== "id" && id !== "name"))}
            onPlaceSection={scroller.place}
            onOpenSecret={props.onOpenSecret}
            onChangeText={(id, text) =>
              onChange((current) => updateNewProviderText(current, description.instance, id, text))
            }
            onChangeArguments={() => {}}
            onApply={(next) => onChange((current) => applyNewProviderInstance(current, next))}
          />
        </>
      )}
    </SheetFormScrollView>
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
        const step = newProviderSignIn(environment, sent, m);
        const title = several ? label : undefined;
        return step.kind === "account" ? (
          <ProviderAccount
            key={environmentId}
            environment={environment}
            provider={step.provider}
            title={title}
          />
        ) : (
          <ListSection key={environmentId} title={title}>
            <MatrixListRow
              title={step.title}
              note={step.detail === null ? null : { tone: "muted", text: step.detail }}
            />
          </ListSection>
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
