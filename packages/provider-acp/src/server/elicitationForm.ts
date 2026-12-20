import type {
  OrchestrationV2UserInputQuestion,
  ProviderUserInputAnswers,
} from "@t3tools/contracts";
import type * as EffectAcpSchema from "effect-acp/compat";

import { unknownRecord } from "./clientPolicy.ts";

type Field =
  | { readonly kind: "text"; readonly allowsEmpty: boolean }
  | { readonly kind: "number"; readonly integer: boolean }
  | { readonly kind: "boolean" }
  | { readonly kind: "choice"; readonly values: ReadonlySet<string> }
  | {
      readonly kind: "multiChoice";
      readonly values: ReadonlySet<string>;
      readonly minItems: number;
      readonly maxItems: number;
    };

type Option = OrchestrationV2UserInputQuestion["options"][number];

/** A form as the user answers it, and the elicitation response their answers make. */
export interface ElicitationQuestionForm {
  readonly questions: ReadonlyArray<OrchestrationV2UserInputQuestion>;
  readonly respond: (
    answers: ProviderUserInputAnswers,
  ) => EffectAcpSchema.CreateElicitationResponse;
}

export interface ElicitationForm {
  readonly questions: ReadonlyArray<OrchestrationV2UserInputQuestion>;
  /**
   * Types answers as the schema declares them. Unknown keys and options are
   * dropped, as is an answer that does not fit its field. Returns undefined
   * when a required field is left without a valid answer.
   */
  readonly content: (
    answers: ProviderUserInputAnswers,
  ) => Record<string, EffectAcpSchema.ElicitationContentValue> | undefined;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

/** All of `entries` as options, or undefined when any entry cannot be one. */
function choiceOptions(
  entries: unknown,
  toOption: (entry: unknown) => Option | undefined,
): Option[] | undefined {
  if (!Array.isArray(entries) || entries.length === 0) return undefined;
  const options = entries.map(toOption);
  return options.every((option) => option !== undefined) ? distinctLabels(options) : undefined;
}

function hasDistinctLabels(options: ReadonlyArray<Option>): boolean {
  return new Set(options.map((option) => option.label)).size === options.length;
}

function quotedLabel(option: Option): Option {
  const label = JSON.stringify(option.value);
  const description = option.description === option.label ? label : option.description;
  return { ...option, label, description };
}

/** Colliding labels show their quoted values; quote every value if those still collide. */
function distinctLabels(options: Option[]): Option[] {
  if (hasDistinctLabels(options)) return options;
  const counts = new Map<string, number>();
  for (const { label } of options) counts.set(label, (counts.get(label) ?? 0) + 1);
  const relabeled = options.map((option) =>
    counts.get(option.label) === 1 ? option : quotedLabel(option),
  );
  return hasDistinctLabels(relabeled) ? relabeled : options.map(quotedLabel);
}

function enumOptions(entries: unknown): Option[] | undefined {
  if (
    !Array.isArray(entries) ||
    entries.length === 0 ||
    !entries.every((value): value is string => typeof value === "string")
  )
    return undefined;
  const counts = new Map<string, number>();
  for (const value of entries) counts.set(value.trim(), (counts.get(value.trim()) ?? 0) + 1);
  const options = entries.map((value) => {
    const plain = value.trim();
    const label = plain !== "" && counts.get(plain) === 1 ? plain : JSON.stringify(value);
    return { label, description: label, value };
  });
  // A quoted fallback can collide with a literal label; quote every value in that case.
  return new Set(options.map((option) => option.label)).size === options.length
    ? options
    : options.map((option) => {
        const label = JSON.stringify(option.value);
        return { ...option, label, description: label };
      });
}

/** Titled entries (`oneOf` on strings, `anyOf` on array items) carry a title for their `const`. */
function titledOption(entry: unknown): Option | undefined {
  const option = unknownRecord(entry);
  if (typeof option?.const !== "string") return undefined;
  const label = text(option.title) ?? text(option.const) ?? JSON.stringify(option.const);
  return { label, description: text(option.description) ?? label, value: option.const };
}

function parseField(
  property: Readonly<Record<string, unknown>>,
): { readonly field: Field; readonly options: Option[] } | undefined {
  switch (property.type) {
    case "string": {
      // ACP treats a null `enum` or `oneOf` like an omitted one.
      if ((property.enum ?? property.oneOf ?? undefined) === undefined) {
        const allowsEmpty = !(typeof property.minLength === "number" && property.minLength > 0);
        return { field: { kind: "text", allowsEmpty }, options: [] };
      }
      const options = Array.isArray(property.oneOf)
        ? choiceOptions(property.oneOf, titledOption)
        : enumOptions(property.enum);
      return options === undefined
        ? undefined
        : {
            field: { kind: "choice", values: new Set(options.map(optionValue)) },
            options,
          };
    }
    case "array": {
      // String items list plain values in `enum`; titled items list `{ const, title }` in `anyOf`.
      const items = unknownRecord(property.items);
      const options =
        items?.type === "string"
          ? enumOptions(items.enum)
          : items !== undefined && items.type === undefined
            ? choiceOptions(items.anyOf, titledOption)
            : undefined;
      if (options === undefined) return undefined;
      // The schema decode already limits counts to non-negative integers.
      const values = new Set(options.map(optionValue));
      const minItems = typeof property.minItems === "number" ? property.minItems : 0;
      const maxItems = typeof property.maxItems === "number" ? property.maxItems : Infinity;
      // Empty-only questions carry no choice worth asking.
      if (maxItems === 0 || minItems > maxItems || minItems > values.size) return undefined;
      return { field: { kind: "multiChoice", values, minItems, maxItems }, options };
    }
    case "boolean":
      return {
        field: { kind: "boolean" },
        options: [
          { label: "true", description: "Yes", value: "true" },
          { label: "false", description: "No", value: "false" },
        ],
      };
    case "number":
    case "integer":
      return { field: { kind: "number", integer: property.type === "integer" }, options: [] };
    default:
      return undefined;
  }
}

function optionValue(option: Option): string {
  return option.value ?? option.label;
}

const ZERO = 48;

/**
 * The exact value of a literal `Number()` accepted as finite, in a form equal values share: sign,
 * digits without outer zeros, and the power of ten of the last digit. Each digit is read once, so
 * a long run of zeros costs no more than its length.
 */
function exactDecimal(literal: string): string | undefined {
  const decimal = /^0[xob]/i.test(literal) ? BigInt(literal).toString() : literal;
  const match = /^([+-]?)(\d*)(?:\.(\d*))?(?:e([+-]?\d+))?$/i.exec(decimal);
  if (match === null) return undefined;
  const [, sign, whole = "", fraction = "", exponent = "0"] = match;
  const digits = whole + fraction;
  let start = 0;
  while (start < digits.length && digits.charCodeAt(start) === ZERO) start += 1;
  if (start === digits.length) return "0";
  let end = digits.length;
  while (digits.charCodeAt(end - 1) === ZERO) end -= 1;
  const scale = Number(exponent) - fraction.length + (digits.length - end);
  return `${sign === "-" ? "-" : ""}${digits.slice(start, end)}e${scale}`;
}

function typedAnswer(
  field: Field,
  answer: unknown,
): EffectAcpSchema.ElicitationContentValue | undefined {
  switch (field.kind) {
    case "text":
      // The client answers a skipped optional text question with "".
      return typeof answer === "string" && (answer !== "" || field.allowsEmpty)
        ? answer
        : undefined;
    case "boolean":
      if (typeof answer === "boolean") return answer;
      return answer === "true" ? true : answer === "false" ? false : undefined;
    case "number": {
      const literal = typeof answer === "string" ? answer.trim() : undefined;
      const parsed =
        typeof answer === "number"
          ? answer
          : literal !== undefined && literal.length > 0
            ? Number(literal)
            : Number.NaN;
      if (!Number.isFinite(parsed)) return undefined;
      if (!field.integer) return parsed;
      if (!Number.isInteger(parsed)) return undefined;
      // A double rounds integers past 2^53: send one only when the agent reads the typed value
      // back from the JSON number.
      return literal === undefined || exactDecimal(literal) === exactDecimal(JSON.stringify(parsed))
        ? parsed
        : undefined;
    }
    case "choice":
      return typeof answer === "string" && field.values.has(answer) ? answer : undefined;
    case "multiChoice": {
      if (!Array.isArray(answer)) return undefined;
      const selected = [
        ...new Set(
          answer.filter(
            (entry): entry is string => typeof entry === "string" && field.values.has(entry),
          ),
        ),
      ];
      // `[]` is an explicit empty selection, but a selection of only unknown
      // options is not one.
      if (selected.length === 0 && answer.length > 0) return undefined;
      return selected.length >= field.minItems && selected.length <= field.maxItems
        ? selected
        : undefined;
    }
  }
}

/** The schema's `default` as a prefilled answer or preselected options, when it fits the field. */
function suggestedAnswer(
  field: Field,
  value: unknown,
): Pick<OrchestrationV2UserInputQuestion, "initialAnswer" | "initialSelections"> {
  const typed = value === undefined ? undefined : typedAnswer(field, value);
  if (typed === undefined || typed === "") return {};
  if (typeof typed === "number") return { initialAnswer: JSON.stringify(typed) };
  if (field.kind === "text" && typeof typed === "string") return { initialAnswer: typed };
  if (Array.isArray(typed)) return typed.length > 0 ? { initialSelections: typed } : {};
  return { initialSelections: [String(typed)] };
}

/** The schema `default` of a form mapped elsewhere, when it names the question's options. */
function defaultSelections(
  question: OrchestrationV2UserInputQuestion,
  property: Readonly<Record<string, unknown>> | undefined,
): ReadonlyArray<string> | undefined {
  const value = property?.default;
  const values = question.multiSelect === true && Array.isArray(value) ? value : [value];
  const offered = new Set(question.options.map(optionValue));
  return values.length > 0 &&
    values.every((entry): entry is string => typeof entry === "string" && offered.has(entry))
    ? [...new Set(values)]
    : undefined;
}

function requiredIds(schema: Readonly<Record<string, unknown>> | undefined): ReadonlySet<string> {
  return new Set(
    Array.isArray(schema?.required)
      ? schema.required.filter((key): key is string => typeof key === "string")
      : [],
  );
}

/**
 * Applies the schema's `required` list to a form mapped outside `parseElicitationForm`: a single
 * choice the schema leaves optional can be skipped, and one it requires must be answered.
 */
export function withOptionalChoices(
  form: ElicitationQuestionForm,
  requestedSchema: unknown,
): ElicitationQuestionForm {
  const schema = unknownRecord(requestedSchema);
  const properties = unknownRecord(schema?.properties) ?? {};
  const required = requiredIds(schema);
  return {
    questions: form.questions.map((question) => {
      const property = Object.hasOwn(properties, question.id)
        ? unknownRecord(properties[question.id])
        : undefined;
      const optional =
        question.required === undefined &&
        question.multiSelect !== true &&
        question.options.length > 0 &&
        property !== undefined &&
        !required.has(question.id);
      const selections = question.initialSelections ?? defaultSelections(question, property);
      return {
        ...question,
        ...(optional ? { required: false } : {}),
        ...(selections === undefined ? {} : { initialSelections: selections }),
      };
    }),
    respond: (answers) =>
      form.questions.some(
        (question) => required.has(question.id) && !Object.hasOwn(answers, question.id),
      )
        ? { action: "cancel" }
        : form.respond(answers),
  };
}

// Decline unaskable forms; validate types and selection counts, leaving other constraints to the agent.
// `allowOther` lets single choices take typed text, sent as the field's value unless a companion field takes it.
export function parseElicitationForm(
  requestedSchema: unknown,
  message: string,
  { allowOther = false }: { readonly allowOther?: boolean } = {},
): ElicitationForm | undefined {
  const schema = unknownRecord(requestedSchema);
  const required = requiredIds(schema);
  const fields = new Map<string, Field>();
  const parsedFields: Array<{
    readonly id: string;
    readonly property: Readonly<Record<string, unknown>>;
    readonly options: Option[];
  }> = [];
  for (const [id, value] of Object.entries(unknownRecord(schema?.properties) ?? {})) {
    const property = unknownRecord(value);
    const parsed = property === undefined ? undefined : parseField(property);
    // Question ids must survive the contract's trim to round-trip answers.
    if (property === undefined || parsed === undefined || text(id) !== id) return undefined;
    fields.set(id, parsed.field);
    parsedFields.push({ id, property, options: parsed.options });
  }
  // An optional `<id>__other` or `<id>_other` text field is the free-text answer to optional
  // single choice `<id>`: ask them as one question and send custom text to the companion.
  // Multi-select keeps both fields, since it can answer with options and text.
  const companions = new Map<string, string>();
  for (const [id, field] of fields) {
    if (field.kind !== "choice" || required.has(id)) continue;
    const companionId = [`${id}__other`, `${id}_other`].find(
      (candidate) => fields.get(candidate)?.kind === "text" && !required.has(candidate),
    );
    if (companionId !== undefined) {
      companions.set(id, companionId);
    }
  }
  const folded = new Set(companions.values());
  const questions: OrchestrationV2UserInputQuestion[] = [];
  for (const { id, property, options } of parsedFields) {
    if (folded.has(id)) continue;
    const field = fields.get(id);
    const kind = field?.kind;
    questions.push({
      id,
      header: text(property.title) ?? `Question ${questions.length + 1}`,
      question: text(property.description) ?? message,
      options,
      ...(kind === "text" ||
      kind === "number" ||
      companions.has(id) ||
      (allowOther && kind === "choice")
        ? {}
        : { allowCustomAnswer: false }),
      ...(kind === "multiChoice" ? { multiSelect: true } : {}),
      ...(field?.kind === "multiChoice" && field.minItems > 1
        ? { minSelections: field.minItems }
        : {}),
      // An empty selection answers "none" unless the schema demands a choice.
      ...(field?.kind === "multiChoice" && field.minItems > 0 && required.has(id)
        ? { required: true }
        : {}),
      ...(kind !== "multiChoice" && !required.has(id) ? { required: false } : {}),
      ...(field === undefined ? {} : suggestedAnswer(field, property.default)),
    });
    // A prefilled answer the user erases must not be sent as an empty one.
    const asked = questions[questions.length - 1];
    if (asked?.initialAnswer !== undefined && required.has(id)) {
      questions[questions.length - 1] = { ...asked, required: true };
    }
  }
  return {
    questions,
    content: (answers) => {
      const entries: Array<[string, EffectAcpSchema.ElicitationContentValue]> = [];
      for (const [id, field] of fields) {
        if (folded.has(id)) continue;
        const answer = Object.hasOwn(answers, id) ? answers[id] : undefined;
        const typed = answer === undefined ? undefined : typedAnswer(field, answer);
        const companionId = companions.get(id);
        const companion = companionId === undefined ? undefined : fields.get(companionId);
        if (typed !== undefined) entries.push([id, typed]);
        else if (companionId !== undefined && companion !== undefined) {
          const companionAnswer = typedAnswer(companion, answer);
          if (companionAnswer !== undefined) entries.push([companionId, companionAnswer]);
        } else if (
          allowOther &&
          field.kind === "choice" &&
          typeof answer === "string" &&
          answer.trim() !== ""
        ) {
          entries.push([id, answer]);
        } else if (required.has(id)) return undefined;
      }
      // Own properties for every field, `__proto__` included; assigning to
      // `{}` would hit its inherited setter instead.
      return Object.fromEntries(entries);
    },
  };
}
