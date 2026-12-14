import { useNowMinute } from "~/hooks/useNowMinute";
import { formatRelativeTime } from "~/timestampFormat";

/** How long ago something was, kept right while it stays on screen. */
export function ArtifactAge({
  at,
  full = false,
}: {
  readonly at: string;
  /** "5m ago" instead of "5m". */
  readonly full?: boolean;
}) {
  useNowMinute();
  const age = formatRelativeTime(at);
  return (full ? age?.label : age?.value) ?? null;
}
