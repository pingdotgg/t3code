import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  canBecomeHexColor,
  COLOR_SWATCH_ROWS,
  typedHexColor,
} from "@t3tools/client-runtime/color-picker";
import { T3UIKit } from "app-t3uikit";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";
import { renderRoot, View, ViewController } from "nitro-ui-renderer";
import { useState } from "react";

import { FieldRow } from "../features/settings/controls.tsx";
import { useMessages } from "../i18n/messages.ts";
import { appAtomRegistry } from "../state/registry.ts";
import { GroupedRow, GroupedSection } from "./Grouped.tsx";
import { MenuOverlay } from "./MenuButton.tsx";
import { ScrollPage } from "./ScrollPage.tsx";
import { useTheme } from "./theme.ts";

interface ColorRequest {
  readonly color: string | undefined;
  /** Offers to go back to no color. */
  readonly canClear: boolean;
  readonly onChange: (color: string | undefined) => void;
}

const requestAtom = Atom.make<ColorRequest | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("nitro:color-sheet"),
);
let sheet: ViewController | undefined;
let native: T3UIKit | undefined;
const uikit = () => (native ??= new T3UIKit());

/** The color picker for Android, which has none of its own. `onClose` follows the last `onChange`. */
export function openColorSheet(title: string, request: ColorRequest, onClose: () => void): void {
  appAtomRegistry.set(requestAtom, request);
  if (sheet === undefined) {
    sheet = new ViewController();
    renderRoot(
      <RegistryContext.Provider value={appAtomRegistry}>
        <ColorSheetHost />
      </RegistryContext.Provider>,
      sheet,
    );
  }
  uikit().presentSheet(
    sheet,
    title,
    "",
    () => {},
    () => {
      if (appAtomRegistry.get(requestAtom) === request) appAtomRegistry.set(requestAtom, null);
      onClose();
    },
  );
}

function ColorSheetHost() {
  const request = useAtomValue(requestAtom);
  return request === null ? null : <ColorSheet request={request} />;
}

function ColorSheet({ request }: { readonly request: ColorRequest }) {
  const m = useMessages();
  const theme = useTheme();
  const [text, setText] = useState(request.color ?? "");
  const selected = typedHexColor(text);
  const pick = (color: string | undefined) => {
    request.onChange(color);
    uikit().dismissSheet();
  };
  return (
    <ScrollPage
      lazy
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
          defaultValue={request.color ?? ""}
          verbatim
          onChange={(next) => {
            setText(next);
            request.onChange(typedHexColor(next) ?? request.color);
          }}
        />
        {request.canClear && request.color !== undefined ? (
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
