import { part, plural, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import type { NativeSyntheticEvent } from "react-native";
import { useNavigation } from "@react-navigation/native";
import * as Arr from "effect/Array";
import * as Function from "effect/Function";
import * as Result from "effect/Result";

import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { appendReviewCommentToDraft } from "../../state/use-thread-composer-state";
import {
  buildReviewCommentTarget,
  clearReviewCommentTarget,
  completeReviewCommentRange,
  formatReviewSelectedRangeLabel,
  getSelectedReviewCommentLines,
  nextReviewSheetId,
  reviewCommentComposerDraft,
  reviewCommentRangeText,
  reviewCommentSelectionScope,
  selectReviewCommentAnchor,
  setReviewCommentTarget,
  startReviewCommentRange,
  useReviewCommentSelection,
} from "./reviewCommentSelection";
import type { NativeReviewDiffData } from "./nativeReviewDiffAdapter";
import type { ReviewRenderableFile } from "./reviewModel";

export interface ReviewSelectionActionState {
  readonly title: string;
  readonly subtitle: string | null;
  readonly onOpenComment: (() => void) | null;
  readonly onQuote: (() => void) | null;
}

export function useReviewCommentSelectionController(input: {
  readonly environmentId?: EnvironmentId;
  readonly threadId?: ThreadId;
  readonly selectedSection: {
    readonly id: string;
    readonly title: string;
    readonly diff: string | null;
    readonly source?: { readonly diffHash?: string | null };
  } | null;
  readonly nativeReviewDiffData: Pick<
    NativeReviewDiffData,
    "commentTargetsByRowId" | "rowIdByCommentLineId"
  >;
  /** The diff's files, whose base each new comment stores. */
  readonly files?: ReadonlyArray<ReviewRenderableFile>;
  readonly selectionMode?: "diff" | "file";
  readonly onQuoted?: () => void;
}) {
  const {
    environmentId,
    files,
    nativeReviewDiffData,
    onQuoted,
    selectedSection,
    selectionMode = "diff",
    threadId,
  } = input;
  const gt = useGT();
  const messages = useMessages();
  const navigation = useNavigation();
  const [sheetId] = useState(nextReviewSheetId);
  // Scoping the selection to this sheet, thread, section and diff drops it when the sheet
  // reopens, either changes, or a section comes back with different lines.
  const scope = reviewCommentSelectionScope(
    sheetId,
    environmentId && threadId ? scopedThreadKey(environmentId, threadId) : null,
    selectedSection === null
      ? null
      : {
          id: selectedSection.id,
          content: selectedSection.source?.diffHash ?? selectedSection.diff,
        },
  );
  const { target: activeCommentTarget, pending: pendingRange } = useReviewCommentSelection(scope);
  const hasActiveTarget =
    activeCommentTarget !== null &&
    (selectionMode === "file" || activeCommentTarget.startIndex !== activeCommentTarget.endIndex);

  const openReviewCommentSheet = () => {
    if (!environmentId || !threadId) {
      return;
    }

    navigation.navigate("ThreadReviewComment", {
      environmentId,
      threadId,
    });
  };

  const quoteActiveTarget = () => {
    if (!activeCommentTarget || !environmentId || !threadId) {
      return;
    }

    if (
      !appendReviewCommentToDraft(
        {
          environmentId,
          threadId,
          draft: reviewCommentComposerDraft(activeCommentTarget, ""),
        },
        messages,
      )
    ) {
      return;
    }
    clearReviewCommentTarget();
    onQuoted?.();
  };

  const selectedRowIds = hasActiveTarget
    ? Function.pipe(
        getSelectedReviewCommentLines(activeCommentTarget),
        Arr.filterMap((line) => {
          const rowId = nativeReviewDiffData.rowIdByCommentLineId.get(line.id);
          return rowId ? Result.succeed(rowId) : Result.failVoid;
        }),
      )
    : pendingRange
      ? [pendingRange.rowId]
      : [];

  const selectionAction: ReviewSelectionActionState | null = hasActiveTarget
    ? (() => {
        const rangeText = reviewCommentRangeText(
          formatReviewSelectedRangeLabel(activeCommentTarget),
          messages,
        );
        const lineCount = activeCommentTarget.endIndex - activeCommentTarget.startIndex + 1;
        return {
          title: rangeText,
          subtitle:
            selectionMode === "file" && lineCount === 1
              ? gt`Tap another line to select a range`
              : gt`${plural(
                  { count: lineCount },
                  {
                    one: part`${{ count: lineCount }} line`,
                    other: part`${{ count: lineCount }} lines`,
                  },
                )}`,
          onOpenComment: openReviewCommentSheet,
          onQuote: quoteActiveTarget,
        };
      })()
    : pendingRange
      ? {
          title: gt`Select range end`,
          subtitle: null,
          onOpenComment: null,
          onQuote: null,
        }
      : null;

  const pressLine = (rowId: string | undefined, gesture: "tap" | "longPress" | undefined) => {
    if (!selectedSection || scope === null || !rowId) {
      return;
    }

    const target = nativeReviewDiffData.commentTargetsByRowId.get(rowId);
    if (!target) {
      return;
    }
    const base = {
      sectionId: selectedSection.id,
      sectionTitle: selectedSection.title,
      filePath: target.filePath,
      lines: target.lines,
      baseFileId: files?.find((file) => file.path === target.filePath)?.baseFileId,
    };

    if (selectionMode === "file") {
      const anchor = {
        ...base,
        lineIndex: target.lineIndex,
        rowId,
      };
      if (gesture === "longPress" || !pendingRange || pendingRange.filePath !== target.filePath) {
        selectReviewCommentAnchor(
          scope,
          anchor,
          buildReviewCommentTarget(anchor, target.lineIndex, target.lineIndex),
        );
        return;
      }

      if (
        activeCommentTarget &&
        activeCommentTarget.startIndex === target.lineIndex &&
        activeCommentTarget.endIndex === target.lineIndex
      ) {
        clearReviewCommentTarget();
        return;
      }

      completeReviewCommentRange(
        scope,
        buildReviewCommentTarget(pendingRange, pendingRange.lineIndex, target.lineIndex),
      );
      return;
    }

    if (gesture === "longPress") {
      startReviewCommentRange(scope, {
        ...base,
        lineIndex: target.lineIndex,
        rowId,
      });
      return;
    }

    // A type change has two blocks at one path. Resolve both rows in the current diff.
    if (
      pendingRange &&
      nativeReviewDiffData.commentTargetsByRowId.get(pendingRange.rowId)?.lines === target.lines
    ) {
      completeReviewCommentRange(
        scope,
        buildReviewCommentTarget(pendingRange, pendingRange.lineIndex, target.lineIndex),
      );
      return;
    }

    setReviewCommentTarget(scope, {
      ...base,
      startIndex: target.lineIndex,
      endIndex: target.lineIndex,
    });
    openReviewCommentSheet();
  };

  const onPressLine = (
    event: NativeSyntheticEvent<{
      readonly rowId?: string;
      readonly gesture?: "tap" | "longPress";
    }>,
  ) => {
    pressLine(event.nativeEvent.rowId, event.nativeEvent.gesture);
  };

  return {
    selectedRowIds,
    selectionAction,
    pressLine,
    onPressLine,
    clearSelection: clearReviewCommentTarget,
  };
}
