import type { NativeImageUndoState } from "@t3tools/client-runtime/composer-editor/image-undo";
import type { SelectableMarkdownModel } from "./SelectableMarkdownText.types";
import type { OrchestrationMessageContext, ServerProviderSkill } from "@t3tools/contracts";
import type { Ref } from "react";
import type { StyleProp, TextStyle, ViewStyle } from "react-native";

import type { ComposerEnterBehavior } from "../lib/composerEnterBehavior";

export type { ComposerEnterBehavior };

export type ComposerEditorSelection = {
  readonly start: number;
  readonly end: number;
};

export type ComposerTextPaste = {
  readonly value: string;
  readonly eventCount: number;
  readonly text: string;
  readonly selection: ComposerEditorSelection;
};

export interface ComposerEditorHandle {
  focus: () => void;
  blur: () => void;
  setSelection: (selection: ComposerEditorSelection) => void;
  /** False when a native paste still needs to deliver its payload before the draft can be read. */
  flushPendingInput: () => Promise<boolean>;
}

export interface ComposerEditorProps {
  readonly ref?: Ref<ComposerEditorHandle>;
  readonly value: string;
  readonly context?: OrchestrationMessageContext;
  readonly clipboardFragment?: string;
  readonly onPasteContext?: (
    clipboard: ComposerTextPaste & {
      readonly fragment: string;
      readonly html: string;
    },
  ) => void;
  readonly skills?: ReadonlyArray<
    Pick<
      ServerProviderSkill,
      "name" | "displayName" | "shortDescription" | "description" | "enabled" | "userInvocable"
    > &
      Partial<Pick<ServerProviderSkill, "path">>
  >;
  readonly models?: ReadonlyArray<SelectableMarkdownModel>;
  readonly selection?: ComposerEditorSelection;
  readonly placeholder?: string;
  /** Follows the placeholder, dimmed; the placeholder then wraps to show whole. */
  readonly placeholderHint?: string;
  readonly autoFocus?: boolean;
  readonly editable?: boolean;
  /** Blocks user edits while preserving focus, selection, and the software keyboard. */
  readonly readOnly?: boolean;
  readonly scrollEnabled?: boolean;
  readonly autoCorrect?: boolean;
  readonly spellCheck?: boolean;
  readonly multiline?: boolean;
  readonly contentInsetVertical?: number;
  /** Android: center a single line vertically (collapsed pill); no-op on iOS. */
  readonly singleLineCentered?: boolean;
  readonly style?: StyleProp<ViewStyle>;
  readonly textStyle?: StyleProp<TextStyle>;
  readonly onChangeText: (value: string) => void;
  /**
   * iOS: the owner's reset generation, raised synchronously when it replaces the text outright
   * (send, discard). Native edits the editor made before applying that reset are dropped.
   */
  readonly readResetGeneration?: () => number;
  /** The draft's image changes, which native undo keeps in order with the text. */
  readonly imageUndo?: NativeImageUndoState & { readonly draft: string };
  readonly onReplayImages?: (stepId: number, undo: boolean) => void;
  /** An edit after an undo ended the image changes that redo could reach. */
  readonly onImageRedoEnd?: () => void;
  /** Draws no chips, for text that is sent as it is. */
  readonly literalText?: boolean;
  readonly dictationEdit?: {
    readonly idFor: (value: string) => number | undefined;
    readonly rebase: (event: {
      value: string;
      selection: ComposerEditorSelection;
      dictationId?: number;
    }) => { value: string; selection: ComposerEditorSelection } | undefined;
  };
  readonly onSelectionChange?: (selection: ComposerEditorSelection) => void;
  readonly onPasteImages?: (uris: ReadonlyArray<string>) => void;
  /** iOS: change in pasted images still loading natively, +n on paste and -n once they settle. */
  readonly onPasteImagesPending?: (delta: number) => void;
  readonly onContextPress?: (reference: {
    readonly source: string;
    readonly start: number;
    readonly end: number;
  }) => void;
  readonly onPasteText?: (paste: ComposerTextPaste) => void;
  readonly onFocus?: () => void;
  readonly onBlur?: () => void;
  /**
   * Size of the laid-out text in dp, without insets. Width is the widest line, so a
   * one-line draft reports its natural width; only fires when the size changes.
   */
  readonly onContentSizeChange?: (size: {
    readonly width: number;
    readonly height: number;
  }) => void;
  /** Hardware-keyboard Return behavior. Soft keyboards always insert a newline. */
  readonly enterBehavior?: ComposerEnterBehavior;
  readonly submitTitle?: string;
  readonly alternateSubmitTitle?: string;
  /** Command chords (Ctrl on Android) reverse the configured follow-up behavior. */
  readonly onSubmit?: (alternate: boolean) => void;
}
