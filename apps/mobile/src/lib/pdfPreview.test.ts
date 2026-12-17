import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  download: vi.fn(),
  dispose: vi.fn(),
  read: vi.fn(),
  close: vi.fn(),
}));
vi.mock("./attachmentDownload", () => ({ downloadAttachmentForPreview: mocks.download }));
vi.mock("expo-file-system", () => ({
  File: class {
    open() {
      return { readBytes: mocks.read, close: mocks.close };
    }
  },
  FileMode: { ReadOnly: "r" },
}));

import { isPdfPreviewUri, pdfLinkUrl, preparePdfPreview } from "./pdfPreview";

beforeEach(() => {
  vi.resetAllMocks();
  mocks.download.mockResolvedValue({ uri: "file:///cache/preview.pdf", dispose: mocks.dispose });
  mocks.read.mockResolvedValue(new TextEncoder().encode("%PDF-"));
});

describe("PDF navigation", () => {
  it.each(["javascript:alert(1)", "file:///private/a.pdf"])(
    "ignores unsupported or invalid PDF links: %s",
    (href) => {
      expect(pdfLinkUrl(href, "https://environment.test/a.pdf")).toBeNull();
    },
  );

  it("recognizes signed PDF links with queries and page fragments", () => {
    expect(
      isPdfPreviewUri("https://environment.test/api/assets/token/Syllabus.PDF?x=1#page=8"),
    ).toBe(true);
    expect(isPdfPreviewUri("file:///local/document.pdf")).toBe(true);
    expect(isPdfPreviewUri("https://environment.test/index.html?file=syllabus.pdf")).toBe(false);
    expect(isPdfPreviewUri("invalid")).toBe(false);
  });
});

describe("preparing native PDFs", () => {
  it("downloads from the selected environment without sending the page fragment", async () => {
    const signal = new AbortController().signal;
    const result = await preparePdfPreview("https://remote.test/a.pdf?token=secret#page=8", signal);
    expect(mocks.download).toHaveBeenCalledWith({
      url: "https://remote.test/a.pdf?token=secret",
      attachment: { name: "preview.pdf", mimeType: "application/pdf" },
      signal,
    });
    expect(result?.uri).toBe("file:///cache/preview.pdf");
    expect(mocks.close).toHaveBeenCalledOnce();
    expect(mocks.dispose).not.toHaveBeenCalled();
    result?.dispose();
    expect(mocks.dispose).toHaveBeenCalledOnce();
  });

  it("opens local files without downloading or deleting the caller's file", async () => {
    const result = await preparePdfPreview(
      "file:///draft.pdf#page=3",
      new AbortController().signal,
    );
    expect(result?.uri).toBe("file:///draft.pdf");
    result?.dispose();
    expect(mocks.download).not.toHaveBeenCalled();
    expect(mocks.dispose).not.toHaveBeenCalled();
  });
});
