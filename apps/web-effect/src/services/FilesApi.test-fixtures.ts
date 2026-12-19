import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { splitPatchByFile } from "../domain/patch.ts";
import {
  WorkspaceEntry,
  TerminalStreamEvent,
  FilesRequestError,
  FilePatchMissingError,
  FilesApi,
} from "./FilesApi.ts";

const MEMORY_FILES: Readonly<Record<string, string>> = {
  "README.md":
    "# codething-mvp\n\nA minimal GUI for coding agents.\n\n## Getting started\n\nRun `vp i` and then `vp run dev`.\n",
  "package.json": '{\n  "name": "codething-mvp",\n  "private": true\n}\n',
  "src/math.ts":
    "export function sum(a: number, b: number) {\n  return a + b;\n}\n\nexport function clamp(n: number, min: number, max: number) {\n  return Math.min(Math.max(n, min), max);\n}\n",
  "src/index.ts": 'import { sum } from "./math.ts";\n\nconsole.log(sum(1, 2));\n',
  "apps/web-effect/src/components/App.ts": "export const App = null;\n",
  "apps/web-effect/src/components/UsageView.ts": "export const UsageView = null;\n",
  "assets/logo.png": "",
};

const memoryEntries = (): ReadonlyArray<WorkspaceEntry> => {
  const directories = new Set<string>();
  for (const path of Object.keys(MEMORY_FILES)) {
    const parts = path.split("/");
    for (let index = 1; index < parts.length; index += 1) {
      directories.add(parts.slice(0, index).join("/"));
    }
  }
  return [
    ...[...directories].map((path): WorkspaceEntry => ({
      path,
      kind: "directory",
      ignored: false,
    })),
    ...Object.keys(MEMORY_FILES).map((path): WorkspaceEntry => ({
      path,
      kind: "file",
      ignored: false,
    })),
  ];
};

const parentOf = (path: string) => {
  const index = path.lastIndexOf("/");
  return index === -1 ? "" : path.slice(0, index);
};

const MEMORY_WORKING_TREE = splitPatchByFile(
  "diff --git a/src/math.ts b/src/math.ts\n--- a/src/math.ts\n+++ b/src/math.ts\n@@ -1,3 +1,6 @@\n export function sum(a: number, b: number) {\n-  return a + b;\n+  return a + b;\n }\n+\n+export function clamp(n: number, min: number, max: number) {\n+  return Math.min(Math.max(n, min), max);\n+}\n",
);

const MEMORY_BRANCH = splitPatchByFile(
  "diff --git a/apps/web-effect/src/components/UsageView.ts b/apps/web-effect/src/components/UsageView.ts\nnew file mode 100644\n--- /dev/null\n+++ b/apps/web-effect/src/components/UsageView.ts\n@@ -0,0 +1,1 @@\n+export const UsageView = null;\ndiff --git a/src/math.test.ts b/src/math.test.ts\nnew file mode 100644\n--- /dev/null\n+++ b/src/math.test.ts\n@@ -0,0 +1,1 @@\n+it('sums', () => {});\n",
);

// Each layer gets its own copy, so a test's saved edits stay in that test.
export const layerMemory = Layer.sync(FilesApi, () => {
  const contentsByPath: Record<string, string> = { ...MEMORY_FILES };
  return {
    listEntries: Effect.fn("FilesApiMemory.listEntries")(({ directoryPath }) =>
      Effect.succeed({
        entries: memoryEntries().filter((entry) => parentOf(entry.path) === directoryPath),
        truncated: false,
      }),
    ),
    searchEntries: Effect.fn("FilesApiMemory.searchEntries")(({ query, kind }) => {
      const needle = query.trim().toLowerCase();
      return Effect.succeed({
        entries: memoryEntries().filter(
          (entry) =>
            entry.path.toLowerCase().includes(needle) &&
            (kind === undefined || entry.kind === kind),
        ),
        truncated: false,
      });
    }),
    pathKinds: Effect.fn("FilesApiMemory.pathKinds")((paths) =>
      Effect.succeed(paths.map(() => null)),
    ),
    readFile: Effect.fn("FilesApiMemory.readFile")(function* ({ relativePath }) {
      const contents = contentsByPath[relativePath];
      if (contents === undefined) {
        return yield* new FilesRequestError({
          operation: "readFile",
          target: relativePath,
          cause: new Error(`File not found: ${relativePath}`),
        });
      }
      return {
        relativePath,
        contents,
        byteLength: contents.length,
        truncated: false,
        binary: relativePath.endsWith(".png"),
      };
    }),
    openInEditor: Effect.fn("FilesApiMemory.openInEditor")(() => Effect.void),
    getGitDiff: Effect.fn("FilesApiMemory.getGitDiff")(({ source }) =>
      Effect.succeed({
        files:
          source === "working-tree" || source === "commit" ? MEMORY_WORKING_TREE : MEMORY_BRANCH,
        truncated: false,
        patchesDeferred: false,
        fileStats: false,
        baseRef: source === "branch-range" ? "main" : null,
        headRef: source === "branch-range" ? "feat/effect-ui" : null,
        mergeBase: null,
        completionToken: null,
      }),
    ),
    getGitDiffFilePatch: Effect.fn("FilesApiMemory.getGitDiffFilePatch")(function* ({ file }) {
      const patch = [...MEMORY_WORKING_TREE, ...MEMORY_BRANCH].find(
        (candidate) => candidate.path === file.path,
      );
      if (!patch) return yield* new FilePatchMissingError({ path: file.path });
      return { diffStr: patch.diffStr, truncated: false };
    }),
    getDiffFileContents: Effect.fn("FilesApiMemory.getDiffFileContents")(({ newPath }) =>
      Effect.succeed({ oldContents: "", newContents: contentsByPath[newPath] ?? "" }),
    ),
    listBranchCommits: Effect.fn("FilesApiMemory.listBranchCommits")(() =>
      Effect.succeed({
        commits: [
          {
            sha: "a1b2c3d4e5f6a7b8c9d0",
            subject: "Add usage view",
            committedAt: "2026-11-26T10:00:00.000Z",
          },
        ],
        truncated: false,
      }),
    ),
    writeFile: Effect.fn("FilesApiMemory.writeFile")(({ relativePath, contents }) =>
      Effect.sync(() => {
        contentsByPath[relativePath] = contents;
      }),
    ),
    createFileUrl: Effect.fn("FilesApiMemory.createFileUrl")(({ relativePath }) =>
      Effect.succeed(`/api/assets/memory/${encodeURIComponent(relativePath)}`),
    ),
    createImageUrl: Effect.fn("FilesApiMemory.createImageUrl")(({ relativePath }) =>
      Effect.succeed({
        url: `/api/assets/memory/${encodeURIComponent(relativePath)}`,
        fileRevision: null,
      }),
    ),
    getTurnDiff: Effect.fn("FilesApiMemory.getTurnDiff")(({ toTurnCount }) =>
      Effect.succeed({
        files: toTurnCount > 0 ? MEMORY_WORKING_TREE : [],
        raw: toTurnCount > 0 ? MEMORY_WORKING_TREE.map((file) => file.diffStr).join("") : "",
        repositories: [],
      }),
    ),
    listFolders: Effect.fn("FilesApiMemory.listFolders")(() => Effect.succeed([])),
    taskFolder: Effect.fn("FilesApiMemory.taskFolder")(() => Effect.succeed(null)),
    terminalAttach: () =>
      Stream.make(
        TerminalStreamEvent.Reset({ history: "$ echo ready\r\nready\r\n$ ", running: true }),
      ),
    terminalWrite: Effect.fn("FilesApiMemory.terminalWrite")(() => Effect.void),
    terminalClose: Effect.fn("FilesApiMemory.terminalClose")(() => Effect.void),
    terminalClear: Effect.fn("FilesApiMemory.terminalClear")(() => Effect.void),
    terminalResize: Effect.fn("FilesApiMemory.terminalResize")(() => Effect.void),
    // No terminals beyond the ones a test opens, and the feed stays open as the server's does.
    terminalMetadata: Stream.concat(
      Stream.make({ type: "snapshot" as const, terminals: [], managerId: "memory" }),
      Stream.never,
    ),
  };
});
