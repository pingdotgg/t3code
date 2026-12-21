/**
 * A plain number in <sup> or <sub> as Unicode script digits, so 10<sup>9</sup> stays
 * distinct from 109 in plain text. Anything else returns null.
 */
export function scriptNumber(tagName: string, text: string): string | null {
  const tag = tagName.toLowerCase();
  if ((tag !== "sup" && tag !== "sub") || !/^[+−-]?\d+$/u.test(text)) return null;
  const [digits, plus, minus] = tag === "sup" ? ["⁰¹²³⁴⁵⁶⁷⁸⁹", "⁺", "⁻"] : ["₀₁₂₃₄₅₆₇₈₉", "₊", "₋"];
  return text
    .replace("+", plus)
    .replace(/[−-]/u, minus)
    .replace(/\d/gu, (digit) => digits[Number(digit)]!);
}
