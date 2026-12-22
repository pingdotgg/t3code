import "~/index.css";

import { BearerConnectionTarget } from "@t3tools/client-runtime/connection";
import {
  AuthFilesystemWriteScope,
  EnvironmentId,
  type ProjectCreateUploadUrlInput,
  type ProjectCreateUploadUrlResult,
  type ProjectEntry,
} from "@t3tools/contracts";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { toastManager } from "~/components/ui/toast";
import { dismissContextMenu } from "~/contextMenuFallback";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { render, stubGlobal } from "../../../test/render";
import FileBrowserPanel from "./FileBrowserPanel";
import {
  clearProjectFileQueryData,
  getProjectFileQueryAtom,
  setProjectFileQueryData,
} from "./projectFilesQueryState";

const ENV_ID = EnvironmentId.make("env-files-upload");
const FIXED_EXPIRES_AT = 1_800_000_000_000;

const state = vi.hoisted(() => ({
  canWrite: true,
  createUploadUrl: vi.fn(
    async (input: ProjectCreateUploadUrlInput): Promise<ProjectCreateUploadUrlResult> => ({
      status: "ready",
      relativePath: input.relativePath,
      relativeUrl: `/api/projects/upload/token_${input.relativePath.replaceAll("/", "_")}.sig`,
      expiresAt: FIXED_EXPIRES_AT,
      replacedExisting: input.conflictMode === "overwrite",
    }),
  ),
  notifyUploadedFiles: vi.fn(
    async (_input: { readonly cwd: string; readonly relativePaths: ReadonlyArray<string> }) => {},
  ),
}));

const entries: readonly ProjectEntry[] = [
  { path: "src", kind: "directory" },
  { path: "README.md", kind: "file" },
];
const loadingDirectories: ReadonlySet<string> = new Set();
const directory = {
  entries,
  load: vi.fn(() => Promise.resolve()),
  refresh: vi.fn(),
  revalidate: vi.fn(),
  ready: true,
  error: null,
  isPending: false,
  loadingDirectories,
};
const pathSearch = {
  entries: [],
  isPending: false,
  error: null,
  truncated: false,
  refresh: vi.fn(),
};

vi.mock("./useDirectoryEntries", () => ({ useDirectoryEntries: () => directory }));
vi.mock("~/state/queries", () => ({ useProjectPathSearch: () => pathSearch }));
vi.mock("~/fileContextMenu", () => ({
  useFileContextMenu: () => ({ buildItems: () => [], activate: () => Promise.resolve() }),
}));
vi.mock("./useFileDownload", () => ({ useFileDownload: () => null }));
vi.mock("~/hooks/useWorkspaceMutationRefresh", () => ({ useWorkspaceMutationRefresh: () => {} }));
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
        await state.notifyUploadedFiles(typed.input);
        return AsyncResult.success(undefined);
      }
      const res = await state.createUploadUrl(typed.input);
      return AsyncResult.success(res);
    }),
  };
});

function findTreeRow(path: string): HTMLElement | null {
  for (const host of document.querySelectorAll("*")) {
    const row = host.shadowRoot?.querySelector<HTMLElement>(`[data-item-path="${path}"]`);
    if (row) return row;
  }
  return null;
}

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
      queueMicrotask(() => {
        this.upload.dispatchEvent(
          new ProgressEvent("progress", {
            lengthComputable: true,
            loaded: file.size,
            total: file.size,
          }),
        );
        this.dispatchEvent(new Event("load"));
      });
    }
  }
  return stubGlobal("XMLHttpRequest", FakeXMLHttpRequest);
}

function resetUploadTestState(): Disposable {
  const defaultCreateUploadUrl = async (
    input: ProjectCreateUploadUrlInput,
  ): Promise<ProjectCreateUploadUrlResult> => ({
    status: "ready",
    relativePath: input.relativePath,
    relativeUrl: `/api/projects/upload/${encodeURIComponent(input.relativePath)}.sig`,
    expiresAt: FIXED_EXPIRES_AT,
    replacedExisting: input.conflictMode === "overwrite",
  });
  state.canWrite = true;
  state.createUploadUrl.mockImplementation(defaultCreateUploadUrl);
  state.createUploadUrl.mockClear();
  state.notifyUploadedFiles.mockClear();
  directory.load.mockClear();
  directory.refresh.mockClear();
  return {
    [Symbol.dispose]: () => {
      state.canWrite = true;
      state.createUploadUrl.mockImplementation(defaultCreateUploadUrl);
      dismissContextMenu();
    },
  };
}

describe("FileBrowserPanel workspace uploads", () => {
  it("hides upload controls in read-only sessions and external hostFolder panels", async () => {
    using _reset = resetUploadTestState();
    state.canWrite = false;
    await using readOnlyScreen = await render(
      <FileBrowserPanel
        environmentId={ENV_ID}
        cwd="/repo-ro"
        projectName="repo"
        selectedPath={null}
        selectedPathRevealId={0}
        onOpenFile={() => {}}
        workspaceMutationId={null}
      />,
    );
    using _menu = { [Symbol.dispose]: () => dismissContextMenu() };
    await vi.waitFor(() => expect(findTreeRow("src/")).not.toBeNull());

    expect(page.getByRole("button", { name: "Upload to workspace" }).query()).toBeNull();
    findTreeRow("src/")!.dispatchEvent(
      new MouseEvent("contextmenu", { bubbles: true, cancelable: true, composed: true, button: 2 }),
    );
    await expect
      .element(page.getByRole("menuitem", { name: "Copy path", exact: true }))
      .toBeVisible();
    expect(page.getByRole("menuitem", { name: "Upload files…", exact: true }).query()).toBeNull();
    dismissContextMenu();

    state.canWrite = true;
    await readOnlyScreen.rerender(
      <FileBrowserPanel
        environmentId={ENV_ID}
        cwd="/external-host"
        projectName="host"
        hostFolder
        selectedPath={null}
        selectedPathRevealId={0}
        onOpenFile={() => {}}
        workspaceMutationId={null}
      />,
    );
    expect(page.getByRole("button", { name: "Upload to workspace" }).query()).toBeNull();
  });

  it("uploads into a folder from context menu, expands it, and refreshes only clean overwritten previews", async () => {
    using _reset = resetUploadTestState();
    const uploaded: Array<{ url: string; file: File }> = [];
    using _xhr = mockXhrUploads(uploaded);
    using _menu = { [Symbol.dispose]: () => dismissContextMenu() };
    const onRefreshSelectedFile = vi.fn();
    using refreshSpy = vi.spyOn(appAtomRegistry, "refresh");

    state.createUploadUrl.mockImplementation(async (input) => ({
      status: "ready",
      relativePath: input.relativePath,
      relativeUrl: `/api/projects/upload/token_${input.relativePath.replaceAll("/", "_")}.sig`,
      expiresAt: FIXED_EXPIRES_AT,
      replacedExisting: true,
    }));

    setProjectFileQueryData(ENV_ID, "/repo-upload", "src/dirty.ts", "unsaved local edit", "");
    using _cleanDirty = {
      [Symbol.dispose]: () => clearProjectFileQueryData(ENV_ID, "/repo-upload", "src/dirty.ts"),
    };

    await using _screen = await render(
      <FileBrowserPanel
        environmentId={ENV_ID}
        cwd="/repo-upload"
        projectName="repo"
        selectedPath="src/clean.ts"
        selectedPathRevealId={0}
        onOpenFile={() => {}}
        onRefreshSelectedFile={onRefreshSelectedFile}
        workspaceMutationId={null}
      />,
    );
    await vi.waitFor(() => expect(findTreeRow("src/")).not.toBeNull());
    await expect.element(page.getByRole("button", { name: "Upload to workspace" })).toBeVisible();

    findTreeRow("src/")!.dispatchEvent(
      new MouseEvent("contextmenu", { bubbles: true, cancelable: true, composed: true, button: 2 }),
    );
    const uploadFilesItem = page.getByRole("menuitem", { name: "Upload files…", exact: true });
    await expect.element(uploadFilesItem).toBeVisible();

    const filesInput = document.querySelector<HTMLInputElement>(
      'input[data-upload-input="files"]',
    )!;
    using clickSpy = vi.spyOn(filesInput, "click").mockImplementation(() => {});
    await userEvent.click(uploadFilesItem);
    expect(clickSpy).toHaveBeenCalledOnce();

    const cleanFile = new File(["clean next"], "clean.ts", { type: "text/plain" });
    const dirtyFile = new File(["dirty next"], "dirty.ts", { type: "text/plain" });
    await userEvent.upload(filesInput, [cleanFile, dirtyFile]);

    await vi.waitFor(() => expect(uploaded).toHaveLength(2));
    await vi.waitFor(() => expect(findTreeRow("src/")?.getAttribute("aria-expanded")).toBe("true"));
    expect(directory.load).toHaveBeenCalledWith("src", true);
    expect(onRefreshSelectedFile).toHaveBeenCalledOnce();
    expect(refreshSpy).toHaveBeenCalledWith(
      getProjectFileQueryAtom(ENV_ID, "/repo-upload", "src/clean.ts"),
    );
    expect(refreshSpy).not.toHaveBeenCalledWith(
      getProjectFileQueryAtom(ENV_ID, "/repo-upload", "src/dirty.ts"),
    );
  });

  it("handles external OS folder drops, skips .git entries, and resolves conflicts with Apply to all", async () => {
    using _reset = resetUploadTestState();
    const uploaded: Array<{ url: string; file: File }> = [];
    using _xhr = mockXhrUploads(uploaded);
    using toastSpy = vi.spyOn(toastManager, "add");

    state.createUploadUrl.mockImplementation(async (input) => {
      if ((input.conflictMode ?? "fail") === "fail") {
        return { status: "conflict", relativePath: input.relativePath };
      }
      return {
        status: "ready",
        relativePath: input.relativePath,
        relativeUrl: `/api/projects/upload/token_${input.relativePath.replaceAll("/", "_")}.sig`,
        expiresAt: FIXED_EXPIRES_AT,
        replacedExisting: input.conflictMode === "overwrite",
      };
    });

    await using _screen = await render(
      <FileBrowserPanel
        environmentId={ENV_ID}
        cwd="/repo-drop"
        projectName="repo"
        selectedPath={null}
        selectedPathRevealId={0}
        onOpenFile={() => {}}
        workspaceMutationId={null}
      />,
    );
    await vi.waitFor(() => expect(findTreeRow("src/")).not.toBeNull());
    const srcRow = findTreeRow("src/")!;

    const dragTransfer = new DataTransfer();
    dragTransfer.items.add(new File(["one"], "a.txt", { type: "text/plain" }));
    dragTransfer.items.add(new File(["two"], "b.txt", { type: "text/plain" }));
    const gitFile = new File(["[core]"], "config", { type: "text/plain" });
    Object.defineProperty(gitFile, "webkitRelativePath", { value: ".git/config" });
    dragTransfer.items.add(gitFile);

    srcRow.dispatchEvent(
      new DragEvent("dragover", {
        bubbles: true,
        cancelable: true,
        composed: true,
        dataTransfer: dragTransfer,
      }),
    );
    await expect.element(page.getByText("Drop to upload into src")).toBeVisible();

    srcRow.dispatchEvent(
      new DragEvent("drop", {
        bubbles: true,
        cancelable: true,
        composed: true,
        dataTransfer: dragTransfer,
      }),
    );

    await expect.element(page.getByText("File already exists")).toBeVisible();
    await userEvent.click(page.getByText("Apply to all remaining conflicts"));
    await userEvent.click(page.getByRole("button", { name: "Overwrite", exact: true }));

    await vi.waitFor(() => expect(uploaded).toHaveLength(2));
    expect(uploaded.map((entry) => entry.file.name).toSorted()).toEqual(["a.txt", "b.txt"]);
    await vi.waitFor(() =>
      expect(toastSpy).toHaveBeenCalledWith(
        expect.objectContaining({ title: "Skipped Git metadata" }),
      ),
    );
  });
});
