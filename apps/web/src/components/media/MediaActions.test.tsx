import { EnvironmentId, ThreadId, type AuthSessionState } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { createElement, isValidElement, type ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  sessions: new Map<string, Pick<AuthSessionState, "authenticated" | "scopes">>(),
  mint: vi.fn(),
  download: vi.fn(),
  png: vi.fn(),
  showMenu: vi.fn(),
  openFile: vi.fn(),
  clipboard: vi.fn(),
  copyText: vi.fn(),
  menuFinished: null as (() => void) | null,
  addedToasts: [] as Array<{
    id?: string;
    type?: string;
    title?: unknown;
    timeout?: number;
  }>,
  updatedToasts: [] as Array<{ id: string; toast: unknown }>,
  closedToasts: [] as string[],
}));

vi.mock("gt-react", async (importOriginal) => {
  const gt = await importOriginal<typeof import("gt-react")>();
  return { ...gt, useMessages: () => gt.mSource };
});
vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  useCallback: <A,>(callback: A) => callback,
  useRef: <A,>(current: A) => ({ current }),
  useState: <A,>(initial: A) => [initial, () => {}],
}));
vi.mock("../../hooks/useCopyToClipboard", () => ({ writeTextToClipboard: state.copyText }));
vi.mock("../../localApi", () => ({
  readLocalApi: () => ({ contextMenu: { show: state.showMenu } }),
}));
vi.mock("../../state/assets", () => ({ assetEnvironment: { createUrl: {} } }));
vi.mock("../../state/use-atom-query-runner", () => ({ useAtomQueryRunner: () => state.mint }));
vi.mock("../../state/session", () => ({
  environmentSession: { sessionStateAtom: (environmentId: string) => environmentId },
  readPreparedConnection: () => ({ httpBaseUrl: "https://host.test" }),
}));
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: (environmentId: string) => ({
    data: state.sessions.get(environmentId) ?? null,
    error: null,
  }),
}));
vi.mock("../../rpc/atomRegistry", () => ({
  appAtomRegistry: {
    get: (environmentId: string) => {
      const session = state.sessions.get(environmentId);
      return session === undefined ? AsyncResult.initial() : AsyncResult.success(session);
    },
  },
}));
vi.mock("./mediaContent", () => ({ downloadMedia: state.download, readMediaPng: state.png }));
vi.mock("../ui/tooltip", () => ({
  Tooltip: "Tooltip",
  TooltipTrigger: "TooltipTrigger",
  TooltipPopup: "TooltipPopup",
}));
vi.mock("../ui/toast", () => ({
  stackedThreadToast: <A,>(toast: A) => toast,
  toastManager: {
    add: (toast: { id?: string; type: string }) => {
      state.addedToasts.push(toast);
      if (toast.type !== "loading") state.menuFinished?.();
      return toast.id ?? "toast";
    },
    update: (id: string, toast: unknown) => {
      state.updatedToasts.push({ id, toast });
      state.menuFinished?.();
    },
    close: (id: string) => {
      state.closedToasts.push(id);
    },
  },
}));

import { MediaActions, useMediaActions, type MediaActionSource } from "./MediaActions";

const environmentId = EnvironmentId.make("media-environment");
const threadId = ThreadId.make("media-thread");
const denied: Pick<AuthSessionState, "authenticated" | "scopes"> = {
  authenticated: true,
  scopes: [],
};

function hostSource(_tag: "workspace-file" | "media-file" = "media-file"): MediaActionSource {
  return {
    kind: "image",
    name: "image.png",
    src: null,
    asset: { environmentId, resource: { _tag, threadId, path: "/repo/image.png" } },
    reference: { kind: "file", path: "/repo/image.png", relativePath: "image.png" },
    onOpenFile: state.openFile,
  };
}

function openMenu(source: MediaActionSource) {
  const find = (node: ReactNode): ((event: unknown) => void) | undefined => {
    if (Array.isArray(node)) return node.map(find).find((handler) => handler !== undefined);
    if (!isValidElement<{ children?: ReactNode; onContextMenu?: (event: unknown) => void }>(node))
      return undefined;
    return node.props.onContextMenu ?? find(node.props.children);
  };
  const handler = find(MediaActions({ source, children: createElement("img") }));
  if (!handler) throw new Error("Media menu handler missing");
  handler({
    defaultPrevented: false,
    preventDefault() {},
    stopPropagation() {},
    currentTarget: { getBoundingClientRect: () => ({ left: 0, bottom: 0 }) },
    type: "contextmenu",
    button: 2,
    clientX: 1,
    clientY: 1,
  });
}

beforeEach(() => {
  state.sessions.clear();
  state.sessions.set(environmentId, denied);
  state.mint
    .mockReset()
    .mockResolvedValue(AsyncResult.success({ relativeUrl: "/api/assets/image.png", expiresAt: 1 }));
  state.download.mockReset().mockResolvedValue(undefined);
  state.png.mockReset().mockResolvedValue(new Blob(["png"], { type: "image/png" }));
  state.showMenu.mockReset().mockResolvedValue(null);
  state.openFile.mockReset();
  state.copyText.mockReset().mockResolvedValue(true);
  state.menuFinished = null;
  state.addedToasts.length = 0;
  state.updatedToasts.length = 0;
  state.closedToasts.length = 0;
  class TestClipboardItem {
    constructor(readonly items: Record<string, Promise<Blob>>) {}
  }
  state.clipboard.mockReset().mockImplementation(async (items: TestClipboardItem[]) => {
    await Promise.all(items.flatMap((item) => Object.values(item.items)));
  });
  vi.stubGlobal("ClipboardItem", TestClipboardItem);
  vi.stubGlobal("navigator", { clipboard: { write: state.clipboard } });
});

afterEach(() => vi.unstubAllGlobals());

it("saves the original image and copies the decoded preview", async () => {
  const { save, copyImage } = useMediaActions({
    kind: "image",
    name: "scan.tiff",
    src: "https://host.test/scan.tiff",
    copyImageSrc: "blob:decoded-preview",
  });

  await save();
  await copyImage();

  expect(state.download).toHaveBeenCalledWith("https://host.test/scan.tiff", "scan.tiff");
  expect(state.png).toHaveBeenCalledWith("blob:decoded-preview");
});

it("copies through the desktop main process, which works while the window is unfocused", async () => {
  const writeClipboardPng = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal("window", { desktopBridge: { writeClipboardPng } });
  const { copyImage } = useMediaActions({
    kind: "image",
    name: "image.png",
    src: "https://host.test/image.png",
  });

  await copyImage();

  expect(state.png).toHaveBeenCalledWith("https://host.test/image.png");
  expect(writeClipboardPng).toHaveBeenCalledWith(new TextEncoder().encode("png"));
  expect(state.clipboard).not.toHaveBeenCalled();
});

function nextMenuFinish() {
  let finish!: () => void;
  const done = new Promise<void>((resolve) => {
    finish = resolve;
  });
  state.menuFinished = finish;
  return done;
}

it("confirms image copy success without flashing a loading toast", async () => {
  vi.useFakeTimers();
  try {
    state.showMenu.mockResolvedValue("copy-image");
    const done = nextMenuFinish();
    openMenu({
      kind: "image",
      name: "image.png",
      src: "https://host.test/image.png",
    });
    await done;
    await Promise.resolve();

    expect(state.clipboard).toHaveBeenCalledTimes(1);
    expect(state.addedToasts).toEqual([
      expect.objectContaining({
        id: "copy-image-feedback",
        type: "success",
        title: "Image copied",
        timeout: 3000,
      }),
    ]);

    await vi.advanceTimersByTimeAsync(500);
    expect(state.addedToasts.some((toast) => toast.type === "loading")).toBe(false);
    expect(state.addedToasts.filter((toast) => toast.type === "success")).toHaveLength(1);
  } finally {
    vi.useRealTimers();
  }
});

it("shows the copy error and cancels the delayed loading toast", async () => {
  vi.useFakeTimers();
  try {
    state.showMenu.mockResolvedValue("copy-image");
    state.clipboard.mockRejectedValue(new Error("clipboard denied"));
    const done = nextMenuFinish();
    openMenu({
      kind: "image",
      name: "image.png",
      src: "https://host.test/image.png",
    });
    await done;
    await Promise.resolve();

    expect(state.addedToasts).toEqual([
      expect.objectContaining({ type: "error", title: "Could not copy image" }),
    ]);
    expect(state.updatedToasts).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(500);
    expect(state.addedToasts.some((toast) => toast.type === "loading")).toBe(false);
    expect(state.addedToasts.filter((toast) => toast.type === "error")).toHaveLength(1);
  } finally {
    vi.useRealTimers();
  }
});

it("an older copy cannot overwrite a newer copy's feedback", async () => {
  vi.useFakeTimers();
  try {
    state.showMenu.mockResolvedValue("copy-image");
    let resolveSlowCopy!: () => void;
    state.clipboard
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolveSlowCopy = resolve;
          }),
      )
      .mockResolvedValueOnce(undefined);

    openMenu({
      kind: "image",
      name: "image.png",
      src: "https://host.test/image.png",
    });
    await vi.advanceTimersByTimeAsync(0);

    const done = nextMenuFinish();
    openMenu({
      kind: "image",
      name: "image.png",
      src: "https://host.test/image.png",
    });
    await done;

    expect(state.addedToasts).toEqual([
      expect.objectContaining({
        id: "copy-image-feedback",
        type: "success",
        title: "Image copied",
      }),
    ]);

    await vi.advanceTimersByTimeAsync(500);
    resolveSlowCopy();
    await vi.advanceTimersByTimeAsync(500);

    expect(state.addedToasts).toHaveLength(1);
    expect(state.updatedToasts).toHaveLength(0);
  } finally {
    vi.useRealTimers();
  }
});

it("clears error details when a copy is retried after a slow failure", async () => {
  vi.useFakeTimers();
  try {
    state.showMenu.mockResolvedValue("copy-image");
    let rejectSlowCopy!: (error: Error) => void;
    state.clipboard
      .mockImplementationOnce(
        () =>
          new Promise<void>((_resolve, reject) => {
            rejectSlowCopy = reject;
          }),
      )
      .mockResolvedValueOnce(undefined);

    openMenu({
      kind: "image",
      name: "image.png",
      src: "https://host.test/image.png",
    });
    await vi.advanceTimersByTimeAsync(150);
    expect(state.addedToasts).toEqual([
      expect.objectContaining({
        id: "copy-image-feedback",
        type: "loading",
        title: "Copying image…",
      }),
    ]);

    const failed = nextMenuFinish();
    rejectSlowCopy(new Error("clipboard denied"));
    await failed;

    expect(state.addedToasts.at(-1)).toEqual(
      expect.objectContaining({
        id: "copy-image-feedback",
        type: "error",
        title: "Could not copy image",
        description: "clipboard denied",
      }),
    );

    const succeeded = nextMenuFinish();
    openMenu({
      kind: "image",
      name: "image.png",
      src: "https://host.test/image.png",
    });
    await succeeded;

    const successToast = state.addedToasts.at(-1);
    expect(successToast).toEqual(
      expect.objectContaining({
        id: "copy-image-feedback",
        type: "success",
        title: "Image copied",
        timeout: 3000,
      }),
    );
    expect(successToast).toHaveProperty("description", undefined);
    expect(successToast).toHaveProperty("data", undefined);
  } finally {
    vi.useRealTimers();
  }
});

it.each(["workspace-file"] as const)(
  "disables denied %s byte actions and prevents imperative requests",
  async (_tag) => {
    const source = hostSource(_tag);
    openMenu(source);
    expect(state.showMenu).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({ id: "save", disabled: true }),
        expect.objectContaining({ id: "copy-image", disabled: true }),
        expect.objectContaining({ id: "open-file", disabled: true }),
      ]),
      { x: 1, y: 1 },
      "mouse",
    );
    await expect(useMediaActions(source).save()).rejects.toThrow("cannot read host files");
    await expect(useMediaActions(source).copyImage()).rejects.toThrow("cannot read host files");
    expect(state.mint).not.toHaveBeenCalled();
    expect(state.download).not.toHaveBeenCalled();
    expect(state.clipboard).not.toHaveBeenCalled();
  },
);
