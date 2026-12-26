import { graphemeCutIndex } from "@t3tools/shared/String";

/**
 * Cuts the middle out of a text longer than `maxChars`. Nitro's label only truncates at the tail,
 * and the end of a path or an ID is what tells two apart.
 */
export function middleEllipsis(text: string, maxChars: number): string {
  const characters = Array.from(text);
  if (characters.length <= maxChars) return text;
  const head = graphemeCutIndex(characters, Math.ceil((maxChars - 1) / 2));
  let tail = characters.length - Math.floor((maxChars - 1) / 2);
  while (graphemeCutIndex(characters, tail) !== tail) tail += 1;
  return `${characters.slice(0, head).join("")}…${characters.slice(tail).join("")}`;
}
