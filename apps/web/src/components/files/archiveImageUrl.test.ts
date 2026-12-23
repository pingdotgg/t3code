import { describe, expect, it, vi } from "vite-plus/test";

import { localFileUrl } from "./archiveImageUrl";

describe("localFileUrl", () => {
  it("marks undeclared UTF-8 HTML as UTF-8", async () => {
    const createObjectURL = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:test");
    const revokeObjectURL = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
    try {
      const local = await localFileUrl(
        new Blob(["<div>中文测试</div>"], { type: "text/html" }),
        "preview.html",
      );
      const previewFile = createObjectURL.mock.calls[0]?.[0] as Blob | undefined;

      expect(previewFile).toBeInstanceOf(Blob);
      expect(previewFile?.type).toBe("text/html;charset=utf-8");
      await expect(previewFile?.text()).resolves.toBe("<div>中文测试</div>");
      local.revoke();
      expect(revokeObjectURL).toHaveBeenCalledWith("blob:test");
    } finally {
      createObjectURL.mockRestore();
      revokeObjectURL.mockRestore();
    }
  });

  it("preserves HTML with an explicit encoding declaration", async () => {
    const createObjectURL = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:test");
    try {
      const file = new Blob(['<meta charset="windows-1252"><div>legacy</div>'], {
        type: "text/html",
      });

      await localFileUrl(file, "preview.html");

      expect(createObjectURL).toHaveBeenCalledWith(file);
    } finally {
      createObjectURL.mockRestore();
    }
  });

  it("does not treat an http-equiv tag without charset as a declaration", async () => {
    const createObjectURL = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:test");
    try {
      const file = new Blob(
        ['<meta http-equiv="content-type" content="text/html"><div>中文测试</div>'],
        {
          type: "text/html",
        },
      );

      await localFileUrl(file, "preview.html");

      const previewFile = createObjectURL.mock.calls[0]?.[0] as Blob | undefined;
      expect(previewFile?.type).toBe("text/html;charset=utf-8");
    } finally {
      createObjectURL.mockRestore();
    }
  });

  it("ignores encoding text inside comments", async () => {
    const createObjectURL = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:test");
    try {
      const file = new Blob(["<!-- <meta charset=gbk> --><div>中文测试</div>"], {
        type: "text/html",
      });

      await localFileUrl(file, "preview.html");

      const previewFile = createObjectURL.mock.calls[0]?.[0] as Blob | undefined;
      expect(previewFile?.type).toBe("text/html;charset=utf-8");
    } finally {
      createObjectURL.mockRestore();
    }
  });

  it("accepts a UTF-8 character split at the scan boundary", async () => {
    const createObjectURL = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:test");
    try {
      const file = new Blob(["a".repeat(65_535) + "中文测试"], { type: "text/html" });

      await localFileUrl(file, "preview.html");

      const previewFile = createObjectURL.mock.calls[0]?.[0] as Blob | undefined;
      expect(previewFile?.type).toBe("text/html;charset=utf-8");
    } finally {
      createObjectURL.mockRestore();
    }
  });

  it("rejects a truncated UTF-8 sequence at the end of a complete file", async () => {
    const createObjectURL = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:test");
    try {
      const file = new Blob([new Uint8Array([0x3c, 0x70, 0x3e, 0xc3])], { type: "text/html" });

      await localFileUrl(file, "preview.html");

      expect(createObjectURL).toHaveBeenCalledWith(file);
    } finally {
      createObjectURL.mockRestore();
    }
  });

  it("does not treat charset text in an unrelated meta value as a declaration", async () => {
    const createObjectURL = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:test");
    try {
      const file = new Blob(
        ['<meta name="description" content="charset=gbk"><div>中文测试</div>'],
        {
          type: "text/html",
        },
      );

      await localFileUrl(file, "preview.html");

      const previewFile = createObjectURL.mock.calls[0]?.[0] as Blob | undefined;
      expect(previewFile?.type).toBe("text/html;charset=utf-8");
    } finally {
      createObjectURL.mockRestore();
    }
  });

  it("does not treat a non-charset MIME parameter as an encoding", async () => {
    const createObjectURL = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:test");
    try {
      const file = new Blob(["<div>中文测试</div>"], {
        type: 'text/html; profile="charset=windows-1252"',
      });

      await localFileUrl(file, "preview.html");

      const previewFile = createObjectURL.mock.calls[0]?.[0] as Blob | undefined;
      expect(previewFile?.type).toBe("text/html;charset=utf-8");
    } finally {
      createObjectURL.mockRestore();
    }
  });
});
