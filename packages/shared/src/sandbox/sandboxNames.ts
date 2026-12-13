export const SANDBOX_NAME_ADJECTIVES = [
  "grim",
  "stark",
  "swart",
  "auld",
  "wild",
  "bold",
  "keen",
  "sly",
  "stern",
  "fell",
  "swift",
  "frost",
  "storm",
  "iron",
  "ash",
  "dusk",
  "gold",
  "silver",
  "raud",
  "grey",
  "hwit",
  "mirk",
  "hardy",
  "proud",
  "eld",
  "rime",
  "hale",
  "deep",
  "loud",
  "still",
  "lone",
  "free",
  "fair",
  "skarp",
  "tall",
  "mikil",
  "dread",
  "brisk",
  "true",
  "gaunt",
] as const;

export const SANDBOX_NAME_ANIMALS = [
  "wulf",
  "bjorn",
  "ravn",
  "elk",
  "urox",
  "hauk",
  "ern",
  "lynx",
  "galt",
  "otter",
  "bever",
  "rein",
  "hart",
  "fox",
  "sel",
  "hwal",
  "jerv",
  "wisent",
  "lax",
  "owl",
  "hare",
  "oxe",
  "svan",
  "trane",
  "gull",
  "mard",
  "orm",
  "falk",
  "lemming",
  "bukk",
] as const;

const PAIRS = SANDBOX_NAME_ADJECTIVES.flatMap((adjective) =>
  SANDBOX_NAME_ANIMALS.map((animal) => `${adjective}-${animal}`),
);

/**
 * An adjective and an animal of old Scandinavia, such as `grim-wulf`. `seedHex` picks the pair;
 * a pair in `taken` is passed over, and when every pair is taken the name gets a number.
 */
export function generateSandboxName(
  seedHex: string,
  taken: ReadonlySet<string> = new Set(),
): string {
  const seed = Number.parseInt(seedHex.replace(/[^0-9a-f]/gi, "").slice(0, 8) || "0", 16);
  for (let round = 1; ; round++) {
    for (let step = 0; step < PAIRS.length; step++) {
      const pair = PAIRS[(seed + step) % PAIRS.length]!;
      const name = round === 1 ? pair : `${pair}-${round}`;
      if (!taken.has(name)) return name;
    }
  }
}

export type SandboxNameScript = "runes" | "latin";

const RUNES: Readonly<Record<string, string>> = {
  th: "ᚦ",
  ng: "ᛜ",
  a: "ᚨ",
  b: "ᛒ",
  c: "ᚲ",
  d: "ᛞ",
  e: "ᛖ",
  f: "ᚠ",
  g: "ᚷ",
  h: "ᚺ",
  i: "ᛁ",
  j: "ᛃ",
  k: "ᚲ",
  l: "ᛚ",
  m: "ᛗ",
  n: "ᚾ",
  o: "ᛟ",
  p: "ᛈ",
  q: "ᚲ",
  r: "ᚱ",
  s: "ᛊ",
  t: "ᛏ",
  u: "ᚢ",
  v: "ᚹ",
  w: "ᚹ",
  x: "ᚲᛊ",
  y: "ᛁ",
  z: "ᛉ",
  "-": "᛫",
};

/** A sandbox's name in Elder Futhark runes; digits and anything else stay as they are. */
export function sandboxNameInRunes(name: string): string {
  return name.toLowerCase().replace(/th|ng|[a-z-]/g, (letters) => RUNES[letters] ?? letters);
}

/** How a sandbox's name is shown: in runes unless the person chose Latin letters. */
export function displaySandboxName(name: string, script: SandboxNameScript): string {
  return script === "runes" ? sandboxNameInRunes(name) : name;
}
