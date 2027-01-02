import { MaskedView } from "@expo/ui/community/masked-view";
import { type ReactNode, useId } from "react";
import { View } from "react-native";
import Svg, { ClipPath, Defs, G, Image as SvgImage, Path } from "react-native-svg";

import { ProviderIcon } from "../../components/ProviderIcon";

const SIZE = 12;
const BOX = { width: SIZE, height: SIZE } as const;
// The icon's box minus web's SidebarProviderStack cut: a 9.25 pt circle around (12.5, 6).
const VISIBLE_PATH = "M0 0H5.46A9.25 9.25 0 0 0 5.46 12H0Z";

export function HistoryProviderIcon(props: {
  readonly provider: string;
  readonly iconUrl?: string | null | undefined;
}) {
  return (
    <View style={{ ...BOX, marginRight: -6, opacity: 0.3 }}>
      {props.provider === "acpRegistry" ? (
        // SVG cannot draw a registry agent's remote icon. MaskedView can, but it mounts a SwiftUI
        // or Compose host per icon, so the other marks stay off it to keep list rows cheap.
        <MaskedView
          style={BOX}
          maskElement={
            <Svg {...BOX}>
              <Path d={VISIBLE_PATH} fill="#fff" />
            </Svg>
          }
        >
          <ProviderIcon provider={props.provider} iconUrl={props.iconUrl} size={SIZE} />
        </MaskedView>
      ) : (
        <ClippedMark>
          {props.provider.trim().toLowerCase() === "antigravity" ? (
            <SvgImage {...BOX} href={require("../../../assets/antigravity.png")} />
          ) : (
            <ProviderIcon provider={props.provider} size={SIZE} />
          )}
        </ClippedMark>
      )}
    </View>
  );
}

function ClippedMark(props: { readonly children: ReactNode }) {
  const clipId = useId();
  return (
    <Svg {...BOX}>
      <Defs>
        <ClipPath id={clipId}>
          <Path d={VISIBLE_PATH} />
        </ClipPath>
      </Defs>
      <G clipPath={`url(#${clipId})`}>{props.children}</G>
    </Svg>
  );
}
