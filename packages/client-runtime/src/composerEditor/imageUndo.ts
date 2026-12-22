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

/** The ids of a draft's image steps, newest last in `past`; the next redo is last in `future`. */
export interface NativeImageUndoState {
  readonly past: ReadonlyArray<number>;
  readonly future: ReadonlyArray<number>;
}

export const NO_IMAGE_UNDO: NativeImageUndoState = { past: [], future: [] };

const MAX_STEPS = 100;
const MAX_DRAFTS = 20;

let lastStepId = 0;

interface DraftHistory<Step> {
  past: ReadonlyArray<{ readonly id: number; readonly step: Step }>;
  future: ReadonlyArray<{ readonly id: number; readonly step: Step }>;
  /** Images that are not in the draft, by id, with what lets go of their files. */
  readonly held: Map<string, (backInDraft: boolean) => void>;
}

/**
 * Image changes for editors that own their undo stack natively. An editor holds only step ids, in
 * order with its text edits, and asks for a step when undo or redo reaches it. The history belongs
 * to the unsent draft, so it outlives the editor and a switch to another draft.
 */
export class NativeImageHistories<
  Image extends { readonly id: string },
  Step extends { readonly change: ImageChange<Image> },
> {
  private readonly drafts = new Map<string, DraftHistory<Step>>();
  private readonly options: {
    /** Keeps the file of an image that left the draft until the function it returns runs. */
    readonly hold: (image: Image) => (backInDraft: boolean) => void;
    readonly publish: (draftKey: string, state: NativeImageUndoState | null) => void;
  };

  constructor(options: NativeImageHistories<Image, Step>["options"]) {
    this.options = options;
  }

  /** Call once the draft shows the change. */
  record(draftKey: string, step: Step): void {
    const draft = this.drafts.get(draftKey) ?? { past: [], future: [], held: new Map() };
    draft.past = [...draft.past, { id: ++lastStepId, step }].slice(-MAX_STEPS);
    draft.future = [];
    this.drafts.delete(draftKey);
    this.drafts.set(draftKey, draft);
    this.move(draft, step.change.removed, step.change.added);
    this.settle(draftKey, draft);
    for (const key of this.drafts.keys()) {
      if (this.drafts.size <= MAX_DRAFTS) break;
      this.reset(key);
    }
  }

  /** The editor has undone or redone a step; `apply` changes the draft, or returns false. */
  replay(draftKey: string, id: number, undo: boolean, apply: (step: Step) => boolean): boolean {
    const draft = this.drafts.get(draftKey);
    const entry = (undo ? draft?.past : draft?.future)?.find((other) => other.id === id);
    if (!draft || !entry) return true;
    const without = (entries: DraftHistory<Step>["past"]) => entries.filter((e) => e !== entry);
    draft.past = undo ? without(draft.past) : [...draft.past, entry];
    draft.future = undo ? [...draft.future, entry] : without(draft.future);
    const { removed, added } = entry.step.change;
    const applied = apply(entry.step);
    if (applied) this.move(draft, undo ? added : removed, undo ? removed : added);
    this.settle(draftKey, draft);
    return applied;
  }

  /** An edit after an undo ended what redo could reach. */
  dropRedo(draftKey: string): void {
    const draft = this.drafts.get(draftKey);
    if (!draft || draft.future.length === 0) return;
    draft.future = [];
    this.settle(draftKey, draft);
  }

  /** The draft was sent, cleared or moved: its images stay gone. */
  reset(draftKey: string): void {
    const draft = this.drafts.get(draftKey);
    if (!draft) return;
    this.drafts.delete(draftKey);
    for (const release of draft.held.values()) release(false);
    this.options.publish(draftKey, null);
  }

  private move(draft: DraftHistory<Step>, out: ReadonlyArray<Image>, back: ReadonlyArray<Image>) {
    for (const image of out) {
      if (!draft.held.has(image.id)) draft.held.set(image.id, this.options.hold(image));
    }
    for (const { id } of back) {
      draft.held.get(id)?.(true);
      draft.held.delete(id);
    }
  }

  private settle(draftKey: string, draft: DraftHistory<Step>): void {
    const reachable = new Set(
      [...draft.past, ...draft.future].flatMap(({ step: { change } }) =>
        [...change.removed, ...change.added].map(({ id }) => id),
      ),
    );
    for (const [id, release] of draft.held) {
      if (reachable.has(id)) continue;
      release(false);
      draft.held.delete(id);
    }
    this.options.publish(draftKey, {
      past: draft.past.map(({ id }) => id),
      future: draft.future.map(({ id }) => id),
    });
  }
}
