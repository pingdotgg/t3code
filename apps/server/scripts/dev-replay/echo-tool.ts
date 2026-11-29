// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";

const WORDS = [
  "amber",
  "river",
  "cloud",
  "forest",
  "quiet",
  "silver",
  "orbit",
  "lantern",
  "meadow",
  "violet",
  "harbor",
  "breeze",
];

export function echoToolPrompt(prompt: unknown): string {
  const texts = Array.isArray(prompt)
    ? prompt.flatMap((block: unknown) =>
        typeof block === "object" &&
        block !== null &&
        "type" in block &&
        block.type === "text" &&
        "text" in block &&
        typeof block.text === "string"
          ? [block.text]
          : [],
      )
    : typeof prompt === "string"
      ? [prompt]
      : [];
  const wrapped = texts.find((text) => text.includes("<user_request>"));
  const text = (
    wrapped?.match(/<user_request>\s*([\s\S]*?)\s*<\/user_request>/)?.[1] ??
    texts.find((text) => !/^\s*<(?:runtime_info|external_|t3_code_)/.test(text)) ??
    ""
  ).replace(/<team_instructions>[\s\S]*?<\/team_instructions>/g, "");
  const prefix = text.trim().split(/\s+/).slice(0, 3).join(" ");
  const filler = Array.from({ length: 18 }, () => WORDS[NodeCrypto.randomInt(WORDS.length)]).join(
    " ",
  );
  return `${prefix}${prefix ? " " : ""}${filler}\n\n`;
}
