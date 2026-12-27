import { useState } from "react";
import { T, useGT } from "gt-react";
import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import {
  examples,
  publicRequest,
  importRecords,
  type Citation,
  type Platform,
} from "./researchPlatforms";
import type { StudioSource } from "./manuscriptWorkflow";

export function PlatformImport({ save }: { save: (source: Omit<StudioSource, "id">) => void }) {
  const gt = useGT();
  const [platform, setPlatform] = useState<Platform>("arXiv");
  const [identifier, setIdentifier] = useState("");
  const [busy, setBusy] = useState(false);
  const [records, setRecords] = useState<Citation[]>([]);
  const [notice, setNotice] = useState("");
  const request = publicRequest(platform, identifier);
  async function lookup(file?: File) {
    setBusy(true);
    setRecords([]);
    setNotice("");
    try {
      const found = await importRecords(platform, identifier, file);
      setRecords(found);
      if (!found.length)
        setNotice(
          gt`No matching record. Check the identifier, try again later or load a saved API response.`,
        );
    } catch {
      setNotice(gt`Unable to read this record. Check the format and the 5 MB limit.`);
    }
    setBusy(false);
  }
  return (
    <details className="space-y-2 border-b pb-3">
      <summary className="cursor-pointer font-medium">
        <T>Import by DOI, identifier or repository</T>
      </summary>
      <select
        aria-label={gt`Research platform`}
        className="w-full rounded-lg border bg-background p-2"
        value={platform}
        disabled={busy}
        onChange={(e) => {
          setPlatform(e.target.value as Platform);
          setIdentifier("");
          setRecords([]);
          setNotice("");
        }}
      >
        {Object.keys(examples).map((p) => (
          <option key={p}>{p}</option>
        ))}
      </select>
      <Input
        disabled={busy}
        aria-label={gt`Public identifier`}
        placeholder={examples[platform]}
        value={identifier}
        onChange={(e) => {
          setIdentifier(e.target.value);
          setRecords([]);
          setNotice("");
        }}
      />
      <p className="text-xs text-muted-foreground">
        <T>
          Lookup sends the identifier to the selected service. Unversioned arXiv and Zenodo lookups
          may also query DataCite. Check versions and permissions before sharing.
        </T>
      </p>
      <Button disabled={!request || busy} onClick={() => void lookup()}>
        {busy ? gt`Looking up…` : gt`Look up record`}
      </Button>
      {request && (
        <div className="text-xs">
          <a className="underline" href={request.url} target="_blank" rel="noreferrer">
            <T>Open API response</T>
          </a>
          <label className="block py-1">
            <T>Or load saved JSON or Atom XML</T>
            <input
              className="block max-w-full"
              type="file"
              accept=".json,.xml,.atom"
              disabled={busy}
              onChange={(e) => {
                const f = e.target.files?.[0];
                e.target.value = "";
                if (f) void lookup(f);
              }}
            />
          </label>
        </div>
      )}
      {notice && <p role="status">{notice}</p>}
      <div className="max-h-64 space-y-2 overflow-auto text-xs">
        {records.map((record) => (
          <div key={record.url} className="space-y-1 border-t py-2 break-words">
            <a className="font-medium underline" href={record.url} target="_blank" rel="noreferrer">
              {record.title}
            </a>
            <p>
              {record.authors.slice(0, 4).join(", ")} · {record.date} · {record.version}
            </p>
            <p>
              {record.via} · {record.files.length} <T>files listed</T>
            </p>
            {record.abstract && <p className="line-clamp-4">{record.abstract}</p>}
            <Button
              variant="outline"
              onClick={() =>
                save({
                  title: [record.title, record.date, record.url, record.version]
                    .filter(Boolean)
                    .join(" · "),
                  text: record.abstract,
                  record,
                })
              }
            >
              <T>Save to library</T>
            </Button>
          </div>
        ))}
      </div>
    </details>
  );
}
