import { useAtomValue } from "@effect/atom-react";
import {
  environmentFormFixedNote,
  environmentFormProblem,
} from "@t3tools/client-runtime/environment-form";
import {
  applyNewProviderInstance,
  chooseNewProvider,
  newProviderCloseQuestion,
  hasSignedInAccount,
  MULTIPLE_ACCOUNTS_FAQ_URL,
  type NewProviderOption,
  newProviderEnvironmentNote,
  type NewProviderForm,
  newProviderOptions,
  type NewProviderProblem,
  newProviderSecret,
  newProviderAwaitsSignIn,
  newProviderSignIn,
  newProviderView,
  type NewProviderView,
  toggleNewProviderEnvironment,
  updateNewProvider,
  updateNewProviderSecret,
  updateNewProviderText,
} from "@t3tools/client-runtime/new-provider";
import { normalizeProviderAccentColor } from "@t3tools/client-runtime/state/provider-instance-display";
import { msg } from "gt-i18n";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { View } from "nitro-ui-renderer";
import { type ComponentProps, type ReactNode, useEffect, useEffectEvent, useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { openUrl, randomUUID } from "../../platform/native.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { dismissKeyboard } from "../../ui/uikit.ts";
import { ProviderIcon } from "../modelPicker/ProviderIcon.tsx";
import {
  addProviderEditorAtom,
  type AddProviderPage,
  askToCloseAddProvider,
  closeAddProvider,
  saveAddProvider,
  showAddProviderSignIn,
  updateAddProvider,
} from "./addProviderEditor.ts";
import { ActionRow, ChoiceRow, FieldRow, Note, SettingsPage, TextBlock } from "./controls.tsx";
import { MatrixListRow } from "./EnvironmentMatrix.tsx";
import { MACHINE_SYMBOLS } from "./EnvironmentRows.tsx";
import { footerOf, providerConfigSections } from "./ProviderFields.tsx";
import { useProviderAccounts } from "./providers.ts";
import { AccentSwatches } from "./ProviderScreen.tsx";
import { secretValueSections } from "./ProviderSecretScreens.tsx";
import { ProviderAccount } from "./ProvidersScreen.tsx";

// Lets the sheet slide away before the new account's page is pushed under it.
const SHEET_CLOSE_MS = 600;

const useSettingsNavigation = () => useNavigation<StackNavigationProp<SettingsRoutes>>();

/** The form as the sheet's pages see it, or null while it closes. */
function useAddProvider() {
  const m = useMessages();
  const editor = useAtomValue(addProviderEditorAtom);
  const { environments } = useProviderAccounts();
  if (editor === null) return null;
  const { id, form, onAdded } = editor;
  return {
    id,
    form,
    onAdded,
    environments,
    view: newProviderView(form, environments, m),
    saving: form.choice.saving.size > 0,
    change: (update: (form: NewProviderForm) => NewProviderForm) => updateAddProvider(id, update),
  };
}

type Editor = NonNullable<ReturnType<typeof useAddProvider>>;
type StepProps = Editor & { readonly view: NewProviderView };

function SheetPage(props: {
  readonly title: string;
  readonly confirm?: ComponentProps<typeof NavigationBar>["confirm"];
  readonly scrollTo?: { readonly key: string } | null;
  readonly children: ReactNode;
}) {
  return (
    <View layout={{ flex: 1 }}>
      <NavigationBar
        itemStyle="standard"
        title={{ text: props.title }}
        {...(props.confirm === undefined ? {} : { confirm: props.confirm })}
      />
      <SettingsPage lazy scrollTo={props.scrollTo ?? null}>
        {props.children}
      </SettingsPage>
    </View>
  );
}

const Closing = () => <SettingsPage>{null}</SettingsPage>;

/** Adds a provider: which one, where, its details, then signing in, each a page of one sheet. */
export function AddProviderScreen() {
  const editor = useAddProvider();
  return editor === null ? <Closing /> : <ProviderChoices {...editor} />;
}

function ProviderChoices({ id, form, view, environments, saving, change }: Editor) {
  const m = useMessages();
  const navigation = useSettingsNavigation();
  const leave = useEffectEvent(() => {
    const question = newProviderCloseQuestion(form, view, environments);
    if (question === null) {
      closeAddProvider(id);
      return;
    }
    const { routes } = navigation.getState();
    const pages = routes
      .slice(routes.findIndex(({ name }) => name === "AddProvider"))
      .map(({ name, params }) => [name, params] as AddProviderPage);
    void askToCloseAddProvider(id, pages, question, view?.title ?? "", m);
  });
  useEffect(() => navigation.addListener("beforeRemove", () => leave()), [navigation]);
  const { featured, more } = newProviderOptions(environments);
  const row = (option: NewProviderOption) => (
    <MatrixListRow
      key={option.key}
      leading={<ProviderIcon driver={option.driverKind} size={22} />}
      title={option.label}
      note={option.note === undefined ? null : { tone: "muted", text: m(option.note) }}
      {...(option.badgeLabel ? { value: option.badgeLabel } : {})}
      chevron
      disabled={saving}
      onPress={() => {
        change((form) => chooseNewProvider(form, option, randomUUID, m));
        navigation.push(environments.length > 1 ? "AddProviderEnvironments" : "AddProviderDetails");
      }}
    />
  );
  return (
    <SheetPage title={m(msg({ context: "verb, adds a provider" })`Add provider`)}>
      <GroupedSection key="featured" separated>
        {featured.map(row)}
      </GroupedSection>
      {more.length === 0 ? null : (
        <GroupedSection key="more" separated title={m(msg("More providers"))}>
          {more.map(row)}
        </GroupedSection>
      )}
    </SheetPage>
  );
}

export function AddProviderEnvironmentsScreen() {
  const m = useMessages();
  const navigation = useSettingsNavigation();
  const editor = useAddProvider();
  if (editor === null || editor.view === null) return <Closing />;
  const { view } = editor;
  return (
    <SheetPage
      title={m(msg("Where to add it"))}
      confirm={{
        label: m(msg("Next")),
        forward: true,
        disabled: !view.targets.listed.some(({ picked }) => picked),
        onPress: () => navigation.push("AddProviderDetails"),
      }}
    >
      <EnvironmentChoices key="environments" {...editor} view={view} />
    </SheetPage>
  );
}

function EnvironmentChoices({ view, form, saving, change }: StepProps) {
  const m = useMessages();
  const { targets } = view;
  const fixedNote = environmentFormFixedNote(targets);
  return (
    <GroupedSection
      title={m(msg("Environments"))}
      separated
      problem={environmentFormProblem(targets, form.attempted && !saving, m)}
      {...(fixedNote === null ? {} : { footer: m(fixedNote) })}
    >
      {targets.listed.map((entry) => {
        const { environment, picked, saved, blocked } = entry;
        const note = newProviderEnvironmentNote(view, entry);
        return (
          <ChoiceRow
            key={environment.environmentId}
            title={environment.label}
            icon={MACHINE_SYMBOLS[environment.machine]}
            {...(note === null ? {} : { description: m(note) })}
            dimmed={blocked !== null}
            selected={saved || picked}
            // One that can't take it can still be let go of.
            disabled={saving || saved || (blocked !== null && !picked)}
            onPress={() =>
              change((current) => toggleNewProviderEnvironment(current, environment.environmentId))
            }
          />
        );
      })}
    </GroupedSection>
  );
}

export function AddProviderDetailsScreen() {
  const m = useMessages();
  const editor = useAddProvider();
  if (editor === null || editor.view === null) return <Closing />;
  const { view } = editor;
  if (view.description === undefined) {
    return (
      <SheetPage title={view.option.label}>
        <Note key="gone">
          {view.several
            ? m(msg("None of these environments is connected. What you entered is kept."))
            : m(msg("The environment is not connected. Reconnect it and try again."))}
        </Note>
      </SheetPage>
    );
  }
  return <ProviderDetails {...editor} view={view} description={view.description} />;
}

function ProviderDetails(
  props: StepProps & { readonly description: NonNullable<NewProviderView["description"]> },
) {
  const m = useMessages();
  const navigation = useSettingsNavigation();
  const { id, view, form, saving, change, description } = props;
  const { option, chatGpt, provider, draft, targets, texts, several, sent } = view;
  const { fixed } = targets;
  const [scrollTo, setScrollTo] = useState<{ readonly key: string } | null>(null);
  // The inputs keep their own text, so one is mounted again when something else changes its value.
  const [picks, setPicks] = useState(0);
  const [followed, setFollowed] = useState(view.instanceId);
  if (draft.instanceIdOverride === null && followed !== view.instanceId) {
    setFollowed(view.instanceId);
  }
  // Once the details are fixed, the field shows what was sent.
  const sentName = fixed ? draft.label : "";
  const problems = new Set<NewProviderProblem>(form.attempted ? view.problems : []);
  const environmentProblem = environmentFormProblem(targets, form.attempted && !saving, m);

  const signIn = () =>
    showAddProviderSignIn(
      id,
      navigation.getState().routes.map(({ name }) => name),
    );
  const showLanded = useEffectEvent(() => {
    if (navigation.isFocused()) signIn();
  });
  const landed = targets.complete && targets.landed;
  // A save whose reply was lost completes when its environment reconnects and reports the provider.
  useEffect(() => {
    if (landed) showLanded();
  }, [landed]);

  const save = async () => {
    dismissKeyboard();
    if (saving) return;
    if (targets.complete) {
      signIn();
      return;
    }
    if (sent === null || targets.chosen.length === 0) {
      change((current) => ({ ...current, attempted: true }));
      const [problem] = view.problems;
      setScrollTo({
        // The name shares its section with the color.
        key:
          problem === "name"
            ? "accentColor"
            : (problem ?? (several ? "environments" : "accentColor")),
      });
      return;
    }
    if (await saveAddProvider(id, view, m)) signIn();
    else setScrollTo({ key: several ? "environments" : "accentColor" });
  };

  const sections: ReadonlyArray<ReactNode> = [
    several && (fixed || environmentProblem !== undefined) ? (
      <EnvironmentChoices key="environments" {...props} />
    ) : null,
    <GroupedSection
      key="accentColor"
      separated
      problem={
        problems.has("name")
          ? (view.nameProblem ?? undefined)
          : problems.has("accentColor")
            ? m(msg`Enter a color as six hex digits, such as ${{ example: "#2563eb" }}.`)
            : several
              ? undefined
              : environmentProblem
      }
      {...footerOf(
        fixed || view.programNote === null ? undefined : m(view.programNote),
        draft.driver === "claudeAgent" && !fixed
          ? m(msg("To use an account that is already signed in, enter its config folder below."))
          : undefined,
        chatGpt ? m(msg("T3 Code downloads and manages Codex for you.")) : undefined,
      )}
    >
      <FieldRow
        key={`name:${view.needsName}:${sentName}`}
        label={m(msg("Name"))}
        placeholder={m(msg("Name, e.g. Work"))}
        defaultValue={draft.label}
        verbatim
        disabled={fixed}
        onChange={(label) => change((current) => updateNewProvider(current, { label }))}
      />
      {chatGpt
        ? null
        : [
            <AccentSwatches
              key="swatches"
              value={normalizeProviderAccentColor(draft.accentColor)}
              disabled={fixed}
              onPick={(accentColor) => {
                change((current) => updateNewProvider(current, { accentColor }));
                setPicks((count) => count + 1);
              }}
            />,
            <FieldRow
              key={`color:${picks}:${fixed}`}
              label={m(msg("Hex color"))}
              placeholder="#2563eb"
              defaultValue={draft.accentColor}
              verbatim
              disabled={fixed}
              onChange={(accentColor) =>
                change((current) => updateNewProvider(current, { accentColor }))
              }
            />,
          ]}
    </GroupedSection>,
    hasSignedInAccount(view.picked, draft.driver) ? (
      <GroupedSection key="accounts">
        <TextBlock
          lines={[
            m(msg`We do not recommend managing multiple ${{ provider }} accounts in T3 Code.`),
          ]}
        />
        <ActionRow
          icon="globe"
          title={m(msg("More info"))}
          onPress={() => openUrl(MULTIPLE_ACCOUNTS_FAQ_URL)}
        />
      </GroupedSection>
    ) : null,
    ...(chatGpt
      ? []
      : [
          <GroupedSection
            key="id"
            problem={problems.has("id") ? (view.idProblem ?? undefined) : undefined}
            footer={m(msg("Letters, digits, '-', or '_'."))}
          >
            <FieldRow
              key={`id:${followed}`}
              label={m(msg("Instance ID"))}
              defaultValue={view.instanceId}
              verbatim
              disabled={fixed}
              onChange={(instanceIdOverride) =>
                change((current) => updateNewProvider(current, { instanceIdOverride }))
              }
            />
          </GroupedSection>,
          ...providerConfigSections(m, {
            description,
            locked: fixed,
            disabled: fixed,
            draft: texts,
            problems: new Set(
              [...problems].filter((problem) => problem !== "id" && problem !== "name"),
            ),
            onOpenSecret: (setting) =>
              navigation.push("AddProviderSecret", { settingId: setting.id }),
            onChangeText: (field, text) =>
              change((current) =>
                updateNewProviderText(current, description.instance, field, text),
              ),
            onChangeArguments: () => {},
            onApply: (next) => change((current) => applyNewProviderInstance(current, next)),
          }),
        ]),
  ];
  return (
    <SheetPage
      title={option.label}
      scrollTo={scrollTo}
      confirm={{
        label: targets.complete
          ? m(msg("Next"))
          : m(msg({ context: "verb, adds a provider" })`Add provider`),
        forward: targets.complete,
        disabled: targets.stuck,
        busyLabel: saving ? m(msg("Saving…")) : undefined,
        onPress: () => void save(),
      }}
    >
      {sections}
    </SheetPage>
  );
}

export function AddProviderSecretScreen() {
  const m = useMessages();
  const { settingId } = useRoute().params as SettingsRoutes["AddProviderSecret"];
  const editor = useAddProvider();
  const secret =
    editor === null || editor.view === null ? null : newProviderSecret(editor.view, settingId, m);
  return editor === null || secret === null ? (
    <Closing />
  ) : (
    <SecretForm {...editor} secret={secret} />
  );
}

function SecretForm({
  secret,
  form,
  change,
}: Editor & { readonly secret: NonNullable<ReturnType<typeof newProviderSecret>> }) {
  const m = useMessages();
  const navigation = useSettingsNavigation();
  const { setting, draft, sources, problem } = secret;
  const [checked, setChecked] = useState(false);
  return (
    <SheetPage
      title={setting.label}
      confirm={{
        label: m(msg("Done")),
        onPress: () => {
          dismissKeyboard();
          if (problem === undefined) navigation.goBack();
          else setChecked(true);
        },
      }}
    >
      {secretValueSections(m, {
        setting,
        draft,
        sources,
        problem: checked || form.attempted ? problem : undefined,
        saving: false,
        onChange: (next) => {
          setChecked(false);
          change((current) => updateNewProviderSecret(current, setting.id, next));
        },
      })}
    </SheetPage>
  );
}

/** Signing in to the new account on each environment, which can also wait for its own page. */
export function AddProviderSignInScreen() {
  const m = useMessages();
  const navigation = useSettingsNavigation();
  const editor = useAddProvider();
  const view = editor?.view;
  if (!editor || !view || view.sent === null) return <Closing />;
  const { added, sent, several } = view;
  const finish = () => {
    const { routes } = navigation.getState();
    const first = routes.findIndex(({ name }) => name === "AddProvider");
    if (first > 0) navigation.pop(routes.length - first);
    const environmentIds = added.map(({ environmentId }) => environmentId);
    setTimeout(() => editor.onAdded(sent.instanceId, environmentIds), SHEET_CLOSE_MS);
  };
  return (
    <SheetPage title={m(msg("Sign in"))} confirm={{ label: m(msg("Done")), onPress: finish }}>
      {[
        ...added.map(({ environmentId, label, providers }) => {
          const step = newProviderSignIn({ providers }, sent, m);
          return step.kind === "account" ? (
            <ProviderAccount
              key={environmentId}
              environmentId={environmentId}
              environmentLabel={label}
              {...(several ? { title: label } : {})}
              provider={step.provider}
            />
          ) : (
            <GroupedSection key={environmentId} {...(several ? { title: label } : {})}>
              <MatrixListRow
                title={step.title}
                note={step.detail === null ? null : { tone: "muted", text: step.detail }}
              />
            </GroupedSection>
          );
        }),
        newProviderAwaitsSignIn(added, sent) ? (
          <Note key="later">{m(msg("You can also sign in later from the provider's page."))}</Note>
        ) : null,
      ]}
    </SheetPage>
  );
}
