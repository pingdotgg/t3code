import { parseDelimitedPreview } from "@t3tools/shared/delimitedPreview";

import { serializeRenderedMarkdownFragment } from "~/markdown-clipboard";

const MAX_CELLS = 20_000;

function expandTable(table: Element): boolean {
  if (table.querySelector("table")) return false;
  const rows = [...table.querySelectorAll("tr")];
  if (rows.length > MAX_CELLS) return false;
  const grid: Element[][] = [];
  let slots = 0;
  for (const [rowIndex, row] of rows.entries()) {
    const target = (grid[rowIndex] ??= []);
    let column = 0;
    for (const cell of row.children) {
      if (cell.tagName !== "TD" && cell.tagName !== "TH") continue;
      while (target[column]) column += 1;
      const width = Math.max(1, Number.parseInt(cell.getAttribute("colspan") ?? "1", 10) || 1);
      const rawHeight = Number.parseInt(cell.getAttribute("rowspan") ?? "1", 10);
      const height = Math.min(
        rows.length - rowIndex,
        rawHeight === 0 ? rows.length : Math.max(1, rawHeight || 1),
      );
      slots += width * height;
      if (slots > MAX_CELLS) return false;
      for (let y = 0; y < height; y += 1) {
        const line = (grid[rowIndex + y] ??= []);
        for (let x = 0; x < width; x += 1) {
          if (line[column + x]) return false;
          const expanded = y === 0 && x === 0 ? cell : document.createElement("td");
          expanded.removeAttribute("rowspan");
          expanded.removeAttribute("colspan");
          line[column + x] = expanded;
        }
      }
      column += width;
    }
  }
  const width = Math.max(0, ...grid.map((row) => row.length));
  if (width === 0 || width * rows.length > MAX_CELLS) return false;
  rows.forEach((row, index) => {
    row.replaceChildren(
      ...Array.from(
        { length: width },
        (_, column) => grid[index]?.[column] ?? document.createElement("td"),
      ),
    );
  });
  return true;
}

function embeddedImage(src: string, index: number): File | null {
  const match = /^data:(image\/(?:png|jpeg|gif|webp));base64,([a-z\d+/=\s]+)$/i.exec(src);
  if (!match || match[2]!.length > 14 * 1024 * 1024) return null;
  try {
    const bytes = Uint8Array.from(atob(match[2]!), (char) => char.charCodeAt(0));
    const type = match[1]!.toLowerCase();
    return new File([bytes], `clipboard-image-${index}.${type.split("/")[1]}`, { type });
  } catch {
    return null;
  }
}

/** Inert HTML only: never load source URLs or copy Office scripts/styles into the editor. */
export function readPastedTable(
  plain: string,
  html: string,
): { text: string; images: File[] } | null {
  if (!/<table[\s>]/i.test(html) && (!plain.includes("\t") || !plain.includes("\n"))) return null;
  const template = document.createElement("template");
  if (/<table[\s>]/i.test(html)) template.innerHTML = html;
  else {
    if (!plain.includes("\t") || !plain.includes("\n")) return null;
    const { rows, truncated } = parseDelimitedPreview(plain, "\t", {
      maxRows: MAX_CELLS,
      maxColumns: MAX_CELLS,
      maxCellLength: plain.length,
    });
    const width = rows[0]?.length ?? 0;
    if (
      truncated ||
      rows.length < 2 ||
      width < 2 ||
      rows.length * width > MAX_CELLS ||
      rows.some((row) => row.length !== width)
    )
      return null;
    const table = document.createElement("table");
    for (const cells of rows) {
      const row = table.insertRow();
      for (const text of cells) row.insertCell().textContent = text;
    }
    template.content.append(table);
  }
  const fragment = template.content;
  for (const element of fragment.querySelectorAll(
    "script, style, meta, link, template, [hidden], [aria-hidden=true]",
  ))
    element.remove();
  for (const element of fragment.querySelectorAll<HTMLElement>("[style]")) {
    if (element.style.display === "none" || element.style.visibility === "hidden") element.remove();
  }
  const tables = [...fragment.querySelectorAll("table")];
  if (tables.length === 0 || !tables.every(expandTable)) return null;
  const images: File[] = [];
  const embedded = new Map<string, File>();
  for (const image of fragment.querySelectorAll("img")) {
    const src = image.getAttribute("src")?.trim() ?? "";
    const alt = image.getAttribute("alt") || "image";
    const file = embedded.get(src) ?? embeddedImage(src, images.length + 1);
    if (file) {
      if (!embedded.has(src)) {
        embedded.set(src, file);
        images.push(file);
      }
      image.replaceWith(document.createTextNode(`${alt} (${file.name})`));
    } else if (/^https?:\/\//i.test(src)) {
      const link = document.createElement("a");
      link.setAttribute("href", src);
      link.textContent = alt;
      image.replaceWith(link);
    } else image.replaceWith(document.createTextNode(alt));
  }
  for (const anchor of fragment.querySelectorAll("a[href]")) {
    if (!/^(?:https?:\/\/|mailto:)/i.test(anchor.getAttribute("href") ?? ""))
      anchor.removeAttribute("href");
  }
  // External HTML must not impersonate the app's trusted copy metadata.
  for (const element of fragment.querySelectorAll("*")) {
    for (const name of element.getAttributeNames()) {
      if (name.startsWith("data-")) element.removeAttribute(name);
    }
  }
  return { text: serializeRenderedMarkdownFragment(fragment), images };
}
