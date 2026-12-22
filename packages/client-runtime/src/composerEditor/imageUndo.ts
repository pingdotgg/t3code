import { PROVIDER_SEND_TURN_MAX_ATTACHMENTS } from "@t3tools/contracts";

/** What one edit did to a draft's images. `index` is where they sat in the draft. */
export interface ImageChange<Image> {
  readonly removed: ReadonlyArray<Image>;
  readonly added: ReadonlyArray<Image>;
  readonly index: number;
}

/** The change between two versions of a draft's attachments; an entry counts by identity. */
export function imageChangeBetween<Image>(
  before: ReadonlyArray<Image>,
  after: ReadonlyArray<Image>,
): ImageChange<Image> | null {
  const removed = before.filter((image) => !after.includes(image));
  const added = after.filter((image) => !before.includes(image));
  const first = removed[0] ?? added[0];
  if (first === undefined) return null;
  return { removed, added, index: (removed.length > 0 ? before : after).indexOf(first) };
}

/** Whether an undo or redo fits. One that takes no new slot always does, even over the limit. */
export function imageReplayFits(input: {
  readonly reserved: number;
  readonly adding: number;
  readonly freeing: number;
}): boolean {
  const growth = input.adding - input.freeing;
  return growth <= 0 || input.reserved + growth <= PROVIDER_SEND_TURN_MAX_ATTACHMENTS;
}

/** The draft's attachments after undoing or redoing `change`, or null when they no longer fit. */
export function replayImageChange<Image extends { readonly id: string }>(
  current: ReadonlyArray<Image>,
  change: ImageChange<Image>,
  undo: boolean,
  /** Attachments of the message that the draft does not hold. */
  heldElsewhere = 0,
): ReadonlyArray<Image> | null {
  const [out, back] = undo ? [change.added, change.removed] : [change.removed, change.added];
  const kept = current.filter(({ id }) => !out.some((image) => image.id === id));
  const added = back.filter(({ id }) => !kept.some((image) => image.id === id));
  const fits = imageReplayFits({
    reserved: current.length + heldElsewhere,
    adding: added.length,
    freeing: current.length - kept.length,
  });
  if (!fits) return null;
  // Hermes has no toSpliced.
  kept.splice(change.index, 0, ...added);
  return kept;
}

/** What a native editor needs to know: `stepId` counts up within one history. */
export interface NativeImageUndoState {
  readonly historyId: number;
  readonly stepId: number;
}

let lastHistoryId = 0;

/**
 * Image changes for an editor that owns its undo stack natively. The editor holds only step ids, in
 * order with its text edits, and asks for a step when undo or redo reaches it.
 */
export class NativeImageHistory<
  Image extends { readonly id: string },
  Step extends { readonly change: ImageChange<Image> },
> {
  private readonly historyId = ++lastHistoryId;
  private readonly steps: Step[] = [];
  private readonly held = new Map<string, (backInDraft: boolean) => void>();
  private readonly hold: (image: Image) => (backInDraft: boolean) => void;

  /** `hold` keeps the file of an image that left the draft until the function it returns runs. */
  constructor(hold: (image: Image) => (backInDraft: boolean) => void) {
    this.hold = hold;
  }

  get state(): NativeImageUndoState {
    return { historyId: this.historyId, stepId: this.steps.length };
  }

  get(stepId: number): Step | undefined {
    return this.steps[stepId - 1];
  }

  record(step: Step): void {
    this.steps.push(step);
    this.moved(step.change.removed, step.change.added);
  }

  /** Call once the draft shows the change. */
  moved(out: ReadonlyArray<Image>, back: ReadonlyArray<Image>): void {
    for (const image of out)
      if (!this.held.has(image.id)) this.held.set(image.id, this.hold(image));
    for (const { id } of back) {
      this.held.get(id)?.(true);
      this.held.delete(id);
    }
  }

  dispose(): void {
    for (const release of this.held.values()) release(false);
    this.held.clear();
  }
}
