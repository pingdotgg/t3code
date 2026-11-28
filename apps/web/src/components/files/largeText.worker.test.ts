import { parseDelimitedPreview } from "@t3tools/shared/delimitedPreview";
import { expect, it, vi } from "vite-plus/test";

import {
  PREVIEW_PAGE_ROWS,
  type TextPreviewRequest,
  type TextPreviewResult,
} from "./largeTextProtocol";

async function openWorker(
  input: Omit<Extract<TextPreviewRequest, { type: "open" }>, "type">,
  onPage?: () => void,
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
          onPage?.();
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

const header = "Name, full;Role";
const first = "Doe, Jane;Engineer";
const padding = "x".repeat(400 * 1024);

it.each([
  {
    name: "literal and escaped quotes across chunks",
    parts: [`${header}\r`, `\n${first}\r\nPri"nce;"Writer\r\nand "`, '"artist"""'],
    expected: [
      ["Name, full", "Role"],
      ["Doe, Jane", "Engineer"],
      ['Pri"nce', 'Writer\r\nand "artist"'],
    ],
  },
  {
    name: "three records beyond the former sample limit",
    parts: [
      `${header}${padding}\n${first}${padding}\nPrince;Artist${padding.slice(0, 300 * 1024)}`,
      padding.slice(300 * 1024),
    ],
    expected: [
      ["Name, full", `Role${padding}`],
      ["Doe, Jane", `Engineer${padding}`],
      ["Prince", `Artist${padding}`],
    ],
  },
])("detects a streamed semicolon CSV with $name", async ({ parts, expected }) => {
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
    expect(await page(0)).toEqual(expected);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("publishes unambiguous CSV rows before requesting more data", async () => {
  const encoder = new TextEncoder();
  let pagePublished = false;
  let readBeforePage = false;
  let sent = false;
  const body = new ReadableStream(
    {
      pull(controller) {
        if (sent) {
          readBeforePage = !pagePublished;
          controller.close();
          return;
        }
        sent = true;
        controller.enqueue(encoder.encode("Name;Role\nJane;Engineer\n"));
      },
    },
    { highWaterMark: 0 },
  );
  vi.stubGlobal("fetch", async () => new Response(body));
  try {
    const page = await openWorker({ src: "/people.csv", delimiter: "," }, () => {
      pagePublished = true;
    });
    expect(readBeforePage).toBe(false);
    expect(await page(0)).toEqual([
      ["Name", "Role"],
      ["Jane", "Engineer"],
    ]);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("does not use a truncated inline CSV record to break a tie", async () => {
  try {
    const page = await openWorker({
      text: `${header}\n${first}\nPrince;Artist`,
      delimiter: ",",
      truncated: true,
    });
    expect(await page(0)).toEqual([
      ["Name", " full;Role"],
      ["Doe", " Jane;Engineer"],
      ["Prince;Artist"],
    ]);
  } finally {
    vi.unstubAllGlobals();
  }
});
