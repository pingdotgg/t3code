import { describe, expect, it } from "vite-plus/test";

import { readPastedTable } from "./composer-table-clipboard";

describe("spreadsheet clipboard", () => {
  it("keeps Chinese cells, empty columns, merged cells and image destinations", () => {
    const result = readPastedTable(
      "",
      `<meta charset="utf-8"><table>
      <tr><td>功能模块</td><td>描述</td><td>截图</td><td>状态</td></tr>
      <tr><td rowspan="2">工单</td><td>A | B</td><td><img src="https://example.com/shot.png"></td><td>处理中</td></tr>
      <tr><td colspan="2">下一步</td><td>完成</td></tr></table>`,
    );
    expect(result?.text).toBe(
      "| 功能模块 | 描述 | 截图 | 状态 |\n| --- | --- | --- | --- |\n| 工单 | A \\| B | [image](https://example.com/shot.png) | 处理中 |\n|  | 下一步 |  | 完成 |",
    );
    expect(result?.images).toEqual([]);
  });

  it("extracts embedded image bytes once and keeps their filename in each cell", async () => {
    const src = "data:image/png;base64,aGVsbG8=";
    const result = readPastedTable(
      "",
      `<table><tr><td>图片</td></tr><tr><td><img src="${src}"><img src="${src}"></td></tr></table>`,
    );
    expect(result?.images).toHaveLength(1);
    expect(await result?.images[0]?.text()).toBe("hello");
    expect(result?.text).toContain("image (clipboard-image-1.png)image (clipboard-image-1.png)");
    expect(result?.text).not.toContain("base64");
  });

  it("preserves quoted TSV cells and declines ragged text or oversized spans", () => {
    expect(readPastedTable('Name\tNotes\nAlice\t"one\ttwo"\n', "")?.text).toContain(
      "| Alice | one\ttwo |",
    );
    expect(readPastedTable("a\tb\nc", "")).toBeNull();
    expect(readPastedTable("", '<table><tr><td colspan="99999999">x</td></tr></table>')).toBeNull();
  });

  it("discards executable markup, unsafe links and copied app metadata", () => {
    const result = readPastedTable(
      "",
      '<table><tr><td data-markdown-copy="injected"><script>bad()</script><a href="javascript:bad()">safe</a><img src="file:///secret" alt="photo"></td></tr></table>',
    );
    expect(result?.text).toContain("safephoto");
    expect(result?.text).not.toMatch(/bad|injected|file:|script/);
  });
});
