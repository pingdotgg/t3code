import { msg, useGT } from "gt-react";
import { OptionSelect } from "../controls/OptionSelect";
import { LayoutRow, type LayoutSectionProps } from "../shell/layoutSection";

const BLOCKS = { "0": 0, "1": 1, "3": 3, "5": 5, "10": 10 } as const;
const CHOICES = [
  { value: "0", label: msg("None") },
  { value: "1", label: msg("1 block") },
  { value: "3", label: msg("3 blocks") },
  { value: "5", label: msg("5 blocks") },
  { value: "10", label: msg("10 blocks") },
] as const;

const blocksKey = (blocks: number | undefined): keyof typeof BLOCKS =>
  blocks === 0 || blocks === 1 || blocks === 5 || blocks === 10
    ? (String(blocks) as keyof typeof BLOCKS)
    : "3";

export function FeedLayoutSection({ known, editView, disabled }: LayoutSectionProps) {
  const gt = useGT();

  if (known?.type !== "feed") return null;
  const layout = known.layout;
  return (
    <LayoutRow label={gt`Page preview`}>
      <OptionSelect<keyof typeof BLOCKS>
        label={gt`Page preview`}
        value={blocksKey(layout.previewBlocks)}
        disabled={disabled}
        choices={CHOICES}
        onChange={(value) => editView({ layout: { ...layout, previewBlocks: BLOCKS[value] } })}
      />
    </LayoutRow>
  );
}
