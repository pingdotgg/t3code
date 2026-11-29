import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";

import { useMountedInspectorPanes, type InspectorContent } from "./inspector-panes";

function makeContent(active: string): InspectorContent {
  return {
    active,
    panes: [
      { key: "preview", render: () => null },
      { key: "files", prewarm: true, render: () => null },
      { key: "git", prewarm: true, render: () => null },
    ],
  };
}

describe("useMountedInspectorPanes", () => {
  it("unmounts all panes when hidden and drops prewarmed siblings when a heavy preview opens", () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.useFakeTimers();
    using _cleanup = {
      [Symbol.dispose]: () => {
        vi.useRealTimers();
        vi.unstubAllGlobals();
      },
    };
    let mountedKeys: string[] = [];
    function Probe(props: { readonly content: InspectorContent; readonly visible: boolean }) {
      mountedKeys = useMountedInspectorPanes(props.content, { visible: props.visible }).map(
        (pane) => pane.key,
      );
      return null;
    }

    const root = createRoot(document.createElement("div"));
    using _root = { [Symbol.dispose]: () => act(() => root.unmount()) };

    act(() => root.render(<Probe content={makeContent("files")} visible />));
    expect(mountedKeys).toEqual(["files"]);

    act(() => {
      vi.advanceTimersByTime(400);
    });
    expect(mountedKeys).toEqual(["files", "git"]);

    // Switching to a non-prewarmed preview (e.g. side chat) drops prewarmed files/git subtrees.
    act(() => root.render(<Probe content={makeContent("preview")} visible />));
    expect(mountedKeys).toEqual(["preview"]);

    // Switching back to a prewarmed pane drops the heavy preview instead of keeping it mounted.
    act(() => root.render(<Probe content={makeContent("files")} visible />));
    expect(mountedKeys).toEqual(["files"]);

    act(() => {
      vi.advanceTimersByTime(400);
    });
    expect(mountedKeys).toEqual(["files", "git"]);

    // Closing the inspector unmounts the remaining panes.
    act(() => root.render(<Probe content={makeContent("files")} visible={false} />));
    expect(mountedKeys).toEqual([]);
  });
});
