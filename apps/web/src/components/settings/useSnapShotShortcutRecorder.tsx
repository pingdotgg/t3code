import { thrownErrorMessage } from "@t3tools/client-runtime/errors";

import {
  isModifierPairShortcut,
  type SnapShotKeyChord,
  type SnapShotModifier,
  type SnapShotShortcut,
} from "@t3tools/contracts/settings";
import { parseKeybindingShortcut } from "@t3tools/shared/keybindings";
import { useMessages, useGT } from "gt-react";
import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { getDesktopSnapShotBridge } from "../../lib/desktopSnapShot";
import {
  formatSnapShotShortcutLabel,
  parseDesktopSnapShotShortcut,
} from "../../lib/snapShotShortcut";
import { SnapShotShortcutKeys } from "../desktop/SnapShotShortcutKeys";
import { Button } from "../ui/button";
import { keybindingFromKeyboardEvent } from "./KeybindingsSettings.logic";
import { createRecordingRequestTracker } from "./SnapShotSettings.logic";

const MODIFIER_FROM_KEY: Readonly<Record<string, SnapShotModifier>> = {
  Shift: "shift",
  Meta: "meta",
  OS: "meta",
  Control: "control",
  Alt: "alt",
  AltGraph: "alt",
};
const MODIFIER_CODES: Readonly<Record<SnapShotModifier, readonly [string, string]>> = {
  shift: ["ShiftLeft", "ShiftRight"],
  meta: ["MetaLeft", "MetaRight"],
  control: ["ControlLeft", "ControlRight"],
  alt: ["AltLeft", "AltRight"],
};

export function useSnapShotShortcutRecorder({
  shortcut,
  shortcutLabel,
  disabled = false,
  allowModifierPairs = true,
  validate,
  onRecord,
  onStart,
  onError,
}: {
  shortcut: SnapShotShortcut;
  shortcutLabel?: string | undefined;
  disabled?: boolean;
  allowModifierPairs?: boolean;
  validate?: (shortcut: SnapShotKeyChord) => string | null;
  onRecord: (shortcut: SnapShotShortcut) => void;
  onStart?: () => void;
  onError: (message: string) => void;
}) {
  const m = useMessages();
  const gt = useGT();
  const bridge = getDesktopSnapShotBridge();
  const displayShortcut = shortcutLabel ? parseDesktopSnapShotShortcut(shortcutLabel) : shortcut;
  const [recording, setRecording] = useState(false);
  const [hint, setHint] = useState<string | null>(null);
  const [requests] = useState(createRecordingRequestTracker);
  const heldModifierCodes = useRef(new Set<string>());
  const stopRecording = () => {
    requests.clear();
    heldModifierCodes.current.clear();
    setRecording(false);
    setHint(null);
    void bridge?.setSnapShotShortcutSuppressed(false).catch(() => undefined);
  };
  const startRecording = async () => {
    if (!bridge || disabled) return;
    if (recording || requests.isActive()) {
      stopRecording();
      return;
    }
    const request = requests.tryBegin();
    if (!request) return;
    heldModifierCodes.current.clear();
    setHint(null);
    onStart?.();
    try {
      await bridge.setSnapShotShortcutSuppressed(true);
      if (requests.owns(request)) setRecording(true);
    } catch (error) {
      if (!requests.owns(request)) return;
      requests.clear();
      onError(
        error instanceof Error
          ? (thrownErrorMessage(error, m) ?? error.message)
          : gt`Could not start shortcut recording.`,
      );
    }
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- releases the desktop bridge's SnapShot shortcut suppression on unmount
  useEffect(
    () => () => {
      requests.clear();
      void bridge?.setSnapShotShortcutSuppressed(false).catch(() => undefined);
    },
    [bridge, requests],
  );
  const recordShortcut = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (!recording || event.key === "Tab") return;
    event.preventDefault();
    event.stopPropagation();
    if (event.repeat) return;
    const hasModifier = event.metaKey || event.ctrlKey || event.altKey || event.shiftKey;
    if (event.key === "Escape" && !hasModifier) {
      stopRecording();
      return;
    }
    const modifier = MODIFIER_FROM_KEY[event.key];
    if (modifier) {
      const held = heldModifierCodes.current;
      held.add(event.code);
      const [left, right] = MODIFIER_CODES[modifier];
      if (held.has(left) && held.has(right)) {
        if (!allowModifierPairs) {
          setHint(gt`Add a letter, number, or function key to your shortcut.`);
          return;
        }
        stopRecording();
        onRecord(
          modifier === "shift" ? { kind: "both-shift-keys" } : { kind: "modifier-pair", modifier },
        );
      }
      return;
    }
    // A global shortcut without a modifier would take that key from every app.
    if (!hasModifier) {
      setHint(gt`Try a shortcut such as Ctrl+Shift+2.`);
      return;
    }
    const input = keybindingFromKeyboardEvent(event, navigator.platform);
    if (!input) return;
    const next = parseKeybindingShortcut(input);
    if (!next) return;
    const validationHint = validate?.(next);
    if (validationHint) {
      setHint(validationHint);
      return;
    }
    stopRecording();
    onRecord(next);
  };

  return {
    recording,
    hint,
    stopRecording,
    input: (
      <Button
        type="button"
        size="xs"
        variant={recording ? "secondary" : "outline"}
        disabled={disabled}
        aria-label={
          displayShortcut
            ? gt`Record snapshot shortcut, currently ${{ shortcut: formatSnapShotShortcutLabel(displayShortcut) }}`
            : gt`Change snapshot shortcut`
        }
        aria-pressed={recording}
        data-keybinding-capture={recording ? "" : undefined}
        onClick={() => void startRecording()}
        onKeyDown={recordShortcut}
        onKeyUp={(event) => heldModifierCodes.current.delete(event.code)}
        onBlur={stopRecording}
      >
        {recording ? (
          gt`Press shortcut…`
        ) : !displayShortcut ? (
          gt`Change shortcut`
        ) : !allowModifierPairs && isModifierPairShortcut(displayShortcut) ? (
          gt`Choose shortcut`
        ) : (
          <SnapShotShortcutKeys shortcut={displayShortcut} />
        )}
      </Button>
    ),
  };
}
