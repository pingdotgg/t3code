/** A field as typed, or an empty string when the form does not have it. */
export const rawText = (fields: FormData, name: string) => {
  const value = fields.get(name);
  return typeof value === "string" ? value : "";
};

export const text = (fields: FormData, name: string) => rawText(fields, name).trim();

/** Entries separated by commas or spaces, each kept once. */
export const list = (fields: FormData, name: string) => [
  ...new Set(
    rawText(fields, name)
      .split(/[\s,]+/u)
      .filter(Boolean),
  ),
];
