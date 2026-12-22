import { describe, expect, it, vi } from "vite-plus/test";

import { renderTablePng } from "./tablePng";

const MARGIN = 16;
const BACKDROP = [12, 34, 56] as const;

interface Pixels {
  readonly width: number;
  readonly height: number;
  readonly origin: DOMRect;
  /** Whether any pixel inside a viewport rect differs from the backdrop. */
  readonly hasInk: (rect: DOMRect) => boolean;
  readonly at: (x: number, y: number) => readonly number[];
  /** Alpha of the image's last pixel. */
  readonly cornerAlpha: number;
}

async function readPng(blob: Blob, table: HTMLTableElement): Promise<Pixels> {
  expect(blob.type).toBe("image/png");
  const bitmap = await createImageBitmap(blob);
  const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
  const context = canvas.getContext("2d")!;
  context.drawImage(bitmap, 0, 0);
  const { data } = context.getImageData(0, 0, bitmap.width, bitmap.height);
  const origin = table.getBoundingClientRect();
  const scale = bitmap.width / (origin.width + MARGIN * 2);
  const index = (x: number, y: number) =>
    (Math.round((y - origin.top + MARGIN) * scale) * bitmap.width +
      Math.round((x - origin.left + MARGIN) * scale)) *
    4;
  const at = (x: number, y: number) => Array.from(data.subarray(index(x, y), index(x, y) + 3));
  const hasInk = (rect: DOMRect) => {
    for (let y = rect.top; y < rect.bottom; y += 1 / scale) {
      for (let x = rect.left; x < rect.right; x += 1 / scale) {
        const pixel = at(x, y);
        if (pixel.some((channel, i) => Math.abs(channel - BACKDROP[i]!) > 24)) return true;
      }
    }
    return false;
  };
  return {
    width: bitmap.width,
    height: bitmap.height,
    origin,
    hasInk,
    at,
    cornerAlpha: data[data.length - 1]!,
  };
}

/** Mounts a table over a known backdrop; disposing removes it. */
function mountTable(cells: string, style = "") {
  const host = document.createElement("div");
  host.style.cssText = `background: rgb(${BACKDROP.join(",")}); color: white; padding: 40px; font: 14px/20px sans-serif;`;
  host.innerHTML = `<table style="border-collapse: collapse; ${style}"><tbody>${cells}</tbody></table>`;
  document.body.append(host);
  return {
    table: host.querySelector("table")!,
    [Symbol.dispose]: () => host.remove(),
  };
}

function textRects(element: Element): DOMRect[] {
  const range = document.createRange();
  range.selectNodeContents(element);
  return [...range.getClientRects()];
}

describe("renderTablePng", () => {
  it("draws the table at its layout size over the backdrop behind it", async () => {
    using mounted = mountTable(
      `<tr><td style="border-bottom: 2px solid rgb(255, 0, 0); padding: 8px">Name</td><td style="padding: 8px"></td></tr>`,
      // A fractional height, so the canvas size is rounded.
      "width: 300px; height: 40.6px",
    );
    const { table } = mounted;
    const pixels = await readPng(await renderTablePng(table), table);
    expect(pixels.width).toBe(Math.floor((pixels.origin.width + MARGIN * 2) * devicePixelRatio));
    expect(pixels.height).toBe(Math.floor((pixels.origin.height + MARGIN * 2) * devicePixelRatio));
    expect(pixels.cornerAlpha).toBe(255);

    // The margin shows the backdrop, the rule keeps its color, and the empty cell stays empty.
    expect(pixels.at(pixels.origin.left - MARGIN / 2, pixels.origin.top)).toEqual([...BACKDROP]);
    const [nameCell, emptyCell] = table.querySelectorAll("td");
    const name = nameCell!.getBoundingClientRect();
    expect(pixels.at(name.left + name.width / 2, name.bottom - 1)).toEqual([255, 0, 0]);
    expect(pixels.hasInk(textRects(nameCell!)[0]!)).toBe(true);
    const empty = emptyCell!.getBoundingClientRect();
    expect(pixels.hasInk(new DOMRect(empty.left, empty.top, empty.width, empty.height - 2))).toBe(
      false,
    );
  });

  it("draws every line of wrapped text where layout put it", async () => {
    using mounted = mountTable(
      `<tr><td style="width: 100px">alpha beta gamma delta epsilon zeta eta theta iota kappa</td><td style="padding-left: 24px">done</td></tr>`,
    );
    const { table } = mounted;
    const pixels = await readPng(await renderTablePng(table), table);
    const lines = textRects(table.querySelector("td")!);
    expect(lines.length).toBeGreaterThan(2);
    for (const line of lines) expect(pixels.hasInk(line)).toBe(true);
    // Nothing spills into the gap after the wrapped column.
    const done = table.querySelectorAll("td")[1]!.getBoundingClientRect();
    expect(pixels.hasInk(new DOMRect(done.left, done.top, 20, done.height))).toBe(false);
  });

  it("inlines stylesheet SVG fill and stroke while keeping url() gradients and defs", async () => {
    const style = document.createElement("style");
    style.textContent = [
      ".t-svg-fill { fill: rgb(217, 119, 87); stroke: rgb(217, 119, 87); }",
      ".t-svg-fill .t-detail { fill: rgb(255, 255, 255); stroke: none; }",
      ".t-svg-stroke { fill: none; stroke: rgb(80, 220, 120); stroke-width: 4; }",
    ].join("\n");
    document.head.append(style);
    using _cleanup = { [Symbol.dispose]: () => style.remove() };
    using mounted = mountTable(
      `<tr>
        <td style="padding: 8px"><svg id="pkg" fill="none" class="t-svg-fill" width="24" height="24" viewBox="0 0 24 24"><defs><linearGradient id="t-grad"><stop offset="0%" stop-color="rgb(40, 120, 255)"/><stop offset="100%" stop-color="rgb(40, 120, 255)"/></linearGradient></defs><rect x="0" y="0" width="8" height="24"/><rect class="t-detail" x="8" y="0" width="8" height="24"/><rect fill="url(#t-grad)" x="16" y="0" width="8" height="24"/></svg></td>
        <td style="padding: 8px"><svg id="use-svg" class="t-svg-fill" width="24" height="24" viewBox="0 0 24 24"><defs><rect id="t-u" width="24" height="24"/></defs><use href="#t-u" fill="rgb(80, 160, 255)"/></svg></td>
        <td style="padding: 8px"><svg id="line-svg" class="t-svg-stroke" width="24" height="24" viewBox="0 0 24 24"><line x1="0" y1="12" x2="24" y2="12"/></svg></td>
      </tr>`,
    );
    const { table } = mounted;
    const pixels = await readPng(await renderTablePng(table), table);
    const pkg = document.getElementById("pkg")!.getBoundingClientRect();
    const useSvg = document.getElementById("use-svg")!.getBoundingClientRect();
    const lineSvg = document.getElementById("line-svg")!.getBoundingClientRect();
    expect(pixels.at(pkg.left + 4, pkg.top + 12)).toEqual([217, 119, 87]);
    expect(pixels.at(pkg.left + 12, pkg.top + 12)).toEqual([255, 255, 255]);
    expect(pixels.at(pkg.left + 20, pkg.top + 12)).toEqual([40, 120, 255]);
    expect(pixels.at(useSvg.left + 12, useSvg.top + 12)).toEqual([80, 160, 255]);
    expect(pixels.at(lineSvg.left + 12, lineSvg.top + 12)).toEqual([80, 220, 120]);
  });

  it("preserves color-scheme and custom properties on external sprite icons", async () => {
    const style = document.createElement("style");
    style.textContent = [
      ".t-sprite-use-a { --document-icon-stroke: rgb(180, 110, 255); }",
      ".t-sprite-use-b { --document-icon-stroke: rgb(255, 190, 60); }",
    ].join("\n");
    const sprite = document.createElement("div");
    sprite.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" width="0" height="0" aria-hidden="true">
      <symbol id="t-ext-dark" viewBox="0 0 24 24"><rect width="24" height="24" style="fill: light-dark(rgb(255, 40, 40), rgb(40, 200, 255))"/></symbol>
      <symbol id="t-ext-var" viewBox="0 0 24 24"><rect width="24" height="24" style="fill: var(--document-icon-stroke, light-dark(rgb(220, 40, 40), rgb(255, 120, 80)))"/></symbol>
    </svg>`;
    document.head.append(style);
    document.body.append(sprite);
    using _cleanup = {
      [Symbol.dispose]: () => {
        style.remove();
        sprite.remove();
      },
    };
    using mounted = mountTable(
      `<tr style="color-scheme: dark">
        <td style="padding: 8px"><svg id="ext-dark" width="24" height="24" viewBox="0 0 24 24"><use href="#t-ext-dark"/></svg></td>
        <td style="padding: 8px"><div style="--custom-chip-stroke: rgb(90, 220, 140); --document-icon-stroke: var(--custom-chip-stroke)"><svg id="ext-chain" width="24" height="24" viewBox="0 0 24 24"><use href="#t-ext-var"/></svg></div></td>
        <td style="padding: 8px"><svg id="ext-use-rule" width="24" height="24" viewBox="0 0 24 24"><use class="t-sprite-use-a" href="#t-ext-var" x="0" y="0" width="12" height="24"/><use class="t-sprite-use-b" href="#t-ext-var" x="12" y="0" width="12" height="24"/></svg></td>
      </tr>`,
    );
    const { table } = mounted;
    const pixels = await readPng(await renderTablePng(table), table);
    const darkSvg = document.getElementById("ext-dark")!.getBoundingClientRect();
    const chainSvg = document.getElementById("ext-chain")!.getBoundingClientRect();
    const useRuleSvg = document.getElementById("ext-use-rule")!.getBoundingClientRect();
    expect(pixels.at(darkSvg.left + 12, darkSvg.top + 12)).toEqual([40, 200, 255]);
    expect(pixels.at(chainSvg.left + 12, chainSvg.top + 12)).toEqual([90, 220, 140]);
    expect(pixels.at(useRuleSvg.left + 6, useRuleSvg.top + 12)).toEqual([180, 110, 255]);
    expect(pixels.at(useRuleSvg.left + 18, useRuleSvg.top + 12)).toEqual([255, 190, 60]);
  });

  it("draws bullet, ordered, nested, padded, clipped, and RTL list markers while skipping list-style: none", async () => {
    using mounted = mountTable(
      `<tr>
        <td style="padding: 8px; vertical-align: top">
          <ul style="margin: 0; padding-left: 24px; list-style-type: disc">
            <li id="li-disc">Disc
              <ul style="margin: 0; padding-left: 24px; list-style-type: circle">
                <li id="li-circle">Circle
                  <ul style="margin: 0; padding-left: 24px; list-style-type: square">
                    <li id="li-square">Square</li>
                  </ul>
                </li>
              </ul>
            </li>
            <li id="li-padded" style="padding-left: 12px; border-left: 2px solid rgb(255, 0, 0)">Pad</li>
            <li id="li-clipped" style="overflow: hidden">Clip</li>
            <li id="li-br"><br>Second</li>
            <li id="li-none" style="list-style-type: none">None</li>
          </ul>
          <ol start="3" style="margin: 4px 0 0; padding-left: 28px; list-style-type: decimal">
            <li id="li-start">Third</li>
            <li style="opacity: 0">Hidden</li>
            <li id="li-after-hidden">Fifth</li>
            <li id="li-value" value="8">Eighth
              <ol style="margin: 0; padding-left: 24px; list-style-type: lower-alpha">
                <li id="li-alpha">Alpha</li>
              </ol>
            </li>
            <details><summary id="sum">Toggle</summary>Body</details>
            <li id="li-after-sum">Ninth</li>
          </ol>
        </td>
        <td dir="rtl" style="padding: 8px; vertical-align: top; min-width: 90px">
          <ol start="3" style="margin: 0; padding-inline-start: 28px; list-style-type: decimal">
            <li id="li-rtl">أول</li>
          </ol>
        </td>
      </tr>`,
    );
    const { table } = mounted;
    const drawn: string[] = [];
    const proto = OffscreenCanvasRenderingContext2D.prototype;
    const realFillText = proto.fillText;
    const fillSpy = vi.spyOn(proto, "fillText").mockImplementation(function (
      this: OffscreenCanvasRenderingContext2D,
      text: string,
      x: number,
      y: number,
      maxWidth?: number,
    ) {
      drawn.push(`${this.direction}:${text}`);
      return realFillText.call(this, text, x, y, maxWidth);
    });
    let pixels: Pixels;
    try {
      pixels = await readPng(await renderTablePng(table), table);
    } finally {
      fillSpy.mockRestore();
    }
    const gutter = (id: string, side: "left" | "right" = "left", h = 20) => {
      const rect = document.getElementById(id)!.getBoundingClientRect();
      return side === "left"
        ? new DOMRect(rect.left - 22, rect.top, 20, h)
        : new DOMRect(rect.right + 2, rect.top, 24, h);
    };
    const countInk = (rect: DOMRect) => {
      let count = 0;
      for (let y = rect.top; y < rect.bottom; y += 1) {
        for (let x = rect.left; x < rect.right; x += 1) {
          if (pixels.at(x, y).some((ch, i) => Math.abs(ch - BACKDROP[i]!) > 24)) count++;
        }
      }
      return count;
    };
    for (const expected of ["ltr:3.", "ltr:5.", "ltr:8.", "ltr:a.", "ltr:9.", "rtl:3."]) {
      expect(drawn).toContain(expected);
    }
    for (const id of ["li-disc", "li-circle", "li-square", "li-padded", "li-br"]) {
      expect(pixels.hasInk(gutter(id)), `expected marker ink for #${id}`).toBe(true);
    }
    const paddedRect = document.getElementById("li-padded")!.getBoundingClientRect();
    expect(pixels.hasInk(new DOMRect(paddedRect.left - 18, paddedRect.top, 10, 20))).toBe(true);
    expect(pixels.hasInk(new DOMRect(paddedRect.left + 3, paddedRect.top, 9, 20))).toBe(false);
    expect(pixels.hasInk(gutter("li-clipped"))).toBe(false);
    expect(pixels.hasInk(gutter("li-none"))).toBe(false);
    expect(pixels.hasInk(gutter("li-rtl", "right"))).toBe(true);
    expect(pixels.hasInk(gutter("li-rtl", "left"))).toBe(false);
    expect(countInk(gutter("li-disc"))).toBeGreaterThan(countInk(gutter("li-circle")));
  });
});
