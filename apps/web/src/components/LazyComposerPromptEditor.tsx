import { lazy, Suspense, useImperativeHandle, useLayoutEffect, useRef } from "react";
import { expandCollapsedComposerCursor } from "../composer-logic";
import { cn } from "../lib/utils";
import type {
  ComposerCitationCommentRequest,
  ComposerPromptEditorHandle,
  ComposerPromptEditorProps,
} from "./ComposerPromptEditorTiptap";

export type {
  ComposerCitationCommentRequest,
  ComposerPromptEditorHandle,
  ComposerPromptEditorProps,
};

let editorModulePromise: Promise<typeof import("./ComposerPromptEditorTiptap")> | null = null;

export function preloadComposerPromptEditor(): Promise<
  typeof import("./ComposerPromptEditorTiptap")
> {
  editorModulePromise ??= import("./ComposerPromptEditorTiptap");
  return editorModulePromise;
}

const LazyComposerPromptEditorTiptap = lazy(() =>
  preloadComposerPromptEditor().then((module) => ({
    default: module.ComposerPromptEditorTiptap,
  })),
);

type PendingEditorAction = (handle: ComposerPromptEditorHandle) => void;

function ComposerPromptEditorFallback({
  editorRef,
  value,
  cursor,
  literalText,
  contextRecordsSize,
  placeholder,
  placeholderSuffix,
  containerClassName,
  className,
  placeholderClassName,
  ariaLabel,
  onPendingAction,
}: {
  readonly editorRef: ComposerPromptEditorProps["editorRef"];
  readonly value: string;
  readonly cursor: number;
  readonly literalText?: boolean | undefined;
  readonly contextRecordsSize: number;
  readonly placeholder: string;
  readonly placeholderSuffix?: ComposerPromptEditorProps["placeholderSuffix"];
  readonly containerClassName?: string | undefined;
  readonly className?: string | undefined;
  readonly placeholderClassName?: string | undefined;
  readonly ariaLabel?: string | undefined;
  readonly onPendingAction: (action: PendingEditorAction) => void;
}) {
  const latestRef = useRef({ value, cursor, literalText });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keep fallback snapshot getters current until TipTap mounts
  useLayoutEffect(() => {
    latestRef.current = { value, cursor, literalText };
  });

  useImperativeHandle(
    editorRef,
    () => ({
      focus: () => onPendingAction((handle) => handle.focus()),
      focusAt: (nextCursor) => onPendingAction((handle) => handle.focusAt(nextCursor)),
      focusAtEnd: () => onPendingAction((handle) => handle.focusAtEnd()),
      focusWhereLeft: () => onPendingAction((handle) => handle.focusWhereLeft()),
      pasteAtCodeBlockEnd: () => false,
      readSelectionRange: () => {
        const expanded = expandCollapsedComposerCursor(
          latestRef.current.value,
          latestRef.current.cursor,
          latestRef.current.literalText,
        );
        return { start: expanded, end: expanded };
      },
      captureAttachmentInsertion: () => undefined,
      waitForComposition: () => undefined,
      requestSelectionRange: (nextValue, range) =>
        onPendingAction((handle) => handle.requestSelectionRange(nextValue, range)),
      requestCitationComment: (request) =>
        onPendingAction((handle) => handle.requestCitationComment(request)),
      readSnapshot: () => ({
        value: latestRef.current.value,
        cursor: latestRef.current.cursor,
        expandedCursor: expandCollapsedComposerCursor(
          latestRef.current.value,
          latestRef.current.cursor,
          latestRef.current.literalText,
        ),
        contextIds: [],
      }),
      isCaretOnVisualEdge: () => true,
    }),
    [onPendingAction],
  );

  const isEmpty = value.length === 0;
  return (
    <div
      className={cn(
        "relative grid grid-cols-[minmax(0,1fr)] font-(family-name:--font-composer,var(--font-sans)) text-(length:--font-size-prompt,var(--text-sm)) max-sm:pointer-coarse:text-(length:--font-size-prompt-touch)",
        containerClassName,
      )}
    >
      <div
        aria-label={ariaLabel}
        className={cn(
          "composer-tiptap col-start-1 row-start-1 leading-relaxed outline-none whitespace-pre-wrap wrap-break-word",
          className,
        )}
      >
        {isEmpty ? "\u200B" : value}
      </div>
      {isEmpty && contextRecordsSize === 0 && placeholder ? (
        <div
          dir="auto"
          className={cn(
            "pointer-events-none relative col-start-1 row-start-1 select-none text-start leading-relaxed wrap-break-word text-placeholder",
            placeholderClassName,
          )}
        >
          {placeholder}
          {placeholderSuffix}
        </div>
      ) : null}
    </div>
  );
}

function ResolvedComposerPromptEditor({
  editorProps,
  flushPendingAction,
}: {
  readonly editorProps: ComposerPromptEditorProps;
  readonly flushPendingAction: (handle: ComposerPromptEditorHandle | null) => void;
}) {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- replay any queued focus/selection call once TipTap attaches
  useLayoutEffect(() => {
    flushPendingAction(editorProps.editorRef.current);
  }, [editorProps.editorRef, flushPendingAction]);
  return <LazyComposerPromptEditorTiptap {...editorProps} />;
}

export function LazyComposerPromptEditor(props: ComposerPromptEditorProps) {
  const pendingActionRef = useRef<PendingEditorAction | null>(null);

  const onPendingAction = (action: PendingEditorAction) => {
    pendingActionRef.current = action;
  };

  const flushPendingAction = (handle: ComposerPromptEditorHandle | null) => {
    const action = pendingActionRef.current;
    if (action && handle) {
      pendingActionRef.current = null;
      action(handle);
    }
  };

  return (
    <Suspense
      fallback={
        <ComposerPromptEditorFallback
          editorRef={props.editorRef}
          value={props.value}
          cursor={props.cursor}
          literalText={props.literalText}
          contextRecordsSize={props.contextRecords.size}
          placeholder={props.placeholder}
          placeholderSuffix={props.placeholderSuffix}
          containerClassName={props.containerClassName}
          className={props.className}
          placeholderClassName={props.placeholderClassName}
          ariaLabel={props.ariaLabel}
          onPendingAction={onPendingAction}
        />
      }
    >
      <ResolvedComposerPromptEditor editorProps={props} flushPendingAction={flushPendingAction} />
    </Suspense>
  );
}
