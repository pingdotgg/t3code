import {
  DEFAULT_TOKENIZE_MAX_LENGTH,
  getFiletypeFromFileName,
  type FileContents,
  type PostRenderPhase,
} from "@pierre/diffs";
import type { Editor } from "@pierre/diffs/edit";
import { useWorkerPool } from "@pierre/diffs/react";
import type { WorkerPoolManager } from "@pierre/diffs/worker";
import { useEffect, useRef, useState, useSyncExternalStore, type RefObject } from "react";
import { isFileEditorFocused } from "./fileEditorDismissal";

const NO_SUBSCRIPTION = () => () => {};

function needsWorkerHighlight(workerPool: WorkerPoolManager | undefined, file: FileContents) {
  if (workerPool?.isWorkingPool() !== true) return false;
  if ((file.lang ?? getFiletypeFromFileName(file.name)) === "text") return false;
  let lines = 1;
  for (
    let index = file.contents.indexOf("\n");
    index !== -1;
    index = file.contents.indexOf("\n", index + 1)
  ) {
    lines += 1;
  }
  return lines <= DEFAULT_TOKENIZE_MAX_LENGTH;
}

/** Enable editing only after worker highlighting renders; active edit sessions highlight on the main
 * thread. A new `file` is a reload from disk: it leaves an editor in use on, and cannot be undone. */
export function useEditableAfterHighlight<Annotation>(
  file: FileContents,
  {
    rootRef,
    editorRef,
  }: {
    readonly rootRef: RefObject<HTMLElement | null>;
    readonly editorRef: RefObject<Editor<"file", Annotation, undefined> | null>;
  },
) {
  const workerPool = useWorkerPool();
  const [highlightedFile, setHighlightedFile] = useState<FileContents | null>(null);
  const needsHighlight = needsWorkerHighlight(workerPool, file);
  const ready = !needsHighlight || highlightedFile === file;
  // Switching the editor off loses the caret, so it stays on while the user is in it.
  const editorHasKeyboard = useSyncExternalStore(
    NO_SUBSCRIPTION,
    () => rootRef.current !== null && isFileEditorFocused(rootRef.current),
  );
  // Settled per version, so leaving the editor later does not switch it off.
  if (
    editorHasKeyboard &&
    !ready &&
    highlightedFile?.name === file.name &&
    highlightedFile.lang === file.lang
  ) {
    setHighlightedFile(file);
  }

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- primes the worker pool's highlight cache for this file and falls back to plain text if it fails
  useEffect(() => {
    if (ready || workerPool === undefined) return;
    workerPool.primeFileHighlightCache(file).catch(() => setHighlightedFile(file));
  }, [file, ready, workerPool]);

  const loadedFileRef = useRef(file);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the editor owns its history and reports no change when only line endings differ, so Undo or Redo could bring back text from before the reload
  useEffect(() => {
    if (loadedFileRef.current === file) return;
    loadedFileRef.current = file;
    editorRef.current?.getEditState()?.document?.clearHistory();
  }, [file, editorRef]);

  const onPostRender = (renderedFile: FileContents | undefined, phase: PostRenderPhase) => {
    if (ready || phase === "unmount" || renderedFile?.cacheKey !== file.cacheKey) return;
    // Cache results arrive just before instance rendering; seeing the cache during render means rows are
    // highlighted.
    if (workerPool?.getFileResultCache(file) !== undefined) setHighlightedFile(file);
  };
  return { ready, onPostRender };
}
