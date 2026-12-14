import { HistoryIcon } from "lucide-react";

import { useUiTranslation } from "../hooks/useUiTranslation";
import { isSensitiveBranchName } from "../privacy/privacyMode";
import { MiddleTruncate } from "./ui/middle-truncate";

export function PreviousWorktreeItemContent({ branch }: { branch: string | null }) {
  const t = useUiTranslation();
  return (
    <span className="flex min-w-0 items-start gap-1.5">
      <HistoryIcon className="mt-1 size-3" />
      <span className="flex min-w-0 flex-col">
        <span>{t("Previous worktree")}</span>
        {branch ? (
          <span className="min-w-0 text-xs text-muted-foreground">
            <MiddleTruncate
              data-privacy={isSensitiveBranchName(branch) ? "title" : undefined}
              value={branch}
            />
          </span>
        ) : null}
      </span>
    </span>
  );
}
