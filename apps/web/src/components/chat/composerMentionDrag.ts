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

export function dataTransferHasComposerMention(types: ReadonlyArray<string>): boolean {
  return (
    types.includes(COMPOSER_MENTION_DRAG_TYPE) ||
    types.includes(COMPOSER_PULL_REQUEST_DRAG_TYPE) ||
    isNativeMentionDrag(types)
  );
}

/** A file drag that is the Files tree's own rows: the composer's to take, not a file to attach. */
export function isNativeMentionDrag(types: ReadonlyArray<string>): boolean {
  if (nativeMentionDrag === null || !types.includes("Files")) return false;
  // Still the tree's drag for every handler of the drop that ends it; phase 0 is "dispatched".
  const { drop } = nativeMentionDrag;
  return drop === undefined || drop.eventPhase !== 0;
}

interface NativeMentionDrag {
  readonly paths: ReadonlySet<string>;
  readonly mention: string;
  /** The drop that ended the drag; only that event may still read the mention. */
  drop?: { readonly eventPhase?: number };
}

let nativeMentionDrag: NativeMentionDrag | null = null;

const comparablePath = (path: string) => path.replaceAll("\\", "/");

interface NativeMentionDragWindow {
  addEventListener(
    type: string,
    listener: (event: { readonly buttons?: number; readonly eventPhase?: number }) => void,
    options: { capture: boolean; signal: AbortSignal },
  ): void;
}

/**
 * An OS file drag carries only files, so the mention for rows dragged out of the Files tree waits
 * here. Electron reports no end for that drag: it ends at the first drop in `target`, once the
 * pointer is free there, or when the window loses focus.
 */
export function beginNativeMentionDrag(
  paths: ReadonlyArray<string>,
  mention: string,
  target: NativeMentionDragWindow,
): void {
  const drag: NativeMentionDrag = { paths: new Set(paths.map(comparablePath)), mention };
  nativeMentionDrag = drag;
  const listeners = new AbortController();
  const end = (drop?: NativeMentionDrag["drop"]) => {
    listeners.abort();
    if (nativeMentionDrag !== drag) return;
    if (drop === undefined) nativeMentionDrag = null;
    else drag.drop = drop;
  };
  const options = { capture: true, signal: listeners.signal };
  target.addEventListener("drop", (event) => end(event), options);
  target.addEventListener("dragend", () => end(), options);
  target.addEventListener("blur", () => end(), options);
  target.addEventListener("pointerdown", () => end(), options);
  target.addEventListener("pointermove", (event) => event.buttons === 0 && end(), options);
}

/** The mention to insert when `drop` delivers exactly the files of the pending tree drag. */
function takeNativeMentionDrop(
  drop: unknown,
  droppedPaths: () => ReadonlyArray<string | null>,
): string | null {
  const drag = nativeMentionDrag;
  if (drag === null) return null;
  nativeMentionDrag = null;
  if (drag.drop !== undefined && drag.drop !== drop) return null;
  const paths = droppedPaths();
  return paths.length === drag.paths.size &&
    paths.every((path) => path !== null && drag.paths.has(comparablePath(path)))
    ? drag.mention
    : null;
}

interface ComposerMentionDragTransfer {
  readonly types: ReadonlyArray<string>;
  readonly files?: ArrayLike<File>;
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
  getPathForFile?: (file: File) => string,
): ComposerMentionDragHandlers {
  // Stop native propagation so the editor cannot process claimed drags.
  const stop = (event: ComposerMentionDragEvent) => {
    event.preventDefault();
    event.stopPropagation();
    event.nativeEvent.stopPropagation();
  };
  const claim = (event: ComposerMentionDragEvent): boolean => {
    if (!dataTransferHasComposerMention(event.dataTransfer.types)) {
      return false;
    }
    stop(event);
    return true;
  };
  const insertMention = (mention: string) => {
    if (!host.insertMentionAtEnd(`${mention} `)) {
      host.onInsertRejected();
    }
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
      // Tree drags allow only "move", and an OS file drag no "move"; another effect cancels delivery.
      event.dataTransfer.dropEffect = isNativeMentionDrag(event.dataTransfer.types)
        ? "copy"
        : "move";
      host.setDragActive(true);
    },
    onDrop(event) {
      const nativeMention = takeNativeMentionDrop(event.nativeEvent, () =>
        Array.from(event.dataTransfer.files ?? [], (file) => getPathForFile?.(file) || null),
      );
      if (nativeMention !== null) {
        stop(event);
        host.setDragActive(false);
        insertMention(nativeMention);
        return;
      }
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
      const mention = event.dataTransfer.getData(COMPOSER_MENTION_DRAG_TYPE);
      if (mention.length === 0) {
        return;
      }
      insertMention(mention);
    },
  };
}
