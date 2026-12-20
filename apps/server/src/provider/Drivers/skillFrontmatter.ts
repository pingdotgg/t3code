/**
 * Quotes plain `key: value` scalars that contain `': '`, which Claude and agy accept but YAML rejects.
 * Leaves comments, quoted and flow values, block scalars and YAML structure untouched.
 */
export function quoteColonPlainScalars(frontmatter: string): string {
  return frontmatter.replace(
    /^([\w-]+:[ \t]*)([^\r\n]*)/gm,
    (line, prefix: string, value: string) => {
      const comment = value.search(/[ \t]#/);
      let scalarEnd = comment === -1 ? value.length : comment;
      if (comment !== -1) {
        while (scalarEnd > 0 && (value[scalarEnd - 1] === " " || value[scalarEnd - 1] === "\t")) {
          scalarEnd -= 1;
        }
      }
      const scalar = value.slice(0, scalarEnd);
      if (!/:[ \t]/.test(scalar) || /^(?:["'[\]{}|>&*!#%@`]|[-?:](?:[ \t]|$))/.test(scalar)) {
        return line;
      }
      return `${prefix}${JSON.stringify(scalar)}${value.slice(scalarEnd)}`;
    },
  );
}

/**
 * Quotes single-line `key: value` values with YAML special characters that Claude Code accepts.
 * Leaves comments, tags, anchors, aliases, block headers, quotes, and indented lines untouched.
 */
export function quoteSpecialValues(frontmatter: string): string {
  return frontmatter.replace(
    /^([a-zA-Z_-]+:[ \t]+)(\S[^\r\n]*)/gm,
    (line, prefix: string, value: string) => {
      const trimmed = value.trimEnd();
      const isBlock = /^[|>](?:[1-9][+-]?|[+-][1-9]?)?(?:[ \t]+#.*)?$/.test(trimmed);
      const isQuoted = /^(?:"(?:[^"\\]|\\.)*"|'(?:[^']|'')*')(?:[ \t]+#.*)?$/.test(trimmed);
      if (isBlock || isQuoted || /^(?:#|(?:!!?\S*|[&*]\S+)(?:\s|$))/.test(trimmed)) return line;
      const commentIndex = trimmed.search(/[ \t]#/);
      const scalar =
        commentIndex === -1 ? trimmed : trimmed.slice(0, commentIndex).replace(/[ \t]+$/, "");
      if (!/[{}[\]*&#!|>%@`]|:[ \t]/.test(scalar)) return line;
      return `${prefix}${JSON.stringify(scalar)}${trimmed.slice(scalar.length)}`;
    },
  );
}
