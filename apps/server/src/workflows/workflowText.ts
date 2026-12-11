import { splitsSurrogatePair } from "@t3tools/shared/assistantCitations";

const textGraphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

// Cut between grapheme clusters so a flag, joined emoji, or combining mark is never split.
export const cutGraphemes = (text: string, maxLength: number): string => {
  if (maxLength <= 0) return "";
  if (text.length <= maxLength) return text;
  let end = 0;
  for (const { index, segment } of textGraphemes.segment(text)) {
    if (index + segment.length > maxLength) break;
    end = index + segment.length;
  }
  if (end === 0) {
    end = splitsSurrogatePair(text, maxLength) ? maxLength - 1 : maxLength;
  }
  return text.slice(0, end);
};

const DETAIL_KEPT = 2_000;
export const detailCut = (text: string) => cutGraphemes(text, DETAIL_KEPT);

/** An error as one line for a person, with what caused it when the error only wraps something. */
export const text = (error: unknown): string => {
  if (typeof error === "string") return detailCut(error);
  if (typeof error !== "object" || error === null) return String(error);
  // Also an error that came back from the journal, which is its fields and no longer an Error.
  const fields = error as {
    readonly message?: unknown;
    readonly reason?: unknown;
    cause?: unknown;
  };
  const message =
    typeof fields.message === "string" && fields.message !== ""
      ? fields.message
      : typeof fields.reason === "string"
        ? fields.reason
        : "Unknown error";
  return detailCut(fields.cause === undefined ? message : `${message}: ${text(fields.cause)}`);
};

export const engineTag = (definition: {
  readonly name: string;
  readonly version: number;
}): string => `${definition.name}@${definition.version}`;
