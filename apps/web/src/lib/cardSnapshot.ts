import type { CitationSnapshot } from "~/lib/citationSnapshots";

export function cardSnapshot(root: HTMLElement, range: Range): CitationSnapshot | null {
  const start = range.startContainer;
  const element = start instanceof Element ? start : start.parentElement;
  const region = element?.closest<HTMLElement>("[data-citation-region]");
  if (!region || !root.contains(region) || !region.contains(range.endContainer)) return null;

  // CardValues is a sibling disclosure, not a descendant of the plotted data.
  const id = region.dataset.citationRegion!;
  const value = /\/value:(\d+)$/.exec(id);
  const owner = value
    ? region.closest("details[data-card-disclosure]")?.previousElementSibling
    : region;
  if (!(owner instanceof HTMLElement) || owner.dataset.citationRegion !== id.slice(0, value?.index))
    return null;
  const table = owner.querySelector<HTMLTableElement>("table.openui-table");
  if (table?.closest("[data-citation-region]") === owner && table.rows.length) {
    if (value)
      return range.toString() === region.textContent ? disclosedTable(table, region) : null;
    const cell = element?.closest("td,th");
    if (
      !(cell instanceof HTMLTableCellElement) ||
      !(cell.parentElement instanceof HTMLTableRowElement) ||
      !cell.contains(range.endContainer) ||
      range.toString().trim() !== cell.innerText.trim()
    )
      return null;
    const row = cell.parentElement.rowIndex;
    const column = cell.cellIndex;
    if (!table.rows[row]?.cells[column]) return null;
    const first = Math.max(1, row - 2);
    const rows = [table.rows[0]!, ...Array.from(table.rows).slice(first, row + 3)];
    return {
      table: rows.map((r) => Array.from(r.cells, (c) => c.innerText.trim())),
      selectedRow: row ? row - first + 1 : 0,
      selectedColumn: column,
    };
  }
  if (!/(?:^|\/)\w+Chart:/.test(owner.dataset.citationRegion!)) return null;
  const chart = owner.firstElementChild;
  if (!(chart instanceof HTMLElement)) return null;
  return plotSnapshot(chart, range, value ? region : null);
}

// Table pages only mount ten rows. The sibling disclosure exposes every
// presentation value in column order, with row numbers restarting at one.
function disclosedTable(table: HTMLTableElement, region: HTMLElement): CitationSnapshot | null {
  const headers = Array.from(table.rows[0]!.cells, (cell) => cell.innerText.trim());
  const selected = parseInt(region.textContent ?? "", 10);
  if (!Number.isSafeInteger(selected) || selected < 1) return null;
  const first = Math.max(1, selected - 2);
  const rows: string[][] = [headers];
  let column = -1;
  let selectedColumn = -1;
  for (const item of region.parentElement!.children) {
    const label = item.textContent ?? "";
    const row = parseInt(label, 10);
    if (row === 1) column++;
    if (item === region) selectedColumn = column;
    if (row < first || row > selected + 2 || column < 0 || column >= headers.length) continue;
    const cells = (rows[row - first + 1] ??= headers.map(() => ""));
    const prefix = [String(row), headers[column]].filter(Boolean).join(": ");
    cells[column] = label.slice(prefix.length + 2);
  }
  if (selectedColumn < 0 || selectedColumn >= headers.length) return null;
  return { table: rows, selectedRow: selected - first + 1, selectedColumn };
}

// Replay only OpenUI's drawn primitives. Selection capture is synchronous; loading
// serialized SVG into an image would require a decode and retain resource URLs.
function shape(node: SVGGeometryElement) {
  if (node instanceof SVGPathElement) return new Path2D(node.getAttribute("d") ?? "");
  const path = new Path2D();
  if (node instanceof SVGCircleElement)
    path.arc(node.cx.baseVal.value, node.cy.baseVal.value, node.r.baseVal.value, 0, 2 * Math.PI);
  if (node instanceof SVGLineElement) {
    path.moveTo(node.x1.baseVal.value, node.y1.baseVal.value);
    path.lineTo(node.x2.baseVal.value, node.y2.baseVal.value);
  }
  if (node instanceof SVGRectElement) {
    const box = node.getBBox();
    path.rect(box.x, box.y, box.width, box.height);
  }
  if (node instanceof SVGPolygonElement) {
    for (let i = 0; i < node.points.numberOfItems; i++) {
      const point = node.points.getItem(i);
      path.lineTo(point.x, point.y);
    }
    path.closePath();
  }
  return path;
}

function plotSnapshot(
  owner: HTMLElement,
  range: Range,
  value: HTMLElement | null,
): CitationSnapshot | null {
  const box = owner.getBoundingClientRect();
  if (!box?.width || !box.height || !owner.querySelector("svg")) return null;
  const height = box.height + (value ? 30 : 0);
  const scale = Math.min(2, 1600 / box.width, 1200 / height);
  const canvas = owner.ownerDocument.createElement("canvas");
  canvas.width = Math.ceil(box.width * scale);
  canvas.height = Math.ceil(height * scale);
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  ctx.scale(scale, scale);
  let background: Element | null = owner;
  while (background && getComputedStyle(background).backgroundColor === "rgba(0, 0, 0, 0)")
    background = background.parentElement;
  ctx.fillStyle = background ? getComputedStyle(background).backgroundColor : "white";
  ctx.fillRect(0, 0, box.width, height);
  ctx.translate(-box.left, -box.top);
  for (const node of owner.querySelectorAll<SVGGeometryElement>(
    "svg :is(path,rect,circle,line,polygon)",
  )) {
    if (
      node.closest("defs,clipPath") ||
      !node.checkVisibility({ opacityProperty: true, visibilityProperty: true })
    )
      continue;
    const matrix = node.getScreenCTM();
    if (!matrix) continue;
    const style = getComputedStyle(node);
    const path = shape(node);
    ctx.save();
    ctx.transform(matrix.a, matrix.b, matrix.c, matrix.d, matrix.e, matrix.f);
    if (style.fill !== "none" && !(node instanceof SVGLineElement)) {
      ctx.globalAlpha = Number(style.opacity) * Number(style.fillOpacity);
      if (style.fill.startsWith("url(")) {
        // Area charts use a local two-stop vertical fade. Never resolve URLs.
        const id = /#([^"')]+)/.exec(style.fill)?.[1];
        const gradient = id && node.ownerSVGElement?.getElementById(id);
        if (!(gradient instanceof SVGLinearGradientElement)) {
          ctx.restore();
          continue;
        }
        const bounds = node.getBBox();
        const fade = ctx.createLinearGradient(
          0,
          bounds.y + bounds.height * gradient.y1.baseVal.value,
          0,
          bounds.y + bounds.height * gradient.y2.baseVal.value,
        );
        for (const stop of gradient.querySelectorAll("stop")) {
          const paint = getComputedStyle(stop);
          fade.addColorStop(
            stop.offset.baseVal,
            `color-mix(in srgb, ${paint.stopColor} ${Number(paint.stopOpacity) * 100}%, transparent)`,
          );
        }
        ctx.fillStyle = fade;
      } else ctx.fillStyle = style.fill;
      ctx.fill(path);
    }
    if (style.stroke !== "none") {
      ctx.globalAlpha = Number(style.opacity) * Number(style.strokeOpacity);
      ctx.strokeStyle = style.stroke;
      ctx.lineWidth = parseFloat(style.strokeWidth);
      ctx.stroke(path);
    }
    ctx.restore();
  }
  for (const marker of owner.querySelectorAll('[class*="-chart-legend-item-indicator"]')) {
    const rect = marker.getBoundingClientRect();
    ctx.fillStyle = getComputedStyle(marker).backgroundColor;
    ctx.fillRect(rect.left, rect.top, rect.width, rect.height);
  }
  const walker = owner.ownerDocument.createTreeWalker(owner, NodeFilter.SHOW_TEXT);
  const label = owner.ownerDocument.createRange();
  ctx.textBaseline = "middle";
  for (let text = walker.nextNode(); text; text = walker.nextNode()) {
    if (!text.textContent?.trim() || text.parentElement?.closest("defs,title,desc,script,style"))
      continue;
    label.selectNodeContents(text);
    const rect = label.getBoundingClientRect();
    if (!rect.width || !rect.height) continue;
    const style = getComputedStyle(text.parentElement!);
    ctx.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
    ctx.fillStyle = text.parentElement instanceof SVGElement ? style.fill : style.color;
    ctx.fillText(text.textContent, rect.left, rect.top + rect.height / 2, rect.width);
  }
  const selection = range.getBoundingClientRect();
  let center = selection.top + selection.height / 2;
  if (value) {
    center = box.bottom + 15;
    ctx.font = "14px sans-serif";
    ctx.fillStyle = "#fde68a";
    ctx.fillRect(box.left, box.bottom, box.width, 30);
    ctx.fillStyle = "#171717";
    ctx.fillText(range.toString(), box.left + 6, center, box.width - 12);
  } else {
    ctx.fillStyle = "rgba(255,190,0,.45)";
    for (const r of range.getClientRects()) ctx.fillRect(r.left, r.top, r.width, r.height);
  }
  const image = canvas.toDataURL();
  if (!image.startsWith("data:image/png;base64,") || image.length > 2_097_152) return null;
  return { image, focusY: Math.max(0, Math.min(1, (center - box.top) / height)) };
}
