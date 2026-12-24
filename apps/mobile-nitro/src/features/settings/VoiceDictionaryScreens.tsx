import {
  addSpeechAlias,
  addSpeechTerms,
  mergeSpeechWords,
  removeSpeechAlias,
  removeSpeechTerm,
} from "@t3tools/client-runtime/speech-preferences";
import type { SpeechCustomWords } from "@t3tools/contracts/speech";
import { msg } from "gt-i18n";
import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { ActionRow, FieldRow, SettingsPage } from "./controls.tsx";
import { useSettingsEnvironmentMenu } from "./EnvironmentPicker.tsx";
import { useScopedServerSettings } from "./useScopedServerSettings.ts";
import { useSpeechPreferences } from "./useSpeechPreferences.ts";

type EditWords = (words: SpeechCustomWords) => SpeechCustomWords | null;

/** This phone's dictionary, or the one shared by everything the Settings filter selects. */
export function useSpeechDictionary(shared: boolean) {
  const [preferences, changePreferences] = useSpeechPreferences();
  const scoped = useScopedServerSettings();
  const dictionaries = shared
    ? scoped.targets.map((target) => target.settings.speechProjectCustomWords)
    : [preferences.speechCustomWords];
  return {
    words: mergeSpeechWords(dictionaries),
    total: dictionaries.length,
    projectLabel: shared ? scoped.projectLabel : null,
    lockedReason: shared ? scoped.lockedReason("speechProjectCustomWords") : undefined,
    accepts: (edit: EditWords) => dictionaries.some((words) => edit(words) !== null),
    edit: async (edit: EditWords): Promise<boolean> => {
      if (shared) {
        return scoped.write((settings) => {
          const speechProjectCustomWords = edit(settings.speechProjectCustomWords);
          return speechProjectCustomWords && { speechProjectCustomWords };
        });
      }
      return changePreferences(({ speechCustomWords }) => ({
        speechCustomWords: edit(speechCustomWords) ?? speechCustomWords,
      })).then(
        () => true,
        () => false,
      );
    },
  };
}

type Dictionary = ReturnType<typeof useSpeechDictionary>;

/** A list that grows from the field above it, with Add in the header. */
function WordListPage(props: {
  readonly title: string;
  readonly fieldLabel: string;
  readonly footer: string;
  readonly shared: boolean;
  readonly dictionary: Dictionary;
  readonly add: (draft: string) => EditWords;
  readonly children: ReactNode;
}) {
  const m = useMessages();
  const environmentMenu = useSettingsEnvironmentMenu();
  const { dictionary } = props;
  // The input is uncontrolled: a new revision replaces it, with the text it starts from.
  const [field, setField] = useState({ revision: 0, initial: "", draft: "" });
  const locked = dictionary.lockedReason !== undefined || dictionary.total === 0;
  const addable = !locked && dictionary.accepts(props.add(field.draft));
  const add = async () => {
    if (!addable) return;
    const { draft } = field;
    const fill = (text: string) =>
      setField(({ revision }) => ({ revision: revision + 1, initial: text, draft: text }));
    fill("");
    if (await dictionary.edit(props.add(draft))) return;
    // What was typed meanwhile stays.
    setField((current) =>
      current.draft === "" ? { revision: current.revision + 1, initial: draft, draft } : current,
    );
  };
  const latestAdd = useRef(add);
  useLayoutEffect(() => {
    latestAdd.current = add;
  });
  // Leaving the page keeps a word that was typed but not added.
  useEffect(() => () => void latestAdd.current(), []);
  return (
    <View layout={{ flex: 1 }}>
      <NavigationBar
        itemStyle="standard"
        title={{ text: props.title }}
        {...(props.shared && environmentMenu.filters !== null
          ? { filters: environmentMenu.filters }
          : {})}
        confirm={{
          label: m(msg({ context: "verb, add a word" })`Add`),
          disabled: !addable,
          onPress: () => void add(),
        }}
      />
      <SettingsPage lazy>
        <GroupedSection key="field" footer={dictionary.lockedReason ?? props.footer}>
          <FieldRow
            key={field.revision}
            placeholder={props.fieldLabel}
            defaultValue={field.initial}
            verbatim
            autoFocus={field.revision > 0}
            disabled={locked}
            onChange={(draft) => setField((current) => ({ ...current, draft }))}
          />
        </GroupedSection>
        {props.children}
      </SettingsPage>
    </View>
  );
}

export function VoiceDictionaryScreen() {
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const { shared } = useRoute().params as SettingsRoutes["VoiceDictionary"];
  const dictionary = useSpeechDictionary(shared);
  const { words, total, projectLabel } = dictionary;
  return (
    <WordListPage
      title={
        !shared
          ? m(msg("Your dictionary"))
          : projectLabel === null
            ? m(msg("Shared dictionary"))
            : m(msg("Project dictionary"))
      }
      fieldLabel={m(msg("Add words, separated by commas"))}
      footer={
        !shared
          ? m(msg("Names and terms to spell your way, saved on this device."))
          : projectLabel === null
            ? m(msg("Used by everyone who dictates on the selected environments."))
            : m(msg`Used by everyone who dictates in ${{ label: projectLabel }}.`)
      }
      shared={shared}
      dictionary={dictionary}
      add={(draft) => (current) => addSpeechTerms(current, draft)}
    >
      {words.length === 0 ? null : (
        <GroupedSection key="words" title={m(msg("Words"))} separated>
          {words.map(({ term, aliases, count }) => (
            <GroupedRow
              key={term}
              title={term}
              {...(aliases.length === 0 ? {} : { subtitle: aliases.join(", ") })}
              {...(count < total ? { detail: m(msg`${{ count }} of ${{ total }}`) } : {})}
              chevron
              onPress={() => navigation.push("VoiceWord", { shared, term })}
            />
          ))}
        </GroupedSection>
      )}
    </WordListPage>
  );
}

export function VoiceWordScreen() {
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const { shared, term } = useRoute().params as SettingsRoutes["VoiceWord"];
  const dictionary = useSpeechDictionary(shared);
  const aliases = dictionary.words.find((word) => word.term === term)?.aliases ?? [];
  const locked = dictionary.lockedReason !== undefined;
  return (
    <WordListPage
      title={term}
      fieldLabel={m(msg("Add a misspelling"))}
      footer={m(msg`Dictation writes ${{ term }} when it hears one of these.`)}
      shared={shared}
      dictionary={dictionary}
      add={(draft) => (current) => addSpeechAlias(current, term, draft)}
    >
      {aliases.length === 0 ? null : (
        <GroupedSection key="aliases" title={m(msg("Misspellings"))} separated>
          {aliases.map((alias) => (
            <ActionRow
              key={alias}
              icon="xmark"
              title={alias}
              disabled={locked}
              onPress={() =>
                void dictionary.edit((current) => removeSpeechAlias(current, term, alias))
              }
            />
          ))}
        </GroupedSection>
      )}
      <GroupedSection key="delete">
        <ActionRow
          icon="trash"
          title={m(msg("Delete word"))}
          destructive
          disabled={locked}
          onPress={() => {
            void dictionary.edit((current) => removeSpeechTerm(current, term));
            navigation.goBack();
          }}
        />
      </GroupedSection>
    </WordListPage>
  );
}
