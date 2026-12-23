import type {
  NativeReviewDiffRow,
  NativeReviewDiffStyle,
  NativeReviewDiffToken,
} from "../diffs/nativeReviewDiffSurface";
import type { NativeReviewDiffCommentTarget } from "../review/nativeReviewDiffAdapter";
import type { ReviewRenderableLineRow } from "../review/reviewModel";
import type { ResolvedMobileCodeSurface } from "../../lib/appearancePreferences";
import type { HighlightedLines } from "../../lib/highlights";

export const NATIVE_SOURCE_CONTENT_WIDTH = 32_000;

export function createNativeSourceStyle(
  codeSurface: ResolvedMobileCodeSurface,
  fonts: { readonly code: string; readonly ui: string; readonly uiBold: string },
): NativeReviewDiffStyle {
  return {
    codeFontFamily: fonts.code,
    uiFontFamily: fonts.ui,
    uiBoldFontFamily: fonts.uiBold,
    rowHeight: codeSurface.rowHeight,
    contentWidth: NATIVE_SOURCE_CONTENT_WIDTH,
    changeBarWidth: 0,
    gutterWidth: codeSurface.gutterWidth,
    codePadding: codeSurface.codePadding,
    textVerticalInset: codeSurface.textVerticalInset,
    codeFontSize: codeSurface.fontSize,
    codeFontWeight: "regular",
    lineNumberFontSize: codeSurface.lineNumberFontSize,
    lineNumberFontWeight: "regular",
  };
}

const SOURCE_FILE_ID = "source-file";

function expandTabs(value: string): string {
  return value.replace(/\t/g, "    ");
}

export function nativeSourceRowId(index: number): string {
  return `source-line:${index}`;
}

export function buildNativeSourceRows(
  lines: ReadonlyArray<string>,
): ReadonlyArray<NativeReviewDiffRow> {
  return lines.map((line, index) => ({
    kind: "line",
    id: nativeSourceRowId(index),
    fileId: SOURCE_FILE_ID,
    content: expandTabs(line),
    change: "context",
    newLineNumber: index + 1,
  }));
}

export function buildNativeSourceTokens(
  tokenLines: HighlightedLines | null,
): Readonly<Record<string, ReadonlyArray<NativeReviewDiffToken>>> {
  if (tokenLines === null) {
    return {};
  }

  return Object.fromEntries(
    tokenLines.map((tokens, index) => [
      nativeSourceRowId(index),
      tokens.map((token) => ({
        content: expandTabs(token.content),
        color: token.color,
        fontStyle: token.fontStyle,
      })),
    ]),
  );
}

export function buildNativeSourceCommentData(
  filePath: string,
  lines: ReadonlyArray<string>,
): {
  readonly commentTargetsByRowId: ReadonlyMap<string, NativeReviewDiffCommentTarget>;
  readonly rowIdByCommentLineId: ReadonlyMap<string, string>;
} {
  const commentLines: ReviewRenderableLineRow[] = lines.map((content, index) => ({
    kind: "line",
    id: nativeSourceRowId(index),
    change: "context",
    oldLineNumber: index + 1,
    newLineNumber: index + 1,
    oldPosition: index + 1,
    newPosition: index + 1,
    content,
    additionTokenIndex: null,
    deletionTokenIndex: null,
    comparison: null,
  }));
  const commentTargetsByRowId = new Map<string, NativeReviewDiffCommentTarget>();
  const rowIdByCommentLineId = new Map<string, string>();
  commentLines.forEach((line, lineIndex) => {
    rowIdByCommentLineId.set(line.id, line.id);
    commentTargetsByRowId.set(line.id, {
      filePath,
      lines: commentLines,
      lineIndex,
    });
  });
  return { commentTargetsByRowId, rowIdByCommentLineId };
}
