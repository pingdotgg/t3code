const SAFE_ERROR_LABEL =
  /^(?:Error|EvalError|RangeError|ReferenceError|SyntaxError|TypeError|URIError|AggregateError|DOMException|[A-Za-z][A-Za-z0-9]*(?:Error|Failure))$/;
const SAFE_TRACE_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const STACK_FRAME_LIMIT = 32;
// Gecko/WebKit `name@location` frames; the location can contain `)`, so sanitize all of it.
// Only Firefox's `line N > eval` suffix may follow it, so free text after a URL is not kept.
const NAMED_STACK_FRAME =
  /^([^@\s]*|(?:global|module|eval) code)@((?:https?|file):\/\/\S+)((?: line \d+ > \w+)*(?::\d+){0,2})$/;

export interface SafeErrorLogAttributes {
  readonly errorType: "error" | "array" | "null" | "object" | "primitive";
  readonly errorName?: string;
  readonly errorTag?: string;
  readonly traceId?: string;
  readonly stack?: string;
}

function readSafeLabel(value: unknown): string | undefined {
  return typeof value === "string" && SAFE_ERROR_LABEL.test(value) ? value : undefined;
}

function sanitizeStackUrl(value: string): string {
  try {
    const url = new URL(value);
    // A frame's trailing :line:column parses as part of the query or fragment when one is present.
    const position = /(?::\d+){1,2}$/.exec(url.hash || url.search)?.[0] ?? "";
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    return url.toString() + position;
  } catch {
    // Unparseable: keep only the scheme and position so credentials and queries cannot leak.
    const scheme = /^[a-z]+:\/\//i.exec(value)?.[0] ?? "";
    const position = /(?::\d+){1,2}$/.exec(value)?.[0] ?? "";
    return `${scheme}[unparseable]${position}`;
  }
}

function sanitizeStackUrls(text: string): string {
  return text.replace(/(?:https?|file):\/\/[^\s)]+/g, sanitizeStackUrl);
}

function sanitizeStackFrame(frame: string): string {
  const named = NAMED_STACK_FRAME.exec(frame);
  if (!named) {
    return sanitizeStackUrls(frame);
  }
  const [, name = "", location = "", rest = ""] = named;
  return `${sanitizeStackUrls(name)}@${sanitizeStackUrl(location)}${rest}`;
}

function readSafeStack(error: Error): string | undefined {
  try {
    const frames = error.stack
      ?.split(/\r?\n/)
      .filter((line) => /^\s*at\s+/.test(line) || NAMED_STACK_FRAME.test(line))
      .slice(0, STACK_FRAME_LIMIT)
      .map(sanitizeStackFrame);
    return frames && frames.length > 0 ? frames.join("\n") : undefined;
  } catch {
    return undefined;
  }
}

function readErrorTag(error: unknown): string | undefined {
  try {
    if (typeof error !== "object" || error === null) {
      return undefined;
    }
    return readSafeLabel((error as { readonly _tag?: unknown })._tag);
  } catch {
    return undefined;
  }
}

function readTraceId(error: unknown): string | undefined {
  try {
    const seen = new Set<object>();
    let current: unknown = error;

    while (typeof current === "object" && current !== null && !seen.has(current)) {
      seen.add(current);
      const record = current as { readonly cause?: unknown; readonly traceId?: unknown };
      if (typeof record.traceId === "string" && SAFE_TRACE_ID.test(record.traceId)) {
        return record.traceId;
      }
      current = record.cause;
    }

    return undefined;
  } catch {
    return undefined;
  }
}

export function safeErrorLogAttributes(error: unknown): SafeErrorLogAttributes {
  const errorTag = readErrorTag(error);
  const traceId = readTraceId(error);

  if (error instanceof Error) {
    const errorName = readSafeLabel(error.name);
    const stack = readSafeStack(error);
    return {
      errorType: "error",
      ...(errorName !== undefined ? { errorName } : {}),
      ...(errorTag !== undefined ? { errorTag } : {}),
      ...(traceId !== undefined ? { traceId } : {}),
      ...(stack !== undefined ? { stack } : {}),
    };
  }

  return {
    errorType:
      error === null
        ? "null"
        : Array.isArray(error)
          ? "array"
          : typeof error === "object"
            ? "object"
            : "primitive",
    ...(errorTag !== undefined ? { errorTag } : {}),
    ...(traceId !== undefined ? { traceId } : {}),
  };
}
