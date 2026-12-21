import { formatConjunctionList } from "@t3tools/client-runtime/list-format";
import { getLocale, mSource, msg } from "gt-react";

import type { MessageResolver } from "~/i18n/messages";
import {
  parseUsagePriceForm,
  usagePriceForm,
  USAGE_PRICE_FIELDS,
  type UsagePriceForm,
} from "./usagePriceForm";
import type { UsagePriceChange, UsagePriceTarget } from "./usagePriceTargets";

export type UsagePriceField = (typeof USAGE_PRICE_FIELDS)[number]["key"];

export interface UsagePriceDraft {
  readonly id: string;
  readonly model: string;
  readonly isNew: boolean;
  readonly values: Partial<Pick<UsagePriceForm, UsagePriceField>>;
  /** Edited "Map to" model. Absent keeps each environment's mapping; blank removes it. */
  readonly alias?: string;
  readonly removed?: boolean;
}

export function isEmptyUsagePriceDraft(draft: UsagePriceDraft) {
  return (
    draft.isNew &&
    draft.model.trim() === "" &&
    (draft.alias ?? "").trim() === "" &&
    Object.values(draft.values).every((value) => value.trim() === "")
  );
}

function modelPrice(target: UsagePriceTarget, model: string) {
  return target.prices && Object.hasOwn(target.prices, model) ? target.prices[model] : undefined;
}

function modelAlias(target: UsagePriceTarget, model: string) {
  return target.aliases && Object.hasOwn(target.aliases, model) ? target.aliases[model] : undefined;
}

/** Components pass `useMessages()` so placeholders and errors follow a language switch. */
export function usageAliasCell(
  targets: readonly UsagePriceTarget[],
  model: string,
  resolve: MessageResolver = mSource,
) {
  if (targets.some((target) => target.aliases === null))
    return { value: "", placeholder: resolve(msg("Unavailable")) };
  const values = targets.map((target) => modelAlias(target, model) ?? "");
  if (values.some((value) => value !== values[0]))
    return { value: "", placeholder: resolve(msg("Mixed")) };
  return { value: values[0] ?? "", placeholder: resolve(msg("None")) };
}

export function usagePriceCell(
  targets: readonly UsagePriceTarget[],
  model: string,
  field: UsagePriceField,
  resolve: MessageResolver = mSource,
) {
  const optional = USAGE_PRICE_FIELDS.find((entry) => entry.key === field)!.optional;
  const values = targets.map((target) =>
    modelPrice(target, model) ? usagePriceForm(model, modelPrice(target, model))[field] : null,
  );
  if (targets.some((target) => target.prices === null))
    return { value: "", placeholder: resolve(msg("Unavailable")) };
  if (values.some((value) => value !== values[0]))
    return { value: "", placeholder: resolve(msg("Mixed")) };
  return {
    value: values[0] ?? "",
    placeholder:
      values[0] === null
        ? resolve(msg("Automatic"))
        : optional
          ? resolve(msg("Input rate"))
          : "0.00",
  };
}

/** Why a row cannot be saved on one environment; worded once the affected environments are known. */
type UsagePriceError =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "mapped" }
  | { readonly kind: "required"; readonly field: string }
  | { readonly kind: "cycle" };

const usagePriceErrorKey = (error: UsagePriceError) =>
  error.kind === "text"
    ? `text:${error.text}`
    : error.kind === "required"
      ? `required:${error.field}`
      : error.kind;

/** `omitLabels` drops the environment names when the reason applies to every environment saved to. */
function usagePriceErrorText(
  error: UsagePriceError,
  labels: readonly string[],
  resolve: MessageResolver,
  omitLabels = false,
) {
  if (error.kind === "text") return error.text;
  if (error.kind === "mapped") {
    const target = formatConjunctionList(labels, getLocale(), resolve);
    return labels.length > 1
      ? resolve(
          msg`${{ targets: target }} map this model. Remove them from "Apply to" or clear their mappings first.`,
        )
      : resolve(
          msg`${{ target }} maps this model. Remove it from "Apply to" or clear its mapping first.`,
        );
  }
  const target = omitLabels ? null : formatConjunctionList(labels, getLocale(), resolve);
  if (error.kind === "required")
    return target === null
      ? resolve(msg`${{ field: error.field }} is required.`)
      : resolve(msg`${{ field: error.field }} is required on ${{ target }}.`);
  return target === null
    ? resolve(msg("Model mappings cannot form a cycle."))
    : resolve(msg`Model mappings cannot form a cycle on ${{ target }}.`);
}

function usagePriceTablePlan(
  target: UsagePriceTarget,
  drafts: readonly UsagePriceDraft[],
  resolve: MessageResolver,
) {
  const changes: UsagePriceChange[] = [];
  const errors = new Map<string, UsagePriceError>();
  const text = (value: string): UsagePriceError => ({ kind: "text", text: value });
  for (const draft of drafts) {
    if (isEmptyUsagePriceDraft(draft)) continue;
    const model = draft.model.trim();
    const currentAlias = modelAlias(target, model);
    if (draft.removed) {
      if (modelPrice(target, model)) changes.push({ model, price: null });
      if (currentAlias !== undefined) changes.push({ model, alias: null });
      continue;
    }
    const alias = (draft.alias ?? currentAlias ?? "").trim();
    if (alias !== "") {
      if (
        draft.alias === undefined &&
        Object.values(draft.values).some((value) => value.trim() !== "")
      ) {
        errors.set(draft.id, { kind: "mapped" });
        continue;
      }
      if (model === "") errors.set(draft.id, text(resolve(msg("Enter a model ID."))));
      else if (alias === model)
        errors.set(draft.id, text(resolve(msg("Map to a different model."))));
      else {
        if (alias !== currentAlias) changes.push({ model, alias });
        if (modelPrice(target, model)) changes.push({ model, price: null });
      }
      continue;
    }
    if (currentAlias !== undefined) changes.push({ model, alias: null });
    if (
      (currentAlias !== undefined || !draft.isNew) &&
      !modelPrice(target, model) &&
      Object.values(draft.values).every((value) => value.trim() === "")
    )
      continue;
    const original = usagePriceForm(model, modelPrice(target, model));
    const form = { ...original, ...draft.values };
    const parsed = parseUsagePriceForm(form);
    if (parsed === null) {
      const missing = USAGE_PRICE_FIELDS.find(
        (field) => !field.optional && form[field.key].trim() === "",
      );
      errors.set(
        draft.id,
        model === ""
          ? text(resolve(msg("Enter a model ID.")))
          : missing
            ? { kind: "required", field: resolve(missing.label) }
            : text(resolve(msg("Use non-negative numbers for prices."))),
      );
      continue;
    }
    const next = usagePriceForm(model, parsed.price);
    if (USAGE_PRICE_FIELDS.some((field) => original[field.key] !== next[field.key]))
      changes.push(parsed);
  }
  // Check the final batch so clearing a mapping and reversing it in one save stays valid.
  const aliases = new Map(Object.entries(target.aliases ?? {}));
  for (const change of changes) {
    if (!("alias" in change)) continue;
    if (change.alias === null) aliases.delete(change.model);
    else aliases.set(change.model, change.alias);
  }
  for (const draft of drafts) {
    if (draft.removed || errors.has(draft.id)) continue;
    let model = draft.model.trim();
    const seen = new Set<string>();
    while (aliases.has(model)) {
      if (seen.has(model)) {
        errors.set(draft.id, { kind: "cycle" });
        break;
      }
      seen.add(model);
      model = aliases.get(model)!;
    }
  }
  return { changes, errors };
}

export function usagePriceTableChanges(
  target: UsagePriceTarget,
  drafts: readonly UsagePriceDraft[],
  resolve: MessageResolver = mSource,
) {
  const { changes, errors } = usagePriceTablePlan(target, drafts, resolve);
  return {
    changes,
    errors: new Map(
      [...errors].map(([id, error]) => [id, usagePriceErrorText(error, [target.label], resolve)]),
    ),
  };
}

/** One message per row: each reason once, naming the environments it applies to unless it is all of several. */
export function usagePriceTableErrors(
  targets: readonly UsagePriceTarget[],
  drafts: readonly UsagePriceDraft[],
  resolve: MessageResolver = mSource,
) {
  const checked = targets.filter((target) => target.unavailable === null && target.prices !== null);
  const reasons = new Map<string, Map<string, { error: UsagePriceError; labels: string[] }>>();
  for (const target of checked) {
    for (const [id, error] of usagePriceTablePlan(target, drafts, resolve).errors) {
      const row = reasons.get(id) ?? new Map();
      reasons.set(id, row);
      const key = usagePriceErrorKey(error);
      const reason = row.get(key) ?? { error, labels: [] };
      row.set(key, reason);
      reason.labels.push(target.label);
    }
  }
  return new Map(
    [...reasons].map(([id, row]) => [
      id,
      [...row.values()]
        .map(({ error, labels }) =>
          usagePriceErrorText(
            error,
            labels,
            resolve,
            checked.length > 1 && labels.length === checked.length,
          ),
        )
        .join(" "),
    ]),
  );
}
