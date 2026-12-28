import { createDiffClient } from "@t3tools/client-runtime/state/pipelineReadingPath";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { WorkspaceSnapshot } from "@t3tools/contracts/pipelineReadingPath";
import { FileCode2, type LucideIcon } from "lucide-react";
import { connectionAtomRuntime } from "~/connection/runtime";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { cn } from "~/lib/utils";

export const client = createDiffClient(connectionAtomRuntime);
export interface WorkspaceProps {
  environmentId: EnvironmentId;
  projectId: ProjectId;
  data: WorkspaceSnapshot;
}
export const iconClass =
  "flex size-6 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-foreground/10 hover:text-foreground disabled:opacity-35";
export function Tool({
  icon: Icon,
  label,
  onClick,
  disabled = false,
}: {
  icon: LucideIcon;
  label: string;
  onClick: () => void;
  disabled?: boolean;
}) {
  return (
    <SharedTooltipTrigger
      label={label}
      render={
        <button
          type="button"
          className={iconClass}
          aria-label={label}
          disabled={disabled}
          onClick={onClick}
        >
          <Icon className="size-[15px]" strokeWidth={1.65} />
        </button>
      }
    />
  );
}
const badges: Record<string, readonly [string, string]> = {
  ts: ["TS", "bg-file-typescript text-white"],
  tsx: ["TSX", "bg-file-typescript text-white"],
  js: ["JS", "bg-file-javascript text-black"],
  json: ["{}", "bg-[#d9a441] text-black"],
  css: ["#", "bg-[#7655c7] text-white"],
  html: ["<>", "bg-[#e06536] text-white"],
  py: ["Py", "bg-[#306998] text-[#ffde57]"],
  go: ["Go", "bg-[#007d9c] text-white"],
  rs: ["Rs", "bg-[#ae5030] text-white"],
};
export function FileIcon({ path }: { path: string }) {
  const ext = path.split(".").at(-1)?.toLowerCase() ?? "";
  if (ext === "md" || ext === "mdx")
    return (
      <svg
        aria-hidden
        viewBox="0 0 16 14"
        className="h-3.5 w-4 shrink-0 text-workbench-markdown"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.9"
      >
        <path d="M1 12V2l4 5 4-5v10M13 2v9m-2.5-3 2.5 3 2.5-3" />
      </svg>
    );
  const badge =
    badges[
      /^[cm]?tsx?$/.test(ext)
        ? ext.endsWith("x")
          ? "tsx"
          : "ts"
        : /^[cm]?jsx?$/.test(ext)
          ? "js"
          : /^(wxss|scss)$/.test(ext)
            ? "css"
            : ext === "wxml"
              ? "html"
              : ext
    ];
  if (!badge) return <FileCode2 className="size-3.5 shrink-0 text-muted-foreground" />;
  return (
    <span
      aria-hidden
      className={cn(
        "inline-flex size-[14px] shrink-0 items-center justify-center rounded-xs font-sans text-4xs leading-none font-bold tracking-tight select-none",
        badge[0].length > 2 && "text-5xs",
        badge[1],
      )}
    >
      {badge[0]}
    </span>
  );
}
