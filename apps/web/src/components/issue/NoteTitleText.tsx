import { useGT } from "gt-react";
import type { ReactNode } from "react";

import { isUntitledNote } from "~/lib/noteContext";

export function useNoteTitleText(): (title: string, key: string) => string {
  const gt = useGT();
  return (title, key) => (isUntitledNote(title, key) ? gt("Untitled note") : title);
}

export function NoteTitleText({ title, noteKey }: { title: string; noteKey: string }): ReactNode {
  const gt = useGT();
  return isUntitledNote(title, noteKey) ? (
    <span className="text-secondary-label">{gt("Untitled note")}</span>
  ) : (
    title
  );
}
