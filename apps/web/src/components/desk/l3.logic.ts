export const L3_AMOUNT_USD = 30_000;
export const L3_AGE_HOURS = 42;

export type L3Issue = {
  readonly id: string;
  readonly title: string;
  readonly url: string;
  readonly createdAt: string;
  readonly amountUsd: number | null;
};

export const amountUsd = (title: string): number | null => {
  const match = title.match(/\$\s?([\d,]+(?:\.\d+)?)/);
  if (!match?.[1]) return null;
  const value = Number(match[1].replace(/,/g, ""));
  return Number.isFinite(value) ? value : null;
};

export const l3Reason = (issue: L3Issue, now: Date, epochMs: number): string | null => {
  const reasons: string[] = [];
  if (issue.amountUsd !== null && issue.amountUsd > L3_AMOUNT_USD) reasons.push("amount over 30k");
  const createdMs = new Date(issue.createdAt).getTime();
  const ageHours = (now.getTime() - createdMs) / 3_600_000;
  if (createdMs >= epochMs && ageHours > L3_AGE_HOURS) reasons.push("pending over 42h");
  return reasons.length === 0 ? null : reasons.join(", ");
};
