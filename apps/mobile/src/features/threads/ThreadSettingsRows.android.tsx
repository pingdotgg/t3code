import { SymbolView } from "../../components/ui/AppSymbol";
import { RadioIndicator } from "../../components/ui/RadioIndicator";
import { ModelRowContent, type ModelRowProps } from "./ThreadSettingsRows.shared";

export function ModelRow(props: ModelRowProps) {
  return (
    <ModelRowContent
      {...props}
      subtitleNumberOfLines={2}
      minimumHeight={56}
      leadingSelection={
        props.multiple ? (
          <SymbolView
            name={props.selected ? "checkmark.circle.fill" : "circle"}
            size={20}
            tintColorClassName={props.selected ? "accent-icon" : "accent-icon-muted"}
          />
        ) : (
          <RadioIndicator selected={props.selected} />
        )
      }
    />
  );
}
