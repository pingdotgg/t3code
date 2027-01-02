import {
  type ComposerChip,
  type ComposerEditorState,
  ComposerEditorView as NativeComposerEditorView,
} from "app-t3uikit";
import { useLayoutEffect, useRef, useState } from "react";
import {
  type FontAsset,
  registerView,
  type SharedViewProps,
  viewPropsSetters,
} from "nitro-ui-renderer";

export type { ComposerChip, ComposerEditorState };

export interface PastedFiles {
  readonly fileURLs: ReadonlyArray<string>;
  readonly providerFailed: boolean;
}

interface NativeProps extends SharedViewProps {
  placeholder?: string;
  placeholderHint?: string;
  textColor?: string;
  placeholderColor?: string;
  fontSize?: number;
  fontAsset?: string;
  lineHeight?: number;
  contentInsetVertical?: number;
  editable?: boolean;
  scrollEnabled?: boolean;
  enterBehavior?: string;
  submitTitle?: string;
  alternateSubmitTitle?: string;
  textPasteThresholdBytes?: number;
  maxInputChars?: number;
}

declare module "nitro-ui-renderer" {
  interface ViewDefinitionMap {
    ComposerEditorView: { view: NativeComposerEditorView; props: NativeProps };
  }
}

const NativeHost = registerView("ComposerEditorView", () => new NativeComposerEditorView(), {
  ...viewPropsSetters,
  placeholder: (view, value) => {
    view.placeholder = value ?? "";
  },
  placeholderHint: (view, value) => {
    view.placeholderHint = value ?? "";
  },
  textColor: (view, value) => {
    view.textColor = value ?? "";
  },
  placeholderColor: (view, value) => {
    view.placeholderColor = value ?? "";
  },
  fontSize: (view, value) => {
    view.fontSize = value ?? 17;
  },
  fontAsset: (view, value) => {
    view.fontAsset = value ?? "";
  },
  lineHeight: (view, value) => {
    view.lineHeight = value ?? 22;
  },
  contentInsetVertical: (view, value) => {
    view.contentInsetVertical = value ?? 0;
  },
  editable: (view, value) => {
    view.editable = value ?? true;
  },
  scrollEnabled: (view, value) => {
    view.scrollEnabled = value ?? false;
  },
  enterBehavior: (view, value) => {
    view.enterBehavior = value ?? "newline";
  },
  submitTitle: (view, value) => {
    view.submitTitle = value ?? "";
  },
  alternateSubmitTitle: (view, value) => {
    view.alternateSubmitTitle = value ?? "";
  },
  textPasteThresholdBytes: (view, value) => {
    view.textPasteThresholdBytes = value ?? 0;
  },
  maxInputChars: (view, value) => {
    view.maxInputChars = value ?? 0;
  },
});

/** Programmatic control of a mounted editor; calls on an unmounted one do nothing. */
export interface ComposerEditorHandle {
  readonly readDocument: () => ComposerEditorState;
  /** Replaces the draft (and its chips) and selects `selection`, without an `onChange`. */
  readonly setDocument: (
    state: Omit<ComposerEditorState, "documentId">,
    chips: ReadonlyArray<ComposerChip>,
  ) => void;
  /** The chips for `text`, which the editor drops if its draft has moved on. */
  readonly setChips: (text: string, chips: ReadonlyArray<ComposerChip>) => void;
  readonly setSelection: (start: number, end: number) => void;
  readonly focus: () => void;
  readonly blur: () => void;
  /** What an empty draft showing this hinted placeholder at `width` reports to `onContentSizeChange`. */
  readonly measurePlaceholder: (
    placeholder: string,
    hint: string,
    width: number,
  ) => { readonly width: number; readonly height: number };
}

export interface ComposerEditorProps extends Pick<SharedViewProps, "layout" | "style"> {
  readonly placeholder: string;
  /** Follows the placeholder, dimmed; the placeholder then wraps to show whole. */
  readonly placeholderHint?: string | undefined;
  readonly textColor: string;
  readonly placeholderColor: string;
  readonly fontSize: number;
  /** The app font for the draft and placeholder (Android); the system face when omitted. */
  readonly font?: FontAsset | undefined;
  readonly lineHeight: number;
  readonly contentInsetVertical: number;
  readonly editable: boolean;
  readonly scrollEnabled: boolean;
  /** `send`: Return submits and Shift-Return breaks the line; `newline`: Cmd-Return submits. */
  readonly enterBehavior: "send" | "newline";
  readonly submitTitle: string;
  readonly alternateSubmitTitle: string;
  /** Pastes at least this long go to `onPasteText`; 0 keeps them inline. */
  readonly textPasteThresholdBytes: number;
  readonly maxInputChars: number;
  readonly onChange: (state: ComposerEditorState) => void;
  readonly onSelectionChange: (state: ComposerEditorState) => void;
  readonly onFocusChange?: (focused: boolean) => void;
  readonly onSubmit?: (alternate: boolean) => void;
  /**
   * Called when a paste is accepted, so it belongs to the draft it was made in. `staged` settles
   * once native has its files, and with null when the editor went away first.
   */
  readonly onPasteImages?: (staged: Promise<PastedFiles | null>) => void;
  readonly onPasteText?: (text: string, state: ComposerEditorState) => void;
  readonly onChipPress?: (source: string, start: number, end: number) => void;
  readonly onContentSizeChange?: (width: number, height: number, viewWidth: number) => void;
  /** Called once the native view exists, with its handle; the cleanup runs when it goes away. */
  readonly onAttach?: (handle: ComposerEditorHandle) => (() => void) | void;
}

/**
 * apps/mobile's ComposerEditor on the T3UIKit ComposerEditorView: a native editor with inline
 * mention chips (see Modules/T3UIKit/src/ComposerEditorView.nitro.ts). It owns its text; drive it
 * through the handle `onAttach` hands over.
 */
export function ComposerEditor(props: ComposerEditorProps) {
  const handlers = useRef(props);
  useLayoutEffect(() => {
    handlers.current = props;
  });
  // Stable, so React attaches each native view once; handlers read the latest props.
  const [attach] = useState(() => (view: NativeComposerEditorView | null) => {
    if (view === null) return;
    // Native edits queued before a transcript was applied are already in its snapshot.
    let documentId = 0;
    view.setOnChange((state) => {
      if (state.documentId === documentId) handlers.current.onChange(state);
    });
    view.setOnSelectionChange((state) => {
      if (state.documentId === documentId) handlers.current.onSelectionChange(state);
    });
    view.setOnFocusChange((focused) => handlers.current.onFocusChange?.(focused));
    view.setOnSubmit((alternate) => handlers.current.onSubmit?.(alternate));
    // Native announces each paste (loading, with nothing else) and then sends its files, in order.
    const staging: Array<(files: PastedFiles | null) => void> = [];
    view.setOnPasteImages((fileURLs, loading, providerFailed) => {
      if (loading && fileURLs.length === 0 && !providerFailed) {
        handlers.current.onPasteImages?.(new Promise((resolve) => staging.push(resolve)));
        return;
      }
      const settle = staging.shift();
      if (settle) settle({ fileURLs, providerFailed });
      else handlers.current.onPasteImages?.(Promise.resolve({ fileURLs, providerFailed }));
    });
    view.setOnPasteText((text, state) => handlers.current.onPasteText?.(text, state));
    view.setOnChipPress((source, start, end) => handlers.current.onChipPress?.(source, start, end));
    view.setOnContentSizeChange((width, height, viewWidth) =>
      handlers.current.onContentSizeChange?.(width, height, viewWidth),
    );
    const detach = handlers.current.onAttach?.({
      readDocument: () => view.readDocument(),
      setDocument: (state, chips) => {
        documentId += 1;
        view.setDocument({ ...state, documentId }, [...chips]);
      },
      setChips: (text, chips) => view.setChips(text, [...chips]),
      setSelection: (start, end) => view.setSelection(start, end),
      focus: () => view.focusEditor(),
      blur: () => view.blurEditor(),
      measurePlaceholder: (placeholder, hint, width) =>
        view.measurePlaceholder(placeholder, hint, width),
    });
    return () => {
      documentId += 1;
      detach?.();
      view.setOnChange(undefined);
      view.setOnSelectionChange(undefined);
      view.setOnFocusChange(undefined);
      view.setOnSubmit(undefined);
      view.setOnPasteImages(undefined);
      for (const settle of staging.splice(0)) settle(null);
      view.setOnPasteText(undefined);
      view.setOnChipPress(undefined);
      view.setOnContentSizeChange(undefined);
    };
  });
  return (
    <NativeHost
      ref={attach}
      layout={props.layout}
      style={props.style}
      placeholder={props.placeholder}
      placeholderHint={props.placeholderHint ?? ""}
      textColor={props.textColor}
      placeholderColor={props.placeholderColor}
      fontSize={props.fontSize}
      {...(props.font === undefined ? {} : { fontAsset: props.font })}
      lineHeight={props.lineHeight}
      contentInsetVertical={props.contentInsetVertical}
      editable={props.editable}
      scrollEnabled={props.scrollEnabled}
      enterBehavior={props.enterBehavior}
      submitTitle={props.submitTitle}
      alternateSubmitTitle={props.alternateSubmitTitle}
      textPasteThresholdBytes={props.textPasteThresholdBytes}
      maxInputChars={props.maxInputChars}
    />
  );
}
