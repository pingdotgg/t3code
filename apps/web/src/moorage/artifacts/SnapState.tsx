/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import { CheckIcon } from "lucide-react";

import { Badge } from "~/components/ui/badge";
import type { Artifact } from "./kinds";

/** Whether a Snap still waits for a fix. Nothing for other kinds or an older server. */
export function SnapState({ artifact }: { readonly artifact: Artifact }) {
  if (artifact.kind !== "snap" || artifact.fixed === undefined) return null;
  return artifact.fixed === null ? (
    <Badge size="sm" variant="warning" className="shrink-0">
      Open
    </Badge>
  ) : (
    <Badge size="sm" variant="success" className="shrink-0">
      <CheckIcon aria-hidden />
      Fixed
    </Badge>
  );
}
