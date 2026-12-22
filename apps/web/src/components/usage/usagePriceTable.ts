import { formatConjunctionList } from "@t3tools/client-runtime/list-format";
import { mSource, msg, part, plural } from "gt-react";

import type { MessageResolver } from "~/i18n/messages";
import {
  parseUsagePriceForm,
  parseUsagePriceRate,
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

/** Why a draft cannot be saved on one environment. */
type UsagePriceIssue =
  | { readonly kind: "modelId" | "sameModel" | "invalid" | "mapped" | "cycle" }
  | { readonly kind: "required"; readonly field: UsagePriceField };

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

export function usagePriceTableChanges(
  target: UsagePriceTarget,
  drafts: readonly UsagePriceDraft[],
) {
  const changes: UsagePriceChange[] = [];
  const errors = new Map<string, UsagePriceIssue>();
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
      if (model === "") errors.set(draft.id, { kind: "modelId" });
      else if (alias === model) errors.set(draft.id, { kind: "sameModel" });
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
      // A typed non-number is reported even while another price is blank, so it is not held back.
      errors.set(
        draft.id,
        model === ""
          ? { kind: "modelId" }
          : missing &&
              USAGE_PRICE_FIELDS.every((field) => parseUsagePriceRate(form[field.key]) !== null)
            ? { kind: "required", field: missing.key }
            : { kind: "invalid" },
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

/** `targets` names the environments the issue is limited to; empty means every selected one. */
export function usagePriceIssueMessage(
  issue: UsagePriceIssue,
  targets: readonly string[],
  locale: string,
  resolve: MessageResolver = mSource,
): string {
  const target = formatConjunctionList(targets, locale, resolve);
  switch (issue.kind) {
    case "modelId":
      return resolve(msg("Enter a model ID."));
    case "sameModel":
      return resolve(msg("Map to a different model."));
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

interface UsagePriceRowError {
  readonly message: string;
  /** Only required prices are missing, as while the row is still being filled in. */
  readonly incomplete: boolean;
}

/** Each environment validates on its own; a row gets one message that covers all of them. */
export function usagePriceTableErrors(
  targets: readonly UsagePriceTarget[],
  drafts: readonly UsagePriceDraft[],
  locale: string,
  resolve: MessageResolver = mSource,
) {
  const checked = targets.filter((target) => target.unavailable === null && target.prices !== null);
  type Found = { readonly issue: UsagePriceIssue; readonly labels: string[] };
  const found = new Map<string, Map<string, Found>>();
  for (const target of checked) {
    for (const [id, issue] of usagePriceTableChanges(target, drafts).errors) {
      const key = issue.kind === "required" ? `required:${issue.field}` : issue.kind;
      const issues = found.get(id) ?? new Map<string, Found>();
      const entry = issues.get(key) ?? { issue, labels: [] };
      entry.labels.push(target.label);
      issues.set(key, entry);
      found.set(id, issues);
    }
  }
  return new Map<string, UsagePriceRowError>(
    [...found].map(([id, issues]) => {
      const entries = [...issues.values()];
      const message = entries
        .map(({ issue, labels }) =>
          // A mapping lives on specific environments, so its message always says which.
          usagePriceIssueMessage(
            issue,
            issue.kind !== "mapped" && labels.length === checked.length ? [] : labels,
            locale,
            resolve,
          ),
        )
        .join(" ");
      return [id, { message, incomplete: entries.every(({ issue }) => issue.kind === "required") }];
    }),
  );
}
