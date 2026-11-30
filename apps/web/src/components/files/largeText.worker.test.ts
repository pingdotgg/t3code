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
  let pageIndex = 0;
  let complete = false;
  const loaded = Promise.withResolvers<void>();
  vi.stubGlobal(
    "self",
    Object.assign(worker, {
      postMessage: (result: TextPreviewResult) => {
        if (result.type === "error") loaded.reject(new Error(result.code));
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
    "with a leading U+FEFF",
    `\uFEFF"header"\tvalue\n${"a\tb\n".repeat(PREVIEW_PAGE_ROWS - 1)}\uFEFF"kept"\tlast\n`,
  ],
])("pages a TSV %s the same way as parsing it whole", async (_name, text) => {
  try {
    const expected = parseDelimitedPreview(text, "\t", { stripBom: false }).rows;
    const page = await openWorker({ text, delimiter: "\t" });
    expect(await page(0)).toEqual(expected.slice(0, PREVIEW_PAGE_ROWS));
    expect(await page(1)).toEqual([['\uFEFF"kept"', "last"]]);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("strips the file signature once and keeps a literal leading U+FEFF", async () => {
  const bytes = Uint8Array.from([
    0xef,
    0xbb,
    0xbf,
    ...new TextEncoder().encode("\uFEFFid,name\r\n1,A"),
  ]);
  const expected = [
    ["\uFEFFid", "name"],
    ["1", "A"],
  ];
  vi.stubGlobal("fetch", async () => new Response(bytes));
  try {
    const fromBytes = await openWorker({ src: "/data.csv", delimiter: "," });
    expect(await fromBytes(0)).toEqual(expected);
    const fromText = await openWorker({ text: "\uFEFFid,name\r\n1,A", delimiter: "," });
    expect(await fromText(0)).toEqual(expected);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("detects a semicolon CSV streamed with quotes and line breaks across chunks", async () => {
  const parts = [
    "Name, full;Role\r",
    '\nDoe, Jane;Engineer\r\nPri"nce;"Writer\r\nand "',
    '"artist"""',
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
      ['Pri"nce', 'Writer\r\nand "artist"'],
    ]);
  } finally {
    vi.unstubAllGlobals();
  }
});

it.each([
  [1024 * 1024, ""],
  [1024 * 1024, "\n"],
  [1024 * 1024 + 1, ""],
  [1024 * 1024 + 1, "\n"],
])("limits a %i-byte TSV record ending with %j", async (length, terminator) => {
  try {
    const opened = openWorker({ text: "a".repeat(length) + terminator, delimiter: "\t" });
    if (length > 1024 * 1024) {
      await expect(opened).rejects.toThrow("text-line-too-long");
    } else {
      expect((await (await opened)(0))[0]![0]).toHaveLength(length);
    }
  } finally {
    vi.unstubAllGlobals();
  }
});
