export type DeviceLogLevel = "debug" | "log" | "info" | "warn" | "error";

const MAX_ARG_CHARS = 2_000;
const MAX_FIELD_CHARS = 500;
const MAX_ENTRIES = 50;
const TOKEN_COUNT_KEY =
  /^(?:(?:input|output|cached|cache_?(?:read|write)|total|reasoning|prompt|completion|max)_?)?tokens$/i;
const SECRET_KEY =
  /token|secret|password|passphrase|authorization|cookie|credential|api_?key|ws_?ticket|dpop|pairing_?(?:url|code)|private_?key|signing_?key|session_?key|bearer|jwt/i;

const isSecretKey = (key: string) => !TOKEN_COUNT_KEY.test(key) && SECRET_KEY.test(key);
const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}…` : text);

export function formatDeviceLogLine(
  level: DeviceLogLevel,
  args: ReadonlyArray<unknown>,
  at: Date,
): string {
  return `${at.toISOString()} ${level.toUpperCase().padEnd(5)} ${args.map(formatArg).join(" ")}\n`;
}

function formatArg(value: unknown): string {
  return clip(typeof value === "string" ? value : describe(value), MAX_ARG_CHARS);
}

function describe(value: unknown, depth = 0): string {
  if (value instanceof Error) return describeError(value, depth);
  if (typeof value === "function") return `[Function ${value.name || "anonymous"}]`;
  if (typeof value === "symbol") return value.toString();
  if (typeof value === "bigint") return `${value}n`;
  if (typeof value !== "object" || value === null) return String(value);
  try {
    return stringifyBounded(value);
  } catch {
    return Object.prototype.toString.call(value);
  }
}

function describeError(error: Error, depth = 0): string {
  const stack = error.stack ?? "";
  const text = clip(
    stack.includes(error.message) ? stack : `${error.name}: ${error.message}\n${stack}`,
    depth === 0 ? 1_200 : MAX_FIELD_CHARS,
  );
  if (error.cause === undefined || depth >= 3) return text;
  // oxlint-disable-next-line t3code/no-untranslated-copy -- log text shared with maintainers
  return `${text}\nCaused by: ${describe(error.cause, depth + 1)}`;
}

function stringifyBounded(root: object): string {
  const parents: object[] = [];
  const originals: object[] = [];
  let budget = MAX_ARG_CHARS;
  return (
    JSON.stringify(root, function (key, field: unknown) {
      if (budget <= 0) return undefined;
      while (parents.length > 0 && parents.at(-1) !== this) {
        parents.pop();
        originals.pop();
      }
      budget -= key.length + 4;
      if (typeof field === "string") {
        if (isSecretKey(key)) return "[redacted]";
        budget -= Math.min(field.length, MAX_FIELD_CHARS);
        return clip(field, MAX_FIELD_CHARS);
      }
      if (typeof field === "bigint") return `${field}n`;
      if (typeof field === "function") return `[Function ${field.name || "anonymous"}]`;
      if (field instanceof Error) return clip(describeError(field, 1), MAX_FIELD_CHARS);
      if (typeof field !== "object" || field === null) return field;
      if (isSecretKey(key)) return "[redacted]";
      if (ArrayBuffer.isView(field) || field instanceof ArrayBuffer) {
        return `[${field.constructor.name} ${field.byteLength} bytes]`;
      }
      if (originals.includes(field)) return "[Circular]";
      const bounded = boundContainer(field);
      parents.push(bounded);
      originals.push(field);
      return bounded;
    }) ?? String(root)
  );
}

function boundContainer(field: object): object {
  if (Array.isArray(field)) {
    return field.length > MAX_ENTRIES
      ? [...field.slice(0, MAX_ENTRIES), `… ${field.length - MAX_ENTRIES} more`]
      : field;
  }
  if (field instanceof Map) {
    const entries = [...field.entries()].slice(0, MAX_ENTRIES);
    if (field.size > entries.length) entries.push(["…", `${field.size - entries.length} more`]);
    return Object.fromEntries(entries);
  }
  if (field instanceof Set) {
    const values: unknown[] = [...field.values()].slice(0, MAX_ENTRIES);
    if (field.size > values.length) values.push(`… ${field.size - values.length} more`);
    return values;
  }
  const result: Record<string, unknown> = {};
  let count = 0;
  for (const key in field) {
    if (!Object.hasOwn(field, key)) continue;
    if (count++ === MAX_ENTRIES) {
      result["…"] = "more keys";
      break;
    }
    try {
      result[key] = Reflect.get(field, key);
    } catch {
      result[key] = "[Unreadable]";
    }
  }
  return result;
}

const REDACTIONS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\b(Authorization)\s*:\s*(Bearer|Basic|DPoP)\s+[^\s,"';}]+/gi, "$1: $2 [redacted]"],
  [/\b((?:Set-)?Cookie)\s*:\s*[^\r\n]+/gi, "$1: [redacted]"],
  [/\b(Bearer|Basic|DPoP)\s+[\w.~+/=-]{16,}/gi, "$1 [redacted]"],
  [/\beyJ[\w-]+\.[\w-]+\.[\w-]+/g, "[redacted-jwt]"],
  [/\b((?:https?|wss?):\/\/[^:@/\s]+):[^@/\s]+@/gi, "$1:[redacted]@"],
  [
    /([?&#;])((?:access_|refresh_|id_)?token|wsTicket|dpop|pairingUrl|pairingCode|code|state|challenge|secret|key|api_?key|password|sig(?:nature)?)=[^&#\s"']+/gi,
    "$1$2=[redacted]",
  ],
];

export function redactDeviceLogText(text: string): string {
  return REDACTIONS.reduce((acc, [pattern, repl]) => acc.replace(pattern, repl), text);
}

export function formatDeviceLogHeader(app: {
  readonly version: string;
  readonly build: string;
  readonly updateId: string | null;
  readonly platform: string;
  readonly device: string;
  readonly at: Date;
}): string {
  const update = app.updateId ? ` update ${app.updateId}` : "";
  // oxlint-disable-next-line t3code/no-untranslated-copy -- log text shared with maintainers
  return `\n=== T3 Code ${app.version} (${app.build})${update} · ${app.platform} · ${app.device} · session started ${app.at.toISOString()} ===\n`;
}

export function formatDeviceLogExportFilename(at: Date): string {
  const stamp = at.toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
  return `t3-code-log-${stamp}.txt`;
}
