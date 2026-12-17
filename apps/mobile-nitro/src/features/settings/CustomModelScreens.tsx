import { useAtomValue } from "@effect/atom-react";
import {
  customModelCloseQuestion,
  customModelPlaceholder,
  emptyEditorChoice,
  optionPresets,
  optionSources,
  settleCustomModel,
  unusedOptionPresets,
  withChoice,
  withCopiedOptions,
  withNewOption,
  withOption,
  withOptionPreset,
  withoutOption,
} from "@t3tools/client-runtime/custom-model-editor";
import {
  listedByProvider,
  listedModelOptionsNotice,
} from "@t3tools/client-runtime/provider-models";
import type { CustomModelDefinition } from "@t3tools/shared/model";
import { foldSearchText } from "@t3tools/shared/path";
import { msg } from "gt-i18n";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { View } from "nitro-ui-renderer";
import {
  type ComponentProps,
  type ReactNode,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
} from "react";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { alert, confirm, dismissKeyboard } from "../../ui/uikit.ts";
import { ActionRow, ChoiceRow, FieldRow, SettingsPage, ToggleRow } from "./controls.tsx";
import {
  askToCloseCustomModel,
  changeCustomModel,
  closeCustomModel,
  type CustomModelForm,
  customModelFormAtom,
  type CustomModelPage,
  customModelPageAtom,
  patchCustomModelForm,
  readCustomModelForm,
} from "./customModelForm.ts";
import { MatrixListRow } from "./EnvironmentMatrix.tsx";
import { footerOf } from "./ProviderFields.tsx";

const useSettingsNavigation = () => useNavigation<StackNavigationProp<SettingsRoutes>>();

interface FormProps {
  readonly form: CustomModelForm;
  readonly page: CustomModelPage;
}

/** The open form and the page it saves through, or null while the sheet closes. */
function useForm(): FormProps | null {
  const form = useAtomValue(customModelFormAtom);
  const page = useAtomValue(customModelPageAtom);
  return form === null || page === null ? null : { form, page };
}

const isLocked = ({ form, page }: FormProps) => form.saving || page.lock !== null;

const Closing = () => <SettingsPage>{null}</SettingsPage>;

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

/** apps/mobile's CustomModelSheet: a custom model, with the options the composer shows for it. */
export function CustomModelScreen() {
  const form = useForm();
  return form === null ? <Closing /> : <ModelForm key={form.form.id} {...form} />;
}

function ModelForm({ form, page }: FormProps) {
  const m = useMessages();
  const navigation = useSettingsNavigation();
  const { id, mode, draft, problem, saving } = form;
  const { driver, models, customModels } = page;
  const listed = mode.kind === "edit" && listedByProvider(models, mode.entry.slug);
  const [scrollTo, setScrollTo] = useState<{ readonly key: string } | null>(null);
  const finished = useRef(false);
  const presets = optionPresets(driver, m);
  const settled = settleCustomModel(mode, draft, models, customModels, form.sent, m);
  const locked = isLocked({ form, page });

  const leave = useEffectEvent(() => {
    const question = finished.current ? null : customModelCloseQuestion(mode, draft, saving);
    if (question === null) {
      closeCustomModel(id);
      return;
    }
    const { routes } = navigation.getState();
    const pages = routes
      .slice(routes.findIndex(({ name }) => name === "CustomModel"))
      .map(({ name, params }) => [name, params] as Parameters<typeof navigation.push>);
    void askToCloseCustomModel(id, pages, question, m);
  });
  useEffect(() => navigation.addListener("beforeRemove", () => leave()), [navigation]);

  const finish = () => {
    finished.current = true;
    if (navigation.isFocused()) navigation.goBack();
  };
  const finishLanded = useEffectEvent(() => {
    // With an option's page over the form, the user closes it from there with the check mark.
    if (navigation.isFocused()) finish();
  });
  const landed = !saving && settled.kind === "saved";
  // A save whose reply was lost is done once the environment comes back and has the model.
  useEffect(() => {
    if (landed) finishLanded();
  }, [landed]);

  const fail = (next: NonNullable<CustomModelForm["problem"]>) => {
    patchCustomModelForm(id, { problem: next });
    setScrollTo({ key: next.field === "options" ? "options" : "model" });
  };
  const store = async (
    next: ReadonlyArray<CustomModelDefinition>,
    sent: CustomModelDefinition | null = form.sent,
  ) => {
    const current = appAtomRegistry.get(customModelPageAtom);
    if (current === null || !current.connected) {
      fail({
        kind: "problem",
        field: "form",
        text: m(msg("The environment is not connected. Reconnect it and try again.")),
      });
      return false;
    }
    if (current.lock !== null) {
      fail({ kind: "problem", field: "form", text: mNow(current.lock) });
      return false;
    }
    patchCustomModelForm(id, { sent, saving: true, problem: null });
    const { saved, error } = await current.save(next);
    if (!saved) {
      const text = error ?? mNow(msg("The connection dropped before this finished."));
      if (readCustomModelForm(id) === null) {
        // The sheet that would say so was closed meanwhile.
        alert(mNow(msg("Could not save provider settings")), text);
        return false;
      }
      patchCustomModelForm(id, { saving: false });
      fail({ kind: "problem", field: "form", text });
      return false;
    }
    patchCustomModelForm(id, { saving: false });
    return true;
  };
  const submit = async () => {
    dismissKeyboard();
    if (saving) return;
    if (settled.kind === "saved") {
      finish();
      return;
    }
    if (settled.kind === "problem") {
      fail(settled);
      return;
    }
    if (await store(settled.customModels, settled.sent)) finish();
  };
  const remove = async () => {
    if (mode.kind !== "edit") return;
    const { slug, name } = mode.entry;
    const confirmed = await confirm({
      title: m(msg`Remove ${{ name }}?`),
      message: m(msg`It is removed from ${{ environment: page.environmentLabel }}.`),
      confirmText: m(msg("Remove")),
      destructive: true,
    });
    if (!confirmed) return;
    // The page may have changed while the question was open, and again during the save.
    const latest = appAtomRegistry.get(customModelPageAtom)?.customModels ?? [];
    if (!(await store(latest.filter((entry) => entry.slug !== slug)))) return;
    // By now another provider's page can be open.
    const current = appAtomRegistry.get(customModelPageAtom);
    // A model the provider listed when the question opened keeps its favorite and order.
    if (!listed) (current?.key === page.key ? current : page).removed(slug);
    finish();
  };

  return (
    <SheetPage
      title={
        mode.kind === "add" ? m(msg("Add custom model")) : m(msg`Edit ${{ name: mode.entry.name }}`)
      }
      scrollTo={scrollTo}
      confirm={{
        label:
          mode.kind === "add"
            ? m(msg({ context: "verb, adds a custom model" })`Add`)
            : m(msg({ context: "verb" })`Save`),
        disabled: page.lock !== null,
        busyLabel: saving ? m(msg("Saving…")) : undefined,
        onPress: () => void submit(),
      }}
    >
      <GroupedSection
        key="model"
        separated
        problem={problem === null || problem.field === "options" ? undefined : problem.text}
        {...footerOf(page.lock === null ? undefined : m(page.lock))}
      >
        <FieldRow
          label={m(msg("Model ID"))}
          placeholder={customModelPlaceholder(driver)}
          defaultValue={draft.slug}
          verbatim
          disabled={locked || mode.kind === "edit"}
          onChange={(slug) => changeCustomModel(id, (current) => ({ ...current, slug }))}
        />
        <FieldRow
          label={m(msg("Name"))}
          placeholder={mode.kind === "edit" ? draft.slug : m(msg("Display name"))}
          defaultValue={draft.name}
          verbatim
          disabled={locked}
          onChange={(name) => changeCustomModel(id, (current) => ({ ...current, name }))}
        />
      </GroupedSection>
      <GroupedSection
        key="options"
        separated
        title={m(msg("Options shown in the composer"))}
        problem={problem?.field === "options" ? problem.text : undefined}
        {...footerOf(
          listed
            ? m(listedModelOptionsNotice)
            : draft.descriptors.length > 0
              ? undefined
              : m(msg("No custom options. The composer uses the provider's default options.")),
        )}
      >
        {draft.descriptors.map((option) => {
          const optionId = option.id.trim();
          const choices = option.choices
            .map(({ label, id: value }) => label.trim() || value.trim())
            .filter(Boolean)
            .join(", ");
          return (
            <MatrixListRow
              oneLine
              key={option.key}
              title={option.label.trim() || optionId || m(msg("Unnamed"))}
              note={
                option.type === "select" && choices !== "" ? { tone: "muted", text: choices } : null
              }
              {...(optionId === "" ? {} : { value: optionId })}
              chevron
              disabled={locked}
              onPress={() => navigation.push("CustomModelOption", { optionKey: option.key })}
            />
          );
        })}
        {unusedOptionPresets(draft, presets).map((preset) => (
          <ActionRow
            key={preset.id}
            icon="plus"
            title={preset.label}
            disabled={locked}
            onPress={() => changeCustomModel(id, (current) => withNewOption(current, preset).draft)}
          />
        ))}
        <ActionRow
          key="custom"
          icon="plus"
          title={m(msg("Custom option"))}
          disabled={locked}
          onPress={() => {
            const added = withNewOption(draft, null);
            changeCustomModel(id, () => added.draft);
            navigation.push("CustomModelOption", { optionKey: added.key });
          }}
        />
        {optionSources(models).length === 0 ? null : (
          <ActionRow
            key="copy"
            icon="doc.on.doc"
            title={m(msg("Copy options from a built-in model"))}
            disabled={locked}
            onPress={() => navigation.push("CustomModelCopy")}
          />
        )}
      </GroupedSection>
      {mode.kind === "add" ? null : (
        <GroupedSection key="remove">
          <ActionRow
            icon="trash"
            destructive
            title={m(msg("Remove custom model"))}
            disabled={locked}
            onPress={() => void remove()}
          />
        </GroupedSection>
      )}
    </SheetPage>
  );
}

export function CustomModelOptionScreen() {
  const m = useMessages();
  const navigation = useSettingsNavigation();
  const { optionKey } = useRoute().params as SettingsRoutes["CustomModelOption"];
  const opened = useForm();
  const option = opened?.form.draft.descriptors.find(({ key }) => key === optionKey);
  if (opened === null || option === undefined) return <Closing />;
  const { id } = opened.form;
  const locked = isLocked(opened);
  const presets = optionPresets(opened.page.driver, m);
  const preset = presets.find((candidate) => candidate.id === option.id);
  const change = (patch: Parameters<typeof withOption>[2]) =>
    changeCustomModel(id, (draft) => withOption(draft, optionKey, patch));
  return (
    <SheetPage title={option.label.trim() || m(msg("Option"))}>
      {presets.length === 0 ? null : (
        <GroupedSection key="preset" separated title={m(msg("Option id"))}>
          {presets.map((candidate) => (
            <ChoiceRow
              key={candidate.id}
              title={candidate.label}
              description={candidate.id}
              selected={candidate === preset}
              disabled={locked}
              onPress={() => {
                if (candidate !== preset) {
                  changeCustomModel(id, (draft) => withOptionPreset(draft, optionKey, candidate));
                }
              }}
            />
          ))}
          <ChoiceRow
            key="custom"
            title={m(msg("Custom…"))}
            selected={preset === undefined}
            disabled={locked}
            onPress={() => {
              if (preset !== undefined) {
                changeCustomModel(id, (draft) => withOptionPreset(draft, optionKey, null));
              }
            }}
          />
        </GroupedSection>
      )}
      <GroupedSection key="names" separated>
        {preset === undefined ? (
          <FieldRow
            key="id"
            label={m(msg("ID"))}
            placeholder="optionId"
            defaultValue={option.id}
            verbatim
            disabled={locked}
            onChange={(text) => change({ id: text })}
          />
        ) : null}
        {/* The input keeps its own text, so a preset that fills it in mounts it again. */}
        <FieldRow
          key={`label:${preset?.id ?? ""}`}
          label={m(msg({ context: "noun, display name" })`Label`)}
          defaultValue={option.label}
          verbatim
          disabled={locked}
          onChange={(label) => change({ label })}
        />
      </GroupedSection>
      <GroupedSection key="type" separated title={m(msg("Option type"))}>
        <ChoiceRow
          title={m(msg("Choices"))}
          selected={option.type === "select"}
          disabled={locked}
          onPress={() => change({ type: "select" })}
        />
        <ChoiceRow
          title={m(msg({ context: "noun, on/off option type" })`Toggle`)}
          selected={option.type === "boolean"}
          disabled={locked}
          onPress={() => change({ type: "boolean" })}
        />
      </GroupedSection>
      {option.type === "boolean" ? null : (
        <GroupedSection key="choices" separated title={m(msg("Choices"))}>
          {option.choices.map((choice) => (
            <MatrixListRow
              oneLine
              key={choice.key}
              title={choice.label.trim() || choice.id.trim() || m(msg("Unnamed"))}
              note={choice.id.trim() === "" ? null : { tone: "muted", text: choice.id.trim() }}
              {...(choice.isDefault
                ? { value: m(msg({ context: "marks the default choice" })`Default`) }
                : {})}
              chevron
              disabled={locked}
              onPress={() =>
                navigation.push("CustomModelChoice", { optionKey, choiceKey: choice.key })
              }
            />
          ))}
          <ActionRow
            key="add"
            icon="plus"
            title={m(msg("Add choice"))}
            disabled={locked}
            onPress={() => {
              const added = emptyEditorChoice();
              change({ choices: [...option.choices, added] });
              navigation.push("CustomModelChoice", { optionKey, choiceKey: added.key });
            }}
          />
        </GroupedSection>
      )}
      <GroupedSection key="remove">
        <ActionRow
          icon="trash"
          destructive
          title={m(msg("Remove option"))}
          disabled={locked}
          onPress={() => {
            navigation.goBack();
            changeCustomModel(id, (draft) => withoutOption(draft, optionKey));
          }}
        />
      </GroupedSection>
    </SheetPage>
  );
}

export function CustomModelChoiceScreen() {
  const m = useMessages();
  const navigation = useSettingsNavigation();
  const { optionKey, choiceKey } = useRoute().params as SettingsRoutes["CustomModelChoice"];
  const opened = useForm();
  const option = opened?.form.draft.descriptors.find(({ key }) => key === optionKey);
  const choice = option?.choices.find(({ key }) => key === choiceKey);
  if (opened === null || option === undefined || choice === undefined) return <Closing />;
  const { id } = opened.form;
  const locked = isLocked(opened);
  const change = (patch: Parameters<typeof withChoice>[3]) =>
    changeCustomModel(id, (draft) => withChoice(draft, optionKey, choiceKey, patch));
  return (
    <SheetPage title={choice.label.trim() || m(msg("Choice"))}>
      <GroupedSection key="choice" separated>
        <FieldRow
          label={m(msg("Value"))}
          defaultValue={choice.id}
          verbatim
          disabled={locked}
          onChange={(text) => change({ id: text })}
        />
        <FieldRow
          label={m(msg({ context: "noun, display name" })`Label`)}
          defaultValue={choice.label}
          verbatim
          disabled={locked}
          onChange={(label) => change({ label })}
        />
        <ToggleRow
          title={m(msg({ context: "marks the default choice" })`Default`)}
          value={choice.isDefault}
          disabled={locked}
          onChange={(isDefault) => change({ isDefault })}
        />
      </GroupedSection>
      <GroupedSection key="remove">
        <ActionRow
          icon="trash"
          destructive
          title={m(msg("Remove choice"))}
          disabled={locked}
          onPress={() => {
            navigation.goBack();
            changeCustomModel(id, (draft) =>
              withOption(draft, optionKey, {
                choices: option.choices.filter(({ key }) => key !== choiceKey),
              }),
            );
          }}
        />
      </GroupedSection>
    </SheetPage>
  );
}

const SHOWN_SOURCES = 20;

export function CustomModelCopyScreen() {
  const m = useMessages();
  const navigation = useSettingsNavigation();
  const opened = useForm();
  const [query, setQuery] = useState("");
  const [showAll, setShowAll] = useState(false);
  if (opened === null) return <Closing />;
  const { form, page } = opened;
  const needle = foldSearchText(query.trim());
  const matches = optionSources(page.models).filter(({ name, slug }) =>
    foldSearchText(`${name} ${slug}`).includes(needle),
  );
  const shown = showAll ? matches : matches.slice(0, SHOWN_SOURCES);
  return (
    <SheetPage title={m(msg("Copy options"))}>
      <GroupedSection key="search">
        <FieldRow
          placeholder={m(msg("Search models"))}
          defaultValue={query}
          verbatim
          onChange={setQuery}
        />
      </GroupedSection>
      <GroupedSection
        key="models"
        separated
        footer={m(msg("Replaces the options this model has now."))}
      >
        {matches.length > 0 ? null : (
          <MatrixListRow key="empty" dimmed title={m(msg("No models match."))} />
        )}
        {shown.map((model) => (
          <MatrixListRow
            oneLine
            key={`model:${model.slug}`}
            title={model.name}
            note={model.name === model.slug ? null : { tone: "muted", text: model.slug }}
            disabled={isLocked(opened)}
            onPress={() => {
              dismissKeyboard();
              changeCustomModel(form.id, (draft) => withCopiedOptions(draft, model, page.driver));
              navigation.goBack();
            }}
          />
        ))}
        {shown.length === matches.length ? null : (
          <MatrixListRow
            oneLine
            key="all"
            tone="action"
            title={m(msg`Show all ${{ count: matches.length }} models`)}
            onPress={() => setShowAll(true)}
          />
        )}
      </GroupedSection>
    </SheetPage>
  );
}
