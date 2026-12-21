// TypeScript's lib does not yet type JSON.rawJSON or the reviver's source-text context (Node 22+).
export const RawJson = JSON as unknown as {
  rawJSON(text: string): { readonly rawJSON: string };
  isRawJSON(value: unknown): value is { readonly rawJSON: string };
};

// Keep the original digits of unsafe integers such as 64-bit IDs so JSON.stringify
// writes them as exact numbers in objects and arrays.
export const keepUnsafeInteger = (_key: string, value: unknown, context?: { source?: string }) =>
  typeof value === "number" &&
  !Number.isSafeInteger(value) &&
  context?.source !== undefined &&
  /^-?\d+$/.test(context.source)
    ? RawJson.rawJSON(context.source)
    : value;
