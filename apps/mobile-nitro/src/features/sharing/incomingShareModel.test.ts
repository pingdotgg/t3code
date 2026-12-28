import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";
import {
  incomingShareFingerprint,
  mergeSharedText,
  parseIncomingSharePayloads,
  sharedTextFromPayloads,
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

  it("reports a file that native code found too large instead of importing it", () => {
    expect(
      parseIncomingSharePayloads([
        {
          shareType: "too-large",
          value: "file:///tmp/0-video.mp4",
          mimeType: "video/mp4",
          originalName: "video.mp4",
          sizeBytes: 50 * 1024 * 1024 + 1,
        },
      ]),
    ).toMatchObject({ oversizedNames: ["video.mp4"], fileURLs: [] });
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

  it("parses targeted share IDs and distinguishes fingerprints for identical payloads sent to different targets", () => {
    const payloads = [
      {
        shareType: "url",
        value: "https://t3.codes",
        mimeType: "text/uri-list",
        originalName: "",
        sizeBytes: -1,
      },
    ];
    const untargeted = parseIncomingSharePayloads(payloads);
    const toThread = parseIncomingSharePayloads(payloads, "t3:thread:env-1:thread-1");
    const toProject = parseIncomingSharePayloads(payloads, "t3:project:env-1:proj-1");
    const fromAndroidShortcut = parseIncomingSharePayloads(
      payloads,
      "thread:/threads/env-1/thread-1",
    );

    expect(untargeted?.target).toBeNull();
    expect(toThread?.target).toEqual({
      kind: "thread",
      environmentId: EnvironmentId.make("env-1"),
      threadId: ThreadId.make("thread-1"),
    });
    expect(toProject?.target).toEqual({
      kind: "project",
      environmentId: EnvironmentId.make("env-1"),
      projectId: ProjectId.make("proj-1"),
    });
    expect(fromAndroidShortcut?.target).toEqual(toThread?.target);
    expect(toThread?.fingerprint).not.toBe(untargeted?.fingerprint);
    expect(toThread?.fingerprint).not.toBe(toProject?.fingerprint);
    expect(incomingShareFingerprint(payloads, "t3:thread:env-1:thread-1")).toBe(
      toThread?.fingerprint,
    );
  });
});
