import type { Processor } from "unified";
import { hasWindowsRoot, spacedLinkPaths } from "./markdownLinks.ts";

// Parsers get these characters instead, which a destination can hold, so source offsets stay the
// same. The parentheses are for Windows paths, whose `\(` a parser reads as an escape.
const STAND_INS: ReadonlyArray<readonly [character: string, standIn: string]> = [
  [" ", "\u1680"],
  ["(", "\uF0F1"],
  [")", "\uF0F2"],
];
// A message that has one already, also as an entity or percent-encoded, cannot be restored.
const HAS_STAND_IN =
  /[\u1680\uF0F1\uF0F2]|&#(?:x0*(?:1680|f0f[12])|0*(?:5760|6168[12]));|%E1%9A%80|%EF%83%B[12]/i;

const PLAIN_STAND_INS = STAND_INS.slice(0, 1);
const RESTORED = STAND_INS.flatMap(([character, standIn]) => [
  [standIn, character] as const,
  [encodeURIComponent(standIn), encodeURIComponent(character)] as const,
]);

const mask = (path: string) =>
  (hasWindowsRoot(path) ? STAND_INS : PLAIN_STAND_INS).reduce(
    (text, [character, standIn]) => text.replaceAll(character, standIn),
    path,
  );

function replaceSpacedPaths(markdown: string, replace: (path: string) => string): string {
  const paths = spacedLinkPaths(markdown);
  if (paths.length === 0 || HAS_STAND_IN.test(markdown)) return markdown;
  let result = "";
  let cursor = 0;
  for (const { hrefStart, hrefEnd } of paths) {
    result += markdown.slice(cursor, hrefStart) + replace(markdown.slice(hrefStart, hrefEnd));
    cursor = hrefEnd;
  }
  return result + markdown.slice(cursor);
}

/**
 * `markdown` for a parser that must read a bare local destination with spaces as if it were in
 * angle brackets. Same length, so offsets hold. `unmaskPathSpaces` restores what the parser returns.
 */
export const maskPathSpaces = (markdown: string) => replaceSpacedPaths(markdown, mask);

export function unmaskPathSpaces(text: string): string {
  return RESTORED.reduce((result, [from, to]) => result.replaceAll(from, to), text);
}

/** Writes those destinations in angle brackets, for the native parsers, which take text. */
export const markdownWithAngledPaths = (markdown: string, only?: (path: string) => boolean) =>
  replaceSpacedPaths(markdown, (path) => (only?.(path) === false ? path : `<${path}>`));

/** Reads bare local destinations with spaces as links and images. Must follow `remarkParse`. */
export function remarkKeepPathSpaces(this: Processor) {
  const parse = this.parser;
  if (!parse) return;
  this.parser = (document, file) => {
    const masked = maskPathSpaces(document);
    const tree = parse(masked, file);
    if (masked === document) return tree;
    const pending: object[] = [tree];
    for (let node = pending.pop(); node; node = pending.pop()) {
      for (const [key, value] of Object.entries(node)) {
        if (typeof value === "string") Object.assign(node, { [key]: unmaskPathSpaces(value) });
        else if (typeof value === "object" && value !== null) pending.push(value);
      }
    }
    return tree;
  };
}
