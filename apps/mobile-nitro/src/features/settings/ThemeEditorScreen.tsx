import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  setThemeDraftAdvanced,
  setThemeDraftColor,
  type ThemeDraft,
  type ThemeDraftField,
  themeDraftProblem,
  themeDraftSections,
  themeFromDraft,
} from "@t3tools/client-runtime/theme-editor";
import { plainTypedText } from "@t3tools/client-runtime/typed-text";
import { customMobileThemeId, type MobileThemeAppearance } from "@t3tools/shared/mobileTheme";
import { msg } from "gt-i18n";
import { Platform } from "nitro-ui-core";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { Text, TextInput, View } from "nitro-ui-renderer";
import { useLayoutEffect, useMemo, useRef, useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { preferencesAtom, readPreferences } from "../../state/preferences.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { SegmentedControl } from "../../ui/SegmentedControl.tsx";
import { themeFor, useTheme } from "../../ui/theme.ts";
import { dismissKeyboard, showAlert } from "../../ui/uikit.ts";
import { FieldRow, SettingsPage, ToggleRow } from "./controls.tsx";
import { saveCustomTheme } from "./CustomThemes.tsx";
import { themeEditorAtom, updateThemeDraft } from "./themeEditor.ts";
import { ThemePreviewPane } from "./ThemePreviewPane.tsx";

/** A color of the draft: its name, the typed value and a swatch. Uncontrolled, like FieldRow. */
function ColorRow(props: {
  readonly label: string;
  readonly field: ThemeDraftField;
  readonly onChange: (text: string) => void;
}) {
  const theme = useTheme();
  const focus = useRef<(() => void) | null>(null);
  return (
    <Pressable
      onPress={() => focus.current?.()}
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 12,
        minHeight: 48,
        paddingLeft: 18,
        paddingRight: 18,
      }}
    >
      <Text
        fontSize={17}
        color={props.field.invalid ? theme.danger : theme.foreground}
        numberOfLines={1}
        ellipsizeMode="tail"
        layout={{ flex: 1 }}
      >
        {props.label}
      </Text>
      <TextInput
        ref={(view) => {
          focus.current = view === null ? null : () => void view.focus();
        }}
        defaultValue={props.field.value}
        placeholder="#2563eb"
        verbatim
        onTextChanged={(change) => props.onChange(change.text)}
        onBeforeTextChange={(edit) => plainTypedText(edit.text, edit.proposedText)}
        layout={{ width: 104, height: 48 }}
      />
      <View
        layout={{ width: 24, height: 24, borderWidth: 1 }}
        style={{ background: props.field.color, borderColor: theme.border, cornerRadius: 12 }}
      />
    </Pressable>
  );
}

function DraftPreview(props: {
  readonly draft: ThemeDraft;
  readonly appearance: MobileThemeAppearance;
}) {
  const theme = useTheme();
  const { draft, appearance } = props;
  const colors = draft.colors[appearance];
  const tokens = useMemo(() => {
    const preview = { id: "preview", label: "", appearance, colors };
    return themeFor(customMobileThemeId(preview), appearance, [preview]);
  }, [appearance, colors]);
  return (
    <View
      layout={{ width: 96, height: 160, alignSelf: "center", overflow: "hidden", borderWidth: 1.5 }}
      style={{ borderColor: theme.border, cornerRadius: 20 }}
    >
      <ThemePreviewPane tokens={tokens} />
    </View>
  );
}

/** Creates a theme, or changes one: two colors that shape the rest, or every color. */
export function ThemeEditorScreen() {
  const editor = useAtomValue(themeEditorAtom);
  return editor === null ? (
    <SettingsPage>{null}</SettingsPage>
  ) : (
    <ThemeForm draft={editor.draft} changed={editor.draft !== editor.initial} />
  );
}

function ThemeForm(props: { readonly draft: ThemeDraft; readonly changed: boolean }) {
  const { draft, changed } = props;
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const customThemes = useAtomValue(preferencesAtom, (preferences) => preferences.customThemes);
  const active = useTheme().appearance;
  const [appearance, setAppearance] = useState<MobileThemeAppearance>(() =>
    draft.appearances.includes(active) ? active : (draft.appearances[0] ?? "light"),
  );
  const [attempted, setAttempted] = useState(false);
  const [saving, setSaving] = useState(false);
  const [scrollTo, setScrollTo] = useState<{ readonly key: string } | null>(null);
  // While it saves, the new theme is already in the list and would clash with its own draft.
  const problem = attempted && !saving ? themeDraftProblem(draft, customThemes) : null;

  const leaving = useRef(false);
  useLayoutEffect(() => {
    if (!changed) return;
    return navigation.addListener("beforeRemove", (event) => {
      if (leaving.current) return;
      const { action } = event.data;
      // UIKit reports the swipe only once the sheet is gone, so Keep editing opens it again on the
      // draft, which is still there.
      const closed = Platform.OS === "ios" && action.type === "POP";
      if (!closed) event.preventDefault();
      void showAlert(m(msg("Discard changes?")), m(msg("Your unsaved changes will be lost.")), [
        { title: m(msg("Keep editing")), style: "cancel" },
        { title: m(msg("Discard changes")), style: "destructive" },
      ]).then((choice) => {
        if (choice === 1) {
          if (closed) return;
          leaving.current = true;
          navigation.dispatch(action);
        } else if (closed) {
          navigation.navigate("ThemeEditor");
        }
      });
    });
  }, [changed, navigation, m]);

  const save = async () => {
    if (saving) return;
    dismissKeyboard();
    setAttempted(true);
    const found = themeDraftProblem(draft, readPreferences().customThemes);
    if (found !== null) {
      if (found.appearance !== null) setAppearance(found.appearance);
      setScrollTo({ key: found.appearance === null ? "name" : "colors" });
      return;
    }
    try {
      const theme = themeFromDraft(draft, m);
      setSaving(true);
      await saveCustomTheme(theme, draft.editing === null);
    } catch (cause) {
      setSaving(false);
      void showAlert(m(msg("Could not save the theme.")), errorDisplayMessage(cause, m) ?? "");
      return;
    }
    leaving.current = true;
    navigation.goBack();
  };

  return (
    <View layout={{ flex: 1 }}>
      <NavigationBar
        itemStyle="standard"
        title={{
          text: draft.editing === null ? m(msg("Create theme")) : m(msg("Edit theme")),
        }}
        confirm={{ label: m(msg("Save")), onPress: () => void save() }}
      />
      <SettingsPage lazy scrollTo={scrollTo}>
        <GroupedSection
          key="name"
          separated
          problem={problem?.appearance === null ? m(problem.message) : undefined}
        >
          <FieldRow
            label={m(msg("Name"))}
            defaultValue={draft.name}
            verbatim
            placeholder={m(msg("e.g. Rosewood"))}
            onChange={(name) => updateThemeDraft((current) => ({ ...current, name }))}
          />
          <ToggleRow
            title={m(msg("Edit every color"))}
            value={draft.advanced}
            onChange={(advanced) =>
              updateThemeDraft((current) => setThemeDraftAdvanced(current, advanced))
            }
          />
        </GroupedSection>
        <View key="preview" layout={{ gap: 16 }}>
          <DraftPreview draft={draft} appearance={appearance} />
          {draft.appearances.length > 1 ? (
            <SegmentedControl
              options={[
                { value: "light", label: m(msg({ context: "light appearance" })`Light`) },
                { value: "dark", label: m(msg({ context: "dark appearance" })`Dark`) },
              ]}
              selected={appearance}
              onSelect={setAppearance}
            />
          ) : null}
        </View>
        {themeDraftSections(draft, appearance).map((section, index) => (
          <GroupedSection
            key={index === 0 ? "colors" : section.id}
            {...(section.title === null ? {} : { title: m(section.title) })}
            separated
            problem={
              index === 0 && problem?.appearance === appearance ? m(problem.message) : undefined
            }
          >
            {section.fields.map((field) => (
              <ColorRow
                key={`${appearance}:${draft.advanced}:${field.role}`}
                label={m(field.label)}
                field={field}
                onChange={(text) =>
                  updateThemeDraft((current) =>
                    setThemeDraftColor(current, appearance, field.role, text),
                  )
                }
              />
            ))}
          </GroupedSection>
        ))}
      </SettingsPage>
    </View>
  );
}
