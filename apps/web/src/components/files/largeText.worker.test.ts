import { parseDelimitedPreview } from "@t3tools/shared/delimitedPreview";
import { expect, it, vi } from "vite-plus/test";

import {
  PREVIEW_PAGE_ROWS,
  type TextPreviewRequest,
  type TextPreviewResult,
} from "./largeTextProtocol";

async function openWorker(input: Omit<Extract<TextPreviewRequest, { type: "open" }>, "type">) {
  const worker = new EventTarget();
  let resolvePage = (_rows: string[][]) => {};
  let rejectPage = (_cause: Error) => {};
  let pageIndex = 0;
  let complete = false;
  const loaded = Promise.withResolvers<void>();
  vi.stubGlobal(
    "self",
    Object.assign(worker, {
      postMessage: (result: TextPreviewResult) => {
        if (result.type === "error") {
          loaded.reject(new Error(result.code ?? result.message));
          rejectPage(new Error(result.code ?? result.message));
        }
        if (result.type === "meta") complete = result.complete;
        if (result.type === "page") {
          if (complete) loaded.resolve();
          if (result.index === pageIndex) resolvePage(result.rows);
        }
      },
    }),
  );
  vi.resetModules();
  await import("./largeText.worker");
  worker.dispatchEvent(new MessageEvent("message", { data: { type: "open", ...input } }));
  await loaded.promise;
  return (index: number) =>
    new Promise<string[][]>((resolve, reject) => {
      pageIndex = index;
      resolvePage = resolve;
      rejectPage = reject;
      worker.dispatchEvent(new MessageEvent("message", { data: { type: "page", index } }));
    });
}

it.each([["without a file BOM", `${"a\tb\n".repeat(PREVIEW_PAGE_ROWS)}\uFEFF"kept"\tlast\n`]])(
  "pages a TSV %s the same way as parsing it whole",
  async (_name, text) => {
    try {
      const expected = parseDelimitedPreview(text, "\t").rows;
      const page = await openWorker({ text, delimiter: "\t" });
      expect(await page(0)).toEqual(expected.slice(0, PREVIEW_PAGE_ROWS));
      expect(await page(1)).toEqual([['\uFEFF"kept"', "last"]]);
    } finally {
      vi.unstubAllGlobals();
    }
  },
);

it("detects a semicolon CSV streamed with quotes and line breaks across chunks", async () => {
  const parts = [
    "\uFEFF\r",
    "\n\r",
    "\nName, full;Role\r",
    '\nDoe, Jane;Engineer\r\n\r\nPri"nce;"Writer\r\nand "',
    '"artist"""\r\n""',
  ];
  const encoder = new TextEncoder();
  const body = new ReadableStream({
    start(controller) {
      for (const part of parts) controller.enqueue(encoder.encode(part));
      controller.close();
    },
  });
  vi.stubGlobal("fetch", async () => new Response(body));
  try {
    const page = await openWorker({ src: "/people.csv", delimiter: "," });
    expect(await page(0)).toEqual([
      ["Name, full", "Role"],
      ["Doe, Jane", "Engineer"],
      [""],
      ['Pri"nce', 'Writer\r\nand "artist"'],
      [""],
    ]);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("refuses a CP949 Korean CSV instead of showing it as GB18030 Chinese", async () => {
  // "배정번호,건조 1존 OP\n" encoded as CP949, which GB18030 also accepts as Chinese.
  const bytes = new Uint8Array([
    0xb9, 0xe8, 0xc1, 0xa4, 0xb9, 0xf8, 0xc8, 0xa3, 0x2c, 0xb0, 0xc7, 0xc1, 0xb6, 0x20, 0x31, 0xc1,
    0xb8, 0x20, 0x4f, 0x50, 0x0a,
  ]);
  vi.stubGlobal("fetch", async () => new Response(bytes));
  try {
    await expect(openWorker({ src: "/repro_cp949.csv", delimiter: "," })).rejects.toThrow(
      "text-not-utf8",
    );
  } finally {
    vi.unstubAllGlobals();
  }
});
