import { EnvironmentId } from "@t3tools/contracts";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const queries = vi.hoisted(() => [] as { cwd: string | null; searchQuery: string }[]);
const accessState = vi.hoisted(() => ({ canWriteFiles: true }));
const renderedMenus = vi.hoisted(() => [] as unknown[]);
const renderedUploadDirs = vi.hoisted(() => [] as unknown[]);

vi.mock("@t3tools/client-runtime/state/filesystem", () => ({
  resolveFilesystemReadAccess: () => ({ canReadFiles: true, isPending: false }),
  resolveFilesystemWriteAccess: (input: { session?: { canWrite?: boolean } | null }) => ({
    canWriteFiles: input.session?.canWrite ?? accessState.canWriteFiles,
  }),
}));
vi.mock("../../state/session", () => ({
  environmentSession: {
    sessionStateAtom: () => null,
    preparedConnectionValueAtom: () => null,
  },
  readEnvironmentScope: () => accessState.canWriteFiles,
}));
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: () => ({ data: { canWrite: accessState.canWriteFiles }, error: null }),
}));
vi.mock("../../state/presentation", () => ({
  useEnvironmentConnection: () => ({ isReady: true, connection: null }),
  useEnvironmentPresentation: () => ({ isReady: true, presentation: null }),
}));
vi.mock("../settings/appearance/AppearancePreferencesProvider", () => ({
  useAppearancePreferences: () => ({ themeAppearance: "dark" }),
}));
vi.mock("../../components/ui/Dialog", () => ({
  alert: () => {},
}));
vi.mock("../../lib/composerImages", () => ({
  removeTemporaryCapture: () => Promise.resolve(),
}));
vi.mock("../../state/atom-registry", () => ({
  appAtomRegistry: { get: () => null, refresh: () => {} },
}));
vi.mock("../../state/projects", () => ({
  projectEnvironment: {
    createUploadUrl: {},
    notifyUploadedFiles: {},
    readFile: () => ({}),
  },
}));
vi.mock("../../state/server", () => ({
  serverEnvironment: { configValueAtom: () => null },
}));
vi.mock("./WorkspaceUploadOverlay", () => ({
  buildWorkspaceUploadMenu: (_gt: unknown, actions: unknown) => ({ id: "upload", actions }),
  expandUploadedTargetDirectories: () => {},
  MobileUploadConflictSheet: () => null,
  MobileUploadProgressBanner: () => null,
}));
vi.mock("./preload-workspace-file", () => ({ preloadWorkspaceFileContents: () => {} }));
vi.mock("./FileTreeBrowser", () => ({
  FileTreeBrowser: (props: { onUploadToDirectory?: unknown }) => {
    renderedUploadDirs.push(props.onUploadToDirectory);
    return null;
  },
}));
vi.mock("./useFileTreeEntries", () => ({
  useFileTreeEntries: (input: { cwd: string | null; searchQuery: string }) => {
    queries.push({ cwd: input.cwd, searchQuery: input.searchQuery });
    return {
      refresh: () => {},
      selectPath: () => {},
      setExpandedPaths: () => {},
      loadDirectory: () => {},
    };
  },
}));
vi.mock("../../components/ui/SheetPane", () => ({
  SheetPane: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("../../components/ui/ScreenContent", () => ({
  ScreenContent: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("../../components/ui/AppBar", () => ({
  AppBar: (props: {
    search: { value: string; onChangeText: (value: string) => void };
    menus?: unknown;
  }) => {
    renderedMenus.push(props.menus);
    return (
      <input
        value={props.search.value}
        onChange={(event) => props.search.onChangeText(event.target.value)}
      />
    );
  },
}));

import { ThreadFileNavigatorPane } from "./thread-file-navigator-pane";

it("starts unfiltered when the mounted pane switches to another workspace", () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const render = (cwd: string, uploadRootCwd?: string | null) =>
    act(() =>
      root.render(
        <ThreadFileNavigatorPane
          cwd={cwd}
          {...(uploadRootCwd !== undefined ? { uploadRootCwd } : {})}
          environmentId={EnvironmentId.make("env")}
          projectName="Files"
          selectedPath={null}
          onSelectFile={() => {}}
        />,
      ),
    );
  try {
    render("/first");
    const input = container.querySelector("input")!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        input,
        "alpha",
      );
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(queries.at(-1)).toEqual({ cwd: "/first", searchQuery: "alpha" });

    render("/second");
    expect(queries.at(-1)).toEqual({ cwd: "/second", searchQuery: "" });
    expect(container.querySelector("input")!.value).toBe("");
    expect(Array.isArray(renderedMenus.at(-1))).toBe(true);
    expect(renderedUploadDirs.at(-1)).toBeDefined();

    render("/external-dir", null);
    expect(renderedMenus.at(-1)).toBeUndefined();
    expect(renderedUploadDirs.at(-1)).toBeUndefined();

    accessState.canWriteFiles = false;
    render("/readonly");
    expect(renderedMenus.at(-1)).toBeUndefined();
    expect(renderedUploadDirs.at(-1)).toBeUndefined();
  } finally {
    accessState.canWriteFiles = true;
    act(() => root.unmount());
    container.remove();
  }
});
