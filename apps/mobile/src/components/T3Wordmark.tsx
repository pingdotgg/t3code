import { MOBILE_IDENTITY } from "@t3tools/shared/installIdentity";
import type { ColorValue } from "react-native";
import Svg, { Path } from "react-native-svg";
import { withUniwind } from "uniwind";

const ThemedPath = withUniwind(Path);

// The Hub's mark (the Truly Free bird), kept under upstream's export name so its call sites need
// no change. .gitattributes keeps this file through upstream syncs.
export function T3Wordmark(props: {
  readonly height: number;
  readonly color?: ColorValue;
  readonly colorClassName?: string;
}) {
  const aspectRatio = 323 / 251;
  return (
    <Svg
      accessibilityLabel={MOBILE_IDENTITY.productName}
      height={props.height}
      width={props.height * aspectRatio}
      viewBox="30 66 323 251"
    >
      <ThemedPath
        d="M352.815 66.3309C326.962 102.261 312.935 119.783 276.55 119.783C240.165 119.783 203.684 119.712 167.227 119.712C148.436 96.9709 114.756 93.7633 92.0156 112.554L106.45 130.029C70.0889 130.029 56.0615 147.575 30.209 183.481C70.4719 183.481 110.711 183.505 150.998 183.505L193.87 234.707C213.403 258.764 212.134 294.91 200.931 316.741C239.902 287.083 265.251 236.91 228.459 192.984L220.632 183.649L242.726 183.553C279.111 183.553 293.138 166.031 318.991 130.1C271.284 130.1 223.576 130.076 175.845 130.053L167.203 119.735C167.203 90.2205 191.117 66.307 220.632 66.307C220.632 66.2591 341.756 66.3309 352.815 66.3309Z"
        fillRule="evenodd"
        clipRule="evenodd"
        color={props.color}
        colorClassName={props.colorClassName}
        fill="currentColor"
      />
    </Svg>
  );
}
