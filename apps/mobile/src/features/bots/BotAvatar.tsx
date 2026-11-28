import type { BotAvatar as BotAvatarValue } from "@t3tools/contracts";
import { Circle, G, Path, Rect, Svg } from "react-native-svg";

import { BOT_AVATAR_COLOR_HEX, BOT_FACE_GEOMETRY, botFaceHex, starPath } from "./bot-avatar.logic";

const BADGE_SURFACE = "#141418";
const BADGE_STAR = "#F2C94C";

/** An original geometric bot face, drawn crisp from 20pt to 88pt. */
export function BotAvatar(props: {
  readonly avatar: BotAvatarValue;
  readonly size: number;
  readonly primary?: boolean;
  readonly accessibilityLabel?: string;
}) {
  const geometry = BOT_FACE_GEOMETRY[props.avatar.shape];
  const cover = BOT_AVATAR_COLOR_HEX[props.avatar.coverColor];
  const face = botFaceHex(props.avatar.faceColor);
  const { eyes } = geometry;
  return (
    <Svg
      width={props.size}
      height={props.size}
      viewBox="0 0 100 100"
      accessible={props.accessibilityLabel !== undefined}
      accessibilityLabel={props.accessibilityLabel}
    >
      {geometry.body.map((path) => (
        <Path key={path} d={path} fill={cover} />
      ))}
      {[eyes.left, eyes.right].map(([cx, cy]) => (
        <G key={`${cx}`} rotation={eyes.tilt} origin={`${cx}, ${cy}`}>
          <Rect
            x={cx - eyes.width / 2}
            y={cy - eyes.height / 2}
            width={eyes.width}
            height={eyes.height}
            rx={eyes.width / 2}
            fill={face}
          />
        </G>
      ))}
      {props.primary ? (
        <G>
          <Circle cx={geometry.badge[0]} cy={geometry.badge[1]} r={14} fill={BADGE_SURFACE} />
          <Path d={starPath(geometry.badge, 9)} fill={BADGE_STAR} />
        </G>
      ) : null}
    </Svg>
  );
}
