import { useGT } from "gt-react";
import { useState } from "react";
import { Button } from "../ui/button";
import type { ProjectSync, SyncState } from "./projectSync";

type Picker = {
  showDirectoryPicker?: (options: { mode: "readwrite" }) => Promise<FileSystemDirectoryHandle>;
  showOpenFilePicker?: (options: { multiple: true }) => Promise<FileSystemFileHandle[]>;
};

export function SyncControls({
  state,
  getSync,
}: {
  state: SyncState;
  getSync: () => ProjectSync | undefined;
}) {
  const gt = useGT();
  const [files, select] = useState<FileSystemFileHandle[]>([]);
  const [folder, setFolder] = useState<FileSystemDirectoryHandle>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const picker = (window as Window & Picker).showOpenFilePicker;
  const directory = (window as Window & Picker).showDirectoryPicker;
  if (!picker) return null;
  async function chooseFolder() {
    setError(false);
    try {
      setFolder(await (window as Window & Picker).showDirectoryPicker?.({ mode: "readwrite" }));
    } catch (e) {
      if (!(e instanceof DOMException && e.name === "AbortError")) setError(true);
    }
  }
  async function choose() {
    setError(false);
    try {
      const picked =
        (await (window as Window & Picker).showOpenFilePicker?.({ multiple: true })) ?? [];
      if (new Set(picked.map((file) => file.name)).size !== picked.length || picked.length > 20) {
        setError(true);
        return;
      }
      select(picked);
    } catch (e) {
      if (!(e instanceof DOMException && e.name === "AbortError")) setError(true);
    }
  }
  async function start() {
    setBusy(true);
    setError(false);
    try {
      if (folder) await getSync()?.startFolder(folder);
      else await getSync()?.start(files);
      setFolder(undefined);
      select([]);
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  }
  const active = state.phase === "live" || state.phase === "waiting";
  const names = files.length ? files.map((file) => file.name) : state.names;
  return (
    <div className="space-y-2 text-xs">
      {state.phase === "conflict" && (
        <p role="alert">{gt`Sync paused. Check both copies, reconcile any differences and select matching files again.`}</p>
      )}
      {active && (
        <strong>{state.phase === "waiting" ? gt`Waiting for matching files` : gt`Syncing`}</strong>
      )}
      {names.length > 0 && (
        <ul className="max-h-20 overflow-auto">
          {names.map((name) => (
            <li key={name}>
              <bdi>{name}</bdi>
            </li>
          ))}
        </ul>
      )}
      {active ? (
        <Button
          variant="outline"
          size="compact"
          onClick={() => getSync()?.stop()}
        >{gt`Stop sync`}</Button>
      ) : files.length || folder ? (
        <>
          {folder ? (
            <>
              <bdi>{folder.name}</bdi>
              <p>{gt`Both people can add and overwrite TXT, MD, SRT, VTT and CSV files in this folder and subfolders. Up to 20 files, 32 KB each. Deletions pause sync.`}</p>
            </>
          ) : (
            <p>{gt`Both people can overwrite these files while connected. Choose identical copies with unique names. Up to 20 files, 32 KB each.`}</p>
          )}
          <div className="flex gap-2">
            <Button
              size="compact"
              disabled={busy}
              onClick={() => void start()}
            >{gt`Start two-way sync`}</Button>
            <Button
              size="compact"
              variant="ghost"
              onClick={() => {
                getSync()?.stop();
                select([]);
                setFolder(undefined);
                setError(false);
              }}
            >{gt`Cancel`}</Button>
          </div>
        </>
      ) : (
        <div className="flex flex-wrap gap-2">
          {directory && (
            <Button
              size="compact"
              variant="outline"
              onClick={() => void chooseFolder()}
            >{gt`Sync folder`}</Button>
          )}
          <Button
            variant="outline"
            size="compact"
            onClick={() => void choose()}
          >{gt`Choose files to sync`}</Button>
        </div>
      )}
      {error && <p role="alert">{gt`Please try again.`}</p>}
    </div>
  );
}
