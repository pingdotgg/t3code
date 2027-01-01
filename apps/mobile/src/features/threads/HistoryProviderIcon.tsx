import { MaskedView } from "@expo/ui/community/masked-view";
import { View } from "react-native";
import Svg, { Path } from "react-native-svg";

import { ProviderIcon } from "../../components/ProviderIcon";

const HISTORY_ICON_SIZE = 12;
const HISTORY_ICON_OVERLAP = 6;
// Same cut as web's SidebarProviderStack: the next icon overlaps by 6 pt, and a
// circle around that icon's box is punched out of this one.
const HISTORY_ICON_MASK_PATH =
  "M0 0h12v12H0z M12.5 6 m -9.25 0 a 9.25 9.25 0 1 0 18.5 0 a 9.25 9.25 0 1 0 -18.5 0";

export function HistoryProviderIcon(props: {
  readonly provider: string;
  readonly iconUrl?: string | null | undefined;
}) {
  return (
    <MaskedView
      style={{
        width: HISTORY_ICON_SIZE,
        height: HISTORY_ICON_SIZE,
        marginRight: -HISTORY_ICON_OVERLAP,
        opacity: 0.3,
      }}
      maskElement={
        <Svg width={HISTORY_ICON_SIZE} height={HISTORY_ICON_SIZE}>
          <Path d={HISTORY_ICON_MASK_PATH} fill="#fff" fillRule="evenodd" />
        </Svg>
      }
    >
      <View
        style={{
          width: HISTORY_ICON_SIZE,
          height: HISTORY_ICON_SIZE,
          filter: [{ grayscale: 1 }],
        }}
      >
        <ProviderIcon provider={props.provider} iconUrl={props.iconUrl} size={HISTORY_ICON_SIZE} />
      </View>
    </MaskedView>
  );
}
