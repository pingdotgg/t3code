import { formatDiffCount } from "@t3tools/client-runtime/diff-count";
import { part, plural, useGT } from "gt-react-native";
import { Pressable } from "react-native";
import { AppText as Text } from "../../components/ui/AppText";
import { GlassSurface } from "../../components/ui/GlassSurface";
import type { ThreadChangeSummary } from "./thread-changes-summary";

export function ThreadChangesPill(props: {
  readonly summary: ThreadChangeSummary;
  readonly onPress: () => void;
}) {
  const gt = useGT();
  const { count, additions, deletions, kind } = props.summary;
  const files = gt`${plural({ count }, { one: part`${{ count }} file`, other: part`${{ count }} files` })}`;
  const insertions = formatDiffCount(additions);
  const removals = formatDiffCount(deletions);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={[
        gt`Review changes`,
        kind === "working-tree" ? gt`Working tree` : gt`Turn changes`,
        files,
        `+${insertions}`,
        `−${removals}`,
      ].join(", ")}
      className="min-h-11 max-w-full items-center justify-center self-center px-2 active:opacity-65"
      onPress={props.onPress}
    >
      <GlassSurface
        chrome="none"
        className="max-w-full flex-row flex-wrap items-center justify-center gap-x-2 rounded-full border border-composer-border px-4 py-1.5"
        style={{ borderRadius: 24 }}
        pointerEvents="none"
      >
        <Text textRole="footnote" className="font-t3-medium text-foreground-secondary">
          {files}
        </Text>
        <Text textRole="footnote" className="tabular-nums text-adaptive-emerald-700-300">
          +{insertions}
        </Text>
        <Text textRole="footnote" className="tabular-nums text-adaptive-rose-700-300">
          −{removals}
        </Text>
      </GlassSurface>
    </Pressable>
  );
}
