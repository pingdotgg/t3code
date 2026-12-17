import type { SharedProjectItem } from "@t3tools/contracts";
import { formatBytes } from "@t3tools/shared/formatBytes";
import { useGT } from "gt-react";
import { FolderIcon, FileIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Button } from "../ui/button";
import { readProjectFile, type ProjectLink } from "./projectLink";

type Pickers = {
  showDirectoryPicker?: (options: { mode: "read" }) => Promise<FileSystemDirectoryHandle>;
  showSaveFilePicker?: (options: { suggestedName: string }) => Promise<FileSystemFileHandle>;
};
const pickers = window as Window & Pickers;

export function ProjectShare({
  link,
  shared,
  onShare,
  remote,
}: {
  link: ProjectLink;
  shared: string | undefined;
  onShare: (name: string | undefined) => void;
  remote: SharedProjectItem | null;
}) {
  const gt = useGT();
  const [folder, select] = useState<FileSystemDirectoryHandle>();
  const [error, setError] = useState(false);
  async function pick() {
    setError(false);
    try {
      select(await pickers.showDirectoryPicker?.({ mode: "read" }));
    } catch (e) {
      if (!(e instanceof DOMException && e.name === "AbortError")) setError(true);
    }
  }
  function change(next?: FileSystemDirectoryHandle) {
    try {
      link.share(next);
      onShare(next?.name);
      select(undefined);
      setError(false);
    } catch {
      setError(true);
      onShare(undefined);
    }
  }
  return (
    <div className="space-y-2 rounded-lg border p-2 text-sm">
      {shared ? (
        <div className="flex items-center justify-between gap-2">
          <span className="truncate">
            <FolderIcon className="mr-1 inline size-4" />
            {shared}
          </span>
          <Button
            size="compact"
            variant="outline"
            onClick={() => change()}
          >{gt`Stop sharing`}</Button>
        </div>
      ) : folder ? (
        <>
          <bdi className="block truncate font-medium">{folder.name}</bdi>
          <p className="text-xs text-muted-foreground">{gt`Your teammate can read and save files in this folder and its subfolders. Check for private files first.`}</p>
          <div className="flex gap-2">
            <Button size="compact" onClick={() => change(folder)}>{gt`Share read-only`}</Button>
            <Button
              size="compact"
              variant="ghost"
              onClick={() => select(undefined)}
            >{gt`Cancel`}</Button>
          </div>
        </>
      ) : pickers.showDirectoryPicker ? (
        <Button size="compact" variant="ghost" onClick={() => void pick()}>
          <FolderIcon />
          {gt`Share project folder`}
        </Button>
      ) : null}
      {error && <p role="alert">{gt`Please try again.`}</p>}
      {remote && <RemoteFiles key={remote.id} root={remote} link={link} />}
    </div>
  );
}

function RemoteFiles({ root, link }: { root: SharedProjectItem; link: ProjectLink }) {
  const gt = useGT();
  const [path, navigate] = useState([root]);
  const [items, setItems] = useState<readonly SharedProjectItem[]>();
  const [offset, setOffset] = useState(0);
  const [more, setMore] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const [preview, setPreview] = useState<{ name: string; size: number; text: string }>();
  const [progress, setProgress] = useState<number>();
  const active = useRef<AbortController | null>(null);
  function cancel() {
    active.current?.abort();
    link.cancel();
  }
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Cancel a pending peer read when its share disappears or the dialog closes.
  useEffect(
    () => () => {
      active.current?.abort();
      link.cancel();
    },
    [link],
  );
  async function run(action: (signal: AbortSignal) => Promise<void>) {
    if (active.current) return;
    const operation = new AbortController();
    active.current = operation;
    setBusy(true);
    setError(false);
    setPreview(undefined);
    try {
      await action(operation.signal);
    } catch (e) {
      if (!operation.signal.aborted && !(e instanceof DOMException && e.name === "AbortError"))
        setError(true);
    } finally {
      active.current = null;
      setBusy(false);
      setProgress(undefined);
    }
  }
  function browse(next: SharedProjectItem[], start = 0) {
    void run(async (signal) => {
      const current = next.at(-1) ?? root;
      const response = await link.request(current.id, start);
      if (signal.aborted || response.kind !== "list") throw new Error("Unavailable");
      navigate(next);
      setItems(response.items);
      setMore(response.more);
      setOffset(start);
    });
  }
  function open(item: SharedProjectItem) {
    if (item.directory) {
      browse([...path, item]);
      return;
    }
    void run(async (signal) => {
      const data = await readProjectFile(link, item.id, signal);
      if (data) setPreview({ ...data, name: item.name });
    });
  }
  function save(item: SharedProjectItem) {
    void run(async (signal) => {
      const target = await pickers.showSaveFilePicker?.({ suggestedName: item.name });
      if (!target || signal.aborted) return;
      setProgress(0);
      const writer = await target.createWritable();
      try {
        await readProjectFile(link, item.id, signal, writer, setProgress);
        if (signal.aborted) throw new Error("Canceled");
        await writer.close();
      } catch (e) {
        await writer.abort().catch(() => undefined);
        throw e;
      }
    });
  }
  return (
    <div className="space-y-2 border-t pt-2">
      <div className="flex items-center gap-1">
        <span className="min-w-0 flex-1 truncate font-medium" dir="auto">
          {path.map((p) => p.name).join(" / ")}
        </span>
        {busy ? (
          <Button variant="ghost" size="compact" onClick={cancel}>{gt`Cancel`}</Button>
        ) : (
          <>
            {path.length > 1 && (
              <Button
                size="compact"
                variant="ghost"
                onClick={() => browse(path.slice(0, -1))}
              >{gt`Back`}</Button>
            )}
            <Button size="compact" variant="outline" onClick={() => browse(path)}>
              {items ? gt`Refresh` : gt`Browse files`}
            </Button>
          </>
        )}
      </div>
      {progress !== undefined && <progress className="w-full" max={100} value={progress} />}
      {error && (
        <p
          role="alert"
          className="text-destructive"
        >{gt`File unavailable. Refresh and try again.`}</p>
      )}
      {preview && (
        <div className="rounded-md bg-muted p-2 text-xs">
          <p className="truncate">
            {preview.name} · {formatBytes(preview.size)}
          </p>
          <pre className="max-h-32 overflow-auto whitespace-pre-wrap wrap-anywhere">
            {preview.text.includes("\0") || preview.text.includes("\uFFFD")
              ? gt`No text preview`
              : preview.text}
          </pre>
          {preview.size > 32768 && <p>{gt`First 32 KB only`}</p>}
        </div>
      )}
      {items && (
        <div className="max-h-40 overflow-y-auto">
          {items.length === 0 && <p className="text-muted-foreground">{gt`No files`}</p>}
          {items.map((item) => (
            <div key={item.id} className="flex items-center justify-between gap-1">
              <Button
                disabled={busy}
                variant="ghost"
                size="compact"
                className="min-w-0"
                onClick={() => open(item)}
              >
                {item.directory ? <FolderIcon /> : <FileIcon />}
                <bdi className="truncate">{item.name}</bdi>
              </Button>
              {!item.directory && pickers.showSaveFilePicker && (
                <Button
                  disabled={busy}
                  size="compact"
                  variant="outline"
                  onClick={() => save(item)}
                >{gt`Save as`}</Button>
              )}
            </div>
          ))}
        </div>
      )}
      <div className="flex gap-1">
        {offset > 0 && (
          <Button
            variant="ghost"
            size="compact"
            disabled={busy}
            onClick={() => browse(path, offset - 24)}
          >{gt`Previous`}</Button>
        )}
        {more && (
          <Button
            variant="ghost"
            size="compact"
            disabled={busy}
            onClick={() => browse(path, offset + 24)}
          >{gt`Next`}</Button>
        )}
      </div>
    </div>
  );
}
