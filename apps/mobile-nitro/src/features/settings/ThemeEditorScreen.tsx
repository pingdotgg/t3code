import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  setThemeDraftAdvanced,
  setThemeDraftColor,
  type ThemeDraft,
  themeDraft,
  themeDraftProblem,
  themeDraftSections,
  themeFromDraft,
} from "@t3tools/client-runtime/theme-editor";
import { customMobileThemeId, type MobileThemeAppearance } from "@t3tools/shared/mobileTheme";
import { msg } from "gt-i18n";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { View } from "nitro-ui-renderer";
import { useMemo, useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { preferencesAtom, readPreferences } from "../../state/preferences.ts";
import { ColorRow } from "../../ui/ColorRow.tsx";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { SegmentedControl } from "../../ui/SegmentedControl.tsx";
import { themeFor, useTheme } from "../../ui/theme.ts";
import { dismissKeyboard, showAlert } from "../../ui/uikit.ts";
import { FieldRow, SettingsPage, ToggleRow } from "./controls.tsx";
import { saveCustomTheme } from "./CustomThemes.tsx";
import { ThemePreviewPane } from "./ThemePreviewPane.tsx";
import { useGuardedDraft } from "./useGuardedDraft.ts";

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
  const { themeId } = useRoute().params as SettingsRoutes["ThemeEditor"];
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const customThemes = useAtomValue(preferencesAtom, (preferences) => preferences.customThemes);
  const [opened] = useState(() =>
    themeDraft(customThemes.find((theme) => theme.id === themeId) ?? null),
  );
  const [saving, setSaving] = useState(false);
  const { draft, setDraft, leave, restore } = useGuardedDraft({
    key: `theme:${themeId ?? ""}`,
    initial: opened,
    // Discarding would not stop a save that has started, so closing meanwhile does not offer it.
    changed: (current) => current !== opened && !saving,
    reopen: () => navigation.push("ThemeEditor", { themeId }),
  });
  const active = useTheme().appearance;
  const [appearance, setAppearance] = useState<MobileThemeAppearance>(() =>
    draft.appearances.includes(active) ? active : (draft.appearances[0] ?? "light"),
  );
  const [attempted, setAttempted] = useState(false);
  const [scrollTo, setScrollTo] = useState<{ readonly key: string } | null>(null);
  // While it saves, the new theme is already in the list and would clash with its own draft.
  const problem = attempted && !saving ? themeDraftProblem(draft, customThemes) : null;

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
      await showAlert(m(msg("Could not save the theme.")), errorDisplayMessage(cause, m) ?? "");
      restore();
      return;
    }
    leave();
  };

  return (
    // Saving takes a moment: no edit gets in that the closing form would lose, and nothing dims.
    <View layout={{ flex: 1 }} isUserInteractionEnabled={!saving}>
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
            onChange={(name) => setDraft((current) => ({ ...current, name }))}
          />
          <ToggleRow
            title={m(msg("Edit every color"))}
            value={draft.advanced}
            onChange={(advanced) => setDraft((current) => setThemeDraftAdvanced(current, advanced))}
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
            // Always titled, so the first rows stay in place as the other colors come and go.
            title={m(section.title ?? msg("Colors"))}
            separated
            problem={
              index === 0 && problem?.appearance === appearance ? m(problem.message) : undefined
            }
          >
            {section.fields.map((field) => (
              <ColorRow
                key={field.role}
                label={m(field.label)}
                value={field.value}
                showsValue
                onPick={(color) => {
                  if (color === undefined) return;
                  setDraft((current) => setThemeDraftColor(current, appearance, field.role, color));
                }}
              />
            ))}
          </GroupedSection>
        ))}
      </SettingsPage>
    </View>
  );
}
