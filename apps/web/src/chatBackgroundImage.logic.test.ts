import { describe, expect, it, vi } from "vite-plus/test";

import {
  CHAT_BACKGROUND_MAX_BYTES,
  validateChatBackgroundFile,
  verifyChatBackgroundDecodes,
} from "./chatBackgroundImage.logic";

describe("validateChatBackgroundFile", () => {
  it("accepts PNG, JPEG, and WebP files up to 15 MB", () => {
    expect(validateChatBackgroundFile({ type: "image/png", size: 1024 })).toBeNull();
    expect(validateChatBackgroundFile({ type: "image/jpeg", size: 2048 })).toBeNull();
    expect(
      validateChatBackgroundFile({ type: "image/webp", size: CHAT_BACKGROUND_MAX_BYTES }),
    ).toBeNull();
  });

  it("rejects unsupported MIME types, oversized files, and empty files", () => {
    expect(validateChatBackgroundFile({ type: "image/gif", size: 1024 })).toBe("unsupported-type");
    expect(validateChatBackgroundFile({ type: "image/svg+xml", size: 512 })).toBe(
      "unsupported-type",
    );
    expect(validateChatBackgroundFile({ type: "application/pdf", size: 512 })).toBe(
      "unsupported-type",
    );
    expect(validateChatBackgroundFile({ type: "", size: 512 })).toBe("unsupported-type");
    expect(
      validateChatBackgroundFile({ type: "image/png", size: CHAT_BACKGROUND_MAX_BYTES + 1 }),
    ).toBe("too-large");
    expect(validateChatBackgroundFile({ type: "image/png", size: 0 })).toBe("decode-failed");
  });
});

describe("verifyChatBackgroundDecodes", () => {
  it("accepts decodable images and closes the decoded bitmap", async () => {
    const close = vi.fn();
    const blob = new Blob([new Uint8Array([1, 2, 3])], { type: "image/png" });
    const ok = await verifyChatBackgroundDecodes(blob, {
      createImageBitmap: async () => ({ width: 32, height: 16, close }),
    });
    expect(ok).toBe(true);
    expect(close).toHaveBeenCalledOnce();
  });

  it("rejects zero-dimension bitmaps and decode errors", async () => {
    const close = vi.fn();
    const blob = new Blob([new Uint8Array([1, 2, 3])], { type: "image/png" });
    expect(
      await verifyChatBackgroundDecodes(blob, {
        createImageBitmap: async () => ({ width: 0, height: 10, close }),
      }),
    ).toBe(false);
    expect(close).toHaveBeenCalledOnce();

    expect(
      await verifyChatBackgroundDecodes(blob, {
        createImageBitmap: async () => {
          throw new Error("corrupt image");
        },
      }),
    ).toBe(false);
  });
});
