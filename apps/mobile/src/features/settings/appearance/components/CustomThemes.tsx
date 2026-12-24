import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  copyOfInstalledTheme,
  readMobileThemeImport,
  setThemeDraftAdvanced,
  setThemeDraftColor,
  themeDraft,
  themeDraftProblem,
  themeDraftSections,
  themeFromDraft,
  type ThemeDraftField,
} from "@t3tools/client-runtime/theme-editor";
import type { ThemeDefinition } from "@t3tools/shared/themePalettes";
import * as Clipboard from "expo-clipboard";
import { useGT, useMessages } from "gt-react-native";
import { useRef, useState } from "react";
import { Keyboard, Pressable, View } from "react-native";
import { ScopedTheme, ScopedVariables } from "uniwind";

import { SymbolView } from "../../../../components/ui/AppSymbol";
import {
  AppText as Text,
  AppTextInput,
  PLAIN_INPUT_CLASS_NAME,
  PLAIN_INPUT_LINE_STYLE,
} from "../../../../components/ui/AppText";
import * as Dialog from "../../../../components/ui/Dialog";
import { ListInputRow } from "../../../../components/ui/ListInputRow";
import { ListSection } from "../../../../components/ui/ListSection";
import { ListToggleRow } from "../../../../components/ui/ListToggleRow";
import { Menu } from "../../../../components/ui/Menu";
import { SegmentedControl } from "../../../../components/ui/SegmentedControl";
import { Sheet } from "../../../../components/ui/Sheet";
import {
  type SheetFormHandle,
  SheetFormScrollView,
} from "../../../../components/ui/SheetFormScrollView";
import {
  getCustomMobileThemeVariables,
  type MobileThemeAppearance,
} from "../../../../lib/mobileTheme";
import { useAppearancePreferences } from "../AppearancePreferencesProvider";
import { pickThemeFile } from "../pickThemeFile";
import { ThemePreviewPane } from "./ThemePreviewPane";

export function CustomThemeMenu(props: {
  readonly theme: ThemeDefinition;
  readonly onEdit: () => void;
}) {
  const gt = useGT();
  const { removeCustomTheme } = useAppearancePreferences();
  const { label } = props.theme;
  return (
    <Menu
      actions={[
        { id: "edit", title: gt`Edit theme` },
        { id: "remove", title: gt`Remove theme`, attributes: { destructive: true } },
      ]}
      onPressAction={({ nativeEvent }) => {
        if (nativeEvent.event === "edit") {
          props.onEdit();
          return;
        }
        void Dialog.confirm({
          title: gt`Remove “${{ label }}”?`,
          message: gt`Its colors are deleted from this device.`,
          confirmText: gt({ context: "verb, removes a theme" })`Remove`,
          destructive: true,
          onConfirm: () => removeCustomTheme(props.theme),
        });
      }}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={gt`Options for ${{ label }}`}
        hitSlop={8}
        className="size-7 items-center justify-center active:opacity-70"
      >
        <SymbolView
          name="ellipsis"
          size={18}
          tintColorClassName="accent-icon-muted"
          type="monochrome"
        />
      </Pressable>
    </Menu>
  );
}

/** The last tile of the theme grid; its menu creates a theme or reads one. */
export function AddThemeCard(props: { readonly disabled: boolean; readonly onCreate: () => void }) {
  const gt = useGT();
  const m = useMessages();
  const { customThemes, saveCustomTheme } = useAppearancePreferences();

  const fail = (cause: unknown) =>
    Dialog.alert(
      gt`Couldn’t add this theme`,
      errorDisplayMessage(cause, m) ?? gt`That theme file is invalid.`,
    );
  const saveAdded = (theme: ThemeDefinition) =>
    void saveCustomTheme(theme, { select: true }).catch(() =>
      Dialog.alert(gt`Could not save the theme.`),
    );
  const add = (source: string, fileName: string | null) => {
    const { theme, replaces } = readMobileThemeImport(source, customThemes, m);
    if (!replaces) {
      saveAdded(theme);
      return;
    }
    Dialog.alert(gt`“${{ label: theme.label }}” is already installed`, undefined, [
      { text: gt`Cancel`, style: "cancel" },
      {
        text: gt`Keep both`,
        onPress: () => {
          try {
            saveAdded(copyOfInstalledTheme(theme, customThemes, fileName));
          } catch (cause) {
            fail(cause);
          }
        },
      },
      { text: gt`Update existing`, onPress: () => saveAdded(theme) },
    ]);
  };
  const addFrom = async (source: "file" | "clipboard") => {
    try {
      if (source === "file") {
        const file = await pickThemeFile();
        if (file !== null) add(file.text, file.name);
        return;
      }
      const text = await Clipboard.getStringAsync();
      if (text.trim() === "") {
        Dialog.alert(gt`Nothing to paste`, gt`Copy a theme’s JSON first.`);
        return;
      }
      add(text, null);
    } catch (cause) {
      fail(cause);
    }
  };

  return (
    <Menu
      style={{ minWidth: 144, flexGrow: 1, flexBasis: "47%" }}
      actions={[
        { id: "create", title: gt`Create theme` },
        { id: "file", title: gt`Choose file` },
        { id: "clipboard", title: gt`Paste JSON` },
      ]}
      onPressAction={({ nativeEvent }) => {
        if (nativeEvent.event === "create") props.onCreate();
        else void addFrom(nativeEvent.event === "file" ? "file" : "clipboard");
      }}
    >
      <Pressable
        accessibilityRole="button"
        disabled={props.disabled}
        className="min-h-16 flex-1 flex-row items-center justify-center gap-2 rounded-[24px] border border-border bg-grouped-card px-2 py-4 active:bg-subtle"
      >
        <SymbolView
          name="plus"
          size={24}
          tintColorClassName="accent-icon-muted"
          type="monochrome"
        />
        <Text className="text-lg font-t3-medium" numberOfLines={1}>
          {gt`Add theme`}
        </Text>
      </Pressable>
    </Menu>
  );
}

function ColorRow(props: {
  readonly label: string;
  readonly field: ThemeDraftField;
  readonly onChange: (text: string) => void;
}) {
  const input = useRef<{ readonly focus: () => void } | null>(null);
  return (
    <Pressable
      accessible={false}
      onPress={() => input.current?.focus()}
      className="min-h-14 flex-row items-center gap-3 px-4 py-3"
    >
      <Text
        textRole="body"
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
        numberOfLines={1}
        className="min-w-0 flex-1 text-foreground"
      >
        {props.label}
      </Text>
      <AppTextInput
        ref={(view) => {
          input.current = view;
        }}
        accessibilityLabel={props.label}
        value={props.field.value}
        onChangeText={props.onChange}
        placeholder="#2563eb"
        autoCapitalize="none"
        autoComplete="off"
        autoCorrect={false}
        importantForAutofill="no"
        spellCheck={false}
        textContentType="none"
        className={`${PLAIN_INPUT_CLASS_NAME} w-28 text-right ${props.field.invalid ? "text-danger-foreground" : ""}`}
        style={PLAIN_INPUT_LINE_STYLE}
      />
      <View
        className="size-6 rounded-full border border-border"
        style={{ backgroundColor: props.field.color }}
      />
    </Pressable>
  );
}

/** Creates a theme, or changes one: two colors that shape the rest, or every color. */
export function ThemeEditorSheet(props: {
  readonly theme: ThemeDefinition | null;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { customThemes, saveCustomTheme, themeAppearance } = useAppearancePreferences();
  const [initial] = useState(() => themeDraft(props.theme));
  const [draft, setDraft] = useState(initial);
  const [appearance, setAppearance] = useState<MobileThemeAppearance>(() =>
    initial.appearances.includes(themeAppearance)
      ? themeAppearance
      : (initial.appearances[0] ?? "light"),
  );
  const [attempted, setAttempted] = useState(false);
  const [saving, setSaving] = useState(false);
  const [open, setOpen] = useState(true);
  const scroll = useRef<SheetFormHandle | null>(null);
  // While it saves, the new theme is already in the list and would clash with its own draft.
  const problem = attempted && !saving ? themeDraftProblem(draft, customThemes) : null;

  const save = async () => {
    if (saving) return;
    Keyboard.dismiss();
    setAttempted(true);
    const found = themeDraftProblem(draft, customThemes);
    if (found !== null) {
      if (found.appearance === null) scroll.current?.scrollToSection(0);
      else setAppearance(found.appearance);
      return;
    }
    try {
      const theme = themeFromDraft(draft, m);
      setSaving(true);
      await saveCustomTheme(theme, { select: draft.editing === null });
      setOpen(false);
    } catch (cause) {
      setSaving(false);
      Dialog.alert(gt`Could not save the theme.`, errorDisplayMessage(cause, m) ?? undefined);
    }
  };
  const askToClose =
    draft === initial
      ? undefined
      : () =>
          Dialog.alert(gt`Discard changes?`, gt`Your unsaved changes will be lost.`, [
            { text: gt`Keep editing`, style: "cancel" },
            {
              text: gt`Discard changes`,
              style: "destructive",
              onPress: () => setOpen(false),
            },
          ]);

  return (
    <Sheet
      title={props.theme === null ? gt`Create theme` : gt`Edit theme`}
      fullHeight
      open={open}
      onClose={props.onClose}
      onCloseRequest={askToClose}
      confirm={{ label: gt`Save`, onPress: () => void save() }}
    >
      <SheetFormScrollView ref={scroll}>
        <ListSection
          separated
          problem={problem?.appearance === null ? m(problem.message) : undefined}
        >
          <ListInputRow
            label={gt`Name`}
            value={draft.name}
            keyboard="verbatim"
            placeholder={gt`e.g. Rosewood`}
            onChangeText={(name) => setDraft((current) => ({ ...current, name }))}
          />
          <ListToggleRow
            label={gt`Edit every color`}
            value={draft.advanced}
            onValueChange={(advanced) =>
              setDraft((current) => setThemeDraftAdvanced(current, advanced))
            }
          />
        </ListSection>
        <View className="items-center gap-4">
          <ScopedTheme theme={appearance}>
            <ScopedVariables
              variables={getCustomMobileThemeVariables(draft.colors[appearance], appearance)}
            >
              <View className="h-40 w-24 overflow-hidden rounded-[20px] border-[1.5px] border-border">
                <ThemePreviewPane />
              </View>
            </ScopedVariables>
          </ScopedTheme>
          {draft.appearances.length > 1 ? (
            <SegmentedControl
              className="w-full"
              options={[
                { value: "light", label: gt({ context: "light appearance" })`Light` },
                { value: "dark", label: gt({ context: "dark appearance" })`Dark` },
              ]}
              selected={appearance}
              onSelect={setAppearance}
            />
          ) : null}
        </View>
        {themeDraftSections(draft, appearance).map((section, index) => (
          <ListSection
            key={section.id}
            title={section.title === null ? undefined : m(section.title)}
            separated
            problem={
              index === 0 && problem?.appearance === appearance ? m(problem.message) : undefined
            }
          >
            {section.fields.map((field) => (
              <ColorRow
                key={field.role}
                label={m(field.label)}
                field={field}
                onChange={(text) =>
                  setDraft((current) => setThemeDraftColor(current, appearance, field.role, text))
                }
              />
            ))}
          </ListSection>
        ))}
      </SheetFormScrollView>
    </Sheet>
  );
}
