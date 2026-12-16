import { useGT, useMessages } from "gt-react";
import type { ToolCallDiffTarget } from "~/diffPanelStore";
import { useRenderedAppearance } from "~/hooks/useTheme";
import { buildFileDiffEntries, getRenderablePatch, useDiffThemeName } from "~/lib/diffRendering";
import { toolCallDiff } from "~/lib/toolCallDiff";
import { useEnvironmentQuery } from "~/state/query";
import type { TurnItemSource } from "../chat/timelineRowContext";
import { StyledDiffCodeView } from "../diffs/StyledDiffCodeView";

export default function GuestDiff({
  source,
  target,
}: {
  readonly source: TurnItemSource;
  readonly target: ToolCallDiffTarget;
}) {
  const gt = useGT();
  const m = useMessages();
  const appearance = useRenderedAppearance();
  const theme = useDiffThemeName(appearance);
  const detail = useEnvironmentQuery(source.detail(target));
  const item = detail.data?.item;
  if (detail.isPending) return gt`Loading tool call diff...`;
  if (item?.type !== "file_change")
    return detail.error ?? gt`No patch available for this selection.`;
  const preview = toolCallDiff(item, undefined, m);
  const patch = getRenderablePatch(preview.patch, `guest:${theme}`, undefined, m);
  return (
    <div className="space-y-2 text-xs">
      {preview.truncated ? (
        <p className="text-muted-foreground">{gt`This preview exceeds the size limit. Changes shown are incomplete.`}</p>
      ) : null}
      {patch?.kind === "files" ? (
        <StyledDiffCodeView
          className="h-[65dvh] w-full"
          items={buildFileDiffEntries(patch.files).map(({ fileDiff, fileKey, fileVersion }) => ({
            type: "diff",
            id: fileKey,
            fileDiff,
            version: fileVersion,
          }))}
          options={{ theme, themeType: appearance, diffStyle: "unified" }}
        />
      ) : patch?.kind === "raw" ? (
        <pre className="overflow-x-auto">{patch.text}</pre>
      ) : preview.content.length > 0 ? (
        preview.content.map(({ label, text }) => (
          <div key={label}>
            <p className="text-muted-foreground">{label}</p>
            <pre className="overflow-x-auto">{text || gt`Empty content.`}</pre>
          </div>
        ))
      ) : (
        gt`No patch available for this selection.`
      )}
    </div>
  );
}
