import type { CodeViewItem, File as FileInstance, FileDiff, PostRenderPhase } from "@pierre/diffs";
import type { FileOptions } from "@pierre/diffs/react";
import { type ClipboardEvent, type KeyboardEvent, useEffect, useRef, useState } from "react";

import { StyledDiffCodeView } from "~/components/diffs/StyledDiffCodeView";
import { useClientSettings } from "~/hooks/useSettings";
import { useRenderedAppearance } from "~/hooks/useTheme";
import { resolveDiffThemeName } from "~/lib/diffRendering";
import { isElementOfAnyWindow } from "~/lib/ownerWindow";
import { PREFERRED_HIGHLIGHTER } from "~/lib/syntaxHighlighting";

import { FILE_LINK_REVEAL_UNSAFE_CSS, isScopedSelectAllEvent } from "./fileSurfaceChrome";
import {
  fileRows,
  isEditableOrSearchTarget,
  isEditableTarget,
  SourceSelection,
} from "./sourceSelection";

// The diff surface fades a file in as it mounts; a preview appears at once, as the editable view does.
const READ_ONLY_SOURCE_UNSAFE_CSS = `${FILE_LINK_REVEAL_UNSAFE_CSS}
[data-file] {
  transition: none;
}
`;

export default function ReadOnlySourcePreview(props: {
  readonly name: string;
  readonly text: string;
  readonly cacheKey?: string;
  readonly onPostRender?: FileOptions<unknown, undefined>["onPostRender"];
  /** A preview's own wrap toggle; omitted follows the word wrap setting. */
  readonly wordWrap?: boolean;
  /** Files with more lines than this render without highlighting; omitted keeps Pierre's limit. */
  readonly tokenizeMaxLength?: number;
}) {
  const resolvedTheme = useRenderedAppearance();
  const defaultWordWrap = useClientSettings((settings) => settings.wordWrap);
  const wordWrap = props.wordWrap ?? defaultWordWrap;
  const { text, onPostRender } = props;
  const wrapper = useRef<HTMLDivElement>(null);
  const [selection] = useState(() => new SourceSelection());
  const rows = fileRows(text);
  // CodeView only re-renders a reused item when its version changes; bump it as streaming or
  // refreshed files update text without remounting and losing scroll position.
  const [sourceRevision, setSourceRevision] = useState({
    text: props.text,
    cacheKey: props.cacheKey,
    version: 0,
  });
  if (sourceRevision.text !== props.text || sourceRevision.cacheKey !== props.cacheKey) {
    setSourceRevision({
      text: props.text,
      cacheKey: props.cacheKey,
      version: sourceRevision.version + 1,
    });
  }
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- follows the document's selection, which only it reports
  useEffect(() => {
    const root = () => wrapper.current?.querySelector("diffs-container")?.shadowRoot;
    const sync = () => {
      const shadowRoot = root();
      if (shadowRoot) selection.sync(shadowRoot, rows);
    };
    // A drag that autoscrolls is usually released outside the preview.
    const release = (event: PointerEvent) => {
      const shadowRoot = root();
      if (shadowRoot) selection.release(event, shadowRoot, rows);
    };
    // The preview's own document: a popped-out panel is in another one.
    const doc = wrapper.current?.ownerDocument ?? document;
    const view = doc.defaultView ?? window;
    const element = wrapper.current;
    const allowCopy = (event: Event) => selection.allowCopy(event);
    element?.addEventListener("beforecopy", allowCopy);
    doc.addEventListener("selectionchange", sync);
    view.addEventListener("pointerup", release, true);
    view.addEventListener("pointercancel", release, true);
    return () => {
      element?.removeEventListener("beforecopy", allowCopy);
      doc.removeEventListener("selectionchange", sync);
      view.removeEventListener("pointerup", release, true);
      view.removeEventListener("pointercancel", release, true);
    };
  }, [selection, rows]);
  const copySelection = (event: ClipboardEvent<HTMLDivElement>) => {
    if (isEditableOrSearchTarget(event.nativeEvent)) return;
    const root =
      (isElementOfAnyWindow(event.target)
        ? event.target.closest("diffs-container")?.shadowRoot
        : undefined) ?? wrapper.current?.querySelector("diffs-container")?.shadowRoot;
    const copied = root ? selection.copy(root, rows) : undefined;
    if (copied === undefined) return;
    event.clipboardData.setData("text/plain", copied);
    event.preventDefault();
  };
  const selectAllSource = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!isScopedSelectAllEvent(event) || isEditableTarget(event.nativeEvent)) return;
    event.preventDefault();
    const root = wrapper.current?.querySelector("diffs-container")?.shadowRoot;
    const pre = root?.querySelector("pre");
    if (!root || !pre || pre.childNodes.length === 0) return;
    selection.selectAll(root, pre, rows);
  };
  const drawSelection = (
    node: HTMLElement,
    instance: FileInstance<unknown, undefined> | FileDiff<unknown, undefined>,
    phase: PostRenderPhase,
  ) => {
    if (phase !== "unmount" && node.shadowRoot) selection.render(node.shadowRoot, rows);
    if (onPostRender && "file" in instance) return onPostRender(node, instance, phase);
  };
  const items: CodeViewItem<unknown>[] = [
    {
      id: "source",
      type: "file",
      version: sourceRevision.version,
      file: {
        name: props.name,
        contents: props.text,
        ...(props.cacheKey ? { cacheKey: props.cacheKey } : {}),
      },
    },
  ];
  return (
    <div
      ref={wrapper}
      className="contents"
      aria-keyshortcuts="Space Shift+Space"
      onCopy={copySelection}
      onKeyDown={selectAllSource}
      onPointerDown={(event) => {
        if (isElementOfAnyWindow(event.target) && event.target.closest("[data-search-panel]")) {
          return;
        }
        const root = event.currentTarget.querySelector("diffs-container")?.shadowRoot;
        selection.press(event.nativeEvent, root ?? undefined, rows);
      }}
      // Scrolling unmounts rows, and a selection made in the same task has not been reported yet.
      onScrollCapture={(event) => {
        const root = event.currentTarget.querySelector("diffs-container")?.shadowRoot;
        if (root) selection.sync(root, rows);
      }}
    >
      <StyledDiffCodeView<unknown>
        // Not keyed on the text: a file that grows or finishes downloading keeps its scroll position.
        key={`${props.name}:${resolvedTheme}`}
        className="file-preview-virtualizer min-h-0 flex-1 overflow-auto"
        items={items}
        unsafeCSSExtra={READ_ONLY_SOURCE_UNSAFE_CSS}
        options={{
          disableFileHeader: true,
          overflow: wordWrap ? "wrap" : "scroll",
          theme: resolveDiffThemeName(resolvedTheme),
          preferredHighlighter: PREFERRED_HIGHLIGHTER,
          ...(props.tokenizeMaxLength === undefined
            ? {}
            : { tokenizeMaxLength: props.tokenizeMaxLength }),
          themeType: resolvedTheme,
          onPostRender: drawSelection,
        }}
      />
    </div>
  );
}
