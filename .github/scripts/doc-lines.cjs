// Short lines in the docs that every landing change edits: a paragraph on one line makes any two edits to it
// conflict. check:changed runs this when such a doc changes, and the pre-commit hook with the staged files.
const fs = require("node:fs");
const path = require("node:path");

const MAX_LINE_LENGTH = 240;
const SHORT_LINE_DOCS = ["docs/operations/development.md"];

// The row under a table's header, such as `| --- | :-: |` or `:-- | --`.
const DELIMITER_ROW = /^\s*(?=.*\|)\|?(\s*:?-+:?\s*\|)*(\s*:?-+:?\s*)?$/;

/** The lines of `markdown` over the limit, as `{ line, length }`. Code blocks and tables cannot wrap. */
function longLines(markdown) {
  // The open code block's delimiter and indent: only the same character, at least as long, alone and indented less
  // than four spaces past it closes it.
  let fence = null;
  // A table runs from its header to the first line without a pipe.
  let table = false;
  return markdown.split(/\r?\n/).flatMap((text, index, lines) => {
    // A backtick fence's info string holds no backtick: such a line is inline code.
    const [, indent, mark, info] = /^(\s*)(`{3,}(?![^`]*`)|~{3,})(.*)$/.exec(text) ?? [];
    if (fence) {
      const closes = mark?.startsWith(fence.mark) && indent.length < fence.indent + 4;
      if (closes && info.trim() === "") fence = null;
      return [];
    }
    if (mark) fence = { mark, indent: indent.length };
    table = !mark && text.includes("|") && (table || DELIMITER_ROW.test(lines[index + 1] ?? ""));
    if (mark || table || text.length <= MAX_LINE_LENGTH) return [];
    return [{ line: index + 1, length: text.length }];
  });
}

/** Checks the docs on the list among `files`, or all of them without any. */
function main(root = path.resolve(__dirname, "../.."), files = []) {
  const given = new Set(
    files.map((file) => path.relative(root, path.resolve(root, file)).replaceAll("\\", "/")),
  );
  const docs =
    files.length === 0 ? SHORT_LINE_DOCS : SHORT_LINE_DOCS.filter((doc) => given.has(doc));
  let status = 0;
  for (const file of docs) {
    for (const { line, length } of longLines(fs.readFileSync(path.join(root, file), "utf8"))) {
      status = 1;
      console.error(
        `${file}:${line}: ${length} characters, over ${MAX_LINE_LENGTH}. Put each sentence on its own line.`,
      );
    }
  }
  return status;
}

if (require.main === module) {
  // The pre-commit hook passes the staged files; an option is a mistake.
  const { positionals } = require("node:util").parseArgs({ allowPositionals: true });
  process.exitCode = main(undefined, positionals);
}

module.exports = { MAX_LINE_LENGTH, SHORT_LINE_DOCS, longLines, main };
