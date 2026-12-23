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
