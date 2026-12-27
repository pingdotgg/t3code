import type { RoomExcerpt } from "@t3tools/client-runtime/research-room";
import { T, useGT } from "gt-react";
import { useEffect, useRef, useState } from "react";
import {
  matchingPages,
  paperStore,
  readPaper,
  searchPapers,
  type Paper,
  type Publication,
} from "./researchPapers";
import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";

const hint = "text-xs leading-relaxed text-muted-foreground";
const list = "max-h-80 overflow-y-auto space-y-3 break-words";
function PaperPages({
  paper,
  query,
  save,
  remove,
}: {
  paper: Paper;
  query: string;
  save: (s: RoomExcerpt) => void;
  remove: () => void;
}) {
  const gt = useGT();
  const matches = matchingPages(paper, query);
  const blank = paper.pages.filter((page) => !page).length;
  const [offset, setOffset] = useState(0);
  return (
    <details className="border-t py-2">
      <summary className="cursor-pointer break-all">
        {paper.title} · {matches.length}/{paper.pages.length} <T>pages</T>
      </summary>
      {blank > 0 && (
        <p className={hint}>
          {blank} <T>pages have no extracted text. Scans may need OCR.</T>
        </p>
      )}
      <Button variant="ghost" onClick={remove}>
        <T>Remove PDF index</T>
      </Button>
      {matches.slice(offset, offset + 5).map((n) => {
        const text = paper.pages[n] ?? "";
        const title = paper.title + " · p. " + (n + 1);
        return (
          <div key={n} className="space-y-1 border-t py-2">
            <strong className="text-xs">
              {gt`Page`} {n + 1}
            </strong>
            <p className="max-h-44 overflow-y-auto text-xs whitespace-pre-wrap">{text}</p>
            <Button variant="outline" disabled={!text} onClick={() => save({ title, text })}>
              <T>Save page as excerpt</T>
            </Button>
          </div>
        );
      })}
      {offset > 0 && (
        <Button variant="ghost" onClick={() => setOffset(offset - 5)}>
          <T>Previous pages</T>
        </Button>
      )}
      {offset + 5 < matches.length && (
        <Button variant="ghost" onClick={() => setOffset(offset + 5)}>
          <T>Next pages</T>
        </Button>
      )}
    </details>
  );
}
export function ResearchLibrary({
  scope,
  save,
}: {
  scope: string;
  save: (s: RoomExcerpt) => void;
}) {
  const gt = useGT();
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<Publication[]>([]);
  const [status, setStatus] = useState("");
  const [searching, setSearching] = useState(false);
  const controller = useRef<AbortController | null>(null);
  const [papers, setPapers] = useState<Paper[]>([]);
  const [filter, setFilter] = useState("");
  const [loading, setLoading] = useState(true);
  const [problem, setProblem] = useState(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Open the local project index on mount and abort outgoing search on navigation.
  useEffect(() => {
    let active = true;
    void paperStore(scope)
      .then(
        (data) => {
          if (active) setPapers(data);
        },
        () => {
          if (active) setProblem(true);
        },
      )
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
      controller.current?.abort();
    };
  }, [scope]);
  async function change(file: File | string) {
    if (loading) return;
    setLoading(true);
    setProblem(false);
    try {
      const data = await paperStore(
        scope,
        typeof file === "string" ? file : await readPaper(scope, file),
      );
      setPapers(data);
      setFilter("");
    } catch {
      setProblem(true);
    }
    setLoading(false);
  }
  async function search(service: "crossref" | "pmc") {
    const request = new AbortController();
    controller.current = request;
    setSearching(true);
    setResults([]);
    setStatus("");
    try {
      const rows = await searchPapers(
        query.trim(),
        service,
        AbortSignal.any([request.signal, AbortSignal.timeout(20000)]),
      );
      setResults(rows);
      if (!rows.length) setStatus(gt`No publications found.`);
    } catch {
      if (!request.signal.aborted)
        setStatus(gt`Search unavailable. Try the other catalog or add an excerpt.`);
    }
    setSearching(false);
  }
  return (
    <>
      <details className="group border-b pb-2">
        <summary className="cursor-pointer font-medium">
          <T>Find papers</T>
        </summary>
        <div className="mt-2 space-y-2">
          <p className={hint}>
            <T>Only your search terms go to the catalog you choose.</T>
          </p>
          <Input
            aria-label={gt`Literature search`}
            placeholder={gt`Keywords, title or DOI`}
            value={query}
            disabled={searching}
            maxLength={500}
            onChange={(e) => {
              setQuery(e.target.value);
              setResults([]);
              setStatus("");
            }}
          />
          <div className="flex flex-wrap gap-1">
            <Button
              variant="outline"
              disabled={!query.trim() || searching}
              onClick={() => void search("crossref")}
            >
              <T>Crossref</T>
            </Button>
            <Button
              variant="outline"
              disabled={!query.trim() || searching}
              onClick={() => void search("pmc")}
            >
              <T>Europe PMC</T>
            </Button>
            {searching && (
              <Button variant="ghost" onClick={() => controller.current?.abort()}>
                <T>Cancel</T>
              </Button>
            )}
          </div>
          {status && (
            <p role="status" className={hint}>
              {status}
            </p>
          )}
          <div className={list}>
            {results.map((r) => (
              <div key={r.title} className="space-y-2 border-t pt-2 text-xs">
                {r.url ? (
                  <a
                    href={r.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="font-medium underline"
                  >
                    {r.title}
                  </a>
                ) : (
                  <strong>{r.title}</strong>
                )}
                {r.text ? (
                  <>
                    <details>
                      <summary className="cursor-pointer">
                        <T>Abstract</T>
                      </summary>
                      {r.text}
                    </details>
                    <Button
                      variant="outline"
                      onClick={() => save({ title: r.title, text: r.text })}
                    >
                      <T>Save abstract</T>
                    </Button>
                  </>
                ) : (
                  <>
                    <p className={hint}>
                      <T>Metadata only. Import the PDF to cite evidence.</T>
                    </p>
                    <Button variant="outline" onClick={() => save({ title: r.title, text: "" })}>
                      <T>Save reference</T>
                    </Button>
                  </>
                )}
              </div>
            ))}
          </div>
        </div>
      </details>
      <details className="border-b pb-2">
        <summary className="cursor-pointer font-medium">
          <T>Search local PDFs</T> · {papers.length}
        </summary>
        <p className={hint}>
          <T>
            Index all text pages in this browser. Up to 64 MB, 2,000 pages and 12 million characters
            per file.
          </T>
        </p>
        <input
          type="file"
          accept=".pdf,application/pdf"
          aria-label={gt`Index PDF`}
          disabled={loading}
          className="my-2 w-full text-xs file:mr-2 file:cursor-pointer file:rounded-md file:border file:p-2"
          onChange={(e) => {
            const file = e.target.files?.[0];
            e.target.value = "";
            if (file) void change(file);
          }}
        />
        {loading && (
          <p role="status" className={hint}>
            <T>Opening index…</T>
          </p>
        )}
        {problem && (
          <p role="alert">
            <T>
              Could not update the index. Check browser storage, file limits and PDF encryption.
            </T>
          </p>
        )}
        {papers.length > 0 && (
          <Input
            aria-label={gt`Search pages`}
            placeholder={gt`Match all words on a page`}
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
          />
        )}
        <div className={list}>
          {papers.map((paper) => (
            <PaperPages
              key={paper.id + ":" + filter}
              paper={paper}
              query={filter}
              save={save}
              remove={() => {
                if (window.confirm(gt`Remove indexed text? Saved excerpts and chats will remain.`))
                  void change(paper.id);
              }}
            />
          ))}
        </div>
      </details>
    </>
  );
}
