/**
 * The text of a <sup> or <sub> number in Unicode script digits, so 10<sup>9</sup> stays distinct
 * from 109 in plain text. Signs can sit on either side, as in 10⁻³ and Ca²⁺, or stand alone when
 * formatting splits them from the digits. Spaces stay in place. Anything else returns null.
 */
export function scriptNumber(tagName: string, text: string): string | null {
  const tag = tagName.toLowerCase();
  if ((tag !== "sup" && tag !== "sub") || !/^\s*[\d+−-][\d+−\s-]*$/u.test(text)) return null;
  const glyphs = tag === "sup" ? "⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻" : "₀₁₂₃₄₅₆₇₈₉₊₋";
  return text.replace(/\S/gu, (char) => glyphs[/\d/u.test(char) ? +char : char === "+" ? 10 : 11]!);
}
