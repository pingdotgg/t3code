import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { highlightCode } from "../../lib/highlights";

import type { NativeReviewDiffRow } from "./nativeReviewDiffSurface";
import type { NativeReviewDiffFile } from "./nativeReviewDiffTypes";
import { highlightNativeReviewDiffVisibleRows } from "./nativeReviewDiffHighlighter";

const tokenization = vi.hoisted(() => ({
  calls: [] as string[],
  afterCall: undefined as (() => void) | undefined,
}));

vi.mock("react-native-nitro-modules", async () => {
  const { createWasmHighlightsModule } = await import("../../lib/highlights.testing");
  const module = createWasmHighlightsModule();
  return {
    NitroModules: {
      hasHybridObject: () => true,
      createHybridObject: () => ({
        tokenize(code: string, language: number) {
          tokenization.calls.push(code);
          const records = module.tokenize(code, language);
          tokenization.afterCall?.();
          return records;
        },
      }),
    },
  };
});

afterEach(() => {
  tokenization.calls = [];
  tokenization.afterCall = undefined;
});

const TYPESCRIPT_FILE: NativeReviewDiffFile = {
  id: "file-1",
  path: "example.ts",
  language: "typescript",
  additions: 0,
  deletions: 0,
};

function makeLine(
  input: Pick<NativeReviewDiffRow, "id" | "content" | "change" | "oldLineNumber" | "newLineNumber">,
): NativeReviewDiffRow {
  return {
    kind: "line",
    fileId: TYPESCRIPT_FILE.id,
    ...input,
  };
}

describe("highlightNativeReviewDiffVisibleRows", () => {
  it("keeps overscan within the visible files, including a file header at the viewport edge", async () => {
    const loadedFiles: string[] = [];
    const files = Array.from({ length: 14 }, (_, index) => {
      const id = `file-${index}`;
      const source = Array.from({ length: 3 }, (_, line) => `const value${line} = ${line};`);
      return {
        ...TYPESCRIPT_FILE,
        id,
        loadContents: async () => {
          loadedFiles.push(id);
          return { oldContents: "", newContents: source.join("\n") };
        },
        rows: [
          { kind: "file", id: `${id}-header`, fileId: id },
          ...source.map((content, line) => ({
            ...makeLine({
              id: `${id}-line-${line + 1}`,
              content,
              change: "add",
              oldLineNumber: null,
              newLineNumber: line + 1,
            }),
            fileId: id,
          })),
        ] satisfies NativeReviewDiffRow[],
      };
    });
    const input = {
      rows: files.flatMap((file) => file.rows),
      files,
      scheme: "dark" as const,
      firstRowIndex: 30,
      lastRowIndex: 32,
    };
    const viewport = await highlightNativeReviewDiffVisibleRows({ ...input, overscanRows: 0 });
    const visibleIds = ["file-7-line-2", "file-7-line-3"];
    expect(Object.keys(viewport.tokensByRowId)).toEqual(visibleIds);
    const overscan = await highlightNativeReviewDiffVisibleRows({
      ...input,
      overscanRows: 160,
      alreadyHighlightedRowIds: new Set(visibleIds),
    });
    expect(Object.keys(overscan.tokensByRowId).sort()).toEqual([
      "file-7-line-1",
      "file-8-line-1",
      "file-8-line-2",
      "file-8-line-3",
    ]);
    for (const tokens of Object.values({ ...viewport.tokensByRowId, ...overscan.tokensByRowId })) {
      expect(tokens.some((token) => token.color !== null)).toBe(true);
    }
    expect([...new Set(loadedFiles)].sort()).toEqual(["file-7", "file-8"]);
  });
});

// These complete sources are independent of the diff row selection below.
const OLD_SOURCE = [
  "export function render(name: string) {",
  "  const heading = `Hello ${name}",
  "Welcome to the archive.",
  "Your saved reports follow.",
  "  `;",
  "  /* Historical formatting rules:",
  "   * Keep the title and summary together.",
  "   * Preserve links in the footer.",
  "   */",
  "  return heading.trim();",
  "}",
];
const NEW_SOURCE = [
  "export function render(name: string) {",
  "  const heading = `Greetings ${name}",
  "Welcome to the workspace.",
  "Your saved reports follow.",
  "  `;",
  "  /* Current formatting rules:",
  "   * Keep the title and summary together.",
  "   * Highlight links in the footer.",
  "   */",
  "  return heading.trim();",
  "}",
];

function authoritativeTokens(source: ReadonlyArray<string>) {
  return highlightCode(source.join("\n"), "typescript", "dark");
}

function sourceRow(change: "context" | "add" | "delete", lineNumber: number) {
  return makeLine({
    id: `${change}-${lineNumber}`,
    content: (change === "delete" ? OLD_SOURCE : NEW_SOURCE)[lineNumber - 1]!,
    change,
    oldLineNumber: change === "add" ? null : lineNumber,
    newLineNumber: change === "delete" ? null : lineNumber,
  });
}

function completeDiffRows() {
  return [
    sourceRow("context", 1),
    sourceRow("delete", 2),
    sourceRow("delete", 3),
    sourceRow("add", 2),
    sourceRow("add", 3),
    sourceRow("context", 4),
    sourceRow("context", 5),
    sourceRow("delete", 6),
    sourceRow("add", 6),
    sourceRow("context", 7),
    sourceRow("delete", 8),
    sourceRow("add", 8),
    sourceRow("context", 9),
    sourceRow("context", 10),
    sourceRow("context", 11),
  ];
}

describe("source context", () => {
  it("matches full OLD/NEW source across replacement runs and shared multiline context", async () => {
    const rows = completeDiffRows();
    const oldTokens = await authoritativeTokens(OLD_SOURCE);
    const newTokens = await authoritativeTokens(NEW_SOURCE);
    const result = await highlightNativeReviewDiffVisibleRows({
      rows,
      files: [TYPESCRIPT_FILE],
      scheme: "dark",
      firstRowIndex: 0,
      lastRowIndex: rows.length - 1,
      overscanRows: 0,
    });
    for (const row of rows) {
      const expected =
        row.change === "delete"
          ? oldTokens[row.oldLineNumber! - 1]
          : newTokens[row.newLineNumber! - 1];
      expect(result.tokensByRowId[row.id], row.id).toEqual(expected);
    }
  });
});

it("reuses full native records across viewport and theme changes and evicts old entries", async () => {
  const sources = Array.from({ length: 9 }, (_, i) => ({
    oldContents: "",
    newContents: `/* ${i}\ninside\n*/\nconst tail = 2;`,
  }));
  const rows = [
    makeLine({
      id: "body",
      content: "inside",
      change: "add",
      oldLineNumber: null,
      newLineNumber: 2,
    }),
    makeLine({
      id: "tail",
      content: "const tail = 2;",
      change: "add",
      oldLineNumber: null,
      newLineNumber: 4,
    }),
  ];
  const input = {
    rows,
    scheme: "dark" as const,
    firstRowIndex: 0,
    lastRowIndex: 0,
    overscanRows: 0,
  };
  const files = [{ ...TYPESCRIPT_FILE, loadContents: async () => sources[0]! }];
  const initial = await highlightNativeReviewDiffVisibleRows({ ...input, files });
  const moved = await highlightNativeReviewDiffVisibleRows({
    ...input,
    files,
    firstRowIndex: 1,
    lastRowIndex: 1,
  });
  await highlightNativeReviewDiffVisibleRows({ ...input, files, scheme: "light" });
  expect(tokenization.calls).toEqual([sources[0]!.newContents]);
  expect(initial.tokensByRowId.body).toEqual(
    highlightCode(sources[0]!.newContents, "typescript", "dark")[1],
  );
  expect(moved.tokensByRowId.tail).toEqual(
    highlightCode(sources[0]!.newContents, "typescript", "dark")[3],
  );
  tokenization.calls = [];
  for (const source of sources.slice(1)) {
    await highlightNativeReviewDiffVisibleRows({
      ...input,
      files: [{ ...TYPESCRIPT_FILE, loadContents: async () => source }],
    });
  }
  await highlightNativeReviewDiffVisibleRows({ ...input, files });
  expect(tokenization.calls).toHaveLength(9);
  expect(tokenization.calls.at(-1)).toBe(sources[0]!.newContents);
});

it("does not tokenize or publish a source that arrives after cancellation", async () => {
  const controller = new AbortController();
  const started = Promise.withResolvers<void>();
  const response = Promise.withResolvers<{ oldContents: string; newContents: string }>();
  const chunks = vi.fn();
  const work = highlightNativeReviewDiffVisibleRows({
    rows: [sourceRow("add", 3)],
    files: [
      {
        ...TYPESCRIPT_FILE,
        loadContents: () => {
          started.resolve();
          return response.promise;
        },
      },
    ],
    scheme: "dark",
    firstRowIndex: 0,
    lastRowIndex: 0,
    signal: controller.signal,
    onChunk: chunks,
  });
  await started.promise;
  controller.abort();
  response.resolve({ oldContents: "", newContents: NEW_SOURCE.join("\n") });
  expect((await work).rowCount).toBe(0);
  expect(tokenization.calls).toEqual([]);
  expect(chunks).not.toHaveBeenCalled();
});
