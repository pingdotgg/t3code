import { PullRequestContextMetadata } from "@t3tools/contracts";
import { serializeComposerFileLink } from "@t3tools/shared/composerTrigger";
import { Option, Schema } from "effect";

export const COMPOSER_MENTION_DRAG_TYPE = "application/x-t3code-composer-mention";

export const COMPOSER_PULL_REQUEST_DRAG_TYPE = "application/x-t3code-pull-request";

const PullRequestDragPayload = Schema.fromJsonString(PullRequestContextMetadata);
const decodePullRequestPayload = Schema.decodeUnknownOption(PullRequestDragPayload);

export const encodePullRequestDragPayload = Schema.encodeSync(PullRequestDragPayload);

export function composerMentionFromTreePath(treePath: string): string | null {
  const relativePath = treePath.replace(/\/+$/, "");
  if (relativePath.length === 0) {
    return null;
  }
  return serializeComposerFileLink(relativePath);
}

let nativeMention: string | null = null;

/**
 * A native drag of explorer rows carries only files, so its mention is kept here until the drag
 * ends. No `dragend` follows such a drag; the first pointer event without a button marks the end.
 */
export function trackNativeMentionDrag(mention: string, view: Window): void {
  nativeMention = mention;
  const tracking = new AbortController();
  const end = () => {
    tracking.abort();
    nativeMention = null;
  };
  const endWhenReleased = (event: PointerEvent) => {
    if (event.buttons === 0) end();
  };
  for (const target of new Set([window, view])) {
    const options = { capture: true, signal: tracking.signal };
    target.addEventListener("pointermove", endWhenReleased, options);
    target.addEventListener("pointerup", endWhenReleased, options);
    target.addEventListener("blur", end, options);
  }
}

const isNativeMentionDrag = (types: ReadonlyArray<string>): boolean =>
  nativeMention !== null && types.includes("Files");

/** Files dragged in from outside the app; rows from the file explorer are mentions instead. */
export function dataTransferHasExternalFiles(types: ReadonlyArray<string>): boolean {
  return types.includes("Files") && !isNativeMentionDrag(types);
}

export function dataTransferHasComposerMention(types: ReadonlyArray<string>): boolean {
  return (
    types.includes(COMPOSER_MENTION_DRAG_TYPE) ||
    types.includes(COMPOSER_PULL_REQUEST_DRAG_TYPE) ||
    isNativeMentionDrag(types)
  );
}

interface ComposerMentionDragTransfer {
  readonly types: ReadonlyArray<string>;
  getData(format: string): string;
  dropEffect: string;
}

interface ComposerMentionDragEvent {
  readonly dataTransfer: ComposerMentionDragTransfer;
  readonly nativeEvent: { stopPropagation(): void };
  preventDefault(): void;
  stopPropagation(): void;
}

/** Insertion focuses next frame; synchronous focus would overwrite the unreconciled mention. */
export interface ComposerMentionDropHost {
  insertMentionAtEnd(text: string): boolean;
  insertPullRequestAtEnd(pullRequest: PullRequestContextMetadata): boolean;
  setDragActive(active: boolean): void;
  onInsertRejected(): void;
}

interface ComposerMentionDragHandlers {
  onDragEnter(event: ComposerMentionDragEvent): void;
  onDragOver(event: ComposerMentionDragEvent): void;
  onDrop(event: ComposerMentionDragEvent): void;
}

export function makeComposerMentionDragHandlers(
  host: ComposerMentionDropHost,
): ComposerMentionDragHandlers {
  // Stop native propagation so the editor cannot process claimed drags.
  const claim = (event: ComposerMentionDragEvent): boolean => {
    if (!dataTransferHasComposerMention(event.dataTransfer.types)) {
      return false;
    }
    event.preventDefault();
    event.stopPropagation();
    event.nativeEvent.stopPropagation();
    return true;
  };
  return {
    onDragEnter(event) {
      if (claim(event)) {
        host.setDragActive(true);
      }
    },
    onDragOver(event) {
      if (!claim(event)) {
        return;
      }
      // HTML tree drags allow only "move" and native ones on Windows only "copy"; any other drop
      // effect cancels delivery.
      event.dataTransfer.dropEffect = isNativeMentionDrag(event.dataTransfer.types)
        ? "copy"
        : "move";
      host.setDragActive(true);
    },
    onDrop(event) {
      if (!claim(event)) {
        return;
      }
      host.setDragActive(false);
      if (event.dataTransfer.types.includes(COMPOSER_PULL_REQUEST_DRAG_TYPE)) {
        const pullRequest = decodePullRequestPayload(
          event.dataTransfer.getData(COMPOSER_PULL_REQUEST_DRAG_TYPE),
        );
        if (Option.isSome(pullRequest) && !host.insertPullRequestAtEnd(pullRequest.value)) {
          host.onInsertRejected();
        }
        return;
      }
      const mention =
        (isNativeMentionDrag(event.dataTransfer.types) ? nativeMention : null) ??
        event.dataTransfer.getData(COMPOSER_MENTION_DRAG_TYPE);
      if (mention.length === 0) {
        return;
      }
      if (!host.insertMentionAtEnd(`${mention} `)) {
        host.onInsertRejected();
      }
    },
  };
}
