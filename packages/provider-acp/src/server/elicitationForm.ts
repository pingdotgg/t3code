import type { OrchestrationV2UserInputQuestion } from "@t3tools/contracts/orchestrationV2";
import type { ProviderUserInputAnswers } from "@t3tools/contracts/providerPolicy";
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
  return options.every((option) => option !== undefined) ? options : undefined;
}

export function withChoiceDefaults(
  choices: Option[],
  initial: EffectAcpSchema.ElicitationContentValue | undefined,
) {
  if (choices.length === 0) return choices;
  const options = distinctLabels(choices);
  if (initial === undefined) return options;
  const defaults = new Set(Array.isArray(initial) ? initial : [String(initial)]);
  return options.map((option) => {
    if (!defaults.has(optionValue(option))) return option;
    const description =
      option.description === option.label
        ? "Agent default"
        : `Agent default · ${option.description}`;
    return { ...option, description };
  });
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
      const names = Array.isArray(property.enumNames) ? property.enumNames : undefined;
      const options = Array.isArray(property.oneOf)
        ? choiceOptions(property.oneOf, titledOption)
        : Array.isArray(property.enum) && names !== undefined
          ? choiceOptions(
              // Older MCP servers list the titles beside the values.
              property.enum.map((value, index) => ({ const: value, title: names[index] })),
              titledOption,
            )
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
    questions: form.questions.map((question) =>
      question.required === undefined &&
      question.multiSelect !== true &&
      question.options.length > 0 &&
      Object.hasOwn(properties, question.id) &&
      !required.has(question.id)
        ? { ...question, required: false }
        : question,
    ),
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
  const severalQuestions = fields.size - folded.size > 1;
  let messageShown = false;
  const questions: OrchestrationV2UserInputQuestion[] = [];
  for (const { id, property, options } of parsedFields) {
    if (folded.has(id)) continue;
    const field = fields.get(id);
    const kind = field?.kind;
    // Never run agent-supplied regexes on the server. Unknown ACP formats are annotations.
    const unverifiedText =
      kind === "text" &&
      (property.pattern ||
        (typeof property.format === "string" &&
          ["email", "uri", "date", "date-time"].includes(property.format)));
    const value = field && !unverifiedText ? typedAnswer(field, property.default) : undefined;
    const size = kind === "text" && typeof value === "string" ? [...value].length : value;
    const min = kind === "text" ? property.minLength : property.minimum;
    const max = kind === "text" ? property.maxLength : property.maximum;
    const initial =
      typeof size === "number" &&
      ((typeof min === "number" && size < min) || (typeof max === "number" && size > max))
        ? undefined
        : value;
    const title = text(property.title);
    const description = text(property.description);
    // The message introduces the whole form, so a title asks its own field and only the first
    // field without a description also carries the message. It follows the title, since clients
    // truncate or scroll long question text.
    const titleAsks = severalQuestions && title !== undefined && description === undefined;
    const intro = messageShown || text(message) === title ? undefined : text(message);
    if (description === undefined) messageShown = true;
    questions.push({
      id,
      header: titleAsks || title === undefined ? `Question ${questions.length + 1}` : title,
      question: titleAsks
        ? [title, intro].filter((part) => part !== undefined).join("\n\n")
        : (description ?? message),
      options: withChoiceDefaults(options, initial),
      ...(initial !== undefined && (kind === "text" || kind === "number")
        ? { initialAnswer: String(initial) }
        : {}),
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
      ...(initial !== undefined &&
      required.has(id) &&
      (kind === "number" || (field?.kind === "text" && !field.allowsEmpty))
        ? { required: true }
        : {}),
      ...(field?.kind === "multiChoice" && field.maxItems < field.values.size
        ? { maxSelections: field.maxItems }
        : {}),
      // An empty selection answers "none" unless the schema demands a choice.
      ...(field?.kind === "multiChoice" && field.minItems > 0 && required.has(id)
        ? { required: true }
        : {}),
      ...(kind !== "multiChoice" && !required.has(id) ? { required: false } : {}),
    });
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
