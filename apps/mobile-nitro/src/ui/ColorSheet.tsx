import {
  canBecomeHexColor,
  COLOR_SWATCH_ROWS,
  shortHexColor,
  typedHexColor,
} from "@t3tools/client-runtime/color-picker";
import { msg } from "gt-i18n";
import { View } from "nitro-ui-renderer";
import { useState } from "react";

import { FieldRow } from "../features/settings/controls.tsx";
import { useMessages } from "../i18n/messages.ts";
import { SingleScreenStack } from "../navigation/createSheetSplitNavigator.tsx";
import { PresentedGroup } from "../navigation/createSheetStackNavigator.tsx";
import { GroupedRow, GroupedSection } from "./Grouped.tsx";
import { MenuOverlay } from "./MenuButton.tsx";
import { ScrollPage } from "./ScrollPage.tsx";
import { useTheme } from "./theme.ts";

/** The color picker for Android, which has none of its own. */
export function ColorSheet(props: {
  readonly title: string;
  readonly color: string | undefined;
  /** Offers to go back to no color. */
  readonly canClear: boolean;
  readonly onChange: (color: string | undefined) => void;
  /** Follows the last `onChange`. */
  readonly onClose: () => void;
}) {
  return (
    <PresentedGroup
      presentation="formSheet"
      detents={[0.45, 0.9]}
      fitsContent
      onDismiss={props.onClose}
    >
      <SingleScreenStack title={props.title} headerShown>
        <ColorSheetContent {...props} />
      </SingleScreenStack>
    </PresentedGroup>
  );
}

function ColorSheetContent(props: Parameters<typeof ColorSheet>[0]) {
  const m = useMessages();
  const theme = useTheme();
  // The color it opened with: `color` follows each change.
  const [initial] = useState(props.color);
  const [text, setText] = useState(initial ?? "");
  const selected = typedHexColor(text);
  const pick = (color: string | undefined) => {
    props.onChange(color);
    props.onClose();
  };
  return (
    // Not `lazy`: the sheet itself moves above the keyboard, and a List would scroll away from it too.
    <ScrollPage
      gap={24}
      paddingTop={8}
      paddingBottom={24}
      paddingHorizontal={16}
      background={theme.sheet}
    >
      <View key="swatches">
        {COLOR_SWATCH_ROWS.map((swatches) => (
          <View
            key={swatches[0]?.color}
            layout={{ flexDirection: "row", justifyContent: "space-between" }}
          >
            {swatches.map(({ color, label }) => {
              const title = m(label);
              return (
                <View
                  key={color}
                  layout={{ width: 48, height: 48, alignItems: "center", justifyContent: "center" }}
                >
                  <View
                    layout={{
                      width: 40,
                      height: 40,
                      alignItems: "center",
                      justifyContent: "center",
                      borderWidth: selected === color ? 2 : 0,
                    }}
                    style={{ borderColor: color, cornerRadius: 20 }}
                  >
                    <View
                      layout={{ width: 32, height: 32 }}
                      style={{ background: color, cornerRadius: 16 }}
                    />
                  </View>
                  <MenuOverlay
                    items={[]}
                    onSelect={() => {}}
                    onPress={() => pick(color)}
                    accessibilityTitle={
                      selected === color
                        ? m(msg`${{ title }} (selected)`)
                        : m(msg`${{ title }} (not selected)`)
                    }
                  />
                </View>
              );
            })}
          </View>
        ))}
      </View>
      <GroupedSection
        key="hex"
        separated
        problem={
          canBecomeHexColor(text)
            ? undefined
            : m(msg`Enter a color as six hex digits, such as ${{ example: "#2563eb" }}.`)
        }
      >
        <FieldRow
          label={m(msg("Hex color"))}
          placeholder="#2563eb"
          defaultValue={initial ?? ""}
          verbatim
          onChange={(next) => {
            setText(next);
            props.onChange(typedHexColor(next) ?? shortHexColor(next) ?? initial);
          }}
        />
        {props.canClear && initial !== undefined ? (
          <GroupedRow
            icon="arrow.uturn.backward"
            title={m(msg("Use default"))}
            onPress={() => pick(undefined)}
          />
        ) : null}
      </GroupedSection>
    </ScrollPage>
  );
}
