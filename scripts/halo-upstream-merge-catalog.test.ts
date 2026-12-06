// @effect-diagnostics nodeBuiltinImport:off - Runs the merge CLI on temp files; synchronous Node APIs keep it small.
import { assert, it } from "@effect/vitest";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

const script = NodePath.join(import.meta.dirname, "halo-upstream-merge-catalog.mjs");

function merge(ancestor: string | null, halo: string, upstream: string) {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "halo-catalog-"));
  try {
    const write = (name: string, text: string) => {
      const file = NodePath.join(dir, name);
      NodeFS.writeFileSync(file, text);
      return file;
    };
    const args = [
      ancestor === null ? "-" : write("ancestor.json", ancestor),
      write("halo.json", halo),
      write("upstream.json", upstream),
    ];
    return NodeChildProcess.spawnSync(process.execPath, [script, ...args], { encoding: "utf8" });
  } finally {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
}

const catalog = (...entries: string[]) => `{\n${entries.join(",\n")}\n}\n`;
const plural = ['  "p": [', '    "Pliki ",', '    ["count"]', "  ]"].join("\n");

it("keeps both sides' additions and each side's own edits", () => {
  const result = merge(
    catalog('  "a": "A"', '  "b": "B"', '  "c": "C"'),
    catalog('  "a": "A halo"', '  "b": "B"', '  "c": "C"', '  "h": "Halo"'),
    catalog('  "u": "Upstream"', '  "a": "A"', '  "b": "B upstream"', '  "c": "C"'),
  );
  assert.strictEqual(result.status, 0, result.stderr);
  assert.strictEqual(
    result.stdout,
    catalog(
      '  "u": "Upstream"',
      '  "a": "A halo"',
      '  "b": "B upstream"',
      '  "c": "C"',
      '  "h": "Halo"',
    ),
  );
});

it("lets Halo win when both sides changed a key, and drops keys either side removed", () => {
  const result = merge(
    catalog('  "a": "A"', '  "gone": "Old"', '  "kept": "K"'),
    catalog('  "a": "A halo"', '  "kept": "K halo"'),
    catalog('  "a": "A upstream"', '  "gone": "Old"'),
  );
  assert.strictEqual(result.status, 0, result.stderr);
  assert.strictEqual(result.stdout, catalog('  "a": "A halo"', '  "kept": "K halo"'));
});

it("preserves multi-line entries and merges without an ancestor", () => {
  const result = merge(null, catalog(plural, '  "h": "H"'), catalog(plural, '  "u": "U"'));
  assert.strictEqual(result.status, 0, result.stderr);
  assert.strictEqual(result.stdout, catalog(plural, '  "h": "H"', '  "u": "U"'));
});

it("refuses files that are not catalogs", () => {
  const result = merge(null, "[]\n", catalog('  "a": "A"'));
  assert.notStrictEqual(result.status, 0);
});
