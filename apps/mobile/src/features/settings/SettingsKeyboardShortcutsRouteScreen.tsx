import { useAtomValue } from "@effect/atom-react";
import {
  type HardwareShortcutAction,
  hardwareShortcutActions,
  hardwareShortcutConflictText,
  type HardwareShortcutRow,
  hardwareShortcutSections,
  recordedShortcut,
  removeHardwareShortcut,
  resetHardwareShortcut,
  setHardwareShortcut,
  type HardwareShortcutCommand,
  type HardwareShortcutOverrides,
} from "@t3tools/client-runtime/hardware-shortcuts";
import { useIsFocused } from "@react-navigation/native";
import { useGT, useMessages, type Msg } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import { Keyboard, Platform } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListRow } from "../../components/ui/ListRow";
import { Menu } from "../../components/ui/Menu";
import { useSearchToolbarInset } from "../../components/ui/useBarInset";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { hardwareShortcutsAtom, saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  SHORTCUT_COMMANDS,
  SHORTCUT_PLATFORM,
  shortcutRecorder,
} from "../keyboard/shortcutRecorder";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";

const NO_OVERRIDES: HardwareShortcutOverrides = {};
// Phones have no thread shortcuts on iOS; see HardwareKeyboardCommandProvider.
const THREAD_SHORTCUTS =
  Platform.OS === "android" ? "Ctrl+1–9" : Platform.OS === "ios" && Platform.isPad ? "⌘1–9" : null;

interface Recording {
  readonly command: HardwareShortcutCommand;
  /** The shortcut the new one takes the place of. */
  readonly replaces: string | null;
  readonly problem: string | Msg | null;
}

export function SettingsKeyboardShortcutsRouteScreen() {
  const gt = useGT();
  const m = useMessages();
  const insets = useSafeAreaInsets();
  const overrides = useAtomValue(hardwareShortcutsAtom) ?? NO_OVERRIDES;
  const focused = useIsFocused();
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const [query, setQuery] = useState("");
  const [recording, setRecording] = useState<Recording | null>(null);
  const stopRecording = useRef<(() => void) | null>(null);
  const search = {
    value: query,
    onChangeText: setQuery,
    placeholder: gt`Search shortcuts`,
    accessibilityLabel: gt`Search shortcuts`,
    clearAccessibilityLabel: gt`Clear search`,
  };
  const searchInset = useSearchToolbarInset(search);
  const sections = hardwareShortcutSections(
    { commands: SHORTCUT_COMMANDS, overrides, platform: SHORTCUT_PLATFORM, query },
    m,
  );
  // From what is stored by then: another row can change while a shortcut is recorded.
  const save = (change: (current: HardwareShortcutOverrides) => HardwareShortcutOverrides) =>
    void savePreferences({
      transform: ({ hardwareShortcuts }) => ({
        hardwareShortcuts: change(hardwareShortcuts ?? NO_OVERRIDES),
      }),
    });

  const stop = () => {
    stopRecording.current?.();
    stopRecording.current = null;
    setRecording(null);
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- gives the app its shortcuts back when the page closes or another screen covers it while recording
  useEffect(() => {
    if (!focused) return;
    return () => {
      stopRecording.current?.();
      stopRecording.current = null;
      setRecording(null);
    };
  }, [focused]);

  const record = (command: HardwareShortcutCommand, replaces: string | null) => {
    stop();
    // The search field would also type what is pressed.
    Keyboard.dismiss();
    setRecording({ command, replaces, problem: null });
    stopRecording.current = shortcutRecorder.start((key) => {
      const result = recordedShortcut(key, SHORTCUT_PLATFORM);
      if ("problem" in result) {
        setRecording({ command, replaces, problem: result.problem });
        return;
      }
      stop();
      if ("keys" in result) {
        save((current) => setHardwareShortcut(current, command, result.keys, replaces));
      }
    });
  };
  const run = (row: HardwareShortcutRow, action: HardwareShortcutAction) => {
    if (action.kind === "record") record(row.command, action.replaces);
    else if (action.kind === "reset") {
      save((current) => resetHardwareShortcut(current, row.command));
    } else save((current) => removeHardwareShortcut(current, row.command, action.keys));
  };

  const renderRow = (row: HardwareShortcutRow) => {
    if (recording?.command === row.command) {
      return (
        <ListRow
          key={row.command}
          label={row.label}
          detail={gt`Press the keys…`}
          problem={recording.problem === null ? undefined : m(recording.problem)}
          oneLine
          onPress={stop}
        />
      );
    }
    const actions = hardwareShortcutActions(row, m);
    const conflict = hardwareShortcutConflictText(row, m);
    const only = actions.length === 1 ? actions[0] : undefined;
    const content = {
      label: row.label,
      detail:
        row.shortcuts.length === 0
          ? gt({ context: "keyboard shortcut with no key assigned" })`Unassigned`
          : row.shortcuts.map(({ label }) => label).join(", "),
      ...(conflict === undefined ? {} : { description: conflict }),
      oneLine: true,
    };
    if (only) {
      return <ListRow key={row.command} {...content} onPress={() => run(row, only.action)} />;
    }
    return (
      <Menu
        key={row.command}
        title={row.label}
        actions={actions.map(({ id, title, destructive }) => ({
          id,
          title,
          attributes: { destructive },
        }))}
        onPressAction={({ nativeEvent }) => {
          const chosen = actions.find(({ id }) => id === nativeEvent.event);
          if (chosen) run(row, chosen.action);
        }}
      >
        <ListRow {...content} onPress={() => undefined} />
      </Menu>
    );
  };

  return (
    <SettingsScreen title={gt`Keyboard shortcuts`} search={search}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{
          paddingBottom:
            searchInset + (Platform.OS === "ios" ? 18 : Math.max(insets.bottom, 18) + 18),
        }}
      >
        {sections.length === 0 ? (
          <Text className="px-2 text-center text-base text-foreground-muted">
            {gt`No shortcuts found.`}
          </Text>
        ) : (
          sections.map((section, index) => (
            <SettingsSection
              key={section.id}
              title={m(section.title)}
              {...(section.id === "threads" && THREAD_SHORTCUTS !== null
                ? { footer: gt`${{ keys: THREAD_SHORTCUTS }} always go to threads.` }
                : index === 0
                  ? { footer: gt`Tap a command, then press the keys on a connected keyboard.` }
                  : {})}
            >
              {section.rows.map(renderRow)}
            </SettingsSection>
          ))
        )}
        {Object.keys(overrides).length === 0 || query !== "" ? null : (
          <SettingsSection>
            <ListActionRow
              icon="arrow.clockwise"
              label={gt`Reset all shortcuts`}
              tone="danger"
              onPress={() => {
                stop();
                void Dialog.confirm({
                  title: gt`Reset all shortcuts?`,
                  message: gt`Every command gets its original shortcut back.`,
                  confirmText: gt({ context: "verb, restores the defaults" })`Reset`,
                  destructive: true,
                  onConfirm: () => save(() => NO_OVERRIDES),
                });
              }}
            />
          </SettingsSection>
        )}
      </ScrollView>
    </SettingsScreen>
  );
}
