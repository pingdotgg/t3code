import { useAtomValue } from "@effect/atom-react";
import {
  type HardwareShortcutAction,
  hardwareShortcutActions,
  type HardwareShortcutCommand,
  hardwareShortcutConflictText,
  type HardwareShortcutOverrides,
  type HardwareShortcutRow,
  hardwareShortcutSections,
  recordedShortcut,
  removeHardwareShortcut,
  resetHardwareShortcut,
  setHardwareShortcut,
} from "@t3tools/client-runtime/hardware-shortcuts";
import { msg, type Msg } from "gt-i18n";
import { Platform } from "nitro-ui-core";
import { View } from "nitro-ui-renderer";
import { useEffect, useRef, useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { useIsFocused } from "../../lib/screenState.ts";
import { preferencesAtom, readPreferences, savePreferences } from "../../state/preferences.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { confirmAlert, dismissKeyboard } from "../../ui/uikit.ts";
import {
  SHORTCUT_COMMANDS,
  SHORTCUT_PLATFORM,
  shortcutRecorder,
} from "../keyboard/shortcutRecorder.ts";
import { ActionRow, Note, SettingsPage, StatusRow } from "./controls.tsx";

interface Recording {
  readonly command: HardwareShortcutCommand;
  /** The shortcut the new one takes the place of. */
  readonly replaces: string | null;
  readonly problem: string | Msg | null;
}

const save = (change: (current: HardwareShortcutOverrides) => HardwareShortcutOverrides) =>
  void savePreferences({ hardwareShortcuts: change(readPreferences().hardwareShortcuts) });

const THREAD_SHORTCUTS = Platform.OS === "android" ? "Ctrl+1–9" : "⌘1–9";

/** apps/mobile's Keyboard shortcuts page: finds, changes, adds, removes and resets shortcuts. */
export function KeyboardShortcutsScreen() {
  const m = useMessages();
  const overrides = useAtomValue(preferencesAtom, (preferences) => preferences.hardwareShortcuts);
  const focused = useIsFocused();
  const [query, setQuery] = useState("");
  const [recording, setRecording] = useState<Recording | null>(null);
  const stopRecording = useRef<(() => void) | null>(null);
  const sections = hardwareShortcutSections(
    { commands: SHORTCUT_COMMANDS, overrides, platform: SHORTCUT_PLATFORM, query },
    m,
  );

  const stop = () => {
    stopRecording.current?.();
    stopRecording.current = null;
    setRecording(null);
  };
  // Gives the app its shortcuts back when the page closes or another tab opens while recording.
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
    dismissKeyboard();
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
  const resetAll = async () => {
    stop();
    const confirmed = await confirmAlert({
      title: m(msg("Reset all shortcuts?")),
      message: m(msg("Every command gets its original shortcut back.")),
      confirmTitle: m(msg({ context: "verb, restores the defaults" })`Reset`),
      destructive: true,
    });
    if (confirmed) save(() => ({}));
  };

  const renderRow = (row: HardwareShortcutRow) => {
    if (recording?.command === row.command) {
      return (
        <StatusRow
          key={row.command}
          title={row.label}
          value={m(msg("Press the keys…"))}
          line={recording.problem === null ? undefined : m(recording.problem)}
          lineTone="danger"
          onPress={stop}
        />
      );
    }
    const actions = hardwareShortcutActions(row, m);
    const only = actions.length === 1 ? actions[0] : undefined;
    return (
      <View key={row.command}>
        <StatusRow
          title={row.label}
          value={
            row.shortcuts.length === 0
              ? m(msg({ context: "keyboard shortcut with no key assigned" })`Unassigned`)
              : row.shortcuts.map(({ label }) => label).join(", ")
          }
          line={hardwareShortcutConflictText(row, m)}
          onPress={() => {
            if (only) run(row, only.action);
          }}
        />
        {only ? null : (
          <MenuOverlay
            accessibilityTitle={row.label}
            items={actions.map(({ id, title, destructive }) => ({
              id,
              title,
              destructive,
              group: "",
              on: false,
            }))}
            onSelect={(id) => {
              const chosen = actions.find((entry) => entry.id === id);
              if (chosen) run(row, chosen.action);
            }}
          />
        )}
      </View>
    );
  };

  return (
    <View layout={{ flex: 1 }}>
      <NavigationBar
        itemStyle="standard"
        title={{ text: m(msg("Keyboard shortcuts")) }}
        search={{ placeholder: m(msg("Search shortcuts")), onChange: setQuery }}
      />
      <SettingsPage>
        {sections.length === 0 ? (
          <Note>{m(msg("No shortcuts found."))}</Note>
        ) : (
          sections.map((section, index) => (
            <GroupedSection
              key={section.id}
              title={m(section.title)}
              {...(section.id === "threads"
                ? { footer: m(msg`${{ keys: THREAD_SHORTCUTS }} always go to threads.`) }
                : index === 0
                  ? {
                      footer: m(msg("Tap a command, then press the keys on a connected keyboard.")),
                    }
                  : {})}
            >
              {section.rows.map(renderRow)}
            </GroupedSection>
          ))
        )}
        {Object.keys(overrides).length === 0 || query !== "" ? null : (
          <GroupedSection>
            <ActionRow
              icon="arrow.clockwise"
              title={m(msg("Reset all shortcuts"))}
              destructive
              onPress={() => void resetAll()}
            />
          </GroupedSection>
        )}
      </SettingsPage>
    </View>
  );
}
