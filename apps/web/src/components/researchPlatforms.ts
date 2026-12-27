export const examples = {
  arXiv: "1706.03762",
  Zenodo: "8021711",
  Crossref: "10.1038/nature12373",
  OpenAlex: "W2741809807",
  "Semantic Scholar": "ARXIV:1706.03762",
  PubMed: "31452104",
  ORCID: "0000-0002-1825-0097",
  GitHub: "owner/repo@commit",
};
export type Platform = keyof typeof examples;
export type Citation = {
  platform: Platform;
  identifier: string;
  url: string;
  title: string;
  authors: string[];
  date: string;
  doi: string;
  version: string;
  files: { name: string; checksum: string; size: string }[];
  abstract: string;
  imported: string;
  via: string;
};
const encode = encodeURIComponent;
export function publicRequest(platform: Platform, input: string) {
  const id = input
    .trim()
    .replace(
      /^https:\/\/(?:doi.org\/|arxiv.org\/abs\/|zenodo.org\/records\/|github.com\/|orcid.org\/|openalex.org\/|pubmed.ncbi.nlm.nih.gov\/)/iu,
      "",
    )
    .replace(/\/$/u, "");
  if (
    !id ||
    id.length > 230 ||
    /[\s?#\\]/u.test(id) ||
    id.split("/").some((part) => !part || part === "." || part === "..")
  )
    return;
  switch (platform) {
    case "arXiv": {
      const paper = id.replace(/^arxiv:/iu, "");
      if (/^(?:\d{4}\.\d{4,5}|[a-z.-]+\/\d{7})(?:v[1-9]\d*)?$/iu.test(paper))
        return {
          id: paper,
          url: "https://export.arxiv.org/api/query?id_list=" + encode(paper),
          fallback: /v\d+$/iu.test(paper)
            ? ""
            : "https://api.datacite.org/dois/10.48550/arXiv." + paper,
        };
      break;
    }
    case "Zenodo": {
      const record = id.replace(/^10\.5281\/zenodo\./iu, "");
      if (/^\d+$/u.test(record))
        return {
          id: record,
          url: "https://zenodo.org/api/records/" + record,
          fallback: "https://api.datacite.org/dois/10.5281/zenodo." + record,
        };
      break;
    }
    case "PubMed":
      if (/^\d+$/u.test(id))
        return {
          id,
          url:
            "https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esummary.fcgi?db=pubmed&retmode=json&id=" +
            id,
        };
      break;
    case "Crossref":
      if (/^10\.\d{4,9}\/.+$/u.test(id))
        return { id, url: "https://api.crossref.org/works/" + encode(id) };
      break;
    case "OpenAlex":
      if (/^W\d+$/iu.test(id)) return { id, url: "https://api.openalex.org/works/" + id };
      break;
    case "Semantic Scholar":
      if (/^(?:[0-9a-f]{40}|(?:DOI|ARXIV|PMID|CorpusId):.+)$/iu.test(id))
        return {
          id,
          url:
            "https://api.semanticscholar.org/graph/v1/paper/" +
            encode(id) +
            "?fields=title,url,year,authors,abstract,externalIds",
        };
      break;
    case "ORCID":
      if (/^\d{4}-\d{4}-\d{4}-\d{3}[\dX]$/u.test(id))
        return { id, url: "https://pub.orcid.org/v3.0/" + id + "/works" };
      break;
    case "GitHub": {
      const [repo, ref = "HEAD"] = id.split("@");
      if (repo && /^[\w.-]+\/[\w.-]+(?:@[\w.-]+)?$/u.test(id))
        return { id, url: "https://api.github.com/repos/" + repo + "/commits/" + encode(ref) };
    }
  }
  return;
}
type Row = Record<string, unknown>;
function obj(x: unknown): Row {
  return x && typeof x === "object" ? Object.fromEntries(Object.entries(x)) : {};
}
const rows = (x: unknown): Row[] => (Array.isArray(x) ? x.map(obj) : []);
const clean = (x: unknown) =>
  typeof x === "number"
    ? String(x)
    : typeof x === "string"
      ? x
          .replace(/<[^>]*>/gu, " ")
          .replace(/\s+/gu, " ")
          .trim()
      : "";
const names = (x: unknown) =>
  rows(x)
    .map((a) => clean(a.name) || [clean(a.given), clean(a.family)].filter(Boolean).join(" "))
    .filter(Boolean);
const first = (x: unknown) => (Array.isArray(x) ? x[0] : undefined);

export function parseRecords(platform: Platform, id: string, raw: string, via: string): Citation[] {
  if (raw.length > 5000000) throw new Error("Oversized metadata");
  const base: Citation = {
    platform,
    identifier: id,
    title: "",
    authors: [],
    url: "",
    doi: "",
    date: "",
    version: "",
    files: [],
    abstract: "",
    imported: new Date().toISOString(),
    via,
  };
  if (platform === "arXiv" && raw.trimStart().startsWith("<")) {
    const entry = new DOMParser().parseFromString(raw, "application/xml").querySelector("entry");
    const value = (key: string) => clean(entry?.querySelector(key)?.textContent);
    const version = value("id").split("/abs/")[1] ?? "";
    if (!entry || !value("title") || !(version === id || version.replace(/v\d+$/u, "") === id))
      return [];
    return [
      {
        ...base,
        title: value("title"),
        url: "https://arxiv.org/abs/" + version,
        version,
        date: value("updated"),
        authors: Array.from(entry.querySelectorAll("author name"), (n) => clean(n.textContent)),
        abstract: value("summary"),
      },
    ];
  }
  const r = obj(JSON.parse(raw));
  let c = base;
  if ((platform === "arXiv" || platform === "Zenodo") && obj(r.data).attributes) {
    const m = obj(obj(r.data).attributes);
    const doi = clean(m.doi);
    if (
      doi.toLowerCase() !==
      (platform === "arXiv" ? "10.48550/arxiv." : "10.5281/zenodo.") + id.toLowerCase()
    )
      return [];
    c = {
      ...base,
      via: via + " · DataCite",
      title: clean(obj(first(m.titles)).title),
      doi,
      url: "https://doi.org/" + doi,
      authors: names(m.creators),
      date: clean(m.published),
      version: clean(m.version) || clean(m.updated),
      abstract: clean(
        rows(m.descriptions).find((d) => d.descriptionType === "Abstract")?.description,
      ),
    };
  } else
    switch (platform) {
      case "arXiv":
        return [];
      case "Zenodo": {
        const m = obj(r.metadata);
        if (clean(r.id) !== id) return [];
        c = {
          ...base,
          title: clean(m.title),
          authors: names(m.creators),
          doi: clean(r.doi ?? m.doi),
          url: "https://zenodo.org/records/" + id,
          version: clean(m.version) || id,
          date: clean(m.publication_date),
          abstract: clean(m.description),
          files: rows(r.files).map((f) => ({
            name: clean(f.key),
            checksum: clean(f.checksum),
            size: clean(f.size),
          })),
        };
        break;
      }
      case "Crossref": {
        const m = obj(r.message);
        if (clean(m.DOI).toLowerCase() !== id.toLowerCase()) return [];
        c = {
          ...base,
          title: clean(first(m.title)),
          doi: id,
          url: "https://doi.org/" + id,
          authors: names(m.author),
          date: clean(first(first(obj(m.issued)["date-parts"]))),
          abstract: clean(m.abstract),
          version: clean(obj(m.deposited)["date-time"]),
        };
        break;
      }
      case "OpenAlex": {
        if (clean(r.id).split("/").at(-1)?.toUpperCase() !== id.toUpperCase()) return [];
        const words: string[] = [];
        for (const [word, positions] of Object.entries(obj(r.abstract_inverted_index))) {
          if (Array.isArray(positions))
            for (const i of positions)
              if (Number.isInteger(i) && i >= 0 && i < 50000) words[i] = word;
        }
        c = {
          ...base,
          title: clean(r.title),
          abstract: words.join(" "),
          url: "https://openalex.org/" + id,
          doi: clean(r.doi).replace(/^https:\/\/doi.org\//u, ""),
          date: clean(r.publication_date),
          authors: rows(r.authorships).map((a) => clean(obj(a.author).display_name)),
          version: clean(r.updated_date),
        };
        break;
      }
      case "Semantic Scholar": {
        const paper = clean(r.paperId);
        if (!/^[a-f0-9]{40}$/iu.test(paper)) return [];
        const key = id.split(":")[0]!.toLowerCase();
        const resolved = Object.entries(obj(r.externalIds)).find(
          ([k]) => k.toLowerCase() === (key === "pmid" ? "pubmed" : key),
        )?.[1];
        if (
          (id.includes(":") ? clean(resolved) : paper).toLowerCase() !==
          id.slice(id.indexOf(":") + 1).toLowerCase()
        )
          return [];
        c = {
          ...base,
          title: clean(r.title),
          authors: names(r.authors),
          date: clean(r.year),
          abstract: clean(r.abstract),
          doi: clean(obj(r.externalIds).DOI),
          url: "https://www.semanticscholar.org/paper/" + paper,
        };
        break;
      }
      case "PubMed": {
        const m = obj(obj(r.result)[id]);
        c = {
          ...base,
          title: clean(m.title),
          authors: names(m.authors),
          date: clean(m.pubdate),
          doi: clean(rows(m.articleids).find((a) => a.idtype === "doi")?.value),
          url: "https://pubmed.ncbi.nlm.nih.gov/" + id + "/",
          version: clean(m.sortpubdate),
        };
        break;
      }
      case "ORCID":
        return rows(r.group)
          .flatMap((g) => {
            const w = rows(g["work-summary"])[0];
            if (!w || !clean(w.path).startsWith("/" + id + "/")) return [];
            const doi = clean(
              rows(obj(w["external-ids"])["external-id"]).find(
                (a) => a["external-id-type"] === "doi",
              )?.["external-id-value"],
            );
            return [
              {
                ...base,
                title: clean(obj(obj(w.title).title).value),
                version: clean(obj(w["last-modified-date"]).value),
                date: clean(obj(obj(w["publication-date"]).year).value),
                url: "https://orcid.org/" + id + "/work/" + clean(w["put-code"]),
                doi,
              },
            ];
          })
          .filter((item) => item.title);
      case "GitHub": {
        const sha = clean(r.sha),
          m = obj(r.commit),
          author = obj(m.author);
        const [repo, ref] = id.split("@");
        const url = "https://github.com/" + repo + "/commit/" + sha;
        if (
          !/^[a-f0-9]{40}$/u.test(sha) ||
          url.toLowerCase() !== clean(r.html_url).toLowerCase() ||
          (ref && /^[a-f0-9]{7,40}$/iu.test(ref) && !sha.startsWith(ref.toLowerCase()))
        )
          return [];
        c = {
          ...base,
          title: repo + " · " + clean(m.message).slice(0, 200),
          version: sha,
          url,
          authors: [clean(author.name)],
          date: clean(author.date),
        };
        break;
      }
    }
  return c.title ? [c] : [];
}

export async function importRecords(platform: Platform, input: string, file?: File) {
  const request = publicRequest(platform, input);
  if (!request) throw new Error("Identifier");
  if (file) {
    if (file.size > 5000000) throw new Error("Size");
    return parseRecords(platform, request.id, await file.text(), "Local file");
  }
  for (const url of [request.url, request.fallback]) {
    if (!url) continue;
    try {
      const response = await fetch(url, {
        headers: {
          Accept:
            platform === "arXiv" && url === request.url
              ? "application/atom+xml"
              : "application/json",
        },
        credentials: "omit",
        referrerPolicy: "no-referrer",
        signal: AbortSignal.timeout(12000),
      });
      if (!response.ok || Number(response.headers.get("content-length")) > 5000000) continue;
      const records = parseRecords(platform, request.id, await response.text(), url);
      if (records.length) return records;
    } catch {
      continue;
    }
  }
  return [];
}
