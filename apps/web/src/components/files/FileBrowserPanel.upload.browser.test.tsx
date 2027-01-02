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
import { StrictMode } from "react";
import { createPortal } from "react-dom";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { toastManager } from "~/components/ui/toast";
import { PortalContainerProvider } from "~/components/ui/portal-container";
import { dismissContextMenu } from "~/contextMenuFallback";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { act, render, stubGlobal } from "../../../test/render";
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

const defaultEntries: readonly ProjectEntry[] = [
  { path: "src", kind: "directory" },
  { path: "README.md", kind: "file" },
];
const loadingDirectories: ReadonlySet<string> = new Set();
const directory: {
  entries: readonly ProjectEntry[];
  load: ReturnType<typeof vi.fn<(directoryPath: string, refresh?: boolean) => Promise<void>>>;
  refresh: ReturnType<typeof vi.fn<() => void>>;
  revalidate: ReturnType<typeof vi.fn<(directoryPath: string) => void>>;
  ready: boolean;
  error: null;
  isPending: boolean;
  loadingDirectories: ReadonlySet<string>;
} = {
  entries: defaultEntries,
  load: vi.fn(async () => {}),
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

function findTreeRow(path: string, root: ParentNode = document): HTMLElement | null {
  for (const host of root.querySelectorAll("*")) {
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
    relativeUrl: `/api/projects/upload/token_${input.relativePath.replaceAll("/", "_")}.sig`,
    expiresAt: FIXED_EXPIRES_AT,
    replacedExisting: input.conflictMode === "overwrite",
  });
  state.canWrite = true;
  state.createUploadUrl.mockImplementation(defaultCreateUploadUrl);
  state.createUploadUrl.mockClear();
  state.notifyUploadedFiles.mockClear();
  directory.entries = defaultEntries;
  directory.load.mockClear();
  directory.refresh.mockClear();
  return {
    [Symbol.dispose]: () => {
      state.canWrite = true;
      state.createUploadUrl.mockImplementation(defaultCreateUploadUrl);
      directory.entries = defaultEntries;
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

  it("highlights the target folder row, auto-expands collapsed folders on dwell, and uploads file-row drops to their parent directory", async () => {
    using _reset = resetUploadTestState();
    const uploaded: Array<{ url: string; file: File }> = [];
    using _xhr = mockXhrUploads(uploaded);
    directory.entries = [
      { path: "src", kind: "directory" },
      { path: "src/keep.ts", kind: "file" },
      { path: "src/app", kind: "directory" },
      { path: "src/app/index.ts", kind: "file" },
      { path: "README.md", kind: "file" },
    ];

    await using _screen = await render(
      <StrictMode>
        <div style={{ display: "flex", flexDirection: "column", height: 360, width: 320 }}>
          <FileBrowserPanel
            environmentId={ENV_ID}
            cwd="/repo-nested-drop"
            projectName="repo"
            selectedPath={null}
            selectedPathRevealId={0}
            onOpenFile={() => {}}
            workspaceMutationId={null}
          />
        </div>
      </StrictMode>,
    );
    await vi.waitFor(() => expect(findTreeRow("src/")).not.toBeNull());
    const srcRow = findTreeRow("src/")!;
    expect(srcRow.getAttribute("aria-expanded")).toBe("false");

    const dragTransfer = new DataTransfer();
    dragTransfer.items.add(new File(["hello"], "logo.png", { type: "image/png" }));

    srcRow.dispatchEvent(
      new DragEvent("dragover", {
        bubbles: true,
        cancelable: true,
        composed: true,
        dataTransfer: dragTransfer,
      }),
    );

    await vi.waitFor(() =>
      expect(findTreeRow("src/")?.getAttribute("data-upload-drop-target")).toBe("true"),
    );
    await vi.waitFor(
      () => expect(findTreeRow("src/")?.getAttribute("aria-expanded")).toBe("true"),
      {
        timeout: 2000,
      },
    );

    await vi.waitFor(() => expect(findTreeRow("src/app/")).not.toBeNull());
    findTreeRow("src/app/")!.dispatchEvent(
      new DragEvent("dragover", {
        bubbles: true,
        cancelable: true,
        composed: true,
        dataTransfer: dragTransfer,
      }),
    );
    await vi.waitFor(
      () => expect(findTreeRow("src/app/")?.getAttribute("aria-expanded")).toBe("true"),
      { timeout: 2000 },
    );
    await vi.waitFor(() => expect(findTreeRow("src/app/index.ts")).not.toBeNull());

    const fileRow = findTreeRow("src/app/index.ts")!;
    fileRow.dispatchEvent(
      new DragEvent("dragover", {
        bubbles: true,
        cancelable: true,
        composed: true,
        dataTransfer: dragTransfer,
      }),
    );
    await expect.element(page.getByText("Drop to upload into src/app")).toBeVisible();
    await vi.waitFor(() =>
      expect(findTreeRow("src/app/")?.getAttribute("data-upload-drop-target")).toBe("true"),
    );

    fileRow.dispatchEvent(
      new DragEvent("drop", {
        bubbles: true,
        cancelable: true,
        composed: true,
        dataTransfer: dragTransfer,
      }),
    );

    await vi.waitFor(() => expect(uploaded).toHaveLength(1));
    expect(state.createUploadUrl).toHaveBeenCalledWith(
      expect.objectContaining({ relativePath: "src/app/logo.png" }),
    );
    await vi.waitFor(() =>
      expect(findTreeRow("src/app/")?.getAttribute("data-upload-drop-target")).toBeNull(),
    );
  });

  it("opens the destination picker from toolbar, validates target paths, supports browsing and creating subfolders", async () => {
    using _reset = resetUploadTestState();
    const uploaded: Array<{ url: string; file: File }> = [];
    using _xhr = mockXhrUploads(uploaded);
    directory.entries = [
      { path: "src", kind: "directory" },
      { path: "src/keep.ts", kind: "file" },
      { path: "src/assets", kind: "directory" },
      { path: "README.md", kind: "file" },
    ];

    await using _screen = await render(
      <FileBrowserPanel
        environmentId={ENV_ID}
        cwd="/repo-picker"
        projectName="repo"
        selectedPath={null}
        selectedPathRevealId={0}
        onOpenFile={() => {}}
        workspaceMutationId={null}
      />,
    );
    await vi.waitFor(() => expect(findTreeRow("src/")).not.toBeNull());

    await userEvent.click(page.getByRole("button", { name: "Upload to workspace" }));
    await userEvent.click(page.getByRole("menuitem", { name: "Upload to folder…", exact: true }));
    await expect.element(page.getByText("Upload to workspace folder")).toBeVisible();

    const dialog = document.querySelector('[data-slot="dialog-popup"]')!;
    const dialogFilesInput = dialog.querySelector<HTMLInputElement>(
      'input[data-upload-input="files"]',
    )!;
    await userEvent.upload(
      dialogFilesInput,
      new File(["data"], "banner.svg", { type: "image/svg+xml" }),
    );

    const targetInput = page.getByLabelText("Target directory");
    const uploadButton = page.getByRole("button", { name: "Upload", exact: true });

    await userEvent.fill(targetInput, "../outside");
    await expect
      .element(page.getByText("Target directory cannot escape the workspace."))
      .toBeVisible();
    await expect.element(uploadButton).toBeDisabled();

    await userEvent.fill(targetInput, "/etc/hosts");
    await expect
      .element(page.getByText("Target directory must be a workspace-relative path."))
      .toBeVisible();
    await expect.element(uploadButton).toBeDisabled();

    await userEvent.fill(targetInput, "src/.git/hooks");
    await expect
      .element(page.getByText("Target directory cannot include a .git folder."))
      .toBeVisible();
    await expect.element(uploadButton).toBeDisabled();

    await userEvent.click(page.getByRole("button", { name: "Expand src" }));
    await userEvent.click(page.getByRole("button", { name: "assets", exact: true }));
    await expect.element(targetInput).toHaveValue("src/assets");

    await userEvent.click(page.getByRole("button", { name: "New subfolder" }));
    await userEvent.fill(page.getByLabelText("New subfolder name"), "2027");
    await userEvent.click(page.getByRole("button", { name: "Use", exact: true }));
    await expect.element(targetInput).toHaveValue("src/assets/2027");

    await userEvent.click(uploadButton);
    await vi.waitFor(() => expect(uploaded).toHaveLength(1));
    expect(state.createUploadUrl).toHaveBeenCalledWith(
      expect.objectContaining({ relativePath: "src/assets/2027/banner.svg" }),
    );
  });

  it("handles external drag-and-drop uploads inside a popped-out child window", async () => {
    using _reset = resetUploadTestState();
    const uploaded: Array<{ url: string; file: File }> = [];
    using _xhr = mockXhrUploads(uploaded);
    directory.entries = [
      { path: "src", kind: "directory" },
      { path: "src/index.ts", kind: "file" },
    ];

    const frame = document.createElement("iframe");
    frame.style.cssText = "width: 400px; height: 400px";
    document.body.append(frame);
    using _frame = { [Symbol.dispose]: () => frame.remove() };
    const popoutDoc = frame.contentDocument!;
    const popoutWin = frame.contentWindow as Window & typeof globalThis;
    const mount = popoutDoc.createElement("div");
    mount.style.cssText = "display: flex; flex-direction: column; height: 400px";
    popoutDoc.body.append(mount);

    await using _screen = await render(
      createPortal(
        <PortalContainerProvider value={mount}>
          <FileBrowserPanel
            environmentId={ENV_ID}
            cwd="/repo-popout-drop"
            projectName="repo"
            selectedPath={null}
            selectedPathRevealId={0}
            onOpenFile={() => {}}
            workspaceMutationId={null}
          />
        </PortalContainerProvider>,
        mount,
      ),
    );
    await vi.waitFor(() => expect(findTreeRow("src/", popoutDoc)).not.toBeNull());
    const srcRow = findTreeRow("src/", popoutDoc)!;

    const dragTransfer = new popoutWin.DataTransfer();
    dragTransfer.items.add(new popoutWin.File(["popout"], "popout.txt", { type: "text/plain" }));

    await act(() => {
      srcRow.dispatchEvent(
        new popoutWin.DragEvent("dragover", {
          bubbles: true,
          cancelable: true,
          composed: true,
          dataTransfer: dragTransfer,
        }),
      );
    });
    await vi.waitFor(() =>
      expect(findTreeRow("src/", popoutDoc)?.getAttribute("data-upload-drop-target")).toBe("true"),
    );

    await act(() => {
      srcRow.dispatchEvent(
        new popoutWin.DragEvent("drop", {
          bubbles: true,
          cancelable: true,
          composed: true,
          dataTransfer: dragTransfer,
        }),
      );
    });
    await vi.waitFor(() => expect(uploaded).toHaveLength(1));
    expect(state.createUploadUrl).toHaveBeenCalledWith(
      expect.objectContaining({ relativePath: "src/popout.txt" }),
    );
  });
});
