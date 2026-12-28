import type { BotAvatarColor } from "@t3tools/contracts/bots";
import { useId } from "react";
import {
  BOT_CHARACTERS,
  BOT_COLORS,
  botProviderAccent,
  type BotCharacterId,
} from "./botAvatar.logic";
import { ink, type BotSpriteState } from "./BotCharacterArt";

export type { BotSpriteState };
const shade = "#52255e";

const stickerColors = {
  dot: "#686577",
  paper: "white",
  ink: "black",
  outline: "rgb(0 0 0 / .35)",
  claude: "#ed641f",
  sky: "#55afff",
  blue: "#1673ff",
  indigo: "#2449e5",
  kiro: "#9046ff",
  muse: "#0081fb",
};

const monochromeMarks = {
  monochromeFlower:
    "M-4-6Q0-12 4-6Q11-6 8 0Q11 6 4 6Q0 12-4 6Q-11 6-8 0Q-11-6-4-6ZM0-3.5 3-1.7V1.7L0 3.5-3 1.7V-1.7Z",
  pointer: "M-6-7 9 0 2 2-1 9Z",
  terminal: "M-7-7H7V7H-7ZM-3-3V3H3V-3Z",
  slash: "M-8 6 3-8H7L-4 7Z",
  arch: "M-8-5H8V-1H6V6H2V-1H-2V6H-6V-1H-8Z",
  bolt: "M0-9H7L2-2H7L-4 9-2 2H-7Z",
  fork: "M-8 2V-2H-3L3-8 7-5 2 0 7 5 3 8-3 2Z",
  ears: "M-6-7Q-3-7-2-3H2Q3-7 6-7V2C6 10-6 10-6 2Z",
};

function Sticker({ provider, id }: { provider: string | undefined; id: BotCharacterId }) {
  const gradient = useId();
  const accent = botProviderAccent(provider);
  const x = id === "bolt" || id === "coral" ? 47 : 52;
  if (accent === "dot") {
    return (
      <circle
        cx={x - 2}
        cy="47"
        r="5.5"
        fill={stickerColors.dot}
        stroke={stickerColors.paper}
        strokeWidth="2.5"
      />
    );
  }
  const monochrome = Object.hasOwn(monochromeMarks, accent);
  return (
    <g transform={`translate(${x} 50)`} stroke="none">
      <circle
        r="11"
        fill={stickerColors.paper}
        stroke={stickerColors.outline}
        strokeWidth="1.5"
        className={monochrome ? "dark:fill-black dark:stroke-white" : undefined}
      />
      {accent === "sun" ? (
        <path
          fill={stickerColors.claude}
          d="M0-9 2-5 6-7 5-3 9-2 6 1 8 5 3 5 2 9-1 6-5 8-5 4-9 3-6 0-9-4-4-4-4-8-1-5Z"
        />
      ) : accent === "blueSpark" ? (
        <>
          <linearGradient id={gradient} x2="0" y2="1">
            <stop stopColor={stickerColors.sky} />
            <stop offset=".55" stopColor={stickerColors.blue} />
            <stop offset="1" stopColor={stickerColors.indigo} />
          </linearGradient>
          <path fill={`url(#${gradient})`} d="M0-10Q3-3 10 0Q3 3 0 10Q-3 3-10 0Q-3-3 0-10" />
        </>
      ) : accent === "violetGhost" ? (
        <path fill={stickerColors.kiro} d="M-8 6V-1C-8-11 8-11 8-1V6L3 4 0 8-3 4Z" />
      ) : accent === "blueWave" ? (
        <path fill={stickerColors.muse} d="M-9 1Q-6-10 1-4Q5 0 9-4Q7 9 0 5Q-5 1-9 6Z" />
      ) : (
        <path
          fill={stickerColors.ink}
          className="dark:fill-white"
          fillRule="evenodd"
          d={monochromeMarks[accent]}
        />
      )}
    </g>
  );
}

export function BotBlob({
  id,
  color,
  provider,
  state,
}: {
  id: BotCharacterId;
  color: BotAvatarColor;
  provider?: string | undefined;
  state: BotSpriteState;
}) {
  const gradient = useId();
  const Character = BOT_CHARACTERS[id].component;
  const tint = BOT_COLORS[color];
  return (
    <svg
      viewBox="0 0 64 64"
      width="100%"
      height="100%"
      fill={`url(#${gradient})`}
      stroke={ink}
      strokeWidth="2.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <linearGradient id={gradient} x2="0" y2="1">
        <stop stopColor={`color-mix(in srgb, ${tint} 57%, white)`} />
        <stop offset=".55" stopColor={tint} />
        <stop offset="1" stopColor={`color-mix(in srgb, ${tint} 76%, ${shade})`} />
      </linearGradient>
      <g className={state === "off" ? "grayscale" : undefined}>
        <Character state={state} />
      </g>
      <Sticker id={id} provider={provider} />
    </svg>
  );
}
