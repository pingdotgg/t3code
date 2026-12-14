import type { BotAvatarColor, BotAvatarId } from "@t3tools/contracts";
import { useId } from "react";

import { BOT_COLORS, botProviderAccent } from "./botAvatar.logic";

export type BotSpriteState = "idle" | "working" | "ready" | "off";

const ink = "#30263e";
const cream = "#fff6df";
const leaf = "#85d96a";
const gold = "#ffbe43";
const shade = "#52255e";
const paper = "white";
const blush = "#fe5676";
const tongue = "#f75e78";
const coffee = "#904e37";
const steam = "#ac8f83";
const fins = "#ff8274";
const steel = "#a2a1ba";
const handle = "#9891b0";
const band = "#aaa1c9";
const earpads = "#8c86b4";

const stickerColors = {
  dot: "#686577",
  sun: "#ed641f",
  flower: "#098568",
  blue: "#029aff",
  purple: "#842aff",
};

function Sticker({ provider, id }: { provider: string | undefined; id: BotAvatarId }) {
  const gradient = useId();
  const accent = botProviderAccent(provider);
  const x = id === "bolt" || id === "coral" ? 46 : 52;
  if (accent === "dot") {
    return (
      <circle cx={x - 2} cy="47" r="5" fill={stickerColors.dot} stroke={paper} strokeWidth="2.5" />
    );
  }
  return (
    <g transform={`translate(${x} 49)`} stroke="none">
      <circle r="10.5" fill={paper} stroke={ink} strokeOpacity=".35" strokeWidth="1.5" />
      {accent === "sun" ? (
        <path
          fill={stickerColors.sun}
          d="M0-9 2-5 6-7 5-3 9-2 6 1 8 5 3 5 2 9-1 6-5 8-5 4-9 3-6 0-9-4-4-4-4-8-1-5Z"
        />
      ) : accent === "flower" ? (
        <path
          fill={stickerColors.flower}
          fillRule="evenodd"
          d="M-4-6Q0-12 4-6Q11-6 8 0Q11 6 4 6Q0 12-4 6Q-11 6-8 0Q-11-6-4-6ZM0-3.5 3-1.7V1.7L0 3.5-3 1.7V-1.7Z"
        />
      ) : (
        <>
          <linearGradient id={gradient} x2="0" y2="1">
            <stop stopColor={stickerColors.blue} />
            <stop offset="1" stopColor={stickerColors.purple} />
          </linearGradient>
          <path fill={`url(#${gradient})`} d="M0-9Q2-2 9 0Q2 2 0 9Q-2 2-9 0Q-2-2 0-9" />
        </>
      )}
    </g>
  );
}

function Face({ state, x, y }: { state: BotSpriteState; x: number; y: number }) {
  const working = state === "working";
  return (
    <g transform={`translate(${x} ${y})`} stroke={ink} strokeWidth="2.6" fill="none">
      {[-1, 1].map((side) => (
        <g key={side} transform={`scale(${side} 1)`}>
          <ellipse cx="13" cy="5" rx="4" ry="2.4" stroke="none" fill={blush} opacity=".52" />
          {state === "off" ? (
            <path d="M5 1q3 3 6 0" />
          ) : state === "ready" ? (
            <path d="M4.8 1q3.3-7 6.6 0" strokeWidth="3.4" />
          ) : (
            <>
              {working && (
                <circle cx="8" cy="1" r="6.7" fill={paper} fillOpacity=".64" strokeWidth="2" />
              )}
              <g transform={working ? "translate(-1 2)" : undefined} stroke="none">
                <ellipse cx="8" rx="2.85" ry="4.25" fill={ink} />
                <circle cx="8.6" cy="-1.9" r="1" fill={paper} />
              </g>
            </>
          )}
        </g>
      ))}
      {working ? (
        <path d="M-2 0h4M-1.5 7h3" strokeWidth="2" />
      ) : state === "ready" ? (
        <path d="M-4 4h8c0 7-8 7-8 0Z" fill={tongue} strokeWidth="2" />
      ) : state === "off" ? (
        <ellipse cy="6" rx="1.8" ry="2" fill={ink} stroke="none" />
      ) : (
        <path d="M-3 4q3 4.5 6 0" strokeWidth="2.2" />
      )}
    </g>
  );
}

function Feet() {
  return (
    <g>
      <ellipse cx="19" cy="55" rx="7" ry="5" />
      <ellipse cx="39" cy="55" rx="7" ry="5" />
    </g>
  );
}

function Shine({ d }: { d: string }) {
  return <path d={d} fill="none" stroke={paper} strokeOpacity=".72" strokeWidth="3.4" />;
}

function Character({ id, state }: { id: BotAvatarId; state: BotSpriteState }) {
  switch (id) {
    case "pip":
      return (
        <>
          <Feet />
          <path d="M30 18V9" />
          <circle cx="30" cy="8" r="5" fill={gold} />
          <rect x="2" y="27" width="58" height="17" rx="7" />
          <rect x="7" y="15" width="48" height="40" rx="16" />
          <rect x="12" y="23" width="38" height="25" rx="11" fill={cream} strokeWidth="2" />
          <Face x={31} y={34} state={state} />
        </>
      );
    case "ember":
      return (
        <>
          <Feet />
          <path d="M43 26C65 16 66 46 45 46V39Q60 36 44 32Z" />
          <path d="M5 22C5 10 49 10 49 22Q52 56 29 56H24Q3 56 5 22Z" />
          <ellipse cx="27" cy="21" rx="21" ry="6.5" fill={coffee} stroke={cream} strokeWidth="3" />
          <path
            d="M21 13C25 9 16 9 21 4M32 12C36 8 27 8 32 3"
            stroke={steam}
            fill="none"
            strokeWidth="3.5"
          />
          <Face x={26} y={38} state={state} />
        </>
      );
    case "moss":
      return (
        <>
          <Feet />
          <path fill={leaf} d="M30 24Q6 24 8 6Q29 4 30 24ZM30 24Q27 2 51 3Q53 23 30 24Z" />
          <path d="M7 27H54Q54 56 38 56H23Q7 56 7 27Z" />
          <rect x="4" y="20" width="53" height="11" rx="5.5" />
          <Shine d="M10 25h10" />
          <Face x={29} y={41} state={state} />
        </>
      );
    case "nova":
      return (
        <>
          <path fill={gold} d="M21 45Q18 56 30 62Q42 56 39 45Z" />
          <path fill={fins} d="M15 33Q1 38 4 55L21 48H40L56 55Q59 38 45 33" />
          <path d="M30 3C22 3 9 22 11 41C12 53 48 53 49 41C51 22 38 3 30 3Z" />
          <path fill={fins} d="M18 14Q30-8 42 14Q30 18 18 14Z" />
          <Shine d="M17 29l2-6" />
          <Face x={30} y={32} state={state} />
        </>
      );
    case "bolt":
      return (
        <>
          <rect x="20" y="42" width="21" height="18" rx="8" fill={steel} />
          <path d="M20 54H41M2 13l4 3M59 13l-4 3M30 2v3" fill="none" />
          <path d="M19 47C18 43 7 41 7 27C7 1 54 1 54 27C54 41 43 43 42 47Q31 51 19 47Z" />
          <Shine d="M15 22q2-5 8-7" />
          <Face x={30} y={29} state={state} />
        </>
      );
    case "coral":
      return (
        <>
          <Feet />
          <path d="M30 15C17-3-5 14 6 34C11 44 24 56 30 56S50 44 55 34C66 14 43-3 30 15Z" />
          <Shine d="M10 22q1-6 7-7" />
          <Face x={30} y={31} state={state} />
        </>
      );
    case "frost":
      return (
        <>
          <path d="M6 32C6-1 54-3 55 32L58 49Q60 63 46 55Q38 64 30 55Q21 64 14 55Q1 63 4 49Z" />
          <Shine d="M14 23q2-6 9-8" />
          <path d="M12 42q5-9 9 0m17 0q5-9 9 0" strokeWidth="2" />
          <Face x={30} y={29} state={state} />
        </>
      );
    case "terry":
      return (
        <>
          <Feet />
          <rect x="17" y="7" width="27" height="20" rx="7" fill="none" strokeWidth="6" />
          <rect
            x="17"
            y="7"
            width="27"
            height="20"
            rx="7"
            fill="none"
            stroke={handle}
            strokeWidth="2.5"
          />
          <rect x="4" y="17" width="53" height="38" rx="12" />
          <path d="M4 30H57" />
          <rect x="12" y="25" width="7" height="9" rx="2" fill={gold} />
          <rect x="41" y="25" width="7" height="9" rx="2" fill={gold} />
          <Face x={29} y={41} state={state} />
        </>
      );
    case "folio":
      return (
        <>
          <Feet />
          <rect x="7" y="7" width="47" height="49" rx="10" fill={cream} />
          <rect x="7" y="13" width="47" height="43" rx="10" />
          <path d="M36 13v13l5-4 5 4V13Z" fill={gold} strokeWidth="2" />
          <path d="M4 23h7M4 34h7M4 45h7" strokeWidth="4" />
          <Face x={32} y={36} state={state} />
        </>
      );
    case "tally":
      return (
        <>
          <Feet />
          <rect x="7" y="5" width="47" height="51" rx="12" />
          <rect x="12" y="11" width="37" height="23" rx="9" fill={cream} strokeWidth="2" />
          <path d="M17 41h3m7 0h3m-13 8h3m7 0h3" strokeWidth="5" />
          <rect x="37" y="38" width="10" height="14" rx="4" fill={gold} strokeWidth="2" />
          <Face x={30} y={21} state={state} />
        </>
      );
    case "echo":
      return (
        <>
          <Feet />
          <path d="M7 35C6-6 56-6 55 35" strokeWidth="6" fill="none" />
          <path d="M7 35C6-6 56-6 55 35" strokeWidth="2.5" stroke={band} fill="none" />
          <path d="M6 36C6 5 56 5 56 36Q56 56 31 56Q6 56 6 36Z" />
          <Shine d="M16 25q2-4 7-5" />
          <rect x="2" y="28" width="10" height="19" rx="5" fill={earpads} />
          <rect x="50" y="28" width="10" height="19" rx="5" fill={earpads} />
          <Face x={30} y={35} state={state} />
        </>
      );
    case "toast":
      return (
        <>
          <Feet />
          <path d="M8 30C-12 4 74-4 53 30V45Q53 56 41 56H20Q8 56 8 45Z" />
          <path
            fill={cream}
            stroke="none"
            d="M13 28C-2 10 64 6 48 28V43Q48 51 40 51H21Q13 51 13 43Z"
          />
          <rect
            x="23"
            y="14"
            width="15"
            height="10"
            rx="3"
            fill={gold}
            transform="rotate(-12 30 19)"
            strokeWidth="1.8"
          />
          <Face x={30} y={35} state={state} />
        </>
      );
  }
}

export function BotBlob({
  id,
  color,
  provider,
  state,
}: {
  id: BotAvatarId;
  color: BotAvatarColor;
  provider?: string | undefined;
  state: BotSpriteState;
}) {
  const gradient = useId();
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
      className={state === "off" ? "grayscale" : undefined}
    >
      <linearGradient id={gradient} x2="0" y2="1">
        <stop stopColor={`color-mix(in srgb, ${tint} 57%, white)`} />
        <stop offset=".55" stopColor={tint} />
        <stop offset="1" stopColor={`color-mix(in srgb, ${tint} 76%, ${shade})`} />
      </linearGradient>
      <Character id={id} state={state} />
      <Sticker id={id} provider={provider} />
    </svg>
  );
}
