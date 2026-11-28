import { parseDelimitedPreview } from "@t3tools/shared/delimitedPreview";
import { expect, it, vi } from "vite-plus/test";

import { PREVIEW_PAGE_ROWS, type TextPreviewResult } from "./largeTextProtocol";

async function openWorker(
  input: { text: string; delimiter: "\t" } | { src: string; delimiter: "," },
) {
  const worker = new EventTarget();
  let resolvePage = (_rows: string[][]) => {};
  let pageIndex = 0;
  let complete = false;
  const loaded = Promise.withResolvers<void>();
  vi.stubGlobal(
    "self",
    Object.assign(worker, {
      postMessage: (result: TextPreviewResult) => {
        if (result.type === "error") throw new Error(result.code);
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
    new Promise<string[][]>((resolve) => {
      pageIndex = index;
      resolvePage = resolve;
      worker.dispatchEvent(new MessageEvent("message", { data: { type: "page", index } }));
    });
}

it.each([
  ["without a file BOM", `${"a\tb\n".repeat(PREVIEW_PAGE_ROWS)}\uFEFF"kept"\tlast\n`],
  [
    "with a file BOM",
    `\uFEFF"header"\tvalue\n${"a\tb\n".repeat(PREVIEW_PAGE_ROWS - 1)}\uFEFF"kept"\tlast\n`,
  ],
])("pages a TSV %s the same way as parsing it whole", async (_name, text) => {
  try {
    const expected = parseDelimitedPreview(text, "\t").rows;
    const page = await openWorker({ text, delimiter: "\t" });
    expect(await page(0)).toEqual(expected.slice(0, PREVIEW_PAGE_ROWS));
    expect(await page(1)).toEqual([['\uFEFF"kept"', "last"]]);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("uses a third CSV record that arrives in a separate stream chunk", async () => {
  const encoder = new TextEncoder();
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode("Name, full;Role\r\nDoe, Jane;Engineer\r\n"));
      controller.enqueue(encoder.encode('Prince;"Writer\r\nand artist"'));
      controller.close();
    },
  });
  vi.stubGlobal("fetch", async () => new Response(body));
  try {
    const page = await openWorker({ src: "/people.csv", delimiter: "," });
    expect(await page(0)).toEqual([
      ["Name, full", "Role"],
      ["Doe, Jane", "Engineer"],
      ["Prince", "Writer\r\nand artist"],
    ]);
  } finally {
    vi.unstubAllGlobals();
  }
});
