import { useGT } from "gt-react";
import type { ReactNode } from "react";

import { isUntitledNote } from "~/lib/noteContext";

export function useNoteTitleText(): (title: string) => string {
  const gt = useGT();
  return (title) => (isUntitledNote(title) ? gt("Untitled note") : title);
}

export function NoteTitleText({ title }: { title: string }): ReactNode {
  const gt = useGT();
  return isUntitledNote(title) ? (
    <span className="text-secondary-label">{gt("Untitled note")}</span>
  ) : (
    title
  );
}
