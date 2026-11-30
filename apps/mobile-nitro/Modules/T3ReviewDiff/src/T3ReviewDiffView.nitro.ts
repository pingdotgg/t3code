import { Android, iOS } from "nitro-core";
import type { View } from "react-nitro-renderer/hybrids";

export * from "#nitro/T3ReviewDiffView";

/**
 * apps/mobile's native review diff surface: a self-scrolling UIScrollView that draws file headers,
 * hunks and lines from row JSON. Give it a fixed or flex size; it does not size itself.
 * Rows and tokens go through methods because they are large and change often.
 */
@iOS({ language: "swift", implementation: { className: "HybridT3ReviewDiffView" } })
@Android({ language: "kotlin", implementation: { className: "HybridT3ReviewDiffView" } })
export declare class T3ReviewDiffView extends View {
  public constructor();
  contentInsetTop: number;
  contentInsetBottom: number;
  tokensResetKey: string;
  /** JSON string arrays. */
  collapsedFileIdsJson: string;
  viewedFileIdsJson: string;
  selectedRowIdsJson: string;
  collapsedCommentIdsJson: string;
  appearanceScheme: string;
  themeJson: string;
  styleJson: string;
  rowHeight: number;
  contentWidth: number;
  /** The file to show first once rows arrive. */
  initialFileId: string;
  /** The row to show first, a third of the way down, once rows arrive; -1 for none. */
  initialRowIndex: number;
  refreshing: boolean;

  /** Replaces the rows; a new `contentResetKey` also drops tokens and scrolls to the top. */
  setRowsJson(rowsJson: string, contentResetKey: string): void;
  /** Tokens by row id, replacing all of them. */
  setTokensJson(tokensJson: string): void;
  /** Merges `{ resetKey, tokensByRowId }`; resolves false when the patch is stale. */
  setTokensPatchJson(tokensPatchJson: string): Promise<boolean>;
  scrollToFile(fileId: string, animated: boolean): void;
  scrollToTop(animated: boolean): void;

  /** `fileId` is empty when no file header is in view. */
  setOnVisibleFileChange(listener?: (fileId: string) => void): void;
  setOnToggleFile(listener?: (fileId: string) => void): void;
  setOnToggleViewedFile(listener?: (fileId: string) => void): void;
  /** `gesture` is "tap" or "longPress". */
  setOnPressLine(listener?: (rowId: string, fileId: string, gesture: string) => void): void;
  setOnToggleComment(listener?: (commentId: string) => void): void;
  setOnPressNotice(listener?: (rowId: string, fileId: string) => void): void;
  /** Setting a listener turns pull to refresh on. */
  setOnPullToRefresh(listener?: () => void): void;
  /** The rows on screen, for highlighting what is visible first. */
  setOnVisibleRowRange(listener?: (firstRowIndex: number, lastRowIndex: number) => void): void;
  /** Failures such as `rows-decode-failed`, with their error message. */
  setOnDebug(listener?: (message: string, error: string) => void): void;
}
