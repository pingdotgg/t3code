import { Android, iOS } from "nitro-core";
import type { View } from "nitro-ui-renderer/hybrids";

export * from "#nitro/ComposerEditorView";

/**
 * A span of the draft drawn as one atomic chip: `source` (UTF-16 `start`..`end` of the text) is
 * what the message sends, `label` and `detail` what the chip shows, in `color` (a CSS color) after
 * the SF Symbol `systemImage` (empty for none).
 */
export interface ComposerChip {
  readonly source: string;
  readonly start: number;
  readonly end: number;
  readonly label: string;
  readonly detail: string;
  readonly systemImage: string;
  /** A bundled image to draw instead of `systemImage`, by asset name; "" for none. */
  readonly iconAsset: string;
  /** Whether `iconAsset` takes the chip's color, like a glyph, or keeps its own, like a logo. */
  readonly tintsIcon: boolean;
  readonly color: string;
}

/** A content size as `onContentSizeChange` reports it: `width` is 0 once the text wraps. */
export interface ComposerContentSize {
  readonly width: number;
  readonly height: number;
}

/** The draft's source text and its selection, as UTF-16 offsets into that text. */
export interface ComposerEditorState {
  readonly text: string;
  readonly selectionStart: number;
  readonly selectionEnd: number;
  /** Identifies the programmatic document that produced this edit. */
  readonly documentId: number;
}

/**
 * apps/mobile's T3ComposerEditor: owns its text and draws `ComposerChip`s as atomic attachments.
 * Pasted images go to `onPasteImages`; text of `textPasteThresholdBytes` or more (or past
 * `maxInputChars` with the draft) goes to `onPasteText`, unless pasted with Cmd-Shift-V.
 */
@iOS({ language: "swift", implementation: { className: "HybridComposerEditorView" } })
@Android({ language: "kotlin", implementation: { className: "HybridComposerEditorView" } })
export declare class ComposerEditorView extends View {
  public constructor();
  placeholder: string;
  /** Follows the placeholder, dimmed; the placeholder then wraps to show whole. Empty for none. */
  placeholderHint: string;
  textColor: string;
  placeholderColor: string;
  fontSize: number;
  /**
   * A bundled font's asset name for the draft and its placeholder; empty for the system face.
   * Android only: the iOS editor keeps the system face, apps/mobile's default there.
   */
  fontAsset: string;
  lineHeight: number;
  /** Space above and below the text, inside the scrolling area. */
  contentInsetVertical: number;
  editable: boolean;
  scrollEnabled: boolean;
  /** `send`: Return submits, Shift-Return breaks the line. `newline`: Cmd-Return submits. */
  enterBehavior: string;
  /** Names the hardware-keyboard submit commands in the iPad shortcut overlay. */
  submitTitle: string;
  alternateSubmitTitle: string;
  /** 0 keeps every paste inline. */
  textPasteThresholdBytes: number;
  maxInputChars: number;

  /**
   * What an empty draft with this placeholder and hint would report through `onContentSizeChange`
   * at `width`, so a composer can size for a new offer before it draws.
   */
  measurePlaceholder(placeholder: string, hint: string, width: number): ComposerContentSize;
  readDocument(): ComposerEditorState;
  /** Replaces the draft and its chips, selecting `selectionStart`..`selectionEnd`; reports nothing. */
  setDocument(state: ComposerEditorState, chips: ComposerChip[]): void;
  /** The chips for `text`; ignored once the draft has moved on from it. */
  setChips(text: string, chips: ComposerChip[]): void;
  /**
   * Keeps the draft's image changes in undo order with the text, by step ids that only rise. A new
   * id in `past` joins the undo stack; another `draftKey` replaces all steps, `future` included
   * (its last is the next redo). Empty lists drop them.
   */
  setImageUndo(draftKey: string, past: number[], future: number[]): void;
  setSelection(start: number, end: number): void;
  focusEditor(): void;
  blurEditor(): void;

  setOnChange(listener: ((state: ComposerEditorState) => void) | undefined): void;
  setOnSelectionChange(listener: ((state: ComposerEditorState) => void) | undefined): void;
  setOnFocusChange(listener: ((focused: boolean) => void) | undefined): void;
  /** Hardware keyboard submit; `alternate` for the other follow-up mode's shortcut. */
  setOnSubmit(listener: ((alternate: boolean) => void) | undefined): void;
  /** Temporary image URLs, whether more are loading and whether this batch lost any images. */
  setOnPasteImages(
    listener: ((urls: string[], loading: boolean, providerFailed: boolean) => void) | undefined,
  ): void;
  /** A long paste that was kept out of the draft, with the draft and selection it would replace. */
  setOnPasteText(listener: ((text: string, state: ComposerEditorState) => void) | undefined): void;
  /** An edit after an undo ended the image changes that redo could reach. */
  setOnImageRedoEnd(listener: (() => void) | undefined): void;
  /** Undo (or redo) reached the image change `stepId`, which JS applies to the draft. */
  setOnReplayImages(listener: ((stepId: number, undo: boolean) => void) | undefined): void;
  setOnChipPress(
    listener: ((source: string, start: number, end: number) => void) | undefined,
  ): void;
  /**
   * The text's fitted height without the vertical inset, its width while it fits one line (else
   * 0), and the editor's own width.
   */
  setOnContentSizeChange(
    listener: ((width: number, height: number, viewWidth: number) => void) | undefined,
  ): void;
}
