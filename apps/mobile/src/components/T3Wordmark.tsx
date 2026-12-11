import type { ColorValue } from "react-native";
import Svg, { Path } from "react-native-svg";
import { withUniwind } from "uniwind";

const ThemedPath = withUniwind(Path);

export function T3Wordmark(props: {
  readonly height: number;
  readonly color?: ColorValue;
  readonly colorClassName?: string;
}) {
  const aspectRatio = 1033 / 169;
  return (
    <Svg
      accessibilityLabel="rocc"
      height={props.height}
      width={props.height * aspectRatio}
      viewBox="104 735 1033 169"
    >
      <ThemedPath
        d="M104 735H273Q326 735 326 785Q326 832 285 847L330 904H288L242 849H140V904H104V815H267Q292 815 292 793Q292 770 267 770H104Z M425 735H568Q620 735 620 786V853Q620 904 568 904H425Q374 904 374 853V786Q374 735 425 735Z M432 770Q410 770 410 792V847Q410 869 432 869H561Q584 869 584 847V792Q584 770 561 770Z M882 735L848 770H725Q701 770 701 794V847Q701 869 725 869H886L850 904H719Q666 904 666 852V787Q666 735 719 735Z M1137 735L1103 770H975Q951 770 951 794V847Q951 869 975 869H1137L1101 904H969Q916 904 916 852V787Q916 735 969 735Z"
        color={props.color}
        colorClassName={props.colorClassName}
        fill="currentColor"
      />
    </Svg>
  );
}
