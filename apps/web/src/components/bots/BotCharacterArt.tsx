export type BotSpriteState = "idle" | "working" | "ready" | "off";

export const ink = "#30263e";
const cream = "#fff6df";
const leaf = "#85d96a";
const gold = "#ffbe43";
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

type Pose = { state: BotSpriteState };

export function Pip({ state }: Pose) {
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
}

export function Ember({ state }: Pose) {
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
}

export function Moss({ state }: Pose) {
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
}

export function Nova({ state }: Pose) {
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
}

export function Bolt({ state }: Pose) {
  return (
    <>
      <rect x="20" y="42" width="21" height="18" rx="8" fill={steel} />
      <path d="M20 54H41M2 13l4 3M59 13l-4 3M30 2v3" fill="none" />
      <path d="M19 47C18 43 7 41 7 27C7 1 54 1 54 27C54 41 43 43 42 47Q31 51 19 47Z" />
      <Shine d="M15 22q2-5 8-7" />
      <Face x={30} y={29} state={state} />
    </>
  );
}

export function Coral({ state }: Pose) {
  return (
    <>
      <Feet />
      <path d="M30 15C17-3-5 14 6 34C11 44 24 56 30 56S50 44 55 34C66 14 43-3 30 15Z" />
      <Shine d="M10 22q1-6 7-7" />
      <Face x={30} y={31} state={state} />
    </>
  );
}

export function Frost({ state }: Pose) {
  return (
    <>
      <path d="M6 32C6-1 54-3 55 32L58 49Q60 63 46 55Q38 64 30 55Q21 64 14 55Q1 63 4 49Z" />
      <Shine d="M14 23q2-6 9-8" />
      <path d="M12 42q5-9 9 0m17 0q5-9 9 0" strokeWidth="2" />
      <Face x={30} y={29} state={state} />
    </>
  );
}

export function Terry({ state }: Pose) {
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
}

export function Folio({ state }: Pose) {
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
}

export function Tally({ state }: Pose) {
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
}

export function Echo({ state }: Pose) {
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
}

export function Toast({ state }: Pose) {
  return (
    <>
      <Feet />
      <path d="M8 30C-12 4 74-4 53 30V45Q53 56 41 56H20Q8 56 8 45Z" />
      <path fill={cream} stroke="none" d="M13 28C-2 10 64 6 48 28V43Q48 51 40 51H21Q13 51 13 43Z" />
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

export function Dunk({ state }: Pose) {
  return (
    <>
      <Feet />
      <circle cx="30" cy="31" r="26" />
      <path
        d="M6 21Q29 12 54 21M6 41Q29 50 54 41M30 5V17M30 45V57M11 14Q19 31 11 48M49 14Q41 31 49 48"
        fill="none"
        strokeWidth="2"
      />
      <Shine d="M20 13l4-2" />
      <Face x={30} y={29} state={state} />
    </>
  );
}

export function Blaze({ state }: Pose) {
  return (
    <>
      <path d="M21 43 15 58M39 43 45 58M17 53H43" fill="none" strokeWidth="4" />
      <circle cx="15" cy="56" r="5" fill={steel} />
      <path d="M23 15V9Q23 6 26 6H34Q37 6 37 9V15" fill="none" strokeWidth="5" />
      <path d="M6 28C8 5 52 5 54 28Z" />
      <Shine d="M16 20l5-3" />
      <path d="M6 29H54Q52 50 30 50Q8 50 6 29Z" />
      <path d="M3 28H57" strokeWidth="4" />
      <path
        d="M48 15Q44 12 48 9T48 3M56 19Q52 16 56 13T56 7"
        fill="none"
        stroke={steam}
        strokeWidth="3"
      />
      <Face x={29} y={37} state={state} />
    </>
  );
}

export function Pixel({ state }: Pose) {
  return (
    <>
      <path
        d="M10 20V15Q10 11 16 11H21Q25 11 25 16M36 16Q36 11 40 11H46Q52 11 52 16V21"
        fill={steel}
      />
      <path d="M7 25Q10 13 23 16Q31 18 39 16Q52 13 55 25L60 46C63 60 50 61 42 49L39 45H23L19 50C11 61-1 58 2 46Z" />
      <path d="M11 26h10M16 21v10" strokeWidth="4" />
      <circle cx="43" cy="28" r="3.4" fill={gold} strokeWidth="1.7" />
      <circle cx="50" cy="22" r="3.4" fill={fins} strokeWidth="1.7" />
      <g transform="translate(31 36) scale(.82)">
        <Face x={0} y={0} state={state} />
      </g>
    </>
  );
}

export function Riff({ state }: Pose) {
  return (
    <>
      <Feet />
      <rect x="18" y="5" width="25" height="13" rx="6" fill={handle} />
      <rect x="5" y="12" width="51" height="43" rx="9" />
      <rect x="10" y="27" width="41" height="23" rx="7" fill={cream} strokeWidth="2" />
      <path d="M12 20H23" strokeWidth="4" />
      <circle cx="33" cy="20" r="2.4" fill={paper} strokeWidth="2" />
      <circle cx="41" cy="20" r="2.4" fill={paper} strokeWidth="2" />
      <circle cx="49" cy="20" r="2.4" fill={gold} strokeWidth="2" />
      <Face x={29} y={37} state={state} />
    </>
  );
}

export function Flex({ state }: Pose) {
  return (
    <>
      <Feet />
      <rect x="2" y="11" width="58" height="7" rx="3" fill={steel} />
      <path d="M20 29V16M42 29V16" strokeWidth="7" />
      <rect x="7" y="4" width="9" height="21" rx="4" fill={handle} />
      <rect x="46" y="4" width="9" height="21" rx="4" fill={handle} />
      <path d="M10 39C10 13 51 13 51 39Q51 56 31 56Q10 56 10 39Z" />
      <path d="M10 31Q29 25 51 31" fill="none" stroke={cream} strokeWidth="5" />
      <Face x={30} y={39} state={state} />
    </>
  );
}

export function Axle({ state }: Pose) {
  return (
    <>
      <path d="M4 32V19H16V31M5 31H54Q61 31 61 39V46Q61 50 55 50H8Q2 50 2 44V34Z" />
      <path d="M13 33 16 17Q17 9 25 9H42Q49 9 51 17L55 33Z" />
      <path d="M17 32 20 18Q21 14 26 14H41Q46 14 47 18L50 32Z" fill={cream} strokeWidth="2" />
      <path d="M5 38H9M52 38H57" stroke={gold} strokeWidth="5" />
      <path d="M24 40H41" strokeWidth="4" />
      <circle cx="14" cy="50" r="9" fill={ink} />
      <circle cx="45" cy="50" r="9" fill={ink} />
      <circle cx="14" cy="50" r="5" fill={steel} />
      <circle cx="45" cy="50" r="5" fill={steel} />
      <g transform="translate(33 22) scale(.83)">
        <Face x={0} y={0} state={state} />
      </g>
    </>
  );
}

export function Ace({ state }: Pose) {
  return (
    <>
      <Feet />
      <rect x="9" y="20" width="43" height="36" rx="17" fill={cream} />
      <circle cx="28" cy="8" r="4" fill={gold} />
      <path d="M5 33C2 3 47-3 51 26Q35 34 5 33Z" />
      <path d="M28 9Q39 13 38 26" fill="none" strokeWidth="2" />
      <path d="M12 31Q35 19 53 26Q68 34 51 35Q32 31 12 31Z" />
      <Shine d="M13 23q1-5 7-8" />
      <Face x={29} y={41} state={state} />
    </>
  );
}

export function Scout({ state }: Pose) {
  return (
    <>
      <Feet />
      <path d="M39 12Q60 8 53 24Q51 29 45 29" fill="none" strokeWidth="5" />
      <rect x="16" y="4" width="29" height="16" rx="6" fill={steel} />
      <path d="M24 9V13M30 9V13M36 9V13" strokeWidth="2" />
      <rect x="10" y="16" width="40" height="41" rx="11" />
      <path d="M11 25H49M11 47H49" strokeWidth="2" />
      <Shine d="M18 21h7" />
      <Face x={30} y={35} state={state} />
    </>
  );
}

export function Buoy({ state }: Pose) {
  return (
    <>
      <rect x="26" y="3" width="8" height="19" rx="4" fill={fins} />
      <circle cx="30" cy="35" r="23" />
      <path d="M7 31H53C59 66 1 66 7 31Z" fill={cream} />
      <Shine d="M16 24q2-4 8-6" />
      <Face x={30} y={39} state={state} />
      <path d="M3 55q4 5 9 0M18 59q5 4 10 0" fill="none" stroke={steel} />
    </>
  );
}

export function Titan({ state }: Pose) {
  return (
    <>
      <path d="M9 41V57L21 51H41L53 57V41" fill={steel} />
      <path d="M19 47Q20 57 30 62Q41 57 42 47Z" fill={gold} />
      <rect x="2" y="23" width="58" height="21" rx="6" fill={handle} />
      <path d="M8 24 18 11H44L54 24V43L42 51H20L8 43Z" />
      <rect x="12" y="23" width="38" height="22" rx="10" fill={cream} strokeWidth="2" />
      <path d="M31 16 6 4 13 17 31 22 49 17 56 4Z" fill={gold} />
      <path d="M31 9 37 15 31 22 25 15Z" fill={fins} strokeWidth="2" />
      <Face x={31} y={33} state={state} />
    </>
  );
}
