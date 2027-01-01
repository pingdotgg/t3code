import { T, useGT } from "gt-react";
import { useState } from "react";

import { MermaidDiagram } from "../chat/MermaidDiagram";
import { ExpandedImageDialog } from "../chat/ExpandedImageDialog";
import { selectRenderedContentOnSelectAll } from "./fileSurfaceChrome";

export default function MermaidViewer(props: { readonly text: string }) {
  const gt = useGT();
  const [expanded, setExpanded] = useState<string | null>(null);
  // Mermaid lays out DOM before sanitizing its SVG. Refuse resource and config
  // syntax before that pass so standalone files cannot initiate requests. Node
  // metadata is YAML, whose escaped/aliased image keys cannot be checked lexically.
  if (
    /%%\s*\{|^\s*---|<\/?[A-Za-z]|<[!?]|@\s*\{|\b(?:img|image)\s*:|url\s*\(|@import|(?:https?|data|blob|file):/im.test(
      props.text,
    )
  )
    return (
      <div
        role="alert"
        tabIndex={-1}
        className="min-h-0 flex-1 overflow-auto p-6 text-xs text-muted-foreground outline-none"
        onKeyDown={selectRenderedContentOnSelectAll}
      >
        <T>
          This diagram contains resource URLs, markup, node metadata, or custom configuration. Show
          Mermaid source to inspect it safely.
        </T>
      </div>
    );
  return (
    <div
      tabIndex={-1}
      aria-keyshortcuts="Space Shift+Space"
      className="scrollbar-gutter-both min-h-0 flex-1 overflow-auto p-6 outline-none [&_*]:animate-none!"
      onKeyDown={selectRenderedContentOnSelectAll}
    >
      <MermaidDiagram source={props.text} onExpand={setExpanded} />
      {expanded ? (
        <ExpandedImageDialog
          preview={{
            images: [
              {
                src: expanded,
                name: gt`Mermaid diagram`,
                mermaidSource: props.text,
                mimeType: "image/svg+xml",
              },
            ],
            index: 0,
          }}
          onClose={() => setExpanded(null)}
        />
      ) : null}
    </div>
  );
}
