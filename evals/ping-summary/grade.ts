import type { PingSummaryGenerationResult } from "@t3tools/provider-core/server/textGeneration";

export interface SummaryCase {
  readonly id: string;
  readonly reader: string;
  readonly isThread: boolean;
  /** Who wrote it and what, oldest first. */
  readonly messages: ReadonlyArray<readonly [from: string, text: string]>;
  /** Each matches some point. */
  readonly must: ReadonlyArray<RegExp>;
  /** None matches any point. */
  readonly mustNot: ReadonlyArray<RegExp>;
  /** Messages, counted from 1, that some point has to cite. */
  readonly cites: ReadonlyArray<number>;
  readonly maxPoints?: number;
}

/** What is wrong with a summary; empty when it passes. */
export function gradeSummary(
  fixture: SummaryCase,
  { points }: Pick<PingSummaryGenerationResult, "points">,
): ReadonlyArray<string> {
  const cited = new Set(points.flatMap(({ messages }) => messages.map((index) => index + 1)));
  const maxPoints = fixture.maxPoints ?? 8;
  return [
    ...(points.length === 0 ? ["no points"] : []),
    ...(points.length > maxPoints ? [`${points.length} points, more than ${maxPoints}`] : []),
    ...points.flatMap(({ text, messages }) => [
      ...(messages.length === 0 ? [`cites nothing: ${text}`] : []),
      ...(/https?:|\*\*|^#|\]\(/m.test(text) ? [`not plain text: ${text}`] : []),
    ]),
    ...fixture.must
      .filter((pattern) => !points.some(({ text }) => pattern.test(text)))
      .map((pattern) => `missing ${pattern}`),
    ...fixture.mustNot
      .filter((pattern) => points.some(({ text }) => pattern.test(text)))
      .map((pattern) => `has ${pattern}`),
    ...fixture.cites.filter((n) => !cited.has(n)).map((n) => `does not cite message ${n}`),
  ];
}
