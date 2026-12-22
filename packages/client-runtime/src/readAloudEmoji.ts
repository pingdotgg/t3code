import type { SpeakEmoji } from "@t3tools/shared/read-aloud";

const HAS_EMOJI = /\p{Extended_Pictographic}|\p{Regional_Indicator}|⃣/u;
// Presentation selectors and skin tones do not change an emoji's name.
const VARIANT = /[️\u{1F3FB}-\u{1F3FF}]/gu;
const VARIANT_HEXCODE = /-(?:FE0F|1F3F[B-F])\b/g;
// emojibase gives toned emoji their own names, such as "handshake_tone1-3".
const TONE = /_tone\d(?:-\d)?$/;

let names: Promise<SpeakEmoji> | null = null;

/**
 * Names emoji the way screen readers do, by their Unicode CLDR short names ("thumbs up"). The
 * names load only for a reply that has emoji, so others start reading in the same turn.
 */
export function prepareReadAloudEmoji(markdown: string): Promise<SpeakEmoji> | undefined {
  if (!HAS_EMOJI.test(markdown)) return undefined;
  names ??= import("emojibase-data/en/shortcodes/cldr.json").then((module) => {
    const shortcodes: Readonly<Record<string, string | ReadonlyArray<string>>> = module.default;
    const nameByHexcode = new Map<string, string>();
    for (const [hexcode, shortcode] of Object.entries(shortcodes)) {
      const key = hexcode.replace(VARIANT_HEXCODE, "");
      const name = typeof shortcode === "string" ? shortcode : shortcode[0];
      if (name && !nameByHexcode.has(key)) {
        nameByHexcode.set(key, name.replace(TONE, "").replaceAll("_", " "));
      }
    }
    return (emoji) =>
      nameByHexcode.get(
        Array.from(emoji.replace(VARIANT, ""), (character) =>
          character.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0"),
        ).join("-"),
      );
  });
  names.catch(() => {
    names = null;
  });
  return names;
}
