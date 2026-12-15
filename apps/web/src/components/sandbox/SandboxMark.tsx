import { useAtomValue } from "@effect/atom-react";
import {
  sandboxMarksAtom,
  sandboxPluginCatalogAtom,
  type SandboxMarkInfo,
} from "@t3tools/client-runtime/state/sandbox-marks";
import { PuzzleIcon, ServerIcon } from "lucide-react";

import { useClientSettings } from "../../hooks/useSettings";
import { selectSandboxControlPlaneUrl } from "../../state/sandboxControlPlane";
import { cn } from "~/lib/utils";
export function useSandboxMarks() {
  const url = useClientSettings(selectSandboxControlPlaneUrl);
  return useAtomValue(sandboxMarksAtom(url));
}

export function useSandboxPluginCatalog() {
  const url = useClientSettings(selectSandboxControlPlaneUrl);
  return useAtomValue(sandboxPluginCatalogAtom(url));
}

export function SandboxMark({
  mark,
  className,
}: {
  readonly mark: SandboxMarkInfo | undefined;
  readonly className?: string;
}) {
  if (!mark) return <PuzzleIcon aria-hidden className={cn("size-3.5 shrink-0", className)} />;
  return (
    <img
      alt=""
      src={mark.src}
      className={cn(
        "size-3.5 shrink-0 rounded-sm object-contain",
        mark.mono && "dark:invert",
        mark.lightBackground && "dark:bg-white dark:p-px",
        className,
      )}
    />
  );
}

export function SandboxProviderLabel({
  description,
  name,
}: {
  readonly description: string;
  readonly name?: string;
}) {
  const marks = useSandboxMarks();
  const mark = marks.get((name || description.split(" ")[0] || "").toLowerCase());
  return (
    <span className="flex min-w-0 items-center gap-2">
      {mark ? (
        <SandboxMark mark={mark} className="size-4" />
      ) : (
        <ServerIcon className="size-3.5 text-muted-foreground" aria-hidden />
      )}
      <span className="truncate">{description}</span>
    </span>
  );
}
