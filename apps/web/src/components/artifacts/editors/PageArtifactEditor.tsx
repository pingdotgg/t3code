import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  ARTIFACT_FRAME_PAGE,
  ARTIFACT_FRAME_PATH,
  ARTIFACT_FRAME_READY,
} from "@t3tools/shared/artifactPageFrame";
import { useEffect, useEffectEvent, useImperativeHandle, useRef, useState } from "react";

import { FileSurfaceLoading } from "~/components/files/fileSurfaceChrome";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { useEnvironmentHttpBaseUrl } from "~/state/environments";

import { AskForChange } from "../ArtifactSelectionToolbar";
import {
  applyPageEdits,
  editablePage,
  type PageEdit,
  type PageSelection,
  readPageMessage,
} from "../pageEdits";
import type { TextEditorProps } from "./editorTypes";

const TOOLBAR_GAP = 8;
const TOOLBAR_HEIGHT = 40;

/** Above the element, or below it when there is no room, and always inside the frame. */
const toolbarPlace = (rect: PageSelection["rect"]) => {
  const above = rect.top - TOOLBAR_HEIGHT - TOOLBAR_GAP;
  const top = above >= TOOLBAR_GAP ? above : rect.bottom + TOOLBAR_GAP;
  return {
    left: `clamp(${TOOLBAR_GAP}px, ${rect.left}px, calc(100% - 12rem))`,
    top: `clamp(${TOOLBAR_GAP}px, ${top}px, calc(100% - ${TOOLBAR_HEIGHT + TOOLBAR_GAP}px))`,
  };
};

/** The live page, where a click puts the cursor in its text. */
export default function PageArtifactEditor(
  props: TextEditorProps & { readonly environmentId: EnvironmentId },
) {
  const view = useOwnerWindow();
  const baseUrl = useEnvironmentHttpBaseUrl(props.environmentId);
  const frameRef = useRef<HTMLIFrameElement>(null);
  const editsRef = useRef<ReadonlyArray<PageEdit>>([]);
  const [loaded, setLoaded] = useState(false);
  const [selection, setSelection] = useState<PageSelection | null>(null);

  const post = (message: unknown) =>
    // The page has no origin of its own, so there is none to name here.
    frameRef.current?.contentWindow?.postMessage(message, "*");

  useImperativeHandle(props.handleRef, () => ({
    read: async () => applyPageEdits(props.text, editsRef.current),
  }));

  const receive = useEffectEvent((event: MessageEvent<unknown>) => {
    // Every frame on the page can post here; only this editor's own counts.
    if (event.source === null || event.source !== frameRef.current?.contentWindow) return;
    const data = event.data as { readonly type?: unknown } | null;
    if (data?.type === ARTIFACT_FRAME_READY) {
      post({ type: ARTIFACT_FRAME_PAGE, html: editablePage(props.text) });
      setLoaded(true);
      return;
    }
    const message = readPageMessage(event.data);
    if (message?.type === "select") setSelection(message.selection);
    else if (message?.type === "save") props.onSave();
    else if (message?.type === "edits") {
      editsRef.current = message.edits;
      props.onChange();
    }
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- listens to messages from the sandboxed page
  useEffect(() => {
    const listener = (event: MessageEvent<unknown>) => receive(event);
    view.addEventListener("message", listener);
    return () => view.removeEventListener("message", listener);
  }, [view]);

  if (baseUrl === null) return <FileSurfaceLoading />;
  return (
    <div className="relative min-h-0 flex-1 overflow-hidden">
      <iframe
        ref={frameRef}
        src={new URL(ARTIFACT_FRAME_PATH, baseUrl).href}
        title={props.fileName}
        sandbox="allow-scripts allow-forms allow-popups"
        referrerPolicy="no-referrer"
        className="size-full border-0 bg-white"
      />
      {loaded ? null : <FileSurfaceLoading className="absolute inset-0 bg-background" />}
      {selection ? (
        <AskForChange
          position="absolute"
          style={toolbarPlace(selection.rect)}
          onPress={() => props.onAsk(selection.text || selection.html)}
        />
      ) : null}
    </div>
  );
}
