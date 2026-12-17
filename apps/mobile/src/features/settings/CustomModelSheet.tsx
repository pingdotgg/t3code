import {
  customModelCloseQuestion,
  type CustomModelDraft,
  customModelDraft,
  type CustomModelMode,
  customModelPlaceholder,
  type EditorChoice,
  type EditorDescriptor,
  emptyEditorChoice,
  optionPresets,
  optionSources,
  settleCustomModel,
  type SettledCustomModel,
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
import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ServerProviderModel } from "@t3tools/contracts/server";
import type { CustomModelDefinition } from "@t3tools/shared/model";
import { type Msg, useGT, useMessages } from "gt-react-native";
import { useLayoutEffect, useRef, useState } from "react";
import { Keyboard, View } from "react-native";

import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { ListInputRow } from "../../components/ui/ListInputRow";
import { ListRow } from "../../components/ui/ListRow";
import { ListSection } from "../../components/ui/ListSection";
import { ListToggleRow } from "../../components/ui/ListToggleRow";
import { Sheet } from "../../components/ui/Sheet";
import type { SheetPage } from "../../components/ui/Sheet.types";
import { type SheetFormHandle, SheetFormScrollView } from "../../components/ui/SheetFormScrollView";
import { CatalogPicker } from "./CatalogPicker";
import type { useProviderInstanceEditor } from "./useProviderInstanceEditor";

type Problem = Extract<SettledCustomModel, { kind: "problem" }>;

/** Adds or edits a custom model, with the options the composer shows for it. */
export function CustomModelSheet(props: {
  readonly mode: CustomModelMode;
  readonly driver: ProviderDriverKind;
  readonly environmentLabel: string;
  readonly connected: boolean;
  /** Why custom models can't be changed, which can start while the form is open. */
  readonly lock: string | Msg | null;
  readonly models: ReadonlyArray<ServerProviderModel>;
  readonly customModels: ReadonlyArray<CustomModelDefinition>;
  readonly onSave: (
    customModels: CustomModelDefinition[],
  ) => ReturnType<ReturnType<typeof useProviderInstanceEditor>["save"]>;
  readonly onRemoved: (slug: string) => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { mode, driver, models, customModels } = props;
  const [draft, setDraft] = useState(() => customModelDraft(mode));
  const [problem, setProblem] = useState<Problem | null>(null);
  const [sent, setSent] = useState<CustomModelDefinition | null>(null);
  const [saving, setSaving] = useState(false);
  const [open, setOpen] = useState(true);
  const left = useRef(false);
  const [optionKey, setOptionKey] = useState<string | null>(null);
  const [choiceKey, setChoiceKey] = useState<string | null>(null);
  const [copying, setCopying] = useState(false);
  const scroll = useRef<SheetFormHandle | null>(null);
  const optionsTop = useRef(0);
  const presets = optionPresets(driver, m);
  const sources = optionSources(models);
  const listed = mode.kind === "edit" && listedByProvider(models, mode.entry.slug);
  const option = draft.descriptors.find(({ key }) => key === optionKey);
  const choice = option?.choices.find(({ key }) => key === choiceKey);
  const settled = settleCustomModel(mode, draft, models, customModels, sent, m);
  // A save whose reply was lost is done once the environment comes back and has the model.
  if (open && !saving && settled.kind === "saved") setOpen(false);

  const change = (update: (draft: CustomModelDraft) => CustomModelDraft) => {
    setProblem(null);
    setDraft(update);
  };
  const fail = (next: Problem) => {
    setProblem(next);
    scroll.current?.scrollToSection(next.field === "options" ? optionsTop.current : 0);
  };
  const store = async (
    next: ReadonlyArray<CustomModelDefinition>,
    sending: CustomModelDefinition | null = sent,
  ) => {
    if (!props.connected) {
      fail({
        kind: "problem",
        field: "form",
        text: gt`The environment is not connected. Reconnect it and try again.`,
      });
      return false;
    }
    if (props.lock !== null) {
      fail({ kind: "problem", field: "form", text: m(props.lock) });
      return false;
    }
    setSent(sending);
    setSaving(true);
    setProblem(null);
    const { saved, error } = await props.onSave([...next]);
    setSaving(false);
    if (!saved) {
      const text = error ?? gt`The connection dropped before this finished.`;
      if (left.current) Dialog.alert(gt`Could not save provider settings`, text);
      else fail({ kind: "problem", field: "form", text });
    }
    return saved;
  };
  const submit = async () => {
    Keyboard.dismiss();
    if (saving || !open || settled.kind === "saved") return;
    if (settled.kind === "problem") {
      fail(settled);
      return;
    }
    if (await store(settled.customModels, settled.sent)) setOpen(false);
  };
  const remove = (slug: string) => store(customModels.filter((entry) => entry.slug !== slug));
  // The environment can change while the question is open, and again during the save.
  const latest = useRef({ remove, onRemoved: props.onRemoved });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the native alert calls back later, and must act on the models of that moment
  useLayoutEffect(() => {
    latest.current = { remove, onRemoved: props.onRemoved };
  });
  const confirmRemoval = () => {
    if (mode.kind !== "edit") return;
    const { slug, name } = mode.entry;
    void Dialog.confirm({
      title: gt`Remove ${{ name }}?`,
      message: gt`It is removed from ${{ environment: props.environmentLabel }}.`,
      confirmText: gt`Remove`,
      destructive: true,
      onConfirm: () => {
        void latest.current.remove(slug).then((removed) => {
          if (!removed) return;
          // A model the provider listed when the question opened keeps its favorite and order.
          if (!listed) latest.current.onRemoved(slug);
          setOpen(false);
        });
      },
    });
  };
  const question = customModelCloseQuestion(mode, draft, saving);
  const locked = saving || props.lock !== null;

  const pages: SheetPage[] = [];
  if (copying) {
    pages.push({
      key: "copy",
      title: gt`Copy options`,
      onBack: () => setCopying(false),
      children: (
        <SheetFormScrollView>
          <CatalogPicker
            items={sources.map((model) => ({ id: model.slug, name: model.name, model }))}
            value=""
            disabled={locked}
            footer={gt`Replaces the options this model has now.`}
            searchLabel={gt`Search models`}
            placeholder={gt`Search models`}
            empty={gt`No models match.`}
            showAllLabel={(count) => gt`Show all ${{ count }} models`}
            onChange={({ model }) => {
              change((current) => withCopiedOptions(current, model, driver));
              setCopying(false);
            }}
          />
        </SheetFormScrollView>
      ),
    });
  }
  if (option !== undefined) {
    pages.push({
      key: "option",
      title: option.label.trim() || gt`Option`,
      onBack: () => setOptionKey(null),
      children: (
        <SheetFormScrollView>
          {presets.length === 0 ? null : (
            <ListSection separated title={gt`Option id`}>
              {presets.map((preset) => (
                <ListChoiceRow
                  key={preset.id}
                  label={preset.label}
                  description={preset.id}
                  selected={preset.id === option.id}
                  disabled={locked}
                  onPress={() => {
                    if (preset.id !== option.id) {
                      change((current) => withOptionPreset(current, option.key, preset));
                    }
                  }}
                />
              ))}
              <ListChoiceRow
                label={gt`Custom…`}
                selected={!presets.some(({ id }) => id === option.id)}
                disabled={locked}
                onPress={() => {
                  if (presets.some(({ id }) => id === option.id)) {
                    change((current) => withOptionPreset(current, option.key, null));
                  }
                }}
              />
            </ListSection>
          )}
          <ListSection separated>
            {presets.some(({ id }) => id === option.id) ? null : (
              <ListInputRow
                label={gt`ID`}
                accessibilityLabel={gt`Option id`}
                placeholder="optionId"
                value={option.id}
                keyboard="verbatim"
                disabled={locked}
                onChangeText={(id) => change((current) => withOption(current, option.key, { id }))}
              />
            )}
            <ListInputRow
              label={gt({ context: "noun, display name" })`Label`}
              accessibilityLabel={gt`Option label`}
              value={option.label}
              keyboard="verbatim"
              disabled={locked}
              onChangeText={(label) =>
                change((current) => withOption(current, option.key, { label }))
              }
            />
          </ListSection>
          <ListSection separated title={gt`Option type`}>
            {(["select", "boolean"] as const).map((type) => (
              <ListChoiceRow
                key={type}
                label={
                  type === "select"
                    ? gt`Choices`
                    : gt({ context: "noun, on/off option type" })`Toggle`
                }
                selected={option.type === type}
                disabled={locked}
                onPress={() => change((current) => withOption(current, option.key, { type }))}
              />
            ))}
          </ListSection>
          {option.type === "select" ? (
            <ListSection separated title={gt`Choices`}>
              {option.choices.map((entry) => (
                <ListRow
                  key={entry.key}
                  label={entry.label.trim() || entry.id.trim() || gt`Unnamed`}
                  {...(entry.id.trim() === "" ? {} : { description: entry.id.trim() })}
                  {...(entry.isDefault
                    ? { detail: gt({ context: "marks the default choice" })`Default` }
                    : {})}
                  disabled={locked}
                  onPress={() => setChoiceKey(entry.key)}
                />
              ))}
              <ListActionRow
                icon="plus"
                label={gt`Add choice`}
                disabled={locked}
                onPress={() => {
                  const added = emptyEditorChoice();
                  change((current) =>
                    withOption(current, option.key, { choices: [...option.choices, added] }),
                  );
                  setChoiceKey(added.key);
                }}
              />
            </ListSection>
          ) : null}
          <ListSection>
            <ListActionRow
              icon="trash"
              tone="danger"
              label={gt`Remove option`}
              disabled={locked}
              onPress={() => {
                setOptionKey(null);
                change((current) => withoutOption(current, option.key));
              }}
            />
          </ListSection>
        </SheetFormScrollView>
      ),
    });
  }
  if (option !== undefined && choice !== undefined) {
    pages.push({
      key: "choice",
      title: choice.label.trim() || gt`Choice`,
      onBack: () => setChoiceKey(null),
      children: (
        <ChoicePage
          option={option}
          choice={choice}
          locked={locked}
          onChange={(patch) =>
            change((current) => withChoice(current, option.key, choice.key, patch))
          }
          onRemove={() => {
            setChoiceKey(null);
            change((current) =>
              withOption(current, option.key, {
                choices: option.choices.filter(({ key }) => key !== choice.key),
              }),
            );
          }}
        />
      ),
    });
  }

  return (
    <Sheet
      title={mode.kind === "add" ? gt`Add custom model` : gt`Edit ${{ name: mode.entry.name }}`}
      fullHeight
      open={open}
      dismissDisabled={saving}
      onCloseRequest={
        question !== null
          ? () =>
              Dialog.alert(m(question.title), m(question.message), [
                { text: m(question.stay), style: "cancel" },
                {
                  text: m(question.leave),
                  style: "destructive",
                  onPress: () => {
                    left.current = true;
                    setOpen(false);
                  },
                },
              ])
          : undefined
      }
      confirm={{
        label:
          mode.kind === "add"
            ? gt({ context: "verb, adds a custom model" })`Add`
            : gt({ context: "verb" })`Save`,
        loading: saving,
        disabled: props.lock !== null,
        onPress: () => void submit(),
      }}
      pages={pages}
      onClose={props.onClose}
    >
      <SheetFormScrollView ref={scroll}>
        <ListSection
          separated
          problem={problem === null || problem.field === "options" ? undefined : problem.text}
          {...(props.lock === null ? {} : { footer: m(props.lock) })}
        >
          <ListInputRow
            label={gt`Model ID`}
            placeholder={customModelPlaceholder(driver)}
            value={draft.slug}
            keyboard="verbatim"
            autoFocus={mode.kind === "add"}
            disabled={locked || mode.kind === "edit"}
            onChangeText={(slug) => change((current) => ({ ...current, slug }))}
          />
          <ListInputRow
            label={gt`Name`}
            accessibilityLabel={gt`Display name`}
            placeholder={draft.slug}
            value={draft.name}
            keyboard="verbatim"
            disabled={locked}
            onChangeText={(name) => change((current) => ({ ...current, name }))}
          />
        </ListSection>
        <View
          onLayout={({ nativeEvent }) => {
            optionsTop.current = nativeEvent.layout.y;
          }}
        >
          <ListSection
            separated
            title={gt`Options shown in the composer`}
            problem={problem?.field === "options" ? problem.text : undefined}
            {...(listed
              ? { footer: m(listedModelOptionsNotice) }
              : draft.descriptors.length > 0
                ? {}
                : {
                    footer: gt`No custom options. The composer uses the provider's default options.`,
                  })}
          >
            {draft.descriptors.map((descriptor) => (
              <OptionRow
                key={descriptor.key}
                option={descriptor}
                disabled={locked}
                onPress={() => setOptionKey(descriptor.key)}
              />
            ))}
            {unusedOptionPresets(draft, presets).map((preset) => (
              <ListActionRow
                key={preset.id}
                icon="plus"
                label={preset.label}
                disabled={locked}
                onPress={() => change((current) => withNewOption(current, preset).draft)}
              />
            ))}
            <ListActionRow
              icon="plus"
              label={gt`Custom option`}
              disabled={locked}
              onPress={() => {
                const added = withNewOption(draft, null);
                change(() => added.draft);
                setOptionKey(added.key);
              }}
            />
            {sources.length === 0 ? null : (
              <ListActionRow
                icon="doc.on.doc"
                label={gt`Copy options from a built-in model`}
                disabled={locked}
                onPress={() => setCopying(true)}
              />
            )}
          </ListSection>
        </View>
        {mode.kind === "add" ? null : (
          <ListSection>
            <ListActionRow
              icon="trash"
              tone="danger"
              label={gt`Remove custom model`}
              disabled={locked}
              onPress={confirmRemoval}
            />
          </ListSection>
        )}
      </SheetFormScrollView>
    </Sheet>
  );
}

function OptionRow(props: {
  readonly option: EditorDescriptor;
  readonly disabled: boolean;
  readonly onPress: () => void;
}) {
  const gt = useGT();
  const { option } = props;
  const id = option.id.trim();
  return (
    <ListRow
      label={option.label.trim() || id || gt`Unnamed`}
      {...(option.type === "select" && option.choices.length > 0
        ? {
            description: option.choices
              .map(({ label, id: value }) => label.trim() || value.trim())
              .filter(Boolean)
              .join(", "),
          }
        : {})}
      oneLine
      {...(id === "" ? {} : { detail: id })}
      disabled={props.disabled}
      onPress={props.onPress}
    />
  );
}

function ChoicePage(props: {
  readonly option: EditorDescriptor;
  readonly choice: EditorChoice;
  readonly locked: boolean;
  readonly onChange: (patch: Partial<EditorChoice>) => void;
  readonly onRemove: () => void;
}) {
  const gt = useGT();
  const { choice, locked, onChange } = props;
  return (
    <SheetFormScrollView>
      <ListSection separated>
        <ListInputRow
          label={gt`Value`}
          accessibilityLabel={gt`Choice value`}
          value={choice.id}
          keyboard="verbatim"
          disabled={locked}
          onChangeText={(id) => onChange({ id })}
        />
        <ListInputRow
          label={gt({ context: "noun, display name" })`Label`}
          accessibilityLabel={gt`Choice label`}
          placeholder={choice.id}
          value={choice.label}
          keyboard="verbatim"
          disabled={locked}
          onChangeText={(label) => onChange({ label })}
        />
        <ListToggleRow
          label={gt({ context: "marks the default choice" })`Default`}
          value={choice.isDefault}
          disabled={locked}
          onValueChange={(isDefault) => onChange({ isDefault })}
        />
      </ListSection>
      <ListSection>
        <ListActionRow
          icon="trash"
          tone="danger"
          label={gt`Remove choice`}
          disabled={locked}
          onPress={props.onRemove}
        />
      </ListSection>
    </SheetFormScrollView>
  );
}
