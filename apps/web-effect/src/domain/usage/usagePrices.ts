import type { UsageModelPriceOverride } from "@t3tools/contracts/settings";
import { formatConjunctionList } from "@t3tools/client-runtime/list-format";
import { mSource, msg, part, plural } from "gt-i18n";
import type { M } from "gt-i18n";
import * as Schema from "effect/Schema";

export const USAGE_PRICE_FIELDS = [
  { key: "inputCostPerMillionTokens", label: msg("Input"), optional: false },
  { key: "outputCostPerMillionTokens", label: msg("Output"), optional: false },
  { key: "cacheReadCostPerMillionTokens", label: msg("Cache read"), optional: true },
  { key: "cacheWriteCostPerMillionTokens", label: msg("Cache write"), optional: true },
] as const;

export type UsagePriceField = (typeof USAGE_PRICE_FIELDS)[number]["key"];

/** One row of the model prices dialog, as typed. `original` is the model it was saved under. */
export const UsagePriceRow = Schema.Struct({
  id: Schema.String,
  original: Schema.NullOr(Schema.String),
  model: Schema.String,
  alias: Schema.String,
  inputCostPerMillionTokens: Schema.String,
  outputCostPerMillionTokens: Schema.String,
  cacheReadCostPerMillionTokens: Schema.String,
  cacheWriteCostPerMillionTokens: Schema.String,
  /** A saved row the user reset to automatic pricing; saving removes its price and mapping. */
  removed: Schema.Boolean,
  /** Cells the selected environments disagree on; each keeps its own value until edited. */
  mixed: Schema.Array(Schema.String),
});
export type UsagePriceRow = typeof UsagePriceRow.Type;

export function usagePriceRows(
  prices: Readonly<Record<string, UsageModelPriceOverride>>,
  aliases: Readonly<Record<string, string>>,
): ReadonlyArray<UsagePriceRow> {
  const models = [...new Set([...Object.keys(prices), ...Object.keys(aliases)])].toSorted();
  return models.map((model) => {
    const price = prices[model];
    return {
      id: model,
      original: model,
      model,
      alias: aliases[model] ?? "",
      inputCostPerMillionTokens: price?.inputCostPerMillionTokens.toString() ?? "",
      outputCostPerMillionTokens: price?.outputCostPerMillionTokens.toString() ?? "",
      cacheReadCostPerMillionTokens: price?.cacheReadCostPerMillionTokens?.toString() ?? "",
      cacheWriteCostPerMillionTokens: price?.cacheWriteCostPerMillionTokens?.toString() ?? "",
      removed: false,
      mixed: [],
    };
  });
}

type CellKey = "alias" | UsagePriceField;
const CELL_KEYS: ReadonlyArray<CellKey> = [
  "alias",
  ...USAGE_PRICE_FIELDS.map((field) => field.key),
];

/** Where prices are saved: one environment's saved prices, or null while they are unknown. */
export interface UsagePriceSource {
  readonly prices: Readonly<Record<string, UsageModelPriceOverride>> | null;
  readonly aliases: Readonly<Record<string, string>>;
}

/**
 * apps/web's merged price table: every model any of the environments prices or maps, with a cell
 * blank and listed in `mixed` where they disagree.
 */
export function mergedPriceRows(
  sources: ReadonlyArray<UsagePriceSource>,
): ReadonlyArray<UsagePriceRow> {
  const loaded = sources.flatMap((source) =>
    source.prices === null ? [] : [usagePriceRows(source.prices, source.aliases)],
  );
  if (loaded.length === 1) return loaded[0]!;
  const models = [...new Set(loaded.flatMap((rows) => rows.map((row) => row.model)))].toSorted();
  return models.map((model) => {
    const each = loaded.map((rows) => rows.find((row) => row.model === model) ?? null);
    const cells: Partial<Record<CellKey, string>> = {};
    const mixed: Array<string> = [];
    for (const key of CELL_KEYS) {
      const values = new Set(each.map((entry) => entry?.[key] ?? ""));
      if (values.size === 1) cells[key] = [...values][0]!;
      else mixed.push(key);
    }
    return { ...emptyPriceRow(model, model), ...cells, original: model, mixed };
  });
}

/** The rows as one environment saves them: its own values in the cells still mixed. */
export function rowsForSource(
  rows: ReadonlyArray<UsagePriceRow>,
  source: UsagePriceSource,
): ReadonlyArray<UsagePriceRow> {
  const own = usagePriceRows(source.prices ?? {}, source.aliases);
  return rows.map((row) => {
    if (row.mixed.length === 0 || row.original === null) return row;
    const saved = own.find((entry) => entry.model === row.original) ?? emptyPriceRow(row.id);
    const ownCells = Object.fromEntries(
      CELL_KEYS.filter((key) => row.mixed.includes(key)).map((key) => [key, saved[key]]),
    );
    return { ...row, ...ownCells, mixed: [] };
  });
}

export const emptyPriceRow = (id: string, model = ""): UsagePriceRow => ({
  id,
  original: null,
  model,
  alias: "",
  inputCostPerMillionTokens: "",
  outputCostPerMillionTokens: "",
  cacheReadCostPerMillionTokens: "",
  cacheWriteCostPerMillionTokens: "",
  removed: false,
  mixed: [],
});

const isBlankNewRow = (row: UsagePriceRow) =>
  row.original === null && row.model.trim() === "" && row.alias.trim() === "" && !hasRates(row);

/** A new row holding only a model ID, as Set price opens it, is not yet tied to a destination. */
export const isModelOnlyPriceRow = (row: UsagePriceRow) =>
  row.original === null && row.alias.trim() === "" && !hasRates(row);

/** Whether the rows differ from what is saved: a typed new row, an edit, or a reset. */
export function usagePriceRowsChanged(
  rows: ReadonlyArray<UsagePriceRow>,
  saved: ReadonlyArray<UsagePriceRow>,
): boolean {
  const kept = rows.filter((row) => !isBlankNewRow(row));
  if (kept.length !== saved.length) return true;
  const byId = new Map(saved.map((row) => [row.id, row]));
  return kept.some((row) => {
    const before = byId.get(row.id);
    return (
      before === undefined ||
      row.removed ||
      row.mixed.length !== before.mixed.length ||
      row.alias !== before.alias ||
      USAGE_PRICE_FIELDS.some((field) => row[field.key] !== before[field.key])
    );
  });
}

/** A typed price, or null when it is not a non-negative number or rounds a positive one to 0. */
function readPrice(raw: string): number | null {
  if (!/^(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(raw)) return null;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) return null;
  if (value === 0 && /[1-9]/.test(raw.split(/e/i)[0] ?? "")) return null;
  return value;
}

const hasRates = (row: UsagePriceRow) =>
  USAGE_PRICE_FIELDS.some((field) => row[field.key].trim() !== "");

/** Why a row cannot be saved on one environment. */
type PriceIssue =
  | { readonly kind: "invalid" | "mapped" | "cycle" }
  | { readonly kind: "required"; readonly field: UsagePriceField };

/**
 * Why a row's rates cannot be saved, or null. Blank cache prices use the input rate. A typed
 * non-number is reported even while another price is blank, so it is not held back.
 */
function priceProblem(row: UsagePriceRow): PriceIssue | null {
  let missing: UsagePriceField | null = null;
  for (const field of USAGE_PRICE_FIELDS) {
    const raw = row[field.key].trim().replace(",", ".");
    if (raw === "") {
      if (!field.optional) missing ??= field.key;
      continue;
    }
    if (readPrice(raw) === null) return { kind: "invalid" };
  }
  return missing === null ? null : { kind: "required", field: missing };
}

/** apps/web's usagePriceIssueMessage: `targets` names the environments; empty means every one. */
function priceIssueMessage(
  issue: PriceIssue,
  targets: ReadonlyArray<string>,
  resolve: M,
  locale: string,
): string {
  const target = formatConjunctionList(targets, locale, resolve);
  switch (issue.kind) {
    case "invalid":
      return resolve(msg("Use non-negative numbers for prices."));
    case "required": {
      const field = resolve(USAGE_PRICE_FIELDS.find((entry) => entry.key === issue.field)!.label);
      return targets.length === 0
        ? resolve(msg`${{ field }} is required.`)
        : resolve(msg`${{ field }} is required on ${{ target }}.`);
    }
    case "cycle":
      return targets.length === 0
        ? resolve(msg("Model mappings cannot form a cycle."))
        : resolve(msg`Model mappings cannot form a cycle on ${{ target }}.`);
    case "mapped":
      return resolve(
        msg`${plural(
          { count: targets.length },
          {
            "=1": part`${{ target }} maps this model. Remove it from "Apply to" or clear its mapping first.`,
            other: part`${{ target }} map this model. Remove them from "Apply to" or clear their mappings first.`,
          },
        )}`,
      );
  }
}

/** Blank cache prices use the input rate; explicit zero means free. Null: not a valid price. */
export function parseUsagePrice(row: UsagePriceRow): UsageModelPriceOverride | null {
  const rates: Partial<Record<UsagePriceField, number>> = {};
  for (const field of USAGE_PRICE_FIELDS) {
    const raw = row[field.key].trim().replace(",", ".");
    if (raw === "") {
      if (field.optional) continue;
      return null;
    }
    const value = readPrice(raw);
    if (value === null) return null;
    rates[field.key] = value;
  }
  if (
    rates.inputCostPerMillionTokens === undefined ||
    rates.outputCostPerMillionTokens === undefined
  ) {
    return null;
  }
  return {
    inputCostPerMillionTokens: rates.inputCostPerMillionTokens,
    outputCostPerMillionTokens: rates.outputCostPerMillionTokens,
    ...(rates.cacheReadCostPerMillionTokens === undefined
      ? {}
      : { cacheReadCostPerMillionTokens: rates.cacheReadCostPerMillionTokens }),
    ...(rates.cacheWriteCostPerMillionTokens === undefined
      ? {}
      : { cacheWriteCostPerMillionTokens: rates.cacheWriteCostPerMillionTokens }),
  };
}

/** The settings patch that turns the saved prices into the rows, or why it cannot. */
export function usagePricePatch(
  rows: ReadonlyArray<UsagePriceRow>,
  saved: {
    readonly label: string;
    readonly prices: Readonly<Record<string, UsageModelPriceOverride>>;
    readonly aliases: Readonly<Record<string, string>>;
  },
  resolve: M = mSource,
  locale = "en-US",
):
  | {
      readonly _tag: "patch";
      readonly usagePriceOverrides: Record<string, UsageModelPriceOverride | null>;
      readonly usageModelAliases: Record<string, string | null>;
    }
  | { readonly _tag: "invalid"; readonly message: string } {
  const prices: Record<string, UsageModelPriceOverride | null> = {};
  const aliases: Record<string, string | null> = {};
  const kept = new Set<string>();
  for (const row of rows) {
    if (row.removed) continue;
    const model = row.model.trim();
    if (model === "" && !hasRates(row) && row.alias.trim() === "") continue;
    if (model === "") return { _tag: "invalid", message: resolve(msg("Enter a model ID.")) };
    if (kept.has(model)) {
      return {
        _tag: "invalid",
        message: resolve(msg("This model already has a row. Edit its prices there.")),
      };
    }
    kept.add(model);
    const alias = row.alias.trim();
    if (alias === model) {
      return { _tag: "invalid", message: resolve(msg("Map to a different model.")) };
    }
    // A mapped model counts as the model it maps to, so its own rates are dropped.
    if (alias === "" && hasRates(row)) {
      const problem = priceProblem(row);
      const price = parseUsagePrice(row);
      if (problem !== null || price === null) {
        return {
          _tag: "invalid",
          message: priceIssueMessage(
            problem ?? { kind: "invalid" },
            [saved.label],
            resolve,
            locale,
          ),
        };
      }
      prices[model] = price;
    } else if (saved.prices[model] !== undefined) {
      prices[model] = null;
    }
    if (alias !== "") aliases[model] = alias;
    else if (saved.aliases[model] !== undefined) aliases[model] = null;
  }
  for (const model of Object.keys(saved.prices)) if (!kept.has(model)) prices[model] = null;
  for (const model of Object.keys(saved.aliases)) if (!kept.has(model)) aliases[model] = null;
  return { _tag: "patch", usagePriceOverrides: prices, usageModelAliases: aliases };
}

/**
 * apps/web's inline row errors, checked against each environment that can save; a row gets one
 * message that covers all of them. `waiting` rows are new rows still to get a price or mapping:
 * they block saving but show no error yet. `incomplete` rows only miss required prices, as while
 * the row is still being filled in.
 */
export function usagePriceRowErrors(
  rows: ReadonlyArray<UsagePriceRow>,
  targets: ReadonlyArray<
    UsagePriceSource & { readonly label: string; readonly unavailable: string | null }
  >,
  resolve: M,
  locale = "en-US",
): {
  readonly errors: ReadonlyMap<string, string>;
  readonly waiting: ReadonlySet<string>;
  readonly incomplete: ReadonlySet<string>;
} {
  const errors = new Map<string, string>();
  const waiting = new Set<string>();
  const checked = rows.filter((row) => !row.removed && !isBlankNewRow(row));
  for (const row of checked) {
    const model = row.model.trim();
    if (model === "") errors.set(row.id, resolve(msg("Enter a model ID.")));
    else if (
      row.original === null &&
      rows.some((other) => other.id !== row.id && other.model.trim() === model)
    )
      errors.set(row.id, resolve(msg("This model already has a row. Edit its prices there.")));
    else if (row.alias.trim() === model)
      errors.set(row.id, resolve(msg("Map to a different model.")));
    else if (row.original === null && row.alias.trim() === "" && !hasRates(row))
      waiting.add(row.id);
  }
  type Found = { readonly issue: PriceIssue; readonly labels: Array<string> };
  const found = new Map<string, Map<string, Found>>();
  const report = (id: string, issue: PriceIssue, label: string) => {
    const key = issue.kind === "required" ? `required:${issue.field}` : issue.kind;
    const issues = found.get(id) ?? new Map<string, Found>();
    const entry = issues.get(key) ?? { issue, labels: [] };
    entry.labels.push(label);
    issues.set(key, entry);
    found.set(id, issues);
  };
  const saveable = targets.filter(
    (target) => target.unavailable === null && target.prices !== null,
  );
  for (const target of saveable) {
    if (target.prices === null) continue;
    const saved = usagePriceRows(target.prices, target.aliases);
    const own = rowsForSource(checked, target);
    const failed = new Set<string>();
    own.forEach((row, index) => {
      const edited = checked[index]!;
      if (errors.has(row.id)) return;
      const before = saved.find((entry) => entry.model === row.original);
      if (row.alias.trim() !== "") {
        // Rates typed over a mixed mapping would be dropped where the model stays mapped.
        if (
          edited.mixed.includes("alias") &&
          USAGE_PRICE_FIELDS.some(
            (field) =>
              !edited.mixed.includes(field.key) &&
              edited[field.key] !== (before?.[field.key] ?? ""),
          )
        ) {
          report(row.id, { kind: "mapped" }, target.label);
          failed.add(row.id);
        }
        return;
      }
      if (row.original !== null && !hasRates(row) && !(before !== undefined && hasRates(before)))
        return;
      const problem = priceProblem(row);
      if (problem !== null) {
        report(row.id, problem, target.label);
        failed.add(row.id);
      }
    });
    const patch = usagePricePatch(
      own,
      { label: target.label, prices: target.prices, aliases: target.aliases },
      resolve,
      locale,
    );
    if (patch._tag === "invalid") continue;
    const aliases = new Map(Object.entries(target.aliases));
    for (const [model, alias] of Object.entries(patch.usageModelAliases)) {
      if (alias === null) aliases.delete(model);
      else aliases.set(model, alias);
    }
    for (const row of checked) {
      if (errors.has(row.id) || failed.has(row.id)) continue;
      let model = row.model.trim();
      const seen = new Set<string>();
      while (aliases.has(model)) {
        if (seen.has(model)) {
          report(row.id, { kind: "cycle" }, target.label);
          break;
        }
        seen.add(model);
        model = aliases.get(model)!;
      }
    }
  }
  const incomplete = new Set<string>();
  for (const [id, issues] of found) {
    const entries = [...issues.values()];
    errors.set(
      id,
      entries
        .map(({ issue, labels }) =>
          // A mapping lives on specific environments, so its message always says which.
          priceIssueMessage(
            issue,
            issue.kind !== "mapped" && labels.length === saveable.length ? [] : labels,
            resolve,
            locale,
          ),
        )
        .join(" "),
    );
    if (entries.every(({ issue }) => issue.kind === "required")) incomplete.add(id);
  }
  return { errors, waiting, incomplete };
}
