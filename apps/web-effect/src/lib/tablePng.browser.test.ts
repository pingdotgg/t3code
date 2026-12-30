import { expect, it } from "vite-plus/test";

import { renderTablePng } from "./tablePng.ts";

const MARGIN = 16;
const BACKDROP = [12, 34, 56] as const;

/** The PNG's pixel at a viewport point of the table it drew. */
async function readPng(blob: Blob, table: HTMLTableElement) {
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
  return { at: (x: number, y: number) => Array.from(data.subarray(index(x, y), index(x, y) + 3)) };
}

/** Mounts a table over a known backdrop; disposing removes it. */
function mountTable(cells: string) {
  const host = document.createElement("div");
  host.style.cssText = `background: rgb(${BACKDROP.join(",")}); color: white; padding: 40px; font: 14px/20px sans-serif;`;
  host.innerHTML = `<table style="border-collapse: collapse"><tbody>${cells}</tbody></table>`;
  document.body.append(host);
  return {
    table: host.querySelector("table")!,
    [Symbol.dispose]: () => host.remove(),
  };
}

it("preserves color-scheme and custom properties on external sprite icons, as apps/web (#61722)", async () => {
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

it("keeps a stylesheet rotation on an SVG, as apps/web (#68374)", async () => {
  const style = document.createElement("style");
  style.textContent = ".t-svg-open { rotate: 90deg; }";
  document.head.append(style);
  using _cleanup = { [Symbol.dispose]: () => style.remove() };
  using mounted = mountTable(
    `<tr><td style="padding: 8px"><svg id="open-svg" class="t-svg-open" width="24" height="24" viewBox="0 0 24 24"><rect width="24" height="12" fill="rgb(255, 0, 0)"/></svg></td></tr>`,
  );
  const { table } = mounted;
  const pixels = await readPng(await renderTablePng(table), table);
  // A quarter turn moves the top half to the right.
  const openSvg = document.getElementById("open-svg")!.getBoundingClientRect();
  expect(pixels.at(openSvg.left + 18, openSvg.top + 18)).toEqual([255, 0, 0]);
  expect(pixels.at(openSvg.left + 6, openSvg.top + 6)).toEqual([...BACKDROP]);
});
