import { describe, expect, it } from "vite-plus/test";

import {
  attachmentResponseName,
  safeFileName,
  sniffInlineImageType,
  storedMimeType,
} from "./attachmentFiles.ts";

const bytes = (...values: ReadonlyArray<number | string>) =>
  new Uint8Array(
    values.flatMap((value) =>
      typeof value === "number" ? [value] : [...value].map((char) => char.charCodeAt(0)),
    ),
  );

describe("attachment files", () => {
  it("knows the inline image types by their bytes only", () => {
    expect(sniffInlineImageType(bytes(0x89, "PNG", 0x0d, 0x0a, 0x1a, 0x0a, 0))).toBe("image/png");
    expect(sniffInlineImageType(bytes(0xff, 0xd8, 0xff, 0xe0))).toBe("image/jpeg");
    expect(sniffInlineImageType(bytes("GIF89a"))).toBe("image/gif");
    expect(sniffInlineImageType(bytes("RIFF", 0, 0, 0, 0, "WEBP"))).toBe("image/webp");
    expect(sniffInlineImageType(bytes("<svg xmlns='http://www.w3.org/2000/svg'/>"))).toBeNull();
    expect(sniffInlineImageType(bytes("GIF8"))).toBeNull();
  });

  it("stores an inline image type only for real images, and keeps other labels", () => {
    expect(storedMimeType("text/plain", bytes("GIF87a"))).toBe("image/gif");
    expect(storedMimeType("image/png", bytes("<html>"))).toBe("application/octet-stream");
    expect(storedMimeType("application/pdf", bytes("%PDF-1.7"))).toBe("application/pdf");
    expect(storedMimeType("not a type", bytes("x"))).toBe("application/octet-stream");
  });

  it("keeps a file name without folders, control characters or quotes", () => {
    expect(safeFileName("C:\\Users\\me\\报告.docx")).toBe("报告.docx");
    expect(safeFileName("../../etc/passwd")).toBe("passwd");
    expect(safeFileName('a"b\u0000c.txt')).toBe("a_b_c.txt");
    expect(safeFileName("...")).toBe("file");
  });

  it("reads back the name a response gives", () => {
    expect(
      attachmentResponseName(`inline; filename="_.png"; filename*=UTF-8''%E6%88%AA%E5%9B%BE.png`),
    ).toBe("截图.png");
    expect(attachmentResponseName(undefined)).toBe("file");
    expect(attachmentResponseName("attachment; filename*=UTF-8''%E0%A4")).toBe("file");
  });
});
