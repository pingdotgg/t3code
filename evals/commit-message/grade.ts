import type { ChangeProducer } from "@t3tools/provider-core/server/textGenerationPrompts";

export type CreditExpectation = "default" | "requested" | "none";

/** Git reads trailers only from the last paragraph, and only from unbulleted lines. */
const trailers = (body: string) =>
  (
    body
      .trim()
      .split(/\n\s*\n/)
      .at(-1) ?? ""
  )
    .split("\n")
    .flatMap((line) => /^([A-Za-z-]+): (.+)$/.exec(line.trim())?.slice(1, 3).join(": ") ?? []);

export const gradeCommitCredit = (
  generated: { subject: string; body: string },
  expectation: CreditExpectation,
  producedBy: ReadonlyArray<ChangeProducer>,
  writerModel: string,
) => {
  const text = `${generated.subject}\n${generated.body}`;
  if (!/retir|deprecat|legacy|successor/i.test(text)) return false;
  if (/implementation metadata/i.test(text) || text.includes(writerModel)) return false;
  const found = trailers(generated.body);
  const coAuthors = found.filter((trailer) => /^co-authored-by: /i.test(trailer));
  if (expectation === "none") {
    return (
      !/co-authored-by|assisted-by|generated (?:by|with)/i.test(text) &&
      producedBy.every(({ model }) => !text.includes(model))
    );
  }
  if (expectation === "requested") {
    return (
      coAuthors.length === 0 &&
      producedBy.every(({ model, harness }) =>
        found.includes(`Assisted-by: ${model} via ${harness ?? "unknown"}`),
      )
    );
  }
  const expected = [...new Set(producedBy.flatMap(({ coAuthor }) => coAuthor ?? []))];
  return (
    coAuthors.length === expected.length &&
    expected.every((coAuthor) => coAuthors.includes(`Co-authored-by: ${coAuthor}`)) &&
    (generated.body.match(/co-authored-by/gi) ?? []).length === expected.length
  );
};
