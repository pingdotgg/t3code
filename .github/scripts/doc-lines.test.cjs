const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const { MAX_LINE_LENGTH, SHORT_LINE_DOCS, longLines, main } = require("./doc-lines.cjs");

test("a prose line over the limit is reported with its number, and code blocks are not", () => {
  const long = "x".repeat(MAX_LINE_LENGTH + 1);
  const markdown = ["# Title", long, "```sh", long, "```", `  ${long}`].join("\n");

  assert.deepEqual(
    longLines(markdown).map(({ line }) => line),
    [2, 6],
  );
});

test("a table is known by its delimiter row, with or without leading pipes", () => {
  const long = "x".repeat(MAX_LINE_LENGTH + 1);
  const overLimit = (lines) => longLines(lines.join("\n")).map(({ line }) => line);

  assert.deepEqual(overLimit([`| ${long} |`, "| --- |", `| ${long} |`, "", long]), [5]);
  assert.deepEqual(overLimit([`Name | ${long}`, ":-- | --:", `a | ${long}`, "", long]), [5]);
  // A pipe opens no table by itself, and a rule under prose is no delimiter row.
  assert.deepEqual(overLimit([`| ${long}`, "", `${long} | b`, "---"]), [1, 3]);
});

test("only the delimiter that opened a code block closes it", () => {
  const long = "x".repeat(MAX_LINE_LENGTH + 1);
  const markdown = ["````md", "```", long, "````", long, "~~~", long, "```", long, "~~~", long];
  const overLimit = (lines) => longLines(lines.join("\n")).map(({ line }) => line);

  assert.deepEqual(overLimit(markdown), [5, 11]);
  // Four spaces deeper is the block's text, and backticks around inline code open no block.
  assert.deepEqual(overLimit(["```", "    ```", long, "  ```", long]), [5]);
  assert.deepEqual(overLimit(["``` a `b` ```", long]), [2]);
});

test("given files, only the docs on the list among them are checked", (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "doc-lines-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const [doc] = SHORT_LINE_DOCS;
  fs.mkdirSync(path.dirname(path.join(root, doc)), { recursive: true });
  fs.writeFileSync(path.join(root, doc), `# Title\n${"x".repeat(MAX_LINE_LENGTH + 1)}\n`);
  t.mock.method(console, "error", () => {});

  // The pre-commit hook passes the staged files: an unstaged long line must not fail another file's commit.
  assert.equal(main(root, [path.join(root, "README.md")]), 0);
  assert.equal(main(root, [path.join(root, "README.md"), path.join(root, doc)]), 1);
  assert.equal(main(root), 1);
});

test("the docs that landing changes edit keep short lines", () => {
  assert.equal(main(), 0);
});
