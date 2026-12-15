import type { VoiceInputState } from "@t3tools/client-runtime/voice-input";
import type { ResolvedKeybindingsConfig } from "@t3tools/contracts";
import { useEffect, useRef, type RefObject } from "react";

import { isCommandPaletteOpen } from "../commandPaletteBus";
import { useClientSettings } from "../hooks/useSettings";
import { resolveShortcutCommand, shortcutLabelForCommand } from "../keybindings";
import { isElementOfAnyWindow, useOwnerWindow } from "../lib/ownerWindow";
import { getTerminalFocusOwner } from "../lib/terminalFocus";
import { backgroundVoiceInput } from "./voiceInputSession";

const HOLD_THRESHOLD_MS = 300;
// A tap of Space stays a tap; only a held Space opens the microphone.
const SPACE_HOLD_MS = 250;

function shouldFinishDictationOnRelease(mode: "auto" | "hold" | "toggle", elapsedMs: number) {
  return mode === "hold" || (mode === "auto" && elapsedMs >= HOLD_THRESHOLD_MS);
}

type SpeechActions = {
  available: boolean;
  state: VoiceInputState;
  start(): Promise<void>;
  stop(): Promise<void>;
  bindRecording(): { stop(): Promise<void>; cancel(): void };
  cancel(): void;
};

export type DictationKeyHandlers = {
  keydown(event: KeyboardEvent): void;
  keyup(event: KeyboardEvent): void;
  blur(): void;
};

type ShortcutInput = {
  keybindings: ResolvedKeybindingsConfig;
  speech: SpeechActions;
  disabled: boolean;
  terminalOpen: boolean;
  modelPickerOpen: boolean;
  menuOpen?: boolean;
  /** Resolve the chord as if the preview had focus; the keys arrive relayed from its guest. */
  previewFocus?: boolean;
  /** When set, the chord targets this editor only while it has focus. */
  targetRef?: RefObject<HTMLElement | null>;
  /** An editor outside this document reports whether it holds the keyboard. */
  ownsFocus?: () => boolean;
  /** Receives handlers that replay keys an outside editor relayed, as if typed here. */
  subscribeKeys?: (handlers: DictationKeyHandlers) => () => void;
  /** Space held in this form's editor records until release; a tap still types. */
  spaceTarget?: RefObject<HTMLElement | null> | undefined;
};

// Several editors can bind the chord; the busy one, then the focused one, then the untargeted one wins.
type ShortcutTargets = Map<symbol, () => ShortcutInput>;
const targetsByWindow = new WeakMap<Window, ShortcutTargets>();

const isBusy = (read: () => ShortcutInput) => {
  const phase = read().speech.state.phase;
  return phase !== "idle" && phase !== "error";
};

function ownsShortcut(targets: ShortcutTargets, id: symbol, view: Window) {
  const entries = [...targets];
  const busy = entries.find(([, read]) => isBusy(read));
  if (busy) return busy[0] === id;
  const focused =
    entries.find(([, read]) => read().ownsFocus?.()) ??
    entries.find(([, read]) => read().targetRef?.current?.contains(view.document.activeElement));
  if (focused) return focused[0] === id;
  return entries.find(([, read]) => !read().targetRef && !read().ownsFocus)?.[0] === id;
}

const targetScope = (field: HTMLElement | null | undefined) =>
  field?.closest('[role="dialog"]') ?? field;

// Keys an outside editor (the preview guest) relays arrive on window, so remember their editor.
const relayedFrom = new WeakMap<Event, symbol>();

// Escape inside another shown dictation editor, or the dialog hosting it, belongs to that editor;
// Escape inside any other dialog belongs to that dialog, so it closes before dictation cancels.
// The editor itself is checked before dialogs, since one dialog can host several editors.
function inOtherShortcutTarget(targets: ShortcutTargets, id: symbol, event: Event) {
  const source = relayedFrom.get(event);
  if (source) return source !== id;
  const target = event.target;
  if (!isElementOfAnyWindow(target)) return false;
  const own = targets.get(id)?.().targetRef?.current;
  const others = [...targets]
    .filter(([other]) => other !== id)
    .map(([, read]) => read().targetRef?.current)
    .filter((field): field is HTMLElement => !!field?.getClientRects().length);
  for (const scope of [(field?: HTMLElement | null) => field, targetScope]) {
    if (scope(own)?.contains(target)) return false;
    if (others.some((field) => scope(field)?.contains(target))) return true;
  }
  const dialog = target.closest('[role="dialog"]');
  return !!dialog && !dialog.contains(own ?? null);
}

type HoldPress = {
  view: Window;
  generation: number;
  code: string;
  modifiers: string[];
  startedAt: number;
  mode: "auto" | "hold" | "toggle";
  starting: Promise<void>;
  recording: ReturnType<SpeechActions["bindRecording"]>;
};

// The held chord outlives the editor that started it: switching threads can unmount that editor.
let held: HoldPress | null = null;
let holdGeneration = 0;

function releaseHold(event: KeyboardEvent | null) {
  const press = held;
  if (!press) return;
  // macOS can omit the letter keyup while Command is held; releasing a chord modifier ends it too.
  if (event && (event.code || event.key) !== press.code && !press.modifiers.includes(event.key))
    return;
  endHold();
  if (shouldFinishDictationOnRelease(press.mode, performance.now() - press.startedAt)) {
    void press.starting.then(() => {
      if (holdGeneration === press.generation) return press.recording.stop();
    });
  }
}
const releaseHoldOnBlur = () => releaseHold(null);

function endHold() {
  held?.view.removeEventListener("keyup", releaseHold, true);
  held?.view.removeEventListener("blur", releaseHoldOnBlur);
  held = null;
}

// Outside the hook on purpose: the React Compiler inlines a local copy of `held` in the
// hook's handlers, so the copy would read null once endHold() ran.
function cancelHold() {
  const press = held;
  endHold();
  holdGeneration += 1;
  press?.recording.cancel();
}

function spaceHoldEditor(event: KeyboardEvent) {
  if (event.code !== "Space" || event.defaultPrevented || event.isComposing) return null;
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return null;
  return isElementOfAnyWindow(event.target)
    ? event.target.closest('[data-testid="composer-editor"]')
    : null;
}

function beginHold(press: HoldPress) {
  endHold();
  held = press;
  press.view.addEventListener("keyup", releaseHold, true);
  press.view.addEventListener("blur", releaseHoldOnBlur);
}

export function useDictationShortcut(input: ShortcutInput) {
  const view = useOwnerWindow();
  const id = useRef(Symbol("dictation-target"));
  const subscribeKeys = input.subscribeKeys;
  const mode = useClientSettings((settings) => settings.voiceShortcutMode);
  const current = useRef(input);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes committed actions to the window keyboard listener and shortcut registry
  useEffect(() => {
    current.current = input;
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- owns the window keyboard listeners and dictation target registry entry
  useEffect(() => {
    const targets = targetsByWindow.get(view) ?? new Map<symbol, () => ShortcutInput>();
    targetsByWindow.set(view, targets);
    targets.set(id.current, () => current.current);

    const onKeyDown = (event: KeyboardEvent) => {
      if (!ownsShortcut(targets, id.current, view)) return;
      if (event.isComposing || event.keyCode === 229) return;
      const { speech } = current.current;
      if (
        event.defaultPrevented ||
        isCommandPaletteOpen(view) ||
        (isElementOfAnyWindow(event.target) && event.target.closest("[data-keybinding-capture]"))
      )
        return;
      if (
        event.key === "Escape" &&
        !current.current.menuOpen &&
        !inOtherShortcutTarget(targets, id.current, event)
      ) {
        // Switching routes can unmount the composer while its recording stays in the global pill.
        const recording =
          held !== null || (speech.state.phase !== "idle" && speech.state.phase !== "error")
            ? speech
            : backgroundVoiceInput();
        if (!recording) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        recording.cancel();
        cancelHold();
        return;
      }
      const { keybindings, terminalOpen, modelPickerOpen, disabled } = current.current;
      const previewFocus = current.current.previewFocus ?? false;
      const command = resolveShortcutCommand(event, keybindings, {
        matchCommand: (candidate) => candidate === "composer.dictation",
        readContext: () => ({
          terminalFocus: getTerminalFocusOwner(view.document) !== null,
          terminalOpen,
          modelPickerOpen,
          previewFocus,
          previewOpen: previewFocus,
          ...(previewFocus ? { editableFocus: true } : {}),
        }),
      });
      if (command !== "composer.dictation") return;
      const canStart = speech.state.phase === "idle" || speech.state.phase === "error";
      if (canStart && (!speech.available || disabled)) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.repeat || (!canStart && speech.state.phase !== "recording")) return;
      // macOS may omit the previous non-modifier keyup while Command is held.
      endHold();
      holdGeneration += 1;
      if (speech.state.phase === "recording") {
        void speech.stop();
        return;
      }
      beginHold({
        view,
        generation: holdGeneration,
        code: event.code || event.key,
        modifiers: ["Alt", "Control", "Meta", "Shift"].filter((key) => event.getModifierState(key)),
        startedAt: performance.now(),
        mode,
        starting: speech.start(),
        recording: speech.bindRecording(),
      });
    };
    const relay = (event: KeyboardEvent) => {
      relayedFrom.set(event, id.current);
      view.dispatchEvent(event);
    };
    const unsubscribe = subscribeKeys?.({
      keydown: relay,
      keyup: relay,
      blur: releaseHoldOnBlur,
    });
    view.addEventListener("keydown", onKeyDown, true);
    return () => {
      targets.delete(id.current);
      unsubscribe?.();
      view.removeEventListener("keydown", onKeyDown, true);
    };
  }, [mode, subscribeKeys, view]);

  const spaceTarget = input.spaceTarget;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- owns the composer form's Space listener and drops a pending hold on unmount
  useEffect(() => {
    const form = spaceTarget?.current;
    if (!form) return;
    let timer: number | undefined;
    // A press over a selection is held back; a tap then replaces it as typing would, in that editor only.
    let typeOnReleaseIn: Element | undefined;
    const clearTimer = () => {
      view.clearTimeout(timer);
      timer = undefined;
      typeOnReleaseIn = undefined;
      view.removeEventListener("keyup", clearTimerOnRelease, true);
      view.removeEventListener("blur", clearTimer);
    };
    const typeHeldBackSpace = () => {
      if (timer !== undefined && typeOnReleaseIn?.contains(form.ownerDocument.activeElement)) {
        form.ownerDocument.execCommand("insertText", false, " ");
      }
      clearTimer();
    };
    const clearTimerOnRelease = (event: KeyboardEvent) => {
      if (event.code === "Space") typeHeldBackSpace();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      const editor = spaceHoldEditor(event);
      if (!editor) {
        // Another key while Space is down is typing, not a hold.
        if (event.code !== "Space") typeHeldBackSpace();
        return;
      }
      const { speech, disabled } = current.current;
      const idle = speech.state.phase === "idle" || speech.state.phase === "error";
      if (idle && (!speech.available || disabled)) return;
      const pending = timer !== undefined;
      // A filled draft keeps the first space as the gap before the transcript; an empty one stays
      // empty, and a selection is never replaced before the hold is known. Repeats are swallowed.
      const selected = !view.getSelection()?.isCollapsed;
      if (event.repeat || pending || held !== null || !idle || !editor.textContent || selected) {
        event.preventDefault();
        event.stopPropagation();
      }
      if (event.repeat || !idle || held !== null || pending) return;
      view.addEventListener("keyup", clearTimerOnRelease, true);
      view.addEventListener("blur", clearTimer);
      typeOnReleaseIn = selected ? editor : undefined;
      timer = view.setTimeout(() => {
        clearTimer();
        const latest = current.current;
        if (latest.disabled || !latest.speech.available) return;
        if ([...(targetsByWindow.get(view)?.values() ?? [])].some(isBusy)) return;
        if (!editor.contains(form.ownerDocument.activeElement)) return;
        holdGeneration += 1;
        beginHold({
          view,
          generation: holdGeneration,
          code: "Space",
          modifiers: [],
          startedAt: performance.now(),
          mode: "hold",
          starting: latest.speech.start(),
          recording: latest.speech.bindRecording(),
        });
      }, SPACE_HOLD_MS);
    };
    form.addEventListener("keydown", onKeyDown, true);
    return () => {
      form.removeEventListener("keydown", onKeyDown, true);
      clearTimer();
    };
  }, [spaceTarget, view]);

  return shortcutLabelForCommand(input.keybindings, "composer.dictation", {
    context: { terminalFocus: false, terminalOpen: input.terminalOpen },
  });
}
