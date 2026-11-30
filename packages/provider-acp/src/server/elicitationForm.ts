import type {
  OrchestrationV2UserInputQuestion,
  ProviderUserInputAnswers,
  UserInputNotes,
} from "@t3tools/contracts";
import type * as EffectAcpSchema from "effect-acp/compat";

import { unknownRecord } from "./clientPolicy.ts";

type Field =
  | { readonly kind: "text" }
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
    notesByQuestionId?: UserInputNotes,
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
    notesByQuestionId?: UserInputNotes,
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
  const label = text(option?.title) ?? text(option?.const);
  return typeof option?.const === "string" && label !== undefined
    ? { label, description: text(option.description) ?? label, value: option.const }
    : undefined;
}

function parseField(
  property: Readonly<Record<string, unknown>>,
): { readonly field: Field; readonly options: Option[] } | undefined {
  switch (property.type) {
    case "string": {
      // ACP treats a null `enum` or `oneOf` like an omitted one.
      if ((property.enum ?? property.oneOf ?? undefined) === undefined) {
        return { field: { kind: "text" }, options: [] };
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

function typedAnswer(
  field: Field,
  answer: unknown,
): EffectAcpSchema.ElicitationContentValue | undefined {
  switch (field.kind) {
    case "text":
      return typeof answer === "string" ? answer : undefined;
    case "boolean":
      if (typeof answer === "boolean") return answer;
      return answer === "true" ? true : answer === "false" ? false : undefined;
    case "number": {
      const parsed =
        typeof answer === "number"
          ? answer
          : typeof answer === "string" && answer.trim().length > 0
            ? Number(answer.trim())
            : Number.NaN;
      if (!Number.isFinite(parsed)) return undefined;
      return field.integer && !Number.isInteger(parsed) ? undefined : parsed;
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
    respond: (answers, notesByQuestionId) =>
      form.questions.some(
        (question) => required.has(question.id) && !Object.hasOwn(answers, question.id),
      )
        ? { action: "cancel" }
        : form.respond(answers, notesByQuestionId),
  };
}

// Decline unaskable forms; validate types and selection counts, leaving other constraints to the agent.
// `allowOther` lets single choices take typed text, sent as the field's value.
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
  // choice `<id>`: ask them as one question and send custom text to the companion, or, as a
  // note beside the picks, both.
  const companions = new Map<string, string>();
  for (const [id, field] of fields) {
    if ((field.kind !== "choice" && field.kind !== "multiChoice") || required.has(id)) continue;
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
      ...(companions.has(id) ? { supportsNote: true } : {}),
      ...(kind === "multiChoice" ? { multiSelect: true } : {}),
      // An empty selection answers "none" unless the schema demands a choice.
      ...(field?.kind === "multiChoice" && field.minItems > 0 && required.has(id)
        ? { required: true }
        : {}),
      ...(kind !== "multiChoice" && !required.has(id) ? { required: false } : {}),
    });
  }
  return {
    questions,
    content: (answers, notesByQuestionId) => {
      const entries: Array<[string, EffectAcpSchema.ElicitationContentValue]> = [];
      for (const [id, field] of fields) {
        if (folded.has(id)) continue;
        const answer = Object.hasOwn(answers, id) ? answers[id] : undefined;
        const companionId = companions.get(id);
        const typed = answer === undefined ? undefined : typedAnswer(field, answer);
        const note = Object.hasOwn(notesByQuestionId ?? {}, id)
          ? notesByQuestionId?.[id]
          : undefined;
        if (field.kind === "multiChoice" && companionId !== undefined) {
          // Typed text and attachment references appended to the picks go to the companion.
          const values =
            typeof answer === "string" ? [answer] : Array.isArray(answer) ? answer : [];
          const extra = values.filter(
            (value): value is string => typeof value === "string" && !field.values.has(value),
          );
          const picks =
            answer === undefined
              ? undefined
              : typedAnswer(
                  field,
                  values.filter((value) => !extra.includes(value)),
                );
          const other = [...extra, ...(note === undefined ? [] : [note])].join("\n");
          if (Array.isArray(picks) && (picks.length > 0 || other === "")) entries.push([id, picks]);
          if (other !== "") entries.push([companionId, other]);
          continue;
        }
        if (typed !== undefined && companionId !== undefined && note !== undefined) {
          entries.push([id, typed], [companionId, note]);
        } else if (typed !== undefined) entries.push([id, typed]);
        else if (
          allowOther &&
          field.kind === "choice" &&
          typeof answer === "string" &&
          answer.trim() !== ""
        ) {
          entries.push([id, answer]);
        } else if (companionId !== undefined && typeof answer === "string") {
          entries.push([companionId, answer]);
        } else if (required.has(id)) return undefined;
      }
      // Own properties for every field, `__proto__` included; assigning to
      // `{}` would hit its inherited setter instead.
      return Object.fromEntries(entries);
    },
  };
}
