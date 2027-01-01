import { useAtomValue } from "@effect/atom-react";
import { DIFF_COLOR_SCHEMES, diffColorOverrides } from "@t3tools/client-runtime/diff-colors";
import type { DiffColorScheme } from "@t3tools/contracts/settings";
import { msg } from "gt-i18n";
import { View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { preferencesAtom, savePreferences } from "../../state/preferences.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { useTheme } from "../../ui/theme.ts";
import { ChoiceRow, SettingsPage, ToggleRow } from "./controls.tsx";

function DiffColorSwatch({ scheme }: { readonly scheme: DiffColorScheme }) {
  const theme = useTheme();
  const colors = diffColorOverrides(scheme, theme.appearance === "dark" ? "dark" : "light");
  const dot = (background: string) => (
    <View layout={{ width: 10, height: 10 }} style={{ background, cornerRadius: 5 }} />
  );
  return (
    <View layout={{ flexDirection: "row", gap: 4 }}>
      {dot(colors?.deleteText ?? theme.danger)}
      {dot(colors?.addText ?? theme.online)}
    </View>
  );
}

/** apps/mobile's Diffs page: how this device shows the changes of a thread or a pull request. */
export function DiffsScreen() {
  const m = useMessages();
  const preferences = useAtomValue(preferencesAtom);
  return (
    <SettingsPage>
      <GroupedSection>
        <ToggleRow
          icon="text.word.spacing"
          title={m(msg("Ignore whitespace"))}
          value={preferences.diffIgnoreWhitespace}
          onChange={(diffIgnoreWhitespace) => void savePreferences({ diffIgnoreWhitespace })}
        />
        <ToggleRow
          icon="arrow.down.right.and.arrow.up.left"
          title={m(msg("Collapse files"))}
          value={preferences.diffFilesCollapsed}
          onChange={(diffFilesCollapsed) => void savePreferences({ diffFilesCollapsed })}
        />
      </GroupedSection>
      <GroupedSection title={m(msg("Diff colors"))}>
        {DIFF_COLOR_SCHEMES.map(({ scheme, label }) => (
          <ChoiceRow
            key={scheme}
            title={m(label)}
            leading={<DiffColorSwatch scheme={scheme} />}
            selected={preferences.diffColorScheme === scheme}
            onPress={() => void savePreferences({ diffColorScheme: scheme })}
          />
        ))}
      </GroupedSection>
    </SettingsPage>
  );
}
