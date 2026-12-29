import {
  hydratePartialDiff,
  type AnnotationSide,
  type CodeViewDiffItem,
  type FileDiffMetadata,
  type SelectedLineRange,
} from "@pierre/diffs";
import { parsePatchFiles } from "@pierre/diffs/utils/parsePatchFiles";
import {
  clearUnsentLineComments,
  readUnsentLineComment,
} from "@t3tools/client-runtime/unsent-line-comments";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { StrictMode, useEffect, type ComponentProps } from "react";
import { describe, expect, it, vi } from "vite-plus/test";

import { act, render } from "../../../test/render";

import { DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { buildFileDiffIdentityKey } from "~/lib/diffRendering";
import { isDiffReviewLineCollapsedByDefault } from "~/reviewCommentContext";

type ViewerProps = Omit<ComponentProps<typeof StyledDiffCodeView<unknown>>, "options"> & {
  options: {
    expandUnchanged?: boolean;
    collapsedContextThreshold?: number;
    enableLineSelection: boolean;
    enableGutterUtility: boolean;
    onGutterUtilityClick: (
      range: SelectedLineRange,
      context: { item: CodeViewDiffItem<unknown> },
    ) => void;
    onPostRender?: (
      container: HTMLElement,
      instance: {
        fileDiff: FileDiffMetadata;
        isLineInCollapsedContext: (lineNumber: number, side?: AnnotationSide) => boolean;
      },
      phase: "initial" | "update" | "unmount",
      context: { item: CodeViewDiffItem<unknown> },
    ) => void;
  };
};

let isMockLineCollapsed:
  | ((item: CodeViewDiffItem<unknown>, lineNumber: number, side?: AnnotationSide) => boolean)
  | null = null;
let lastPostRenderEmit: (() => void) | null = null;

// Replace only the virtualized viewer; comment editing and submission use the real components.
vi.mock("./StyledDiffCodeView", () => ({
  StyledDiffCodeView: (props: ViewerProps) => {
    const diffItems = props.items?.filter((item) => item.type === "diff") ?? [];
    const lineCollapsed = (
      item: CodeViewDiffItem<unknown>,
      lineNumber: number,
      side?: AnnotationSide,
    ) => {
      if (props.options?.expandUnchanged === true || item.fileDiff.isPartial) return false;
      if (isMockLineCollapsed) return isMockLineCollapsed(item, lineNumber, side);
      return isDiffReviewLineCollapsedByDefault(
        item.fileDiff,
        lineNumber,
        side,
        props.options?.collapsedContextThreshold,
      );
    };
    const emitPostRender = () => {
      for (const item of diffItems) {
        props.options?.onPostRender?.(
          document.createElement("div"),
          {
            fileDiff: item.fileDiff,
            isLineInCollapsedContext: (lineNumber, side) => lineCollapsed(item, lineNumber, side),
          },
          "update",
          { item },
        );
      }
    };
    lastPostRenderEmit = emitPostRender;
    useEffect(() => {
      emitPostRender();
    });
    return diffItems.map((item) => (
      <section key={item.id}>
        <button
          disabled={!props.options?.enableLineSelection || !props.options?.enableGutterUtility}
          onClick={() => {
            props.onSelectedLinesChange?.({ id: item.id, range });
            props.options?.onGutterUtilityClick?.(range, { item });
          }}
        >
          Comment on {item.fileDiff.name}
        </button>
        {props.selectedLines?.id === item.id ? (
          <mark>Line {props.selectedLines.range.start}</mark>
        ) : null}
        {item.annotations?.map((annotation) =>
          lineCollapsed(item, annotation.lineNumber, annotation.side) ? null : (
            <div
              key={`${annotation.side}:${annotation.lineNumber}`}
              data-annotation={`${annotation.side}:${annotation.lineNumber}`}
            >
              {props.renderAnnotation?.(annotation, item.fileDiff, item)}
            </div>
          ),
        )}
      </section>
    ));
  },
}));

import { AnnotatableCodeView } from "./AnnotatableCodeView";
import type { StyledDiffCodeView } from "./StyledDiffCodeView";

const target = DraftId.make("diff-draft-test");
const environmentId = EnvironmentId.make("environment");
const projectId = ProjectId.make("project");
const scope = `${environmentId}:null:${projectId}:undefined:unstaged`;
const defaultRange: SelectedLineRange = { start: 1, end: 1, side: "additions" };
let range: SelectedLineRange = defaultRange;
let container: HTMLDivElement;

function file(
  name: string,
  fileVersion = 1,
  type: FileDiffMetadata["type"] = "change",
  prevName?: string,
  patchBody = "@@ -1 +1 @@\n-old\n+new\n",
) {
  const fileDiff = parsePatchFiles(
    `diff --git a/${name} b/${name}\n--- a/${name}\n+++ b/${name}\n${patchBody}`,
    { cacheKeyPrefix: name },
  )[0]!.files[0]!;
  fileDiff.type = type;
  if (prevName) fileDiff.prevName = prevName;
  return {
    fileDiff,
    filePath: name,
    fileKey: buildFileDiffIdentityKey(fileDiff),
    fileVersion,
    collapsed: false,
  };
}

function view(
  files: ReturnType<typeof file>[],
  codeViewKey = "initial",
  pendingFiles: FileDiffMetadata[] = [],
  options: ComponentProps<typeof AnnotatableCodeView>["options"] = {},
) {
  return (
    <StrictMode>
      <AnnotatableCodeView
        codeViewKey={codeViewKey}
        environmentId={environmentId}
        projectId={projectId}
        files={files}
        pendingFiles={pendingFiles}
        sectionId="unstaged"
        sectionTitle="Uncommitted"
        composerDraftTarget={target}
        options={options}
        renderHeaderFilenameSuffix={() => null}
        renderHeaderPrefix={() => null}
        onFileCollapsedChange={() => {}}
      />
    </StrictMode>
  );
}

function click(label: string) {
  const button = Array.from(container.querySelectorAll("button")).find(
    (node) => node.textContent === label,
  );
  if (!button) throw new Error(`Missing button: ${label}`);
  return act(() => button.click());
}

function editor() {
  const textarea = container.querySelector("textarea");
  if (!textarea) throw new Error("Comment editor is not available");
  return textarea;
}

function typeComment(text: string) {
  return act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
      editor(),
      text,
    );
    editor().dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function setup(nextRange: SelectedLineRange = defaultRange): Disposable {
  const reset = () => {
    range = defaultRange;
    isMockLineCollapsed = null;
    lastPostRenderEmit = null;
    useComposerDraftStore.setState(useComposerDraftStore.getInitialState(), true);
    clearUnsentLineComments("");
  };
  reset();
  range = nextRange;
  container = document.createElement("div");
  return { [Symbol.dispose]: reset };
}

describe("diff comment drafts", () => {
  it("keeps the text and quoted line through refresh and a provisional lazy patch", async () => {
    using _drafts = setup();
    const original = file("shared.ts", 1, "rename-pure", "old.ts");
    await using screen = await render(view([original]), { container });
    await click("Comment on shared.ts");
    await typeComment("Keep this draft");
    const refreshed = file(
      "shared.ts",
      2,
      "rename-pure",
      "old.ts",
      "@@ -1 +1,2 @@\n-old\n+inserted\n+new\n",
    );
    await screen.rerender(view([refreshed], "refreshed"));
    expect(editor().value).toBe("Keep this draft");
    expect(container.querySelector("mark")?.textContent).toBe("Line 2");

    await screen.rerender(
      view([], "loading", [
        { ...refreshed.fileDiff, type: "rename-changed", hunks: [], cacheKey: "shared:pending" },
      ]),
    );
    expect(container.querySelector("textarea")).toBeNull();
    await screen.rerender(view([refreshed], "loaded"));
    expect(editor().value).toBe("Keep this draft");
    expect(container.querySelector("mark")?.textContent).toBe("Line 2");
    await click("Comment");
    expect(useComposerDraftStore.getState().getComposerDraft(target)?.reviewComments).toEqual([
      expect.objectContaining({
        filePath: "shared.ts",
        text: "Keep this draft",
        diff: expect.stringContaining("+new"),
        selection: { start: 2, end: 2, side: "additions", endSide: "additions" },
      }),
    ]);
    expect(container.querySelector("p")?.textContent).toBe("Keep this draft");
  });

  it("keeps typed text and follows its line through refreshes after a remount", async () => {
    using _drafts = setup({ start: 2, end: 2, side: "additions" });
    const lines = (version: number, ...added: string[]) => {
      const body = added.map((line) => `+${line}\n`).join("");
      return file(
        "a.ts",
        version,
        "change",
        undefined,
        `@@ -1 +1,${added.length} @@\n-old\n${body}`,
      );
    };
    {
      await using _screen = await render(view([lines(1, "one", "same")]), { container });
      await click("Comment on a.ts");
      await typeComment("Keep this draft");
    }
    const slot = () => editor().closest("[data-annotation]")?.getAttribute("data-annotation");
    await using screen = await render(view([lines(2, "x", "x", "x", "one", "same")]), {
      container,
    });
    expect(editor().value).toBe("Keep this draft");
    expect(slot()).toBe("additions:5");
    // The nearest copy to where the comment is now, not to where it was opened.
    await screen.rerender(view([lines(3, "x", "x", "same", "x", "x", "same")]));
    expect(slot()).toBe("additions:6");
  });

  it("does not restore a cancelled draft from another view during a refresh", async () => {
    using _drafts = setup();
    const original = file("a.ts", 1, "change", undefined, "@@ -1 +1 @@\n-old\n+same\n");
    const refreshed = file(
      "a.ts",
      2,
      "change",
      undefined,
      "@@ -1 +1,2 @@\n-old\n+inserted\n+same\n",
    );
    const secondContainer = document.createElement("div");
    document.body.append(secondContainer);
    try {
      await using _first = await render(view([original]), { container });
      await click("Comment on a.ts");
      await typeComment("Keep this draft");

      await using second = await render(view([original], "second"), {
        container: secondContainer,
      });
      expect(readUnsentLineComment(scope)?.text).toBe("Keep this draft");

      await click("Cancel");
      expect(readUnsentLineComment(scope)).toBeUndefined();

      await second.rerender(view([refreshed], "refreshed"));
      expect(readUnsentLineComment(scope)).toBeUndefined();
    } finally {
      secondContainer.remove();
    }
  });

  it("keeps commenting disabled while a saved draft on expanded unchanged context is visible", async () => {
    using _drafts = setup({ start: 10, end: 10, side: "additions" });
    const oldLines = Array.from({ length: 24 }, (_, index) => `line ${index + 1}\n`);
    const newLines = oldLines.with(0, "changed 1\n").with(23, "changed 24\n");
    const hydratedFile = () => {
      const entry = file(
        "expanded.ts",
        1,
        "change",
        undefined,
        [
          "@@ -1,3 +1,3 @@",
          "-line 1",
          "+changed 1",
          " line 2",
          " line 3",
          "@@ -22,3 +22,3 @@",
          " line 22",
          " line 23",
          "-line 24",
          "+changed 24",
          "",
        ].join("\n"),
      );
      hydratePartialDiff("merge", entry.fileDiff, {
        oldFile: { name: "expanded.ts", contents: oldLines.join("") },
        newFile: { name: "expanded.ts", contents: newLines.join("") },
      });
      return entry;
    };
    let gapExpanded = true;
    isMockLineCollapsed = (_item, lineNumber) =>
      !gapExpanded && lineNumber >= 4 && lineNumber <= 21;
    {
      await using _screen = await render(view([hydratedFile()]), { container });
      await click("Comment on expanded.ts");
      await typeComment("Keep expanded draft");
    }

    // Reopening with the draft's gap unfolded disables starting a second comment.
    await using screen = await render(view([hydratedFile()], "reopened"), { container });
    expect(editor().value).toBe("Keep expanded draft");
    const beginButton = () =>
      Array.from(container.querySelectorAll("button")).find(
        (node) => node.textContent === "Comment on expanded.ts",
      );
    expect(beginButton()?.disabled).toBe(true);

    // Reopening with the gap folded keeps commenting enabled until the gap unfolds.
    gapExpanded = false;
    await screen.rerender(view([hydratedFile()], "reopened-folded"));
    expect(container.querySelector("textarea")).toBeNull();
    expect(beginButton()?.disabled).toBe(false);

    gapExpanded = true;
    await act(() => {
      lastPostRenderEmit?.();
    });
    expect(editor().value).toBe("Keep expanded draft");
    expect(beginButton()?.disabled).toBe(true);
  });

  it("allows starting a comment when a saved draft sits in a still-folded gap after another gap expanded", async () => {
    using _drafts = setup({ start: 10, end: 10, side: "additions" });
    const oldLines = Array.from({ length: 40 }, (_, index) => `line ${index + 1}\n`);
    const newLines = oldLines
      .with(0, "changed 1\n")
      .with(23, "changed 24\n")
      .with(39, "changed 40\n");
    const hydratedFile = () => {
      const entry = file(
        "two-gaps.ts",
        1,
        "change",
        undefined,
        [
          "@@ -1,3 +1,3 @@",
          "-line 1",
          "+changed 1",
          " line 2",
          " line 3",
          "@@ -22,3 +22,3 @@",
          " line 22",
          " line 23",
          "-line 24",
          "+changed 24",
          "@@ -38,3 +38,3 @@",
          " line 38",
          " line 39",
          "-line 40",
          "+changed 40",
          "",
        ].join("\n"),
      );
      hydratePartialDiff("merge", entry.fileDiff, {
        oldFile: { name: "two-gaps.ts", contents: oldLines.join("") },
        newFile: { name: "two-gaps.ts", contents: newLines.join("") },
      });
      return entry;
    };
    const other = file("other.ts", 1);

    // Save a draft inside gap 1 (L4..L21) while gap 1 is expanded.
    isMockLineCollapsed = () => false;
    {
      await using _screen = await render(view([hydratedFile(), other]), { container });
      await click("Comment on two-gaps.ts");
      await typeComment("Draft in first gap");
    }

    // Reopen with the file hydrated (another gap, L25..L37, was expanded) while gap 1 stays folded.
    isMockLineCollapsed = (_item, lineNumber) => lineNumber >= 4 && lineNumber <= 21;
    range = { start: 1, end: 1, side: "additions" };
    await using _screen = await render(view([hydratedFile(), other], "reopened"), { container });
    expect(container.querySelector("textarea")).toBeNull();
    const otherButton = Array.from(container.querySelectorAll("button")).find(
      (node) => node.textContent === "Comment on other.ts",
    );
    expect(otherButton?.disabled).toBe(false);

    await click("Comment on other.ts");
    expect(editor().value).toBe("");
    await typeComment("Comment on other file");
    expect(readUnsentLineComment(scope)?.text).toBe("Comment on other file");
  });
});
