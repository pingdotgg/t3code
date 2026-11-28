/**
 * The trial is English only. Copied apps/mobile review code keeps its `msg()` calls; this formats
 * them at once: `{name}` placeholders and `{count, plural, one {…} other {…}}`.
 */
export type MessageResolver = (message: string) => string;

export const m: MessageResolver = (message) => message;

export function msg(
  template: string,
  values: Readonly<Record<string, string | number | undefined>> = {},
): string {
  return fill(template, values);
}

function fill(template: string, values: Readonly<Record<string, unknown>>): string {
  let out = "";
  let index = 0;
  while (index < template.length) {
    const open = template.indexOf("{", index);
    if (open === -1) return out + template.slice(index);
    out += template.slice(index, open);
    const close = matchingBrace(template, open);
    const body = template.slice(open + 1, close);
    const plural = /^(\w+),\s*plural,\s*/.exec(body);
    if (plural) {
      const count = Number(values[plural[1]!]);
      const branches = new Map<string, string>();
      let rest = body.slice(plural[0].length);
      while (rest.trim()) {
        const key = /^\s*(\w+)\s*\{/.exec(rest);
        if (!key) break;
        const start = key[0].length - 1;
        const end = matchingBrace(rest, start);
        branches.set(key[1]!, rest.slice(start + 1, end));
        rest = rest.slice(end + 1);
      }
      out += fill(branches.get(count === 1 ? "one" : "other") ?? "", values);
    } else {
      const value = values[body.trim()];
      out += value === undefined ? `{${body}}` : String(value);
    }
    index = close + 1;
  }
  return out;
}

function matchingBrace(text: string, open: number): number {
  let depth = 0;
  for (let index = open; index < text.length; index += 1) {
    if (text[index] === "{") depth += 1;
    else if (text[index] === "}" && --depth === 0) return index;
  }
  return text.length - 1;
}
