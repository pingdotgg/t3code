import { describe, expect, it } from "vite-plus/test";
import {
  mergeSharedText,
  parseIncomingSharePayloads,
  sharedTextFromPayloads,
  shouldOpenFreshShareDraft,
} from "./incomingShareModel.ts";

describe("incomingShareModel", () => {
  it("deduplicates text and URL payloads and joins them with blank lines", () => {
    const text = sharedTextFromPayloads([
      {
        shareType: "url",
        value: "https://t3.codes",
        mimeType: "text/uri-list",
        originalName: "",
        sizeBytes: -1,
      },
      {
        shareType: "text",
        value: "  https://t3.codes  ",
        mimeType: "text/plain",
        originalName: "",
        sizeBytes: -1,
      },
      {
        shareType: "text",
        value: "Check this out",
        mimeType: "text/plain",
        originalName: "",
        sizeBytes: -1,
      },
      {
        shareType: "image",
        value: "file:///tmp/a.png",
        mimeType: "image/png",
        originalName: "a.png",
        sizeBytes: 120,
      },
    ]);
    expect(text).toBe("https://t3.codes\n\nCheck this out");
  });

  it("extracts text, media, and file payloads with a stable fingerprint", () => {
    const parsed = parseIncomingSharePayloads([
      {
        shareType: "text",
        value: "Screenshot",
        mimeType: "text/plain",
        originalName: "",
        sizeBytes: -1,
      },
      {
        shareType: "image",
        value: "file:///tmp/1.png",
        mimeType: "image/png",
        originalName: "1.png",
        sizeBytes: 42,
      },
      {
        shareType: "file",
        value: "file:///tmp/spec.pdf",
        mimeType: "application/pdf",
        originalName: "spec.pdf",
        sizeBytes: 99,
      },
    ]);
    expect(parsed).not.toBeNull();
    expect(parsed?.text).toBe("Screenshot");
    expect(parsed?.fileURLs).toEqual(["file:///tmp/1.png", "file:///tmp/spec.pdf"]);
    expect(parsed?.fingerprint).toBeTruthy();
  });

  it("returns null for empty or whitespace-only payloads", () => {
    expect(parseIncomingSharePayloads([])).toBeNull();
    expect(
      parseIncomingSharePayloads([
        {
          shareType: "text",
          value: "   ",
          mimeType: "text/plain",
          originalName: "",
          sizeBytes: -1,
        },
      ]),
    ).toBeNull();
  });

  it("merges shared text into an existing draft cleanly", () => {
    expect(mergeSharedText("", "https://t3.codes")).toBe("https://t3.codes");
    expect(mergeSharedText("Fix this bug:", "https://t3.codes")).toBe(
      "Fix this bug:\n\nhttps://t3.codes",
    );
    expect(mergeSharedText("Existing", "   ")).toBe("Existing");
  });

  it("opens a fresh draft when a share arrives while the active new chat is submitting", () => {
    expect(
      shouldOpenFreshShareDraft({
        activeRouteName: "NewChat",
        activeDraftThreadId: "thread-1",
        isSubmitting: true,
      }),
    ).toBe(true);
    expect(
      shouldOpenFreshShareDraft({
        activeRouteName: "NewChat",
        activeDraftThreadId: "thread-1",
        isSubmitting: false,
      }),
    ).toBe(false);
    expect(
      shouldOpenFreshShareDraft({
        activeRouteName: "Home",
        activeDraftThreadId: "thread-1",
        isSubmitting: false,
      }),
    ).toBe(true);
  });
});
