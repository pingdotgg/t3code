import type { ReactNode } from "react";
import { T, useGT } from "gt-react";
import { Button } from "../components/ui/button";
import { useClientSettings } from "../hooks/useSettings";
import { formatDateTimeTimestamp } from "../timestampFormat";
import type { StudyFile, StudyProblem } from "./studyFiles";

export function useTime() {
  const format = useClientSettings((settings) => settings.timestampFormat);
  return (iso: string) => formatDateTimeTimestamp(iso, format) || iso;
}

/** One problem at a time, with the way out next to it. */
export function StudyStatus({
  file,
  problem,
}: {
  file: Pick<StudyFile<unknown>, "path" | "flush" | "load" | "resolve">;
  problem: StudyProblem | null;
}) {
  const gt = useGT();
  if (!problem) return null;
  const text = {
    read: gt`Kepler could not read this file, so it was left untouched. Check that the study folder is available and the file is not damaged.`,
    write: gt`Your latest change is not saved in the study folder yet. It is kept in this browser.`,
    changed: gt`This file changed somewhere else, such as in another tab or on another device. Choose which one to keep.`,
    large: gt`This file would be larger than 1 MB, so the latest change is not saved in the study folder. Remove some material or start another study folder.`,
  }[problem];
  return (
    <div role="alert" className="space-y-2 rounded-lg border border-warning/50 bg-warning/10 p-3">
      <p>{text}</p>
      <p className="font-mono text-xs break-all">{file.path}</p>
      <div className="flex flex-wrap gap-2">
        {problem === "read" && (
          <Button variant="outline" onClick={() => void file.load()}>
            <T>Try again</T>
          </Button>
        )}
        {problem === "write" && (
          <Button variant="outline" onClick={() => void file.flush()}>
            <T>Save again</T>
          </Button>
        )}
        {problem === "changed" && (
          <>
            <Button variant="outline" onClick={() => void file.resolve("mine")}>
              <T>Keep what I have here</T>
            </Button>
            <Button variant="outline" onClick={() => void file.resolve("file")}>
              <T>Use the file</T>
            </Button>
          </>
        )}
      </div>
    </div>
  );
}

export function FileButton({
  accept,
  label,
  choose,
  multiple = false,
  children,
}: {
  accept?: string;
  multiple?: boolean;
  label: string;
  choose: (files: File[]) => void;
  children: ReactNode;
}) {
  return (
    <label className="inline-flex cursor-pointer items-center gap-2 rounded-lg border bg-background px-3 py-1.5 text-sm font-medium shadow-xs hover:bg-muted has-focus-visible:ring-2 has-focus-visible:ring-ring has-focus-visible:ring-inset">
      <input
        className="sr-only"
        type="file"
        aria-label={label}
        accept={accept}
        multiple={multiple}
        onChange={(e) => {
          const files = [...(e.target.files ?? [])];
          e.target.value = "";
          if (files.length) choose(files);
        }}
      />
      {children}
    </label>
  );
}
