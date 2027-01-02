import "~/index.css";

import { BearerConnectionTarget } from "@t3tools/client-runtime/connection";
import {
  AuthFilesystemWriteScope,
  EnvironmentId,
  ThreadId,
  type ProjectCreateUploadUrlInput,
  type ProjectCreateUploadUrlResult,
  type ProjectEntry,
} from "@t3tools/contracts";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render, stubGlobal } from "../../../test/render";
import { FileBreadcrumbs } from "./FileBreadcrumbs";
import FilePreviewPanel from "./FilePreviewPanel";

const ENV_ID = EnvironmentId.make("env-surface-upload");
const THREAD_REF = { environmentId: ENV_ID, threadId: ThreadId.make("thread-surface-upload") };
const FIXED_EXPIRES_AT = 1_800_000_000_000;

const state = vi.hoisted(() => ({
  canWrite: true,
  createUploadUrl: vi.fn(
    async (input: ProjectCreateUploadUrlInput): Promise<ProjectCreateUploadUrlResult> => ({
      status: "ready",
      relativePath: input.relativePath,
      relativeUrl: `/api/projects/upload/token_${input.relativePath.replaceAll("/", "_")}.sig`,
      expiresAt: FIXED_EXPIRES_AT,
      replacedExisting: false,
    }),
  ),
  notifyUploadedFiles: vi.fn(async () => {}),
}));

const entries: readonly ProjectEntry[] = [
  { path: "src", kind: "directory" },
  { path: "src/app", kind: "directory" },
  { path: "src/app/index.ts", kind: "file" },
];
const directory = {
  entries,
  load: vi.fn(async () => {}),
  refresh: vi.fn(),
  revalidate: vi.fn(),
  ready: true,
  error: null,
  isPending: false,
  loadingDirectories: new Set<string>(),
};

vi.mock("./useDirectoryEntries", () => ({ useDirectoryEntries: () => directory }));
vi.mock("~/state/queries", () => ({
  useProjectPathSearch: () => ({
    entries: [],
    isPending: false,
    error: null,
    truncated: false,
    refresh: vi.fn(),
  }),
}));
vi.mock(import("~/state/filesystem"), async (original) => ({
  ...(await original()),
  useFilesystemReadAccess: () => ({ canReadFiles: true, isPending: false, error: null }),
}));
vi.mock(import("~/state/server"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const noConfig = Atom.make(null);
  return {
    ...actual,
    serverEnvironment: { ...actual.serverEnvironment, configValueAtom: (() => noConfig) as never },
  };
});
vi.mock(import("~/remoteOpen"), async (original) => ({
  ...(await original()),
  useRemoteOpenState: () => ({ mode: "local-exec" }) as never,
  useRemoteOpenResolution: () => ({ state: { mode: "local-exec" }, isResolved: true }) as never,
}));
vi.mock(import("~/hooks/useTheme"), async (original) => ({
  ...(await original()),
  useTheme: () => ({ resolvedTheme: "dark" }) as never,
  useRenderedAppearance: () => "dark",
}));
vi.mock("~/hooks/useWorkspaceMutationRefresh", () => ({ useWorkspaceMutationRefresh: () => {} }));
vi.mock("./ReadOnlySourcePreview", () => ({
  default: ({ name }: { name: string }) => <div data-testid="source-preview">{name}</div>,
}));
vi.mock(import("./projectFilesQueryState"), async (original) => ({
  ...(await original()),
  useProjectFileQuery: () => ({
    data: {
      relativePath: "src/app/index.ts",
      contents: "export const ok = true;\n",
      byteLength: 24,
      truncated: false,
      readOnly: true,
    },
    error: null,
    isPending: false,
    readError: null,
    isNotFile: false,
    isFile: true,
    changedOnDisk: false,
    isOverwriting: false,
    refresh: vi.fn(),
  }),
}));
vi.mock("~/state/session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/state/session")>()),
  useEnvironmentScope: (_envId: unknown, scope: unknown) =>
    scope === AuthFilesystemWriteScope ? state.canWrite : true,
  readEnvironmentScope: (_envId: unknown, scope: unknown) =>
    scope === AuthFilesystemWriteScope ? state.canWrite : true,
  readPreparedConnection: () => ({
    target: new BearerConnectionTarget({
      environmentId: ENV_ID,
      label: "Local",
      connectionId: "local-1",
    }),
    httpBaseUrl: "http://127.0.0.1:3773/",
  }),
}));
vi.mock("@t3tools/client-runtime/state/runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@t3tools/client-runtime/state/runtime")>();
  return {
    ...actual,
    runAtomCommand: vi.fn(async (_registry: unknown, _command: unknown, payload: unknown) => {
      const typed = payload as {
        readonly input:
          | ProjectCreateUploadUrlInput
          | { readonly cwd: string; readonly relativePaths: ReadonlyArray<string> };
      };
      if ("relativePaths" in typed.input) {
        await state.notifyUploadedFiles();
        return AsyncResult.success(undefined);
      }
      return AsyncResult.success(await state.createUploadUrl(typed.input));
    }),
  };
});

function mockXhrUploads(uploaded: Array<{ url: string; file: File }>): Disposable {
  class FakeXMLHttpRequest extends EventTarget {
    readonly upload = new EventTarget();
    status = 0;
    timeout = 0;
    responseText = "";
    private requestUrl = "";
    open(_method: string, url: string | URL) {
      this.requestUrl = String(url);
    }
    setRequestHeader() {}
    abort() {
      this.dispatchEvent(new Event("abort"));
    }
    send(body?: Document | XMLHttpRequestBodyInit | null) {
      const file = body as File;
      uploaded.push({ url: this.requestUrl, file });
      this.status = 204;
      queueMicrotask(() => this.dispatchEvent(new Event("load")));
    }
  }
  return stubGlobal("XMLHttpRequest", FakeXMLHttpRequest);
}

function resetState(): Disposable {
  const prevExplorer = localStorage.getItem("t3code.fileExplorerOpen");
  localStorage.setItem("t3code.fileExplorerOpen", "false");
  state.canWrite = true;
  state.createUploadUrl.mockClear();
  state.notifyUploadedFiles.mockClear();
  return {
    [Symbol.dispose]: () => {
      state.canWrite = true;
      if (prevExplorer === null) localStorage.removeItem("t3code.fileExplorerOpen");
      else localStorage.setItem("t3code.fileExplorerOpen", prevExplorer);
    },
  };
}

describe("FileBreadcrumbs and FilePreviewPanel upload drops", () => {
  it("drops external files onto a breadcrumb directory segment and ignores drops when read-only", async () => {
    const onDropUpload = vi.fn();
    await using screen = await render(
      <FileBreadcrumbs
        cwd="/workspace"
        environmentId={ENV_ID}
        onNavigateFolder={() => {}}
        onOpenFile={() => {}}
        projectName="repo"
        relativePath="src/app/index.ts"
        trail="src/app/index.ts"
        workspaceMutationId={null}
        canUpload
        onDropUpload={onDropUpload}
      />,
    );

    const srcCrumb = document.querySelector<HTMLElement>('[data-breadcrumb-upload-target="src"]')!;
    expect(srcCrumb).not.toBeNull();
    const dragTransfer = new DataTransfer();
    dragTransfer.items.add(new File(["crumb"], "crumb.txt", { type: "text/plain" }));

    srcCrumb.dispatchEvent(
      new DragEvent("dragover", { bubbles: true, cancelable: true, dataTransfer: dragTransfer }),
    );
    await vi.waitFor(() =>
      expect(srcCrumb.getAttribute("data-breadcrumb-drop-active")).toBe("true"),
    );

    srcCrumb.dispatchEvent(
      new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dragTransfer }),
    );
    await vi.waitFor(() => expect(onDropUpload).toHaveBeenCalledOnce());
    expect(onDropUpload.mock.calls[0]?.[0]).toBe("src");

    onDropUpload.mockClear();
    await screen.rerender(
      <FileBreadcrumbs
        cwd="/workspace"
        environmentId={ENV_ID}
        onNavigateFolder={() => {}}
        onOpenFile={() => {}}
        projectName="repo"
        relativePath="src/app/index.ts"
        trail="src/app/index.ts"
        workspaceMutationId={null}
        canUpload={false}
        onDropUpload={onDropUpload}
      />,
    );
    const readOnlyCrumb = document.querySelector<HTMLElement>("[data-file-crumb]")!;
    readOnlyCrumb.dispatchEvent(
      new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dragTransfer }),
    );
    expect(onDropUpload).not.toHaveBeenCalled();
  });

  it("drops onto FilePreviewPanel with explorer collapsed and confirms destination pre-filled with file parent folder", async () => {
    using _reset = resetState();
    const uploaded: Array<{ url: string; file: File }> = [];
    using _xhr = mockXhrUploads(uploaded);

    await using _screen = await render(
      <div style={{ display: "flex", flexDirection: "column", height: 500, width: 700 }}>
        <FilePreviewPanel
          environmentId={ENV_ID}
          cwd="/workspace"
          projectName="repo"
          relativePath="src/app/index.ts"
          threadRef={THREAD_REF}
          composerDraftTarget={THREAD_REF}
          keybindings={[]}
          availableEditors={[]}
          openInShortcutEnabled={false}
          revealLine={null}
          revealRequestId={0}
          onOpenFile={() => {}}
          onNavigateFolder={() => {}}
          folderTrail={undefined}
          onPendingChange={() => {}}
          selectedFilePending={false}
          workspaceMutationId={null}
        />
      </div>,
    );

    const dropZone = document.querySelector<HTMLElement>("[data-file-preview-drop-zone]")!;
    expect(dropZone).not.toBeNull();
    expect(document.querySelector("[data-file-browser-panel]")).toBeNull();

    const dragTransfer = new DataTransfer();
    dragTransfer.items.add(new File(["preview"], "spec.md", { type: "text/markdown" }));

    dropZone.dispatchEvent(
      new DragEvent("dragover", { bubbles: true, cancelable: true, dataTransfer: dragTransfer }),
    );
    await expect
      .element(page.getByText("Drop to choose upload folder (default: src/app)"))
      .toBeVisible();

    dropZone.dispatchEvent(
      new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dragTransfer }),
    );

    await expect.element(page.getByText("Upload to workspace folder")).toBeVisible();
    const targetInput = page.getByLabelText("Target directory");
    await expect.element(targetInput).toHaveValue("src/app");

    await userEvent.fill(targetInput, "src/app/docs");
    await userEvent.click(page.getByRole("button", { name: "Upload", exact: true }));

    await vi.waitFor(() => expect(uploaded).toHaveLength(1));
    expect(state.createUploadUrl).toHaveBeenCalledWith(
      expect.objectContaining({ relativePath: "src/app/docs/spec.md" }),
    );
  });

  it("ignores preview and breadcrumb drops when read-only", async () => {
    using _reset = resetState();
    state.canWrite = false;

    await using _screen = await render(
      <div style={{ display: "flex", flexDirection: "column", height: 500, width: 700 }}>
        <FilePreviewPanel
          environmentId={ENV_ID}
          cwd="/workspace"
          projectName="repo"
          relativePath="src/app/index.ts"
          threadRef={THREAD_REF}
          composerDraftTarget={THREAD_REF}
          keybindings={[]}
          availableEditors={[]}
          openInShortcutEnabled={false}
          revealLine={null}
          revealRequestId={0}
          onOpenFile={() => {}}
          onNavigateFolder={() => {}}
          folderTrail={undefined}
          onPendingChange={() => {}}
          selectedFilePending={false}
          workspaceMutationId={null}
        />
      </div>,
    );

    expect(document.querySelector("[data-file-preview-drop-zone]")).toBeNull();
    expect(document.querySelector("[data-breadcrumb-upload-target]")).toBeNull();
  });
});
