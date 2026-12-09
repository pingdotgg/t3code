// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { ChatAttachmentId, isViewedImageAttachmentId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  chatAttachmentStableKey,
  createAttachmentId,
  createDeterministicAttachmentId,
  createViewedImageAttachmentId,
  planAttachmentClaim,
  parseThreadSegmentFromAttachmentId,
  resolveAttachmentPath,
  resolveAttachmentPathById,
  sweepStalePendingAttachments,
  threadHtmlRenderAttachmentIds,
  threadViewedImageAttachmentIds,
} from "./attachmentStore.ts";

describe("attachmentStore", () => {
  it("derives stable attachment ids for idempotent message retries", () => {
    const first = createDeterministicAttachmentId("thread-1", "message-1:0");
    const retry = createDeterministicAttachmentId("thread-1", "message-1:0");
    const next = createDeterministicAttachmentId("thread-1", "message-1:1");

    expect(first).toBe(retry);
    expect(next).not.toBe(first);
    expect(first && parseThreadSegmentFromAttachmentId(first)).toBe("thread-1");
  });

  it("gives a queued edit's new image its own id instead of an earlier image's", () => {
    const imageA = new Uint8Array([1, 2, 3]);
    const imageB = new Uint8Array([4, 5, 6]);
    const sent = createDeterministicAttachmentId(
      "thread-1",
      chatAttachmentStableKey("message-1", 0, imageA),
    );
    const retried = createDeterministicAttachmentId(
      "thread-1",
      chatAttachmentStableKey("message-1", 0, imageA),
    );
    const edited = createDeterministicAttachmentId(
      "thread-1",
      chatAttachmentStableKey("message-1", 0, imageB),
    );

    expect(retried).toBe(sent);
    expect(edited).not.toBe(sent);
  });

  it("rejects thread-owned attachments even when thread segments collide", () => {
    const attachmentsDir = NodeFS.mkdtempSync(
      NodePath.join(NodeOS.tmpdir(), "t3code-attachment-ownership-"),
    );
    try {
      const attachmentId = "a-b-00000000-0000-4000-8000-000000000003";
      NodeFS.writeFileSync(NodePath.join(attachmentsDir, `${attachmentId}.png`), "pixels");

      expect(planAttachmentClaim({ attachmentsDir, threadId: "a b", attachmentId })).toEqual({
        ok: false,
        reason: "attachment must be a pending upload",
      });
    } finally {
      NodeFS.rmSync(attachmentsDir, { recursive: true, force: true });
    }
  });

  it("removes expired pending and partial files without touching thread attachments", () => {
    const attachmentsDir = NodeFS.mkdtempSync(
      NodePath.join(NodeOS.tmpdir(), "t3code-attachment-sweep-"),
    );
    try {
      const now = 1_800_000_000_000;
      const oldTimeSeconds = (now - 2 * 24 * 60 * 60 * 1000) / 1000;
      const uuid = "00000000-0000-4000-8000-000000000002";
      const pendingPath = NodePath.join(attachmentsDir, `pending-${uuid}.png`);
      const pendingFilePath = NodePath.join(attachmentsDir, `pending-${uuid}-pdf.pdf`);
      const sidecarPath = `${pendingFilePath}.txt`;
      const threadPath = NodePath.join(attachmentsDir, `thread-1-${uuid}.png`);
      const partialPath = NodePath.join(attachmentsDir, `${uuid}.part`);
      for (const filePath of [pendingPath, pendingFilePath, sidecarPath, threadPath, partialPath]) {
        NodeFS.writeFileSync(filePath, Buffer.from("pixels"));
        NodeFS.utimesSync(filePath, oldTimeSeconds, oldTimeSeconds);
      }

      expect(sweepStalePendingAttachments({ attachmentsDir, nowMs: now })).toEqual({ deleted: 4 });
      expect(NodeFS.existsSync(pendingPath)).toBe(false);
      expect(NodeFS.existsSync(pendingFilePath)).toBe(false);
      expect(NodeFS.existsSync(sidecarPath)).toBe(false);
      expect(NodeFS.existsSync(partialPath)).toBe(false);
      expect(NodeFS.existsSync(threadPath)).toBe(true);
    } finally {
      NodeFS.rmSync(attachmentsDir, { recursive: true, force: true });
    }
  });
});

describe("threadHtmlRenderAttachmentIds", () => {
  it("returns pages this thread published and skips other threads' and failed calls", () => {
    const own = createAttachmentId("thread-a", "html")!;
    const other = createAttachmentId("thread-b", "html")!;
    const render = (attachmentId: string, extra = {}) => ({
      toolName: "mcp__t3-code__html_render",
      output: [
        {
          type: "text",
          text: JSON.stringify({ htmlRender: { attachmentId, title: "x", height: 300 }, ...extra }),
        },
      ],
    });
    expect(
      threadHtmlRenderAttachmentIds("thread-a", [
        render(own),
        render(other),
        render(createAttachmentId("thread-a", "html")!, { isError: true }),
        { toolName: "mcp__t3-code__html_preview", output: render(own).output },
      ]),
    ).toEqual([own]);
  });
});

describe("threadViewedImageAttachmentIds", () => {
  it("tags viewed-image ids, separates extensions, and scopes ownership to one thread", () => {
    const bytes = new Uint8Array([1, 2, 3, 4]);
    const ownPng = createViewedImageAttachmentId("thread-a", ".png", bytes)!;
    const ownJpg = createViewedImageAttachmentId("thread-a", ".jpg", bytes)!;
    const other = createViewedImageAttachmentId("thread-b", ".png", bytes)!;
    const regular = createAttachmentId("thread-a")!;

    expect(ownPng).not.toBe(ownJpg);
    expect(isViewedImageAttachmentId(ownPng)).toBe(true);
    expect(isViewedImageAttachmentId(regular)).toBe(false);
    expect(
      threadViewedImageAttachmentIds("thread-a", [
        { viewedImageAttachmentId: ownPng },
        { viewedImageAttachmentId: other },
        { viewedImageAttachmentId: regular },
        { viewedImageAttachmentId: undefined },
      ]),
    ).toEqual([ownPng]);

    // Reject noncanonical path spellings and 8.3 aliases so they cannot bypass `_viewed-` scope checks.
    const attachmentsDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-attach-83-"));
    try {
      NodeFS.writeFileSync(NodePath.join(attachmentsDir, `${ownPng}.png`), bytes);
      expect(resolveAttachmentPathById({ attachmentsDir, attachmentId: ownPng })).not.toBeNull();
      expect(
        resolveAttachmentPath({
          attachmentsDir,
          attachment: {
            type: "image",
            id: ChatAttachmentId.make(ownPng),
            name: "shot.png",
            mimeType: "image/png",
            sizeBytes: bytes.byteLength,
          },
        }),
      ).toBeNull();
      for (const nonCanonical of [
        `/${ownPng}`,
        `\\${ownPng}`,
        `./${ownPng}`,
        `a/../${ownPng}`,
        ` ${ownPng}`,
        "_VIEWE~1",
      ]) {
        expect(
          resolveAttachmentPathById({ attachmentsDir, attachmentId: nonCanonical }),
        ).toBeNull();
      }
    } finally {
      NodeFS.rmSync(attachmentsDir, { recursive: true, force: true });
    }
  });
});
