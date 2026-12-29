import { Android, iOS } from "nitro-core";
import type { View } from "nitro-ui-renderer/hybrids";

export * from "#nitro/T3TerminalView";

/**
 * apps/mobile's native terminal surface (`modules/t3-terminal`): a libghostty surface fed with
 * remote PTY output, a hidden text field for keyboard input, and a keyboard accessory bar. The
 * terminal shrinks above the keyboard itself. Give it a flex or fixed size.
 */
@iOS({ language: "swift", implementation: { className: "HybridT3TerminalView" } })
@Android({ language: "kotlin", implementation: { className: "HybridT3TerminalView" } })
export declare class T3TerminalView extends View {
  public constructor();
  /** A new key recreates the surface. */
  terminalKey: string;
  fontSize: number;
  /** `ui-monospace` selects the system monospace font. */
  fontFamily: string;
  /** A new value raises the keyboard. */
  focusRequest: number;
  readOnly: boolean;
  autoFocus: boolean;
  /** "light" or "dark". */
  appearanceScheme: string;
  /** Ghostty config lines: colors and palette. */
  themeConfig: string;
  terminalBackground: string;
  /** The shared PTY grid every attached client draws; 0 before the server reports one. */
  sharedCols: number;
  sharedRows: number;
  /** A new positive value reads the visible text and reports it through `setOnCapture`. */
  captureRequest: number;
  /**
   * The keyboard accessory bar as JSON `[{ key, label?, systemImage?, active?, trailing? }]`;
   * empty hides it. Taps report the key through `setOnAccessoryAction`.
   */
  accessoryJson: string;

  /** Feeds PTY output; `reset` replaces what the surface holds. */
  writeOutput(data: string, reset: boolean): void;
  /** Fresh replay when native recreates a surface without remounting its writer. */
  setReplayProvider(provider: (() => string | undefined) | undefined): void;
  /** Drops the input field's IME composition after input that bypassed it. */
  resetInput(): void;
  dismissKeyboard(): void;

  setOnInput(listener?: (data: string) => void): void;
  /** Clipboard text from a system paste (edit menu, ⌘V). */
  setOnPaste(listener?: (text: string) => void): void;
  /** The grid that fits the view, for the PTY's size. */
  setOnResize(listener?: (cols: number, rows: number) => void): void;
  setOnCapture(listener?: (text: string) => void): void;
  setOnAccessoryAction(listener?: (key: string) => void): void;
}
