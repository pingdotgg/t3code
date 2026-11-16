import { parseDelimitedPreview } from "@t2code/shared/delimitedPreview";
import { expect, it, vi } from "vite-plus/test";

import { PREVIEW_PAGE_ROWS, type TextPreviewRequest, type TextPreviewResult } from "./largeTextProtocol";

async function openWorker(input: Omit<Extract<TextPreviewRequest, { type: "open" }>, "type">) {
  const worker = new EventTarget();
  let resolvePage = (_rows: string[][]) => {};
  let rejectPage = (_cause: Error) => {};
  let pageIndex = 0;
  let complete = false;
  let columns = 0;
  const loaded = Promise.withResolvers<void>();
  vi.stubGlobal(
    "self",
    Object.assign(worker, {
      postMessage: (result: TextPreviewResult) => {
        if (result.type === "error") {
          loaded.reject(new Error(result.code ?? result.message));
          rejectPage(new Error(result.code ?? result.message));
        }
        if (result.type === "meta") {
          complete = result.complete;
          columns = result.columns;
        }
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
  return Object.assign(
    (index: number) =>
      new Promise<string[][]>((resolve, reject) => {
        pageIndex = index;
        resolvePage = resolve;
        rejectPage = reject;
        worker.dispatchEvent(new MessageEvent("message", { data: { type: "page", index } }));
      }),
    { columns },
  );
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

it("honors a sep=; directive after leading blank lines in a streamed CSV", async () => {
  const encoder = new TextEncoder();
  const body = new ReadableStream({
    start(controller) {
      for (const part of ["\uFEFF\r\n", "\nsep=;\na,b,c\n1,2,3\n"])
        controller.enqueue(encoder.encode(part));
      controller.close();
    },
  });
  vi.stubGlobal("fetch", async () => new Response(body));
  try {
    const page = await openWorker({ src: "/sep.csv", delimiter: "," });
    expect(await page(0)).toEqual([["sep=", ""], ["a,b,c"], ["1,2,3"]]);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("indexes UTF-16 CSV rows across split code units and checks the original download size", async () => {
  const text = "\uFEFF\uFEFFname,value\n" + "中文,内容\n".repeat(80);
  const utf16 = new Uint8Array(text.length * 2);
  const view = new DataView(utf16.buffer);
  for (let i = 0; i < text.length; i++) view.setUint16(i * 2, text.charCodeAt(i));
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(utf16.subarray(0, 1));
      controller.enqueue(utf16.subarray(1, 513));
      controller.enqueue(utf16.subarray(513));
      controller.close();
    },
  });
  vi.stubGlobal(
    "fetch",
    async () => new Response(body, { headers: { "Content-Length": String(utf16.length) } }),
  );
  try {
    const page = await openWorker({ src: "/utf16.csv", delimiter: "," });
    expect((await page(0))[0]).toEqual(["\uFEFFname", "value"]);
    expect((await page(2)).at(-1)).toEqual(["中文", "内容"]);
  } finally {
    vi.unstubAllGlobals();
  }
});

it.each([
  ["unpaired surrogate", [0xff, 0xfe, 0, 0xdc]],
  ["incomplete final code unit", [0xfe, 0xff, 0]],
] as const)("reports a preview error for UTF-16 with an %s", async (_, bytes) => {
  vi.stubGlobal("fetch", async () => new Response(new Uint8Array(bytes)));
  try {
    await expect(openWorker({ src: "/broken.txt", delimiter: null })).rejects.toThrow(
      "text-not-utf8",
    );
  } finally {
    vi.unstubAllGlobals();
  }
});

it("shows a CP949 CSV as Korean instead of GB18030 Chinese", async () => {
  // "배정번호,건조 1존 OP\n102410,75.6648\n" encoded as CP949.
  const cp949 = new Uint8Array([
    0xb9, 0xe8, 0xc1, 0xa4, 0xb9, 0xf8, 0xc8, 0xa3, 0x2c, 0xb0, 0xc7, 0xc1, 0xb6, 0x20, 0x31, 0xc1,
    0xb8, 0x20, 0x4f, 0x50, 0x0a, 0x31, 0x30, 0x32, 0x34, 0x31, 0x30, 0x2c, 0x37, 0x35, 0x2e, 0x36,
    0x36, 0x34, 0x38, 0x0a,
  ]);
  vi.stubGlobal("fetch", async () => new Response(new Blob([cp949])));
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

const gbk = new Uint8Array([0xd6, 0xd0, 0xce, 0xc4]);

it.each([
  [
    "a GBK CSV",
    ",",
    ["Name,Status\n", "Other,x\n".repeat(PREVIEW_PAGE_ROWS - 1), gbk, ",Done\n"],
    1,
    ["中文", "Done"],
  ],
  [
    "a GBK TSV whose first field looks like a partial BOM",
    "\t",
    ["\n", new Uint8Array([0xbb, 0xbf]), "\nx\n"],
    0,
    ["豢"],
  ],
] as const)(
  "pages %s the same way as a small GBK preview",
  async (_name, delimiter, parts, index, row) => {
    vi.stubGlobal("fetch", async () => new Response(new Blob([...parts])));
    try {
      const page = await openWorker({ src: "/export.csv", delimiter });
      expect((await page(index))[0]).toEqual(row);
    } finally {
      vi.unstubAllGlobals();
    }
  },
);

it("replaces a page sent as UTF-8 once a later chunk shows the file is GBK", async () => {
  const later = Promise.withResolvers<void>();
  const body = new ReadableStream({
    async start(controller) {
      const encoder = new TextEncoder();
      controller.enqueue(
        new Uint8Array([...encoder.encode("a\n".repeat(PREVIEW_PAGE_ROWS)), 0xc2, 0xa9, 10]),
      );
      await later.promise;
      controller.enqueue(new Uint8Array([...gbk, 10]));
      controller.close();
    },
  });
  vi.stubGlobal("fetch", async () => new Response(body));
  const worker = new EventTarget();
  const pageOne: string[][][] = [];
  const done = Promise.withResolvers<void>();
  let complete = false;
  vi.stubGlobal(
    "self",
    Object.assign(worker, {
      postMessage: (result: TextPreviewResult) => {
        if (result.type === "error") done.reject(new Error(result.code ?? result.message));
        if (result.type === "meta") {
          complete = result.complete;
          if (!complete && pageOne.length === 0)
            worker.dispatchEvent(new MessageEvent("message", { data: { type: "page", index: 1 } }));
        }
        if (result.type === "page" && result.index === 1) {
          pageOne.push(result.rows);
          later.resolve();
        }
        if (result.type === "page" && complete) done.resolve();
      },
    }),
  );
  try {
    vi.resetModules();
    await import("./largeText.worker");
    worker.dispatchEvent(
      new MessageEvent("message", { data: { type: "open", src: "/export.tsv", delimiter: null } }),
    );
    await done.promise;
    expect(pageOne.at(-1)?.[0]).toEqual([
      new TextDecoder("gb18030").decode(new Uint8Array([0xc2, 0xa9])),
    ]);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("pages plain text with a BOM, lone CRs and control bytes the same way as splitting it whole", async () => {
  const lines = `${"a\rb\nc\r\nd\te\n".repeat(PREVIEW_PAGE_ROWS)}last`;
  try {
    const page = await openWorker({ text: `\uFEFF${lines}`, delimiter: null });
    const expected = lines.split(/\r\n|\n|\r/).map((line) => [line]);
    expect(await page(0)).toEqual(expected.slice(0, PREVIEW_PAGE_ROWS));
    expect(await page(1)).toEqual(expected.slice(PREVIEW_PAGE_ROWS, PREVIEW_PAGE_ROWS * 2));
  } finally {
    vi.unstubAllGlobals();
  }
});

it("cancels the body of a rejected download", async () => {
  const cancel = vi.fn();
  const body = new ReadableStream({ cancel });
  vi.stubGlobal("fetch", async () => new Response(body, { status: 500 }));
  try {
    await expect(openWorker({ src: "/missing.txt", delimiter: null })).rejects.toThrow(
      "document-unavailable",
    );
    expect(cancel).toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});

it("indexes quoted CSV transitions across split chunks and keeps NUL vs length precedence", async () => {
  const encoder = new TextEncoder();
  const stream = (parts: Uint8Array[]) =>
    new ReadableStream({
      start: (controller) => {
        for (const part of parts) controller.enqueue(part);
        controller.close();
      },
    });
  try {
    const parts = [
      `"${"h".repeat(512)}"\n`,
      '"a"',
      '"b","c"',
      ',"d""',
      '""","e,f"\n',
      '"line',
      '\n2",',
      '"end"\n',
    ];
    vi.stubGlobal(
      "fetch",
      async () => new Response(stream(parts.map((part) => encoder.encode(part)))),
    );
    const page = await openWorker({ src: "/q.csv", delimiter: "," });
    expect(page.columns).toBe(4);
    expect(await page(0)).toEqual([
      ["h".repeat(512)],
      ['a"b', "c", 'd""', "e,f"],
      ["line\n2", "end"],
    ]);
    for (const [offset, code] of [
      [10, "text-line-too-long"],
      [1, "text-binary"],
    ] as const) {
      const body = encoder.encode(`"${"x".repeat(1024 * 1024 + offset - 1)}\0"\n`);
      vi.stubGlobal("fetch", async () => new Response(stream([body])));
      await expect(openWorker({ src: "/l.csv", delimiter: "," })).rejects.toThrow(code);
    }
  } finally {
    vi.unstubAllGlobals();
  }
});

it("indexes unquoted delimited separator runs across chunks and keeps NUL vs length precedence", async () => {
  const encoder = new TextEncoder();
  const stream = (parts: Uint8Array[]) =>
    new ReadableStream({
      start: (controller) => {
        for (const part of parts) controller.enqueue(part);
        controller.close();
      },
    });
  try {
    const csvParts = ["\uFEFF\n\na,b,c", ",d\r\n", 'e"f,g', ',"h,i",', "j\n,,\n"];
    vi.stubGlobal(
      "fetch",
      async () => new Response(stream(csvParts.map((part) => encoder.encode(part)))),
    );
    const csv = await openWorker({ src: "/u.csv", delimiter: "," });
    expect(csv.columns).toBe(4);
    expect(await csv(0)).toEqual([
      ["a", "b", "c", "d"],
      ['e"f', "g", "h,i", "j"],
      ["", "", ""],
    ]);

    const tsvParts = ["\uFEFFa\tb", "\t\tc\n", "\t\t", 'd\t"e\tf"\n', 'x"y\tz\n'];
    vi.stubGlobal(
      "fetch",
      async () => new Response(stream(tsvParts.map((part) => encoder.encode(part)))),
    );
    const tsv = await openWorker({ src: "/u.tsv", delimiter: "\t" });
    expect(tsv.columns).toBe(4);
    expect(await tsv(0)).toEqual([
      ["a", "b", "", "c"],
      ["", "", "d", "e\tf"],
      ['x"y', "z"],
    ]);

    for (const [delimiter, sep] of [
      [",", ","],
      ["\t", "\t"],
    ] as const) {
      for (const [offset, code] of [
        [2, "text-line-too-long"],
        [1, "text-binary"],
      ] as const) {
        const body = encoder.encode(`${"x".repeat(1024 * 1024 + offset - 1)}${sep}\0\n`);
        vi.stubGlobal("fetch", async () => new Response(stream([body])));
        await expect(openWorker({ src: "/u-limit", delimiter })).rejects.toThrow(code);
      }
    }
  } finally {
    vi.unstubAllGlobals();
  }
});
