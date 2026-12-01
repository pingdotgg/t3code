// Re-indents JSON in one forward pass, copying number and string lexemes and key order
// verbatim (9007199254740993 and 1e400 survive); null when the text is not JSON.

const QUOTE = 0x22;
const MAX_DEPTH = 256;
const MIN_OUTPUT_BUDGET = 1024 * 1024;
const MAX_OUTPUT_MULTIPLIER = 4;

function isSpace(code: number): boolean {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d;
}

function isDigit(code: number): boolean {
  return code >= 0x30 && code <= 0x39;
}

function isHex(code: number): boolean {
  return isDigit(code) || (code >= 0x41 && code <= 0x46) || (code >= 0x61 && code <= 0x66);
}

/** End index after the string literal starting at `start` (a quote), or -1. */
function scanString(text: string, start: number): number {
  for (let i = start + 1; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === QUOTE) return i + 1;
    if (code < 0x20) return -1;
    if (code !== 0x5c) continue;
    const escape = text.charCodeAt(i + 1);
    if (escape === 0x75) {
      for (let k = i + 2; k < i + 6; k++) if (!isHex(text.charCodeAt(k))) return -1;
      i += 5;
    } else if ('"\\/bfnrt'.includes(text[i + 1] ?? "")) {
      i += 1;
    } else {
      return -1;
    }
  }
  return -1;
}

/** End index after the number literal starting at `start`, or -1. */
function scanNumber(text: string, start: number): number {
  let i = start;
  if (text.charCodeAt(i) === 0x2d) i++;
  if (text.charCodeAt(i) === 0x30) i++;
  else if (isDigit(text.charCodeAt(i))) while (isDigit(text.charCodeAt(i))) i++;
  else return -1;
  if (text.charCodeAt(i) === 0x2e) {
    i++;
    if (!isDigit(text.charCodeAt(i))) return -1;
    while (isDigit(text.charCodeAt(i))) i++;
  }
  const e = text.charCodeAt(i);
  if (e === 0x65 || e === 0x45) {
    i++;
    const sign = text.charCodeAt(i);
    if (sign === 0x2b || sign === 0x2d) i++;
    if (!isDigit(text.charCodeAt(i))) return -1;
    while (isDigit(text.charCodeAt(i))) i++;
  }
  return i;
}

function format(text: string, indent: string): string | null {
  const out: string[] = [];
  const maxOutput = Math.max(text.length * MAX_OUTPUT_MULTIPLIER, MIN_OUTPUT_BUDGET);
  let outLength = 0;
  const push = (chunk: string): boolean => {
    outLength += chunk.length;
    if (outLength > maxOutput) return false;
    out.push(chunk);
    return true;
  };
  const stack: Array<{ readonly close: string; readonly object: boolean; items: number }> = [];
  const newlines: string[] = ["\n"];
  const newline = (depth: number) => (newlines[depth] ??= `\n${indent.repeat(depth)}`);
  let pos = 0;
  const skip = () => {
    while (pos < text.length && isSpace(text.charCodeAt(pos))) pos++;
  };
  let mode: "value" | "item" | "after" = "value";

  for (;;) {
    if (mode === "item") {
      const top = stack[stack.length - 1]!;
      if (top.items > 0 && !push(",")) return null;
      if (!push(newline(stack.length))) return null;
      top.items++;
      if (top.object) {
        skip();
        if (text.charCodeAt(pos) !== QUOTE) return null;
        const end = scanString(text, pos);
        if (end === -1) return null;
        if (!push(text.slice(pos, end))) return null;
        pos = end;
        skip();
        if (text[pos] !== ":") return null;
        pos++;
        if (!push(": ")) return null;
      }
      mode = "value";
      continue;
    }

    if (mode === "value") {
      skip();
      const ch = text[pos];
      if (ch === "{" || ch === "[") {
        const close = ch === "{" ? "}" : "]";
        pos++;
        skip();
        if (text[pos] === close) {
          pos++;
          if (!push(ch + close)) return null;
          mode = "after";
        } else {
          if (stack.length >= MAX_DEPTH) return null;
          if (!push(ch)) return null;
          stack.push({ close, object: ch === "{", items: 0 });
          mode = "item";
        }
        continue;
      }
      let end = -1;
      const code = text.charCodeAt(pos);
      if (code === QUOTE) end = scanString(text, pos);
      else if (code === 0x2d || isDigit(code)) end = scanNumber(text, pos);
      else
        for (const literal of ["true", "false", "null"]) {
          if (text.startsWith(literal, pos)) end = pos + literal.length;
        }
      if (end === -1) return null;
      if (!push(text.slice(pos, end))) return null;
      pos = end;
      mode = "after";
      continue;
    }

    // mode === "after": a value is complete.
    skip();
    const top = stack[stack.length - 1];
    if (!top) return pos === text.length ? out.join("") : null;
    if (text[pos] === ",") {
      pos++;
      mode = "item";
    } else if (text[pos] === top.close) {
      pos++;
      stack.pop();
      if (!push(newline(stack.length)) || !push(top.close)) return null;
    } else {
      return null;
    }
  }
}

export function prettyJson(text: string, indent = "  "): string | null {
  try {
    return format(text, indent);
  } catch {
    // Any engine limit (such as an allocation failure) leaves the original text in place.
    return null;
  }
}

/** The request editor's Format JSON: only whitespace changes, and text that is not JSON
 * comes back unchanged. */
export function formatRequestBody(body: string): string {
  return prettyJson(body) ?? body;
}
