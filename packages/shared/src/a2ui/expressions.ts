// @effect-diagnostics globalDate:off -- formatDate is a synchronous renderer function; it reads the value's own wall clock in UTC.
import * as Schema from "effect/Schema";

import {
  A2UI_MAX_EXPRESSION_DEPTH,
  isA2uiRecord,
  type A2uiDataModel,
  type A2uiJson,
} from "./protocol.ts";
import { isA2uiRegexError, testA2uiRegex } from "./regex.ts";
import { getAtPointer, joinJsonPointer, parseJsonPointer, setOwn } from "./surface.ts";

/** Where a binding resolves: the data model, the template item it sits in, and template indices. */
export interface A2uiScope {
  readonly dataModel: A2uiDataModel;
  /** Absolute pointer relative paths resolve against: `""` at the root, `/users/0` in a template. */
  readonly basePath: string;
  /** Iteration index of each enclosing template, innermost last. */
  readonly indices: ReadonlyArray<number>;
}

export interface A2uiEvalOptions {
  readonly locale?: string | undefined;
  /** True only while running an action the user triggered; gates `openUrl`. */
  readonly userActivated?: boolean;
}

export const rootA2uiScope = (dataModel: A2uiDataModel): A2uiScope => ({
  dataModel,
  basePath: "",
  indices: [],
});

export class A2uiExpressionError extends Schema.TaggedError<A2uiExpressionError>()(
  "A2uiExpressionError",
  { message: Schema.String, code: Schema.Literals(["EXPRESSION_ERROR", "INVALID_FUNCTION_CALL"]) },
) {}

const expressionError = (
  message: string,
  code: "EXPRESSION_ERROR" | "INVALID_FUNCTION_CALL" = "EXPRESSION_ERROR",
) => new A2uiExpressionError({ message, code });

export interface A2uiValidationResult {
  readonly valid: boolean;
  readonly code?: string;
  readonly message?: string;
  readonly severity?: "error" | "warning" | "info";
}

/** What a user-activated local action asks the host to do. */
export type A2uiLocalEffect = { readonly type: "openUrl"; readonly url: string };

const isBinding = (value: unknown): value is { readonly "@path": string } =>
  isA2uiRecord(value) && typeof value["@path"] === "string";

const isCall = (value: unknown): value is { readonly "@call": string; readonly args?: unknown } =>
  isA2uiRecord(value) && typeof value["@call"] === "string";

const isA2uiValidationResult = (value: unknown): value is A2uiValidationResult =>
  isA2uiRecord(value) && typeof value.valid === "boolean";

/** Relative paths resolve against the enclosing template item. */
export function resolveA2uiPath(path: string, scope: A2uiScope): string {
  if (path.startsWith("/")) return path;
  if (path === "" || path === ".") return scope.basePath;
  // Relative tokens are already escaped; decode them so joining does not escape them twice.
  return joinJsonPointer(
    scope.basePath,
    path.split("/").map((token) => token.replaceAll("~1", "/").replaceAll("~0", "~")),
  );
}

export function readA2uiPath(path: string, scope: A2uiScope): unknown {
  const tokens = parseJsonPointer(resolveA2uiPath(path, scope));
  return tokens === undefined ? undefined : getAtPointer(scope.dataModel, tokens);
}

/** The spec's coercion table for `DynamicBoolean`. */
export function coerceA2uiBoolean(value: unknown): boolean {
  if (typeof value === "boolean") return value;
  if (isA2uiValidationResult(value)) return value.valid;
  if (typeof value === "string") return value.toLowerCase() === "true";
  if (typeof value === "number") return value !== 0;
  return false;
}

/** The spec's string conversion for interpolation and text properties. */
export function a2uiDisplayString(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    return "";
  }
}

const DECIMAL_NUMBER = /^[+-]?(?:[0-9]+\.?[0-9]*|\.[0-9]+)(?:[eE][+-]?[0-9]+)?$/;

export function parseA2uiNumber(value: unknown): number {
  if (typeof value === "number") return value;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (typeof value === "string") {
    const trimmed = value.trim();
    return DECIMAL_NUMBER.test(trimmed) ? Number(trimmed) : Number.NaN;
  }
  return Number.NaN;
}

function unescapeLiteral(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(unescapeLiteral);
  if (!isA2uiRecord(value)) return value;
  // fromEntries keeps a `__proto__` key as data rather than setting the prototype.
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [
      key.startsWith("@@") ? key.slice(1) : key,
      unescapeLiteral(entry),
    ]),
  );
}

const MAX_EVALUATION_STEPS = 10_000;
const MAX_FORMATTED_LENGTH = 10_000;
let evaluationSteps = 0;

/** Resolves a `Dynamic*` value: a literal, a `{"@path"}` binding, or a `{"@call"}` function call. */
export function evaluateA2ui(
  value: unknown,
  scope: A2uiScope,
  options: A2uiEvalOptions = {},
  depth = 0,
): unknown {
  if (depth > A2UI_MAX_EXPRESSION_DEPTH) {
    throw expressionError("Expression nesting is too deep.");
  }
  // One budget per top-level evaluation: nested calls and interpolations can branch, so depth
  // alone does not bound the work. Evaluation is synchronous, so a module counter is safe.
  if (depth === 0) evaluationSteps = 0;
  if (++evaluationSteps > MAX_EVALUATION_STEPS) {
    throw expressionError("Expression is too costly to evaluate.");
  }
  if (isBinding(value)) return readA2uiPath(value["@path"], scope);
  if (isCall(value)) return callA2uiFunction(value, scope, options, depth + 1);
  return unescapeLiteral(value);
}

function args(call: { readonly args?: unknown }): Record<string, unknown> {
  return isA2uiRecord(call.args) ? call.args : {};
}

function callA2uiFunction(
  call: { readonly "@call": string; readonly args?: unknown },
  scope: A2uiScope,
  options: A2uiEvalOptions,
  depth: number,
): unknown {
  const raw = args(call);
  const arg = (name: string) => evaluateA2ui(raw[name], scope, options, depth);
  const optionalNumber = (name: string) => {
    if (raw[name] === undefined) return undefined;
    const number = parseA2uiNumber(arg(name));
    return Number.isFinite(number) ? number : undefined;
  };
  switch (call["@call"]) {
    case "@index": {
      const index = scope.indices.at(-1);
      if (index === undefined) {
        throw expressionError("@index is only available inside a list template.");
      }
      return index + (optionalNumber("offset") ?? 0);
    }
    case "required": {
      const value = arg("value");
      const valid = !(
        value === null ||
        value === undefined ||
        value === "" ||
        (Array.isArray(value) && value.length === 0)
      );
      return valid ? { valid } : { valid, message: "This field is required." };
    }
    case "regex": {
      const pattern = raw.pattern;
      if (typeof pattern !== "string") throw expressionError("regex needs a string pattern.");
      try {
        return { valid: testA2uiRegex(pattern, a2uiDisplayString(arg("value"))) };
      } catch (error) {
        throw expressionError(isA2uiRegexError(error) ? error.message : "Invalid pattern.");
      }
    }
    case "length": {
      const value = arg("value");
      const length =
        typeof value === "string"
          ? Array.from(value).length
          : Array.isArray(value)
            ? value.length
            : 0;
      const min = optionalNumber("min");
      const max = optionalNumber("max");
      if (min !== undefined && length < min) {
        return { valid: false, message: `Minimum length is ${min}.` };
      }
      if (max !== undefined && length > max) {
        return { valid: false, message: `Maximum length is ${max}.` };
      }
      return { valid: true };
    }
    case "numeric": {
      const number = parseA2uiNumber(arg("value"));
      if (!Number.isFinite(number))
        return { valid: false, message: "Value must be a valid number." };
      const min = optionalNumber("min");
      const max = optionalNumber("max");
      if (min !== undefined && number < min)
        return { valid: false, message: `Minimum value is ${min}.` };
      if (max !== undefined && number > max)
        return { valid: false, message: `Maximum value is ${max}.` };
      return { valid: true };
    }
    case "email": {
      const value = arg("value");
      const valid = typeof value === "string" && EMAIL.test(value);
      return valid
        ? { valid }
        : {
            valid,
            code: "INVALID_EMAIL",
            severity: "error",
            message: "Please enter a valid email address (e.g. user@example.com).",
          };
    }
    case "formatString":
      return formatA2uiString(a2uiDisplayString(arg("value")), scope, options, depth);
    case "formatNumber": {
      const number = parseA2uiNumber(arg("value"));
      if (!Number.isFinite(number)) return "";
      return numberFormat(options.locale, {
        decimals: optionalNumber("decimals"),
        grouping: raw.grouping === undefined ? undefined : coerceA2uiBoolean(arg("grouping")),
      }).format(number);
    }
    case "formatCurrency": {
      const number = parseA2uiNumber(arg("value"));
      if (!Number.isFinite(number)) return "";
      const currency = a2uiDisplayString(arg("currency")).toUpperCase();
      try {
        return numberFormat(options.locale, {
          currency,
          // Omitted, the currency's own precision applies: 0 for JPY, 3 for KWD.
          decimals: optionalNumber("decimals"),
          grouping: raw.grouping === undefined ? undefined : coerceA2uiBoolean(arg("grouping")),
        }).format(number);
      } catch {
        return `${currency} ${numberFormat(options.locale, { decimals: 2 }).format(number)}`;
      }
    }
    case "formatDate":
      return formatA2uiDate(arg("value"), a2uiDisplayString(arg("format")), options.locale);
    case "pluralize": {
      const number = parseA2uiNumber(arg("value"));
      const form = (name: string) =>
        raw[name] === undefined ? undefined : a2uiDisplayString(arg(name));
      const exact = number === 0 ? "zero" : number === 1 ? "one" : number === 2 ? "two" : undefined;
      if (exact !== undefined && raw[exact] !== undefined) return form(exact);
      const category = Number.isFinite(number)
        ? new Intl.PluralRules(options.locale).select(number)
        : "other";
      return form(category) ?? form("other") ?? "";
    }
    case "and":
    case "or": {
      const values = raw.values;
      if (!Array.isArray(values)) throw expressionError(`${call["@call"]} needs a values array.`);
      const results = values.map((entry) =>
        coerceA2uiBoolean(evaluateA2ui(entry, scope, options, depth)),
      );
      return call["@call"] === "and" ? results.every(Boolean) : results.some(Boolean);
    }
    case "not":
      return !coerceA2uiBoolean(arg("value"));
    case "openUrl":
      if (options.userActivated !== true) {
        throw expressionError("openUrl runs only from a user action.");
      }
      return { type: "openUrl", url: a2uiDisplayString(arg("url")) } satisfies A2uiLocalEffect;
    default:
      throw expressionError(`Unknown function "${call["@call"]}".`, "INVALID_FUNCTION_CALL");
  }
}

const EMAIL = /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/;

const numberFormats = new Map<string, Intl.NumberFormat>();
function numberFormat(
  locale: string | undefined,
  input: {
    readonly decimals?: number | undefined;
    readonly grouping?: boolean | undefined;
    readonly currency?: string;
  },
): Intl.NumberFormat {
  const decimals =
    input.decimals === undefined
      ? undefined
      : Math.min(20, Math.max(0, Math.trunc(input.decimals)));
  const key = JSON.stringify([locale, decimals, input.grouping, input.currency]);
  let format = numberFormats.get(key);
  if (format === undefined) {
    format = new Intl.NumberFormat(locale, {
      ...(input.currency === undefined ? {} : { style: "currency", currency: input.currency }),
      ...(decimals === undefined
        ? {}
        : { minimumFractionDigits: decimals, maximumFractionDigits: decimals }),
      ...(input.grouping === undefined ? {} : { useGrouping: input.grouping }),
    });
    if (numberFormats.size > 64) numberFormats.clear();
    numberFormats.set(key, format);
  }
  return format;
}

const DATE_TOKENS =
  /'(?:[^']|'')*'|yyyy|YYYY|yy|YY|MMMM|MMM|MM|M|EEEE|EEE|E|dd|d|HH|H|hh|h|mm|m|ss|s|a/g;

/**
 * TR35 tokens over the timestamp's own wall clock, so every client shows the same text whatever
 * its time zone. A time zone in the value is kept; values without one are read as written.
 */
export function formatA2uiDate(value: unknown, pattern: string, locale?: string): string {
  if (value === null || value === undefined || value === "") return "";
  const wall = wallClock(value);
  if (wall === undefined) return "";
  if (pattern === "ISO") return wall.instant.toISOString();
  const date = wall.shifted;
  const hours = date.getUTCHours();
  const name = (options: Intl.DateTimeFormatOptions) =>
    new Intl.DateTimeFormat(locale, { ...options, timeZone: "UTC" }).format(date);
  return (pattern || "yyyy-MM-dd").replace(DATE_TOKENS, (token) => {
    switch (token) {
      case "yyyy":
      case "YYYY":
        return String(date.getUTCFullYear());
      case "yy":
      case "YY":
        return String(date.getUTCFullYear()).slice(-2);
      case "MMMM":
        return name({ month: "long" });
      case "MMM":
        return name({ month: "short" });
      case "MM":
        return String(date.getUTCMonth() + 1).padStart(2, "0");
      case "M":
        return String(date.getUTCMonth() + 1);
      case "EEEE":
        return name({ weekday: "long" });
      case "EEE":
      case "E":
        return name({ weekday: "short" });
      case "dd":
        return String(date.getUTCDate()).padStart(2, "0");
      case "d":
        return String(date.getUTCDate());
      case "HH":
        return String(hours).padStart(2, "0");
      case "H":
        return String(hours);
      case "hh":
        return String(hours % 12 || 12).padStart(2, "0");
      case "h":
        return String(hours % 12 || 12);
      case "mm":
        return String(date.getUTCMinutes()).padStart(2, "0");
      case "m":
        return String(date.getUTCMinutes());
      case "ss":
        return String(date.getUTCSeconds()).padStart(2, "0");
      case "s":
        return String(date.getUTCSeconds());
      case "a":
        return hours < 12 ? "AM" : "PM";
      default:
        return token.startsWith("'") ? token.slice(1, -1).replaceAll("''", "'") : token;
    }
  });
}

const TIMESTAMP =
  /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?)?\s*(Z|[+-]\d{2}:?\d{2})?$/i;
const TIME_ONLY = /^(\d{2}):(\d{2})(?::(\d{2}))?$/;

function wallClock(value: unknown): { readonly shifted: Date; readonly instant: Date } | undefined {
  if (typeof value === "number") {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? undefined : { shifted: date, instant: date };
  }
  const text = String(value).trim();
  const time = TIME_ONLY.exec(text);
  if (time !== null) {
    const shifted = new Date(
      Date.UTC(1970, 0, 1, Number(time[1]), Number(time[2]), Number(time[3] ?? 0)),
    );
    return { shifted, instant: shifted };
  }
  const match = TIMESTAMP.exec(text);
  if (match === null) return undefined;
  const [, year, month, day, hour, minute, second, fraction, zone] = match;
  const milliseconds = Number((fraction ?? "0").padEnd(3, "0").slice(0, 3));
  const shifted = new Date(
    Date.UTC(
      Number(year),
      Number(month) - 1,
      Number(day),
      Number(hour ?? 0),
      Number(minute ?? 0),
      Number(second ?? 0),
      milliseconds,
    ),
  );
  if (Number.isNaN(shifted.getTime())) return undefined;
  let offsetMinutes = 0;
  if (zone !== undefined && zone.toUpperCase() !== "Z") {
    const digits = zone.replace(":", "");
    offsetMinutes =
      (digits.startsWith("-") ? -1 : 1) *
      (Number(digits.slice(1, 3)) * 60 + Number(digits.slice(3, 5)));
  }
  return { shifted, instant: new Date(shifted.getTime() - offsetMinutes * 60_000) };
}

/**
 * `${...}` interpolation: data paths (`${/a/b}`, `${relative}`), function calls with named
 * arguments (`${formatDate(value:${/d}, format:'yyyy')}`) and nested expressions. `\${` is literal.
 */
export function formatA2uiString(
  template: string,
  scope: A2uiScope,
  options: A2uiEvalOptions = {},
  depth = 0,
): string {
  if (depth === 0) evaluationSteps = 0;
  const parser = new TemplateParser(template, scope, options, depth);
  return parser.template();
}

class TemplateParser {
  private index = 0;
  /** `${...}` open around the cursor; argument interpolations nest inside one parser. */
  private nesting = 0;
  private readonly text: string;
  private readonly scope: A2uiScope;
  private readonly options: A2uiEvalOptions;
  private readonly depth: number;
  constructor(text: string, scope: A2uiScope, options: A2uiEvalOptions, depth: number) {
    this.text = text;
    this.scope = scope;
    this.options = options;
    this.depth = depth;
  }

  template(): string {
    let output = "";
    while (this.index < this.text.length) {
      if (this.text.startsWith("\\${", this.index)) {
        output += "${";
        this.index += 3;
      } else if (this.text.startsWith("${", this.index)) {
        output += a2uiDisplayString(this.interpolation());
        if (output.length > MAX_FORMATTED_LENGTH) this.fail("output is too long");
      } else {
        output += this.text[this.index++];
      }
    }
    return output;
  }

  private fail(message: string): never {
    throw expressionError(`formatString: ${message} at position ${this.index}.`);
  }

  private skipSpaces() {
    while (this.text[this.index] === " ") this.index++;
  }

  /** At `${`. */
  private interpolation(): unknown {
    if (this.depth + this.nesting > A2UI_MAX_EXPRESSION_DEPTH) {
      this.fail("expression nesting is too deep");
    }
    this.nesting++;
    this.index += 2;
    this.skipSpaces();
    const value = this.expression();
    this.skipSpaces();
    if (this.text[this.index] !== "}") this.fail('expected "}"');
    this.index++;
    this.nesting--;
    return value;
  }

  private expression(): unknown {
    const rest = this.text.slice(this.index);
    const call = /^(@?[\p{XID_Start}_][\p{XID_Continue}]*)\s*\(/u.exec(rest);
    if (call !== null) {
      this.index += call[0].length;
      const callArgs: Record<string, unknown> = {};
      this.skipSpaces();
      while (this.text[this.index] !== ")") {
        const name = /^([\p{XID_Start}_][\p{XID_Continue}]*)\s*:\s*/u.exec(
          this.text.slice(this.index),
        );
        if (name === null) this.fail("expected a named argument");
        this.index += name[0].length;
        callArgs[name[1]!] = this.argument();
        this.skipSpaces();
        if (this.text[this.index] === ",") {
          this.index++;
          this.skipSpaces();
        } else if (this.text[this.index] !== ")") {
          this.fail('expected "," or ")"');
        }
        if (this.index >= this.text.length) this.fail("unterminated call");
      }
      this.index++;
      // Arguments are already evaluated, so they pass through as escaped literals.
      return evaluateA2ui(
        { "@call": call[1], args: escapeEvaluated(callArgs) },
        this.scope,
        this.options,
        this.depth + 1,
      );
    }
    const literal = /^(?:'|"|(?:true|false|null|-?\d+(?:\.\d+)?)\s*\})/.exec(rest);
    if (literal !== null) return this.argument();
    let path = "";
    while (this.index < this.text.length && this.text[this.index] !== "}") {
      path += this.text[this.index++];
    }
    return readA2uiPath(path.trim(), this.scope);
  }

  private argument(): unknown {
    const char = this.text[this.index];
    if (char === "'" || char === '"') {
      let value = "";
      this.index++;
      while (this.index < this.text.length && this.text[this.index] !== char) {
        if (this.text[this.index] === "\\" && this.index + 1 < this.text.length) this.index++;
        value += this.text[this.index++];
      }
      if (this.text[this.index] !== char) this.fail("unterminated string");
      this.index++;
      return value;
    }
    if (this.text.startsWith("${", this.index)) return this.interpolation();
    const literal = /^(true|false|null|-?\d+(?:\.\d+)?)/.exec(this.text.slice(this.index));
    if (literal === null) this.fail("expected a literal or ${...}");
    this.index += literal[0].length;
    return JSON.parse(literal[1]!) as A2uiJson;
  }
}

/** Evaluated values may themselves look like bindings; escape them so they stay literal. */
function escapeEvaluated(values: Record<string, unknown>): Record<string, unknown> {
  const escape = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(escape);
    if (!isA2uiRecord(value)) return value;
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [
        key.startsWith("@") ? `@${key}` : key,
        escape(entry),
      ]),
    );
  };
  return Object.fromEntries(Object.entries(values).map(([key, value]) => [key, escape(value)]));
}

export interface A2uiCheckFailure {
  readonly message: string;
  readonly severity: "error" | "warning" | "info";
}

/** Failing `@checks` of a component. A check that cannot evaluate fails with its message. */
export function evaluateA2uiChecks(
  checks: unknown,
  scope: A2uiScope,
  options: A2uiEvalOptions = {},
): ReadonlyArray<A2uiCheckFailure> {
  if (!Array.isArray(checks)) return [];
  const failures: A2uiCheckFailure[] = [];
  for (const check of checks) {
    if (!isA2uiRecord(check)) continue;
    const fallback = typeof check.message === "string" ? check.message : undefined;
    let result: unknown;
    try {
      result = evaluateA2ui(check.condition, scope, { ...options, userActivated: false });
    } catch (error) {
      failures.push({
        message: fallback ?? (error instanceof Error ? error.message : "Check failed."),
        severity: "error",
      });
      continue;
    }
    if (isA2uiValidationResult(result)) {
      if (!result.valid) {
        // The result may come from the data model, so its fields are untrusted.
        failures.push({
          message:
            typeof result.message === "string" ? result.message : (fallback ?? "Invalid value."),
          severity:
            result.severity === "warning" || result.severity === "info" ? result.severity : "error",
        });
      }
    } else if (!coerceA2uiBoolean(result)) {
      failures.push({ message: fallback ?? "Invalid value.", severity: "error" });
    }
  }
  return failures;
}

/** Resolves an `action.event` into the context and user message of the outbound `action`. */
export function resolveA2uiActionEvent(
  event: unknown,
  scope: A2uiScope,
  options: A2uiEvalOptions = {},
): {
  readonly name: string;
  readonly context: Record<string, A2uiJson>;
  readonly userMessage?: string;
} {
  if (!isA2uiRecord(event) || typeof event.name !== "string") {
    throw expressionError("The action has no event name.");
  }
  const context: Record<string, A2uiJson> = {};
  if (isA2uiRecord(event.context)) {
    for (const [key, value] of Object.entries(event.context)) {
      setOwn(context, key, toJson(evaluateA2ui(value, scope, { ...options, userActivated: true })));
    }
  }
  const userMessage =
    event.userMessage === undefined
      ? undefined
      : a2uiDisplayString(evaluateA2ui(event.userMessage, scope, options));
  return { name: event.name, context, ...(userMessage ? { userMessage } : {}) };
}

function toJson(value: unknown): A2uiJson {
  if (value === undefined) return null;
  try {
    return JSON.parse(JSON.stringify(value) ?? "null") as A2uiJson;
  } catch {
    return null;
  }
}
