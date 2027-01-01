import type { CodeViewDiffItem, FileDiffMetadata, SelectedLineRange } from "@pierre/diffs";
import { parsePatchFiles } from "@pierre/diffs/utils/parsePatchFiles";
import { StrictMode, type ComponentProps } from "react";
import { describe, expect, it, vi } from "vite-plus/test";

import { act, render } from "../../../test/render";

import { DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { buildFileDiffIdentityKey } from "~/lib/diffRendering";
import { isLineInFileDiff } from "../pullRequest/pullRequestDiff.logic";

type ViewerProps = Omit<ComponentProps<typeof StyledDiffCodeView<unknown>>, "options"> & {
  options: {
    enableLineSelection: boolean;
    enableGutterUtility: boolean;
    onGutterUtilityClick: (
      range: SelectedLineRange,
      context: { item: CodeViewDiffItem<unknown> },
    ) => void;
  };
};

// Replace only the virtualized viewer; comment editing and submission use the real components.
vi.mock("./StyledDiffCodeView", () => ({
  StyledDiffCodeView: (props: ViewerProps) =>
    props.items
      ?.filter((item) => item.type === "diff")
      .map((item) => (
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
          {item.annotations?.map((annotation) => (
            <div
              key={`${annotation.side}:${annotation.lineNumber}`}
              data-annotation={`${annotation.side}:${annotation.lineNumber}`}
              hidden={!isLineInFileDiff(item.fileDiff, "right", annotation.lineNumber)}
            >
              {props.renderAnnotation?.(annotation, item.fileDiff, item)}
            </div>
          ))}
        </section>
      )),
}));

import { AnnotatableCodeView } from "./AnnotatableCodeView";
import type { StyledDiffCodeView } from "./StyledDiffCodeView";

const target = DraftId.make("diff-draft-test");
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
) {
  return (
    <StrictMode>
      <AnnotatableCodeView
        codeViewKey={codeViewKey}
        files={files}
        pendingFiles={pendingFiles}
        sectionId="unstaged"
        sectionTitle="Uncommitted"
        composerDraftTarget={target}
        options={{}}
        renderHeaderFilenameSuffix={() => null}
        renderHeaderPrefix={() => null}
        onFileCollapsedChange={() => {}}
      />
    </StrictMode>
  );
}

function button(label: string) {
  const found = Array.from(container.querySelectorAll("button")).find(
    (node) => node.textContent === label,
  );
  if (!found) throw new Error(`Missing button: ${label}`);
  return found;
}

function click(label: string) {
  return act(() => button(label).click());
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
    useComposerDraftStore.setState(useComposerDraftStore.getInitialState(), true);
  };
  reset();
  range = nextRange;
  container = document.createElement("div");
  return {
    [Symbol.dispose]: () => {
      reset();
      container.remove();
    },
  };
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

  it("comes back on its line after the view closes, until it is cancelled", async () => {
    using _drafts = setup();
    const textarea = () => container.querySelector("textarea");
    document.body.append(container);
    await using screen = await render(view([file("a.ts")], "thread-a"), { container });
    await click("Comment on a.ts");
    await typeComment("Keep this draft");

    await screen.rerender(null);
    await screen.rerender(view([file("a.ts")], "thread-b"));
    expect(textarea()).toBeNull();

    await screen.rerender(null);
    // New files join the list last.
    await screen.rerender(view([file("b.ts")], "thread-a"));
    expect(textarea()).toBeNull();
    const moved = file("a.ts", 2, "change", undefined, "@@ -1 +1,2 @@\n-old\n+inserted\n+new\n");
    await screen.rerender(view([file("b.ts"), moved], "thread-a"));
    expect(editor().value).toBe("Keep this draft");
    expect(container.querySelector("mark")?.textContent).toBe("Line 2");

    // The same code now also sits where the comment started.
    const repeated = file("a.ts", 3, "change", undefined, "@@ -1 +1,2 @@\n-old\n+new\n+new\n");
    await screen.rerender(view([file("b.ts"), repeated], "thread-a"));
    await screen.rerender(null);
    await screen.rerender(view([file("b.ts"), repeated], "thread-a"));
    expect(editor().value).toBe("Keep this draft");
    expect(container.querySelector("mark")?.textContent).toBe("Line 2");

    // The viewer drops a box that is scrolled away. Back in view, it must not take the keyboard.
    await screen.rerender(view([file("b.ts")], "thread-a"));
    await screen.rerender(view([file("b.ts"), repeated], "thread-a"));
    expect(document.activeElement).not.toBe(editor());

    // Its line left the diff, so the box has nowhere to show and must not block another comment.
    const reverted = file("a.ts", 4, "change", undefined, "@@ -9 +9 @@\n-two\n+three\n");
    await screen.rerender(null);
    await screen.rerender(view([file("b.ts"), reverted], "thread-a"));
    expect(button("Comment on b.ts").disabled).toBe(false);
    expect(container.querySelector("mark")).toBeNull();
    // A file has no lines until it loads. Another comment started meanwhile would erase the text.
    const unloaded = { ...moved, fileDiff: { ...moved.fileDiff, hunks: [] } };
    await screen.rerender(null);
    await screen.rerender(
      view([file("b.ts"), unloaded], "thread-a", [{ ...unloaded.fileDiff, type: "change" }]),
    );
    expect(button("Comment on b.ts").disabled).toBe(true);
    await screen.rerender(view([file("b.ts"), moved], "thread-a"));
    expect(editor().value).toBe("Keep this draft");
    expect(button("Comment on b.ts").disabled).toBe(true);

    await click("Cancel");
    await screen.rerender(null);
    await screen.rerender(view([moved], "thread-a"));
    expect(textarea()).toBeNull();
  });
});
