import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import type { Transaction } from "@tiptap/pm/state";
import { Step, StepResult } from "@tiptap/pm/transform";

import type { ComposerImageAttachment } from "./composerDraftStore";

export interface RetainedComposerImage extends Omit<
  ComposerImageAttachment,
  "type" | "previewUrl"
> {
  readonly index: number;
}

type ImageBatch<Kind extends "add" | "remove"> = {
  readonly kind: Kind;
  readonly targetKey: string;
  readonly images: ReadonlyArray<RetainedComposerImage>;
};

export type ComposerImageAddition = ImageBatch<"add">;
export type ComposerImageHistoryChange =
  | ComposerImageAddition
  | ImageBatch<"remove">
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

// Each attachment action starts its own undo group, including multi-image pastes.
export function imageHistoryStep(tr: Transaction) {
  return tr.steps.find((step) => step instanceof ComposerImageHistoryStep);
}

export class ComposerImageHistoryStep extends Step {
  constructor(readonly change: ComposerImageHistoryChange) {
    super();
  }

  override apply(doc: ProseMirrorNode) {
    return StepResult.ok(doc);
  }

  override invert(): ComposerImageHistoryStep {
    const change = this.change;
    return new ComposerImageHistoryStep(
      change.kind === "replace"
        ? { ...change, previous: change.next, next: change.previous }
        : { ...change, kind: change.kind === "add" ? "remove" : "add" },
    );
  }

  override map(): Step {
    return this;
  }

  override toJSON() {
    return {
      stepType: "composer-image-history",
      kind: this.change.kind,
      targetKey: this.change.targetKey,
    };
  }
}
