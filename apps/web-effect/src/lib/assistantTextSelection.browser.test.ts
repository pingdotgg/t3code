import { expect, it } from "vite-plus/test";

import { captureAssistantTextSelection } from "./assistantTextSelection.ts";

it("a cited quote leaves out a code block's language label, as apps/web (#51713)", () => {
  const viewport = document.createElement("div");
  viewport.innerHTML =
    '<div data-assistant-citation-source><h2 class="sr-only">Footnotes</h2><div class="t3-chat-codeblock-header select-none">text</div><pre><code>const a = 1;</code></pre></div>';
  document.body.append(viewport);
  try {
    const code = viewport.querySelector("code")!.firstChild!;
    const selection = window.getSelection()!;
    selection.setBaseAndExtent(viewport.firstChild!, 0, code, 12);
    expect(captureAssistantTextSelection(viewport, selection)?.selector.text).toBe("const a = 1;");
  } finally {
    viewport.remove();
  }
});
