import { useGT } from "gt-react";
import { Switch } from "~/components/ui/switch";
import { LayoutRow, type LayoutSectionProps } from "../shell/layoutSection";

export function ListLayoutSection({ known, editView, disabled }: LayoutSectionProps) {
  const gt = useGT();

  if (known?.type !== "list") return null;
  return (
    <LayoutRow label={gt`Show property names`}>
      <Switch
        size="sm"
        aria-label={gt`Show property names`}
        checked={known.layout.showPropertyNames !== false}
        disabled={disabled}
        onCheckedChange={(showPropertyNames) =>
          editView({ layout: { ...known.layout, showPropertyNames } })
        }
      />
    </LayoutRow>
  );
}
