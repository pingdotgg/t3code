import { splitsSurrogatePair } from "@t3tools/shared/assistantCitations";

const DETAIL_KEPT = 2_000;

const detailCut = (value: string): string =>
  value.length <= DETAIL_KEPT
    ? value
    : value.slice(0, splitsSurrogatePair(value, DETAIL_KEPT) ? DETAIL_KEPT - 1 : DETAIL_KEPT);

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
