import type { RoomExcerpt } from "@t3tools/client-runtime/research-room";
import { newMessageId } from "../lib/utils";

export type Paper = {
  id: string;
  scope: string;
  title: string;
  pages: string[];
  index: Map<string, number[]>;
};
export type Publication = RoomExcerpt & { url: string };

function tokens(text: string) {
  return new Set(
    text
      .normalize("NFKC")
      .toLowerCase()
      .match(/[\p{L}\p{N}\p{M}]+/gu) ?? [],
  );
}
function indexPaper(scope: string, title: string, pages: string[]): Paper {
  const index = new Map<string, number[]>();
  pages.forEach((text, n) => {
    for (const word of tokens(text)) {
      const posting = index.get(word);
      if (posting) posting.push(n);
      else index.set(word, [n]);
    }
  });
  return { id: newMessageId(), scope, title, pages, index };
}
export function matchingPages(paper: Paper, query: string) {
  if (!query.trim()) return paper.pages.map((_, n) => n);
  const postings = Array.from(tokens(query), (word) => paper.index.get(word) ?? []).sort(
    (a, b) => a.length - b.length,
  );
  const rest = postings.slice(1).map((list) => new Set(list));
  return (postings[0] ?? []).filter((n) => rest.every((set) => set.has(n)));
}
export async function readPaper(scope: string, file: File) {
  if (file.size > 64 * 1024 * 1024) throw new Error("PDF size limit");
  const { openPdf } = await import("../components/files/pdfDocument");
  const task = openPdf(await file.arrayBuffer());

  try {
    const pdf = await task.promise;
    if (pdf.numPages > 2000) throw new Error("PDF page limit");
    const pages: string[] = [];
    let size = 0;
    for (let n = 1; n <= pdf.numPages; n++) {
      const page = await pdf.getPage(n);
      const content = await page.getTextContent();
      const text = content.items
        .map((item) => ("str" in item ? item.str + (item.hasEOL ? "\n" : " ") : ""))
        .join("")
        .trim();
      page.cleanup();
      size += text.length;
      if (size > 12000000) throw new Error("PDF text limit");
      pages.push(text);
    }
    return indexPaper(scope, file.name, pages);
  } finally {
    await task.destroy();
  }
}

// Mutate one paper and read back this project's index in the same transaction.
export async function paperStore(scope: string, change?: Paper | string): Promise<Paper[]> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open("kepler-papers", 1);
    req.onupgradeneeded = () =>
      req.result
        .createObjectStore("papers", { keyPath: ["scope", "id"] })
        .createIndex("scope", "scope");
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  try {
    return await new Promise<Paper[]>((resolve, reject) => {
      const tx = db.transaction("papers", change ? "readwrite" : "readonly");
      const store = tx.objectStore("papers");
      if (typeof change === "string") store.delete([scope, change]);
      else if (change) store.put({ ...change, scope });
      const result = store.index("scope").getAll(scope);
      tx.oncomplete = () => resolve(result.result);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

const clean = (value: unknown) =>
  typeof value === "string"
    ? value
        .replace(/<[^>]*>/gu, " ")
        .replace(/\s+/gu, " ")
        .trim()
    : "";
function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? Object.fromEntries(Object.entries(value)) : {};
}
export function publications(data: unknown): Publication[] {
  const body = record(data);
  const rows: unknown = record(body.message).items ?? record(body.resultList).result;
  if (!Array.isArray(rows)) throw new Error("Unexpected literature response");
  const results: Publication[] = [];
  for (const item of rows.slice(0, 12)) {
    const row = record(item);
    const title = clean(Array.isArray(row.title) ? row.title[0] : row.title);
    if (!title) continue;
    const doi = clean(row.DOI ?? row.doi);
    const date = record(row.published)["date-parts"];
    const year =
      clean(row.pubYear) ||
      (Array.isArray(date) && Number.isInteger(date[0]?.[0]) ? String(date[0][0]) : "");
    const author =
      clean(row.authorString) ||
      (Array.isArray(row.author)
        ? row.author
            .slice(0, 4)
            .map((a) => clean(record(a).family))
            .join(", ")
        : "");
    const url = /^10\.\d{4,9}\/\S+$/iu.test(doi)
      ? "https://doi.org/" + doi.split("/").map(encodeURIComponent).join("/")
      : clean(row.id) && clean(row.source)
        ? "https://europepmc.org/article/" +
          encodeURIComponent(clean(row.source)) +
          "/" +
          encodeURIComponent(clean(row.id))
        : "";
    if (results.some((item) => (url ? item.url === url : item.title.split(" · ")[0] === title)))
      continue;
    results.push({
      title: [title, author.slice(0, 130), year, url].filter(Boolean).join(" · "),
      url,
      text: clean(row.abstract ?? row.abstractText),
    });
  }
  return results;
}
export async function searchPapers(query: string, source: "crossref" | "pmc", signal: AbortSignal) {
  const url =
    source === "crossref"
      ? new URL("https://api.crossref.org/works")
      : new URL("https://www.ebi.ac.uk/europepmc/webservices/rest/search");
  url.search = new URLSearchParams(
    source === "crossref"
      ? { "query.bibliographic": query, rows: "10" }
      : { query, format: "json", resultType: "core", pageSize: "10" },
  ).toString();
  const response = await fetch(url, { credentials: "omit", referrerPolicy: "no-referrer", signal });
  if (!response.ok) throw new Error("Literature search failed");
  return publications(await response.json());
}
