import { msg } from "gt-react";
import { toAsciiDecimal } from "@t3tools/client-runtime/ascii-digits";
import type { UsageModelPriceOverride } from "@t3tools/contracts/settings";

export const USAGE_PRICE_FIELDS = [
  {
    key: "inputCostPerMillionTokens",
    label: msg({ context: "input tokens" })`Input`,
    optional: false,
  },
  { key: "outputCostPerMillionTokens", label: msg("Output"), optional: false },
  { key: "cacheReadCostPerMillionTokens", label: msg("Cache read"), optional: true },
  { key: "cacheWriteCostPerMillionTokens", label: msg("Cache write"), optional: true },
] as const;

export type UsagePriceForm = { model: string } & Record<
  (typeof USAGE_PRICE_FIELDS)[number]["key"],
  string
>;

export function usagePriceForm(model = "", price?: UsageModelPriceOverride): UsagePriceForm {
  return {
    model,
    inputCostPerMillionTokens: price?.inputCostPerMillionTokens.toString() ?? "",
    outputCostPerMillionTokens: price?.outputCostPerMillionTokens.toString() ?? "",
    cacheReadCostPerMillionTokens: price?.cacheReadCostPerMillionTokens?.toString() ?? "",
    cacheWriteCostPerMillionTokens: price?.cacheWriteCostPerMillionTokens?.toString() ?? "",
  };
}

/** Allow decimal/exponent edits and all deletions, including temporarily invalid values; saving validates
 * the result. */
export function isUsagePriceEdit(previous: string, next: string): boolean {
  if (/^(?:\d*\.?\d*|(?:\d+\.?\d*|\.\d+)e[+-]?\d*)$/i.test(toAsciiDecimal(next))) return true;
  if (next.length >= previous.length) return false;
  let start = 0;
  while (start < next.length && next[start] === previous[start]) start++;
  return next.slice(start) === previous.slice(previous.length - (next.length - start));
}

/** `undefined` for a blank rate, `null` for text that is not a non-negative number. */
export function parseUsagePriceRate(text: string): number | null | undefined {
  const raw = text.trim().replace(",", ".");
  if (raw === "") return undefined;
  if (!/^(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(raw)) {
    // Every staged rate is parsed on each edit, so only text that is not ASCII is converted.
    const ascii = toAsciiDecimal(raw);
    return ascii === raw ? null : parseUsagePriceRate(ascii);
  }
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) return null;
  if (value === 0 && /[1-9]/.test(raw.split(/e/i)[0] ?? "")) return null;
  return value;
}

/** Blank cache prices use the input rate; explicit zero means free. */
export function parseUsagePriceForm(
  form: UsagePriceForm,
): { model: string; price: UsageModelPriceOverride } | null {
  const model = form.model.trim();
  if (model.length === 0) return null;
  const rates: Partial<Record<(typeof USAGE_PRICE_FIELDS)[number]["key"], number>> = {};
  for (const field of USAGE_PRICE_FIELDS) {
    const value = parseUsagePriceRate(form[field.key]);
    if (value === null) return null;
    if (value === undefined) {
      if (field.optional) continue;
      return null;
    }
    rates[field.key] = value;
  }
  if (
    rates.inputCostPerMillionTokens === undefined ||
    rates.outputCostPerMillionTokens === undefined
  ) {
    return null;
  }
  return {
    model,
    price: {
      inputCostPerMillionTokens: rates.inputCostPerMillionTokens,
      outputCostPerMillionTokens: rates.outputCostPerMillionTokens,
      ...(rates.cacheReadCostPerMillionTokens === undefined
        ? {}
        : { cacheReadCostPerMillionTokens: rates.cacheReadCostPerMillionTokens }),
      ...(rates.cacheWriteCostPerMillionTokens === undefined
        ? {}
        : { cacheWriteCostPerMillionTokens: rates.cacheWriteCostPerMillionTokens }),
    },
  };
}
