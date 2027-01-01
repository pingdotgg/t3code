import { T3ReviewDiffView } from "app-t3reviewdiff";
import { type Ref, useEffect, useImperativeHandle, useMemo, useRef, useState } from "react";
import { registerView, type SharedViewProps, viewPropsSetters } from "nitro-ui-renderer";

import { useFormattingLocale } from "../../i18n/messages.ts";
import { resolveCodeSurfaceMetrics } from "../../state/preferences.logic.ts";
import { useAppearanceTypography } from "../../ui/fonts.ts";
import { useNativeReviewDiffTheme } from "./useDiffColors.ts";
import { useTheme } from "../../ui/theme.ts";
import {
  createNativeReviewDiffStyle,
  NATIVE_REVIEW_DIFF_CONTENT_WIDTH,
  NATIVE_REVIEW_DIFF_ROW_HEIGHT,
  type NativeReviewDiffData,
} from "./nativeReviewDiffAdapter.ts";
import { useNativeReviewDiffHighlighting } from "./useNativeReviewDiffHighlighting.ts";
import { useBottomInset } from "../../ui/bottomInsets.ts";
import { useSafeArea } from "../../ui/safeArea.ts";

interface NativeProps extends SharedViewProps {
  contentInsetTop?: number;
  contentInsetBottom?: number;
  tokensResetKey?: string;
  collapsedFileIdsJson?: string;
  viewedFileIdsJson?: string;
  selectedRowIdsJson?: string;
  collapsedCommentIdsJson?: string;
  appearanceScheme?: string;
  themeJson?: string;
  styleJson?: string;
  rowHeight?: number;
  contentWidth?: number;
  initialFileId?: string;
  initialRowIndex?: number;
  refreshing?: boolean;
}

declare module "nitro-ui-renderer" {
  interface ViewDefinitionMap {
    T3ReviewDiffView: { view: T3ReviewDiffView; props: NativeProps };
  }
}

const NativeReviewDiff = registerView("T3ReviewDiffView", () => new T3ReviewDiffView(), {
  ...viewPropsSetters,
  contentInsetTop: (view, value) => {
    view.contentInsetTop = value ?? 0;
  },
  contentInsetBottom: (view, value) => {
    view.contentInsetBottom = value ?? 0;
  },
  tokensResetKey: (view, value) => {
    view.tokensResetKey = value ?? "";
  },
  collapsedFileIdsJson: (view, value) => {
    view.collapsedFileIdsJson = value ?? "[]";
  },
  viewedFileIdsJson: (view, value) => {
    view.viewedFileIdsJson = value ?? "[]";
  },
  selectedRowIdsJson: (view, value) => {
    view.selectedRowIdsJson = value ?? "[]";
  },
  collapsedCommentIdsJson: (view, value) => {
    view.collapsedCommentIdsJson = value ?? "[]";
  },
  appearanceScheme: (view, value) => {
    view.appearanceScheme = value ?? "light";
  },
  themeJson: (view, value) => {
    view.themeJson = value ?? "";
  },
  styleJson: (view, value) => {
    view.styleJson = value ?? "";
  },
  rowHeight: (view, value) => {
    view.rowHeight = value ?? NATIVE_REVIEW_DIFF_ROW_HEIGHT;
  },
  contentWidth: (view, value) => {
    view.contentWidth = value ?? NATIVE_REVIEW_DIFF_CONTENT_WIDTH;
  },
  initialFileId: (view, value) => {
    view.initialFileId = value ?? "";
  },
  initialRowIndex: (view, value) => {
    view.initialRowIndex = value ?? -1;
  },
  refreshing: (view, value) => {
    view.refreshing = value ?? false;
  },
});

export interface ReviewDiffHandle {
  readonly scrollToFile: (fileId: string) => void;
}

interface ReviewDiffEvents {
  readonly onVisibleFileChange?: (fileId: string | null) => void;
  readonly onVisibleRowRange?: (firstRowIndex: number, lastRowIndex: number) => void;
  readonly onToggleFile?: (fileId: string) => void;
  readonly onToggleViewedFile?: (fileId: string) => void;
  readonly onPressLine?: (rowId: string, gesture: "tap" | "longPress") => void;
  readonly onPressNotice?: (fileId: string) => void;
  readonly onToggleComment?: (commentId: string) => void;
  readonly onPullToRefresh?: () => void;
}

/**
 * apps/mobile's native review diff, filling its parent. It scrolls itself and draws under the
 * navigation bar, so it insets its own content by the safe area.
 */
export function ReviewDiffView(
  props: ReviewDiffEvents & {
    readonly data: NativeReviewDiffData;
    /** A new key drops the drawn rows and scrolls back to the top. */
    readonly contentResetKey: string;
    /** A new key drops cached syntax tokens without resetting rows or scroll position. */
    readonly tokensKey?: string;
    readonly collapsedFileIds: ReadonlyArray<string>;
    readonly viewedFileIds: ReadonlyArray<string>;
    /** Rows drawn as selected, such as a review comment's range. */
    readonly selectedRowIds?: ReadonlyArray<string>;
    readonly collapsedCommentIds?: ReadonlyArray<string>;
    readonly initialFileId?: string;
    /** The row to show first once rows arrive. */
    readonly initialRowIndex?: number;
    /** A source file rather than a diff: no change bar. */
    readonly source?: boolean;
    readonly wordWrap: boolean;
    /** Extra clearance below the last row, e.g. for a floating selection bar. */
    readonly extraBottomInset?: number;
    readonly refreshing?: boolean;
    readonly handle?: Ref<ReviewDiffHandle>;
  },
) {
  const theme = useTheme();
  const typography = useAppearanceTypography();
  const numberLocale = useFormattingLocale();
  const codeMetrics = resolveCodeSurfaceMetrics(typography.appearance.codeFontSize);
  const dark = theme.appearance === "dark";
  const insets = useSafeArea("top");
  const bottomInset = useBottomInset();
  const [view, setView] = useState<T3ReviewDiffView | null>(null);
  const events = useRef<ReviewDiffEvents>(props);
  // Native events read the latest handlers.
  useEffect(() => {
    events.current = props;
  });
  const rowsJson = useMemo(() => JSON.stringify(props.data.rows), [props.data.rows]);
  const lineNumberDigits = useMemo(
    () =>
      props.data.rows.reduce(
        (widest, row) =>
          Math.max(widest, String(row.newLineNumber ?? row.oldLineNumber ?? "").length),
        0,
      ),
    [props.data.rows],
  );
  const diffTheme = useNativeReviewDiffTheme();
  const themeJson = useMemo(() => JSON.stringify(diffTheme), [diffTheme]);
  const styleJson = useMemo(() => {
    const style = createNativeReviewDiffStyle(props.wordWrap, {
      codeFontSize: typography.appearance.codeFontSize,
      codeFontFamily: typography.nativeMonoFont,
      uiFontFamily: typography.nativeUiFonts.regular,
      uiBoldFontFamily: typography.nativeUiFonts.bold,
    });
    // Monospace digits run about 0.62em; widen the gutter so 5+ digit line numbers aren't clipped.
    const digitsWidth = Math.ceil(lineNumberDigits * style.lineNumberFontSize * 0.62);
    return JSON.stringify({
      ...style,
      numberLocale,
      gutterWidth: Math.max(style.gutterWidth, digitsWidth + style.codePadding + 2),
      ...(props.source === true ? { changeBarWidth: 0 } : {}),
    });
  }, [props.wordWrap, props.source, typography, lineNumberDigits, numberLocale]);
  const refreshable = props.onPullToRefresh !== undefined;
  const scheme = dark ? "dark" : "light";
  const collapsedFileIdsKey = props.collapsedFileIds.join("\n");
  const collapsedFileIds = useMemo(
    () => new Set(collapsedFileIdsKey === "" ? [] : collapsedFileIdsKey.split("\n")),
    [collapsedFileIdsKey],
  );
  // Like apps/mobile's, tokens follow the content, the color scheme and the row set.
  const tokensResetKey = `${props.contentResetKey}:${scheme}:${props.data.files.length}:${props.data.rows.length}:${props.tokensKey ?? ""}`;
  const highlighting = useNativeReviewDiffHighlighting({
    files: props.data.files,
    rows: props.data.rows,
    collapsedFileIds,
    scheme,
    resetKey: tokensResetKey,
    enabled: true,
  });
  const highlightingEvents = useRef(highlighting);
  useEffect(() => {
    highlightingEvents.current = highlighting;
  });
  // Stable, so a re-render does not detach and re-attach the view's listeners.
  const [attach] = useState(() => (native: T3ReviewDiffView | null) => {
    if (native === null) return;
    setView(native);
    native.setOnVisibleFileChange((fileId) =>
      events.current.onVisibleFileChange?.(fileId === "" ? null : fileId),
    );
    native.setOnToggleFile((fileId) => events.current.onToggleFile?.(fileId));
    native.setOnToggleViewedFile((fileId) => events.current.onToggleViewedFile?.(fileId));
    native.setOnPressLine((rowId, _fileId, gesture) =>
      events.current.onPressLine?.(rowId, gesture === "longPress" ? "longPress" : "tap"),
    );
    native.setOnPressNotice((_rowId, fileId) => events.current.onPressNotice?.(fileId));
    native.setOnToggleComment((commentId) => events.current.onToggleComment?.(commentId));
    native.setOnVisibleRowRange((firstRowIndex, lastRowIndex) => {
      highlightingEvents.current.updateVisibleRange({ firstRowIndex, lastRowIndex });
      events.current.onVisibleRowRange?.(firstRowIndex, lastRowIndex);
    });
    native.setOnDebug((message, error) => console.error(`[review-diff] ${message}`, error));
    return () => {
      setView(null);
      native.setOnVisibleFileChange(undefined);
      native.setOnToggleFile(undefined);
      native.setOnToggleViewedFile(undefined);
      native.setOnPressLine(undefined);
      native.setOnPressNotice(undefined);
      native.setOnToggleComment(undefined);
      native.setOnPullToRefresh(undefined);
      native.setOnVisibleRowRange(undefined);
      native.setOnDebug(undefined);
    };
  });

  // Rows are too large for a prop; they go through the native view's method.
  useEffect(() => {
    view?.setRowsJson(rowsJson, props.contentResetKey);
  }, [view, rowsJson, props.contentResetKey]);

  // The view takes one patch at a time; its promise says whether it applied, and the next follows.
  const { tokensPatch } = highlighting;
  useEffect(() => {
    if (view === null) return;
    void view.setTokensPatchJson(tokensPatch.json).then((accepted) => {
      const { acknowledgeTokenPatch, rejectTokenPatch } = highlightingEvents.current;
      if (accepted) acknowledgeTokenPatch(tokensPatch);
      else rejectTokenPatch(tokensPatch);
    });
  }, [view, tokensPatch]);

  // Pull to refresh is on while a listener is set.
  useEffect(() => {
    if (view === null) return;
    view.setOnPullToRefresh(refreshable ? () => events.current.onPullToRefresh?.() : undefined);
  }, [view, refreshable]);

  useImperativeHandle(
    props.handle,
    () => ({ scrollToFile: (fileId) => view?.scrollToFile(fileId, false) }),
    [view],
  );

  return (
    <NativeReviewDiff
      layout={{ flex: 1 }}
      contentInsetTop={insets.top}
      contentInsetBottom={bottomInset + (props.extraBottomInset ?? 0)}
      tokensResetKey={tokensResetKey}
      collapsedFileIdsJson={JSON.stringify(props.collapsedFileIds)}
      viewedFileIdsJson={JSON.stringify(props.viewedFileIds)}
      selectedRowIdsJson={JSON.stringify(props.selectedRowIds ?? [])}
      collapsedCommentIdsJson={JSON.stringify(props.collapsedCommentIds ?? [])}
      appearanceScheme={dark ? "dark" : "light"}
      themeJson={themeJson}
      styleJson={styleJson}
      rowHeight={codeMetrics.rowHeight}
      contentWidth={NATIVE_REVIEW_DIFF_CONTENT_WIDTH}
      initialFileId={props.initialFileId ?? ""}
      initialRowIndex={props.initialRowIndex ?? -1}
      refreshing={props.refreshing ?? false}
      ref={attach}
    />
  );
}
