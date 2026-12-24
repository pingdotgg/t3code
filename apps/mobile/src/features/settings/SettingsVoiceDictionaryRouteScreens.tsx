import { type StaticScreenProps, useNavigation } from "@react-navigation/native";
import {
  addSpeechAlias,
  addSpeechTerms,
  mergeSpeechWords,
  removeSpeechAlias,
  removeSpeechTerm,
} from "@t3tools/client-runtime/speech-preferences";
import type { SpeechCustomWords } from "@t3tools/contracts/speech";
import { useGT } from "gt-react-native";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListInputRow } from "../../components/ui/ListInputRow";
import { ListRow } from "../../components/ui/ListRow";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { useSettingsEnvironmentMenu } from "./components/SettingsEnvironmentFilterHeader";
import { useScopedServerSettings } from "./useScopedServerSettings";
import { useSpeechPreferences } from "./useSpeechPreferences";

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
      if (shared)
        return scoped.write((settings) => {
          const speechProjectCustomWords = edit(settings.speechProjectCustomWords);
          return speechProjectCustomWords && { speechProjectCustomWords };
        });
      const saved = await changePreferences(({ speechCustomWords }) => ({
        speechCustomWords: edit(speechCustomWords) ?? speechCustomWords,
      }));
      return saved._tag === "Success";
    },
  };
}

type Dictionary = ReturnType<typeof useSpeechDictionary>;

/** A list that grows from the field above it. Add is in the header and on the keyboard. */
function WordListScreen(props: {
  readonly title: string;
  readonly fieldLabel: string;
  readonly footer: string;
  readonly shared: boolean;
  readonly dictionary: Dictionary;
  readonly add: (draft: string) => EditWords;
  readonly children: ReactNode;
}) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const environmentMenu = useSettingsEnvironmentMenu();
  const { dictionary } = props;
  const [draft, setDraft] = useState("");
  const locked = dictionary.lockedReason !== undefined || dictionary.total === 0;
  const addable = !locked && dictionary.accepts(props.add(draft));
  const add = async () => {
    if (!addable) return;
    setDraft("");
    if (!(await dictionary.edit(props.add(draft)))) setDraft((typed) => typed || draft);
  };
  const latestAdd = useRef(add);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes the typed word for the save on leaving
  useEffect(() => {
    latestAdd.current = add;
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- leaving the page keeps a word that was typed but not added
  useEffect(() => () => void latestAdd.current(), []);
  return (
    <SettingsScreen
      title={props.title}
      menus={props.shared ? [environmentMenu] : []}
      confirm={{
        label: gt({ context: "verb, add a word" })`Add`,
        disabled: !addable,
        onPress: () => void add(),
      }}
    >
      <ScreenScrollView
        className="flex-1"
        contentInsetAdjustmentBehavior="automatic"
        automaticallyAdjustKeyboardInsets
        keyboardShouldPersistTaps="handled"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        <SettingsSection footer={dictionary.lockedReason ?? props.footer}>
          <ListInputRow
            accessibilityLabel={props.fieldLabel}
            placeholder={props.fieldLabel}
            value={draft}
            keyboard="verbatim"
            returnKeyType="done"
            disabled={locked}
            onChangeText={setDraft}
            onSubmit={() => void add()}
          />
        </SettingsSection>
        {props.children}
      </ScreenScrollView>
    </SettingsScreen>
  );
}

export function SettingsVoiceDictionaryRouteScreen({
  route,
}: StaticScreenProps<{ readonly shared: boolean }>) {
  const gt = useGT();
  const navigation = useNavigation();
  const { shared } = route.params;
  const dictionary = useSpeechDictionary(shared);
  const { words, total, projectLabel } = dictionary;
  return (
    <WordListScreen
      title={
        !shared
          ? gt`Your dictionary`
          : projectLabel === null
            ? gt`Shared dictionary`
            : gt`Project dictionary`
      }
      fieldLabel={gt`Add words, separated by commas`}
      footer={
        !shared
          ? gt`Names and terms to spell your way, saved on this device.`
          : projectLabel === null
            ? gt`Used by everyone who dictates on the selected environments.`
            : gt`Used by everyone who dictates in ${{ label: projectLabel }}.`
      }
      shared={shared}
      dictionary={dictionary}
      add={(draft) => (current) => addSpeechTerms(current, draft)}
    >
      {words.length > 0 ? (
        <SettingsSection title={gt`Words`} separated>
          {words.map(({ term, aliases, count }) => (
            <ListRow
              key={term}
              label={term}
              oneLine
              {...(aliases.length > 0 ? { description: aliases.join(", ") } : {})}
              {...(count < total ? { detail: gt`${{ count }} of ${{ total }}` } : {})}
              onPress={() => navigation.navigate("SettingsVoiceWord", { shared, term })}
            />
          ))}
        </SettingsSection>
      ) : null}
    </WordListScreen>
  );
}

export function SettingsVoiceWordRouteScreen({
  route,
}: StaticScreenProps<{ readonly shared: boolean; readonly term: string }>) {
  const gt = useGT();
  const navigation = useNavigation();
  const { shared, term } = route.params;
  const dictionary = useSpeechDictionary(shared);
  const aliases = dictionary.words.find((word) => word.term === term)?.aliases ?? [];
  const locked = dictionary.lockedReason !== undefined;
  return (
    <WordListScreen
      title={term}
      fieldLabel={gt`Add a misspelling`}
      footer={gt`Dictation writes ${{ term }} when it hears one of these.`}
      shared={shared}
      dictionary={dictionary}
      add={(draft) => (current) => addSpeechAlias(current, term, draft)}
    >
      {aliases.length > 0 ? (
        <SettingsSection title={gt`Misspellings`} separated>
          {aliases.map((alias) => (
            <ListActionRow
              key={alias}
              icon="xmark"
              label={alias}
              disabled={locked}
              onPress={() =>
                void dictionary.edit((current) => removeSpeechAlias(current, term, alias))
              }
            />
          ))}
        </SettingsSection>
      ) : null}
      <SettingsSection>
        <ListActionRow
          icon="trash"
          tone="danger"
          label={gt`Delete word`}
          disabled={locked}
          onPress={() => {
            void dictionary.edit((current) => removeSpeechTerm(current, term));
            navigation.goBack();
          }}
        />
      </SettingsSection>
    </WordListScreen>
  );
}
