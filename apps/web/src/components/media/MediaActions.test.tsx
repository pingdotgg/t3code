import { EnvironmentId, ThreadId, type AuthSessionState } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { createElement, isValidElement, type ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  sessions: new Map<string, Pick<AuthSessionState, "authenticated" | "scopes">>(),
  mint: vi.fn(),
  download: vi.fn(),
  blob: vi.fn(),
  showMenu: vi.fn(),
  openFile: vi.fn(),
  clipboard: vi.fn(),
  copyText: vi.fn(),
  menuFinished: null as (() => void) | null,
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
vi.mock("./mediaContent", () => ({
  downloadMedia: state.download,
  readMediaBlob: state.blob,
  isGifBlob: async (blob: Blob) => (await blob.text()).startsWith("GIF89a"),
  mediaBlobToPng: async () => new Blob(["png"], { type: "image/png" }),
  mediaBlobToHtml: async (blob: Blob, name: string) =>
    new Blob([`${name}:${await blob.text()}`], { type: "text/html" }),
}));
vi.mock("../ui/tooltip", () => ({
  Tooltip: "Tooltip",
  TooltipTrigger: "TooltipTrigger",
  TooltipPopup: "TooltipPopup",
}));
vi.mock("../ui/toast", () => ({
  stackedThreadToast: <A,>(toast: A) => toast,
  toastManager: {
    add: (toast: { type: string }) => {
      if (toast.type !== "loading") state.menuFinished?.();
      return "toast";
    },
    update: () => state.menuFinished?.(),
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
  state.blob.mockReset().mockResolvedValue(new Blob(["source"], { type: "image/png" }));
  state.showMenu.mockReset().mockResolvedValue(null);
  state.openFile.mockReset();
  state.copyText.mockReset().mockResolvedValue(true);
  state.menuFinished = null;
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
  expect(state.blob).toHaveBeenCalledWith("blob:decoded-preview");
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

  expect(state.blob).toHaveBeenCalledWith("https://host.test/image.png");
  expect(writeClipboardPng).toHaveBeenCalledWith(new TextEncoder().encode("png"));
  expect(state.clipboard).not.toHaveBeenCalled();
});

it("hands a GIF's own bytes to the desktop shell, and only a still to a shell that predates them", async () => {
  state.blob.mockResolvedValue(new Blob(["GIF89a-frames"], { type: "image/gif" }));
  const writeClipboardPng = vi.fn().mockResolvedValue(undefined);
  const writeClipboardGif = vi.fn().mockResolvedValue(undefined);
  const source = { kind: "image", name: "party.gif", src: "https://host.test/party.gif" } as const;

  vi.stubGlobal("window", { desktopBridge: { writeClipboardPng, writeClipboardGif } });
  await useMediaActions(source).copyImage();
  expect(writeClipboardGif).toHaveBeenCalledWith({
    gif: new TextEncoder().encode("GIF89a-frames"),
    png: new TextEncoder().encode("png"),
    fileName: "party.gif",
  });
  expect(writeClipboardPng).not.toHaveBeenCalled();

  vi.stubGlobal("window", { desktopBridge: { writeClipboardPng } });
  await useMediaActions(source).copyImage();
  expect(writeClipboardPng).toHaveBeenCalledWith(new TextEncoder().encode("png"));
});

it("puts a GIF's own bytes in a browser copy's markup, whatever its URL is called", async () => {
  // GitHub serves pull request images from URLs with no extension.
  const src = "https://github.com/user-attachments/assets/0b9c3a52";
  const copiedMarkup = async (bytes: string) => {
    state.clipboard.mockClear();
    state.blob.mockResolvedValue(new Blob([bytes], { type: "application/octet-stream" }));
    await useMediaActions({ kind: "image", name: "demo", src }).copyImage();
    const item = state.clipboard.mock.calls[0]![0][0] as { items: Record<string, Promise<Blob>> };
    expect(Object.keys(item.items)).toEqual(["image/png", "text/html"]);
    return (await item.items["text/html"]!).text();
  };

  expect(await copiedMarkup("GIF89a-frames")).toBe("demo:GIF89a-frames");
  expect(await copiedMarkup("not-a-gif")).toBe("demo:png");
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
