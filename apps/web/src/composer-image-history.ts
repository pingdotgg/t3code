import { collectComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import type { Transaction } from "@tiptap/pm/state";
import { Step, StepMap, StepResult } from "@tiptap/pm/transform";

import type { ComposerImageAttachment } from "./composerDraftStore";

export interface RetainedComposerImage extends Omit<
  ComposerImageAttachment,
  "type" | "previewUrl"
> {
  readonly index: number;
}

export type ComposerImageHistoryChange =
  | {
      readonly kind: "add";
      readonly targetKey: string;
      readonly images: ReadonlyArray<RetainedComposerImage>;
    }
  | {
      readonly kind: "remove";
      readonly targetKey: string;
      readonly images: ReadonlyArray<RetainedComposerImage>;
    }
  | {
      readonly kind: "replace";
      readonly targetKey: string;
      readonly previous: RetainedComposerImage;
      readonly next: RetainedComposerImage;
    };

export function toRetainedComposerImage(
  image: ComposerImageAttachment,
  index: number,
): RetainedComposerImage {
  const { type: _, previewUrl: __, ...rest } = image;
  return { ...rest, index };
}

export function restoreRetainedComposerImage(
  retained: RetainedComposerImage,
): ComposerImageAttachment {
  const { index: _, ...rest } = retained;
  return { ...rest, type: "image", previewUrl: URL.createObjectURL(retained.file) };
}

export class ComposerImageHistoryStep extends Step {
  readonly change: ComposerImageHistoryChange;

  constructor(change: ComposerImageHistoryChange) {
    super();
    this.change = change.kind === "replace" ? change : { ...change, images: [...change.images] };
  }

  override apply(doc: ProseMirrorNode): StepResult {
    return StepResult.ok(doc);
  }

  override invert(): Step {
    const c = this.change;
    return new ComposerImageHistoryStep(
      c.kind === "replace"
        ? { kind: "replace", targetKey: c.targetKey, previous: c.next, next: c.previous }
        : { kind: c.kind === "add" ? "remove" : "add", targetKey: c.targetKey, images: c.images },
    );
  }

  override getMap(): StepMap {
    return StepMap.empty;
  }

  override map(): Step {
    return this;
  }

  override merge(): Step | null {
    return null;
  }

  override toJSON() {
    return {
      stepType: "composer-image-history",
      kind: this.change.kind,
      targetKey: this.change.targetKey,
    };
  }
}

export function extractComposerImageHistoryChanges(
  transactions: ReadonlyArray<Transaction>,
): ComposerImageHistoryChange[] {
  return transactions.flatMap((tr) =>
    tr.steps.flatMap((step) =>
      step instanceof ComposerImageHistoryStep &&
      (step.change.kind === "replace" || step.change.images.length > 0)
        ? [step.change]
        : [],
    ),
  );
}

export function inlineContextReferenceRemovalRanges(
  prompt: string,
  contextId: string,
): Array<{ readonly start: number; readonly end: number }> {
  const occurrences = collectComposerContextReferences(prompt).filter(
    (candidate) => candidate.contextId === contextId,
  );
  const ranges: Array<{ readonly start: number; readonly end: number }> = [];
  let rightBoundary = prompt.length;
  let reachedPromptEnd = true;
  for (let index = occurrences.length - 1; index >= 0; index -= 1) {
    let { start, end } = occurrences[index]!;
    if (end < rightBoundary && prompt[end] === " ") end += 1;
    else if (start > 0 && prompt[start - 1] === " ") start -= 1;
    if (end < rightBoundary) reachedPromptEnd = false;
    if (reachedPromptEnd) {
      while (start > 0 && (prompt[start - 1] === " " || prompt[start - 1] === "\t")) start -= 1;
    }
    ranges.push({ start, end });
    rightBoundary = start;
  }
  return ranges.reverse();
}
