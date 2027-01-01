import { parsePatchFiles } from "@pierre/diffs/utils/parsePatchFiles";
import { useState } from "react";
import { expect, it } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { DraftId } from "~/composerDraftStore";
import { isMarkdownPreviewFile } from "~/components/files/filePreviewMode";
import { buildFileDiffEntries, resolveFileDiffPath } from "~/lib/diffRendering";
import { AnnotatableCodeView } from "./AnnotatableCodeView";
import { DiffMarkdownPreview, DiffMarkdownToggle } from "./DiffMarkdownPreview";
import { reconstructMarkdownFromFileDiff } from "./diffMarkdownPreview.logic";

const MULTI_FILE_DIFF = [
  "diff --git a/docs/guide.md b/docs/guide.md",
  "index 1111111..2222222 100644",
  "--- a/docs/guide.md",
  "+++ b/docs/guide.md",
  "@@ -1,2 +1,5 @@",
  " # Guide Heading",
  "-Old summary",
  "+Updated summary with `inlineCode` and a [docs link](https://example.com/docs).",
  "+",
  "+- First bullet",
  "+- Second bullet",
  "diff --git a/notes.markdown b/notes.markdown",
  "new file mode 100644",
  "index 0000000..3333333",
  "--- /dev/null",
  "+++ b/notes.markdown",
  "@@ -0,0 +1,2 @@",
  "+## Notes Section",
  "+A note paragraph.",
  "diff --git a/page.mdx b/page.mdx",
  "new file mode 100644",
  "index 0000000..4444444",
  "--- /dev/null",
  "+++ b/page.mdx",
  "@@ -0,0 +1,1 @@",
  "+# MDX Page",
  "diff --git a/src/index.ts b/src/index.ts",
  "index 5555555..6666666 100644",
  "--- a/src/index.ts",
  "+++ b/src/index.ts",
  "@@ -1,1 +1,1 @@",
  "-export const value = 1;",
  "+export const value = 2;",
].join("\n");

const SECOND_SCOPE_DIFF = [
  "diff --git a/docs/guide.md b/docs/guide.md",
  "index 2222222..7777777 100644",
  "--- a/docs/guide.md",
  "+++ b/docs/guide.md",
  "@@ -1,1 +1,1 @@",
  "-# Guide Heading",
  "+# Second Scope Heading",
].join("\n");

const DRAFT_TARGET = DraftId.make("diff-markdown-preview-test");
const BRANCH_ENTRIES = buildFileDiffEntries(
  parsePatchFiles(MULTI_FILE_DIFF).flatMap((patch) => patch.files),
);
const UNSTAGED_ENTRIES = buildFileDiffEntries(
  parsePatchFiles(SECOND_SCOPE_DIFF).flatMap((patch) => patch.files),
);

function DiffMarkdownHarness() {
  const [scope, setScope] = useState<"branch" | "unstaged">("branch");
  const [previewState, setPreviewState] = useState<{
    readonly scope: "branch" | "unstaged";
    readonly keys: ReadonlySet<string>;
  }>(() => ({ scope: "branch", keys: new Set() }));

  const activeKeys = previewState.scope === scope ? previewState.keys : new Set<string>();
  const entries = scope === "branch" ? BRANCH_ENTRIES : UNSTAGED_ENTRIES;

  const toggle = (fileKey: string) => {
    setPreviewState((current) => {
      const base = current.scope === scope ? current.keys : new Set<string>();
      const next = new Set(base);
      if (next.has(fileKey)) next.delete(fileKey);
      else next.add(fileKey);
      return { scope, keys: next };
    });
  };

  return (
    <div style={{ height: 720, width: 960, display: "flex", flexDirection: "column" }}>
      <button
        type="button"
        onClick={() => setScope((current) => (current === "branch" ? "unstaged" : "branch"))}
      >
        Switch scope
      </button>
      <AnnotatableCodeView
        key={scope}
        codeViewKey={scope}
        className="h-full min-h-0 overflow-auto"
        files={entries.map(({ fileDiff, fileKey, fileVersion }) => ({
          fileDiff,
          filePath: resolveFileDiffPath(fileDiff),
          fileKey,
          fileVersion,
          collapsed: false,
        }))}
        pendingFiles={[]}
        sectionId={scope}
        sectionTitle={scope}
        composerDraftTarget={DRAFT_TARGET}
        options={{
          diffStyle: "unified",
          lineDiffType: "none",
          overflow: "wrap",
          theme: "pierre-dark",
          themeType: "dark",
          stickyHeaders: true,
        }}
        onFileCollapsedChange={() => {}}
        renderHeaderPrefix={() => null}
        renderHeaderFilenameSuffix={(fileDiff, fileKey) => {
          const path = resolveFileDiffPath(fileDiff);
          return isMarkdownPreviewFile(path) ? (
            <DiffMarkdownToggle
              filePath={path}
              pressed={activeKeys.has(fileKey)}
              onToggle={() => toggle(fileKey)}
            />
          ) : null;
        }}
        markdownPreviewFileKeys={activeKeys}
        renderMarkdownPreview={(fileDiff, filePath) => (
          <DiffMarkdownPreview
            filePath={filePath}
            markdown={reconstructMarkdownFromFileDiff(fileDiff)}
            cwd="/project-worktree"
          />
        )}
      />
    </div>
  );
}

it("shows markdown toggle only for markdown files, defaults to diff, renders markdown HTML, toggles back, and resets cleanly when switching scopes", async () => {
  await using screen = await render(<DiffMarkdownHarness />);

  await expect
    .poll(
      () =>
        screen.container.querySelector<HTMLButtonElement>(
          'button[data-diff-markdown-toggle="docs/guide.md"]',
        ),
      { timeout: 5000 },
    )
    .not.toBeNull();

  const mdToggle = screen.container.querySelector<HTMLButtonElement>(
    'button[data-diff-markdown-toggle="docs/guide.md"]',
  )!;
  const markdownToggle = screen.container.querySelector<HTMLButtonElement>(
    'button[data-diff-markdown-toggle="notes.markdown"]',
  );
  const mdxToggle = screen.container.querySelector<HTMLButtonElement>(
    'button[data-diff-markdown-toggle="page.mdx"]',
  );
  const tsToggle = screen.container.querySelector<HTMLButtonElement>(
    'button[data-diff-markdown-toggle="src/index.ts"]',
  );

  // Shown for .md, .markdown, .mdx; hidden for .ts.
  expect(markdownToggle).not.toBeNull();
  expect(mdxToggle).not.toBeNull();
  expect(tsToggle).toBeNull();

  // Defaults to diff view.
  expect(mdToggle.getAttribute("aria-pressed")).toBe("false");
  expect(mdToggle.getAttribute("aria-label")).toBe("Show rendered markdown");
  expect(screen.container.querySelector('[data-diff-markdown-preview="docs/guide.md"]')).toBeNull();

  // Toggle to rendered Preview.
  await userEvent.click(mdToggle);

  await expect
    .poll(() => screen.container.querySelector('[data-diff-markdown-preview="docs/guide.md"]'))
    .not.toBeNull();

  const previewContainer = screen.container.querySelector(
    '[data-diff-markdown-preview="docs/guide.md"]',
  )!;

  await expect
    .poll(() => previewContainer.querySelector("h1")?.textContent)
    .toContain("Guide Heading");

  expect(mdToggle.getAttribute("aria-pressed")).toBe("true");
  expect(mdToggle.getAttribute("aria-label")).toBe("Show markdown diff");
  expect(previewContainer.querySelectorAll("li").length).toBeGreaterThanOrEqual(2);
  expect(previewContainer.querySelector("code")?.textContent).toBe("inlineCode");
  expect(previewContainer.querySelector('a[href="https://example.com/docs"]')).not.toBeNull();

  // Toggle back to Diff view.
  await userEvent.click(mdToggle);

  await expect
    .poll(() => screen.container.querySelector('[data-diff-markdown-preview="docs/guide.md"]'))
    .toBeNull();
  expect(mdToggle.getAttribute("aria-pressed")).toBe("false");

  // Re-enable preview, then switch scope -> resets cleanly back to Diff view.
  await userEvent.click(mdToggle);
  await expect
    .poll(() => screen.container.querySelector('[data-diff-markdown-preview="docs/guide.md"]'))
    .not.toBeNull();

  await userEvent.click(screen.getByRole("button", { name: "Switch scope" }));

  await expect
    .poll(() => screen.container.querySelector('[data-diff-markdown-preview="docs/guide.md"]'))
    .toBeNull();
  await expect
    .poll(() =>
      screen.container
        .querySelector<HTMLButtonElement>('button[data-diff-markdown-toggle="docs/guide.md"]')
        ?.getAttribute("aria-pressed"),
    )
    .toBe("false");
});
