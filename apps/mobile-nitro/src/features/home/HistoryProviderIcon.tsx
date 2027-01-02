import { Image, MaskedView, View } from "nitro-ui-renderer";

import { ProviderIcon } from "../modelPicker/ProviderIcon.tsx";
import historyProviderMask from "./historyProviderMask.png";

const HISTORY_ICON_SIZE = 12;
const HISTORY_ICON_LAYOUT = {
  width: HISTORY_ICON_SIZE,
  height: HISTORY_ICON_SIZE,
  marginRight: -6,
} as const;
const MASK_LAYOUT = { width: HISTORY_ICON_SIZE, height: HISTORY_ICON_SIZE } as const;
// Android applies the mask only to a view that has a background.
const MASK_STYLE = { background: "#00000000" } as const;

export function HistoryProviderIcon(props: { readonly driver: string; readonly opacity: number }) {
  return (
    <MaskedView
      layout={HISTORY_ICON_LAYOUT}
      style={MASK_STYLE}
      maskElement={<Image image={historyProviderMask} resizeMode="stretch" layout={MASK_LAYOUT} />}
    >
      <View layout={MASK_LAYOUT}>
        <ProviderIcon driver={props.driver} size={HISTORY_ICON_SIZE} opacity={props.opacity} />
      </View>
    </MaskedView>
  );
}
