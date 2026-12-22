import { describe, expect, it } from "vite-plus/test";

import { orderDiffFilesForReview } from "./diffFileOrder.ts";

interface TestFile {
  readonly name: string;
  readonly additionLines: ReadonlyArray<string>;
  readonly deletionLines: ReadonlyArray<string>;
}

function file(name: string, additionLines: ReadonlyArray<string> = []): TestFile {
  return { name, additionLines, deletionLines: [] };
}

function order(files: ReadonlyArray<TestFile>): Array<string> {
  return orderDiffFilesForReview(files, (entry) => entry.name).map((entry) => entry.name);
}

describe("orderDiffFilesForReview", () => {
  it("places source before tests and generated files across path conventions", () => {
    const source = ["src/app.ts", "src/dist.ts", "src/testing.ts"];
    const tests = [
      "src/__tests__/app.ts",
      "src/app_test.go",
      "src/app.spec.tsx",
      "src/app.test.ts",
      "src/test_app.py",
      "test/app.ts",
      "tests/helpers/app.ts",
    ];
    const generated = [
      "apps/web/package-lock.json",
      "dist/app.js",
      "packages/core/vendor/lib.js",
      "pnpm-lock.yaml",
      "public/app.min.js",
      "src/__snapshots__/app.ts",
      "src/api.generated.ts",
      "src/app.test.ts.snap",
    ];
    expect(
      order([...generated, ...tests, ...source].toReversed().map((path) => file(path))),
    ).toEqual([
      ...source,
      ...tests.slice(0, 5),
      // Generated files under src/ stay in src/ so the list matches the tree.
      "src/__snapshots__/app.ts",
      "src/api.generated.ts",
      "src/app.test.ts.snap",
      ...tests.slice(5),
      ...generated.slice(0, 5),
    ]);
  });

  it("keeps both entries of a path that changed type, such as a file replaced by a symlink", () => {
    const deleted = { ...file("AGENTS.md"), additionLines: [], deletionLines: ["# Agents"] };
    const added = file("AGENTS.md", ["CLAUDE.md"]);
    expect(
      orderDiffFilesForReview([file("CLAUDE.md"), deleted, added], (entry) => entry.name),
    ).toEqual([deleted, added, file("CLAUDE.md")]);
  });

  it("pulls a test listed last into its directory, keeping the first-seen order", () => {
    expect(
      order([
        file("server/device/Host.ts"),
        file("web/settings.ts"),
        file("server/ws.ts"),
        file("server/device/Host.test.ts"),
        file("web/settings.test.ts"),
      ]),
    ).toEqual([
      "server/device/Host.ts",
      "server/device/Host.test.ts",
      "server/ws.ts",
      "web/settings.ts",
      "web/settings.test.ts",
    ]);
  });

  it("matches naive lexicographical topological ordering across random cyclic and acyclic graphs", () => {
    function naiveOrderByImports(
      paths: ReadonlyArray<string>,
      imports: ReadonlyMap<string, ReadonlySet<string>>,
    ): Array<string> {
      const remaining = new Set(paths);
      const ordered: Array<string> = [];
      const sorted = [...paths].sort((left, right) => left.localeCompare(right));
      while (remaining.size > 0) {
        const candidates = sorted.filter((path) => remaining.has(path));
        const next =
          candidates.find((path) =>
            [...(imports.get(path) ?? [])].every((dependency) => !remaining.has(dependency)),
          ) ?? candidates[0]!;
        remaining.delete(next);
        ordered.push(next);
      }
      return ordered;
    }

    let seed = 0x5eed1234;
    const nextRand = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 0x100000000;
    };

    for (let trial = 0; trial < 30; trial++) {
      const count = 4 + (trial % 15);
      const paths = Array.from({ length: count }, (_, index) => {
        return `src/f${String(index).padStart(2, "0")}.ts`;
      });
      const imports = new Map<string, Set<string>>();
      const files: Array<TestFile> = [];
      const edgeProbability = trial % 3 === 0 ? 0.12 : trial % 3 === 1 ? 0.3 : 0.55;

      for (let index = 0; index < count; index++) {
        const deps = new Set<string>();
        const lines: Array<string> = [];
        for (let target = 0; target < count; target++) {
          if (target === index) continue;
          if (nextRand() < edgeProbability) {
            deps.add(paths[target]!);
            lines.push(`import "./f${String(target).padStart(2, "0")}";`);
          }
        }
        imports.set(paths[index]!, deps);
        files.push(file(paths[index]!, lines));
      }

      expect(order(files)).toEqual(naiveOrderByImports(paths, imports));
    }
  });

  it("keeps the tiers apart and orders tests by the source they cover", () => {
    expect(
      order([
        file("pnpm-lock.yaml"),
        file("src/a.test.ts"),
        file("src/__tests__/b.ts"),
        file("src/a.ts", ['import { b } from "./b";']),
        file("src/b.ts"),
        file("dist/a.js"),
      ]),
    ).toEqual([
      "src/b.ts",
      "src/a.ts",
      "src/__tests__/b.ts",
      "src/a.test.ts",
      "dist/a.js",
      "pnpm-lock.yaml",
    ]);
  });

  it("recognizes an apostrophe inside a double-quoted module path", () => {
    const importer = file("src/a.ts", [`import "./user's theme.css";`]);
    expect(order([importer, file("src/user's theme.css")])).toEqual([
      "src/user's theme.css",
      "src/a.ts",
    ]);
  });

  it("ignores imports on comment lines", () => {
    for (const line of [
      '// import { a } from "./a";',
      ' * import { a } from "./a";',
      " * export * from './a';",
      '/* import { a } from "./a";',
    ]) {
      const importer = file("src/a.ts", ['import { z } from "./z";']);
      expect(order([importer, file("src/z.ts", [line])])).toEqual(["src/z.ts", "src/a.ts"]);
    }
  });

  it("keeps imports on code lines that look like comment lines", () => {
    for (const lines of [
      ['/* eslint-disable */ import { z } from "./z";'],
      ["import", '  * as z from "./z";'],
      ["class A {", '  * import /* lazy */ () { yield import("./z"); }', "}"],
      ["class A {", '  * export<T>(): Generator<T> { yield import("./z"); }', "}"],
    ]) {
      expect(order([file("src/a.ts", lines), file("src/z.ts")])).toEqual(["src/z.ts", "src/a.ts"]);
    }
  });

  it("recognizes module paths after inline block comments", () => {
    for (const line of [
      'import { z } from /* local */ "./z";',
      'const z = import(/* webpackChunkName: "z" */ "./z");',
      'const z = require(/* a */ /* b */ "./z");',
      'router.get("/api/*", require("./z") /* fallback */);',
      'const s = "/*"; const z = import(/* chunk */ "./z");',
    ]) {
      expect(order([file("src/a.ts", [line]), file("src/z.ts")])).toEqual(["src/z.ts", "src/a.ts"]);
    }
  });

  it("follows a relative require.resolve call only where it is code", () => {
    for (const lines of [
      'const p = require.resolve("./z.js");',
      "new Worker(require.resolve('./z'))",
      "const s = `${[1].map((n) => `${n}`)}`; require.resolve('./z');",
      "const ticks = /[`/]/g; require.resolve('./z');",
      "require.resolve('./z' /* worker */, { paths: [root] });",
      // The hunk begins inside a comment that ends above the call.
      [" * Starts the worker.", " */", "const p = require.resolve('./z');"],
    ].map((row) => [row].flat())) {
      expect(order([file("src/a.js", lines), file("src/z.js")]), lines.join("\n")).toEqual([
        "src/z.js",
        "src/a.js",
      ]);
    }
    const caller = file("src/a.js", ["const z = require('./z');"]);
    for (const lines of [
      ["const example = `", "require.resolve('./a')", "`;"],
      ["/*", "require.resolve('./a')", "*/"],
      ["const s = \"require.resolve('./a')\";"],
      ["run(); // require.resolve('./a')"],
      ["module.exports = require.resolve('./a' + '.json');"],
      ["const ticks = /`/g;", "const example = `", "require.resolve('./a')", "`;"],
      [
        "const open = /`/;",
        "const example = `",
        "require.resolve('./a')",
        "`;",
        "const close = /`/;",
      ],
      // Hunks that begin inside a comment or a template literal opened above them.
      [" * @example", " * const p = require.resolve('./a');", " * z(p, 1);"],
      ["  require.resolve('./a')", "*/"],
      ["require.resolve('./a')", "`;"],
    ]) {
      expect(order([caller, file("src/z.js", lines)]), lines.join("\n")).toEqual([
        "src/z.js",
        "src/a.js",
      ]);
    }
    const secondHunk = {
      ...file("src/a.js", ["const cut = `", "require.resolve('./z');"]),
      hunks: [0, 1].map((line) => ({ additionLineIndex: line, deletionLineIndex: 0 })),
    };
    expect(order([secondHunk, file("src/z.js")])).toEqual(["src/z.js", "src/a.js"]);
    expect(order([file("src/a.js", ['require.resolve("z");']), file("src/z.js")])).toEqual([
      "src/a.js",
      "src/z.js",
    ]);
  });

  it("distinguishes ES module fragments from literal hashes in CommonJS filenames", () => {
    const commonJs = file("src/a.cjs", ['require("./z#v.cjs");']);
    expect(order([commonJs, file("src/z#v.cjs")])).toEqual(["src/z#v.cjs", "src/a.cjs"]);
    const importer = file("src/a.mjs", ['import "./worker.mjs#instance";']);
    expect(order([importer, file("src/worker.mjs")])).toEqual(["src/worker.mjs", "src/a.mjs"]);
  });

  it("orders the folder index before files that import it as a directory", () => {
    for (const specifier of [".", "../parser/"]) {
      const importer = file("src/parser/ast.ts", [`import type { Options } from "${specifier}";`]);
      expect(
        order([file("src/parser.ts"), importer, file("src/parser/index.ts")]),
        specifier,
      ).toEqual(["src/parser.ts", "src/parser/index.ts", "src/parser/ast.ts"]);
    }
  });

  it("orders an imported declaration file first unless its real module also changed", () => {
    const importer = file("src/a.ts", ['import type { Z } from "./z";']);
    for (const declaration of ["src/z.d.ts", "src/z.d.mts", "src/z.d.cts"]) {
      expect(order([importer, file(declaration)])).toEqual([declaration, "src/a.ts"]);
    }
    expect(order([file("src/z.ts"), file("src/z.d.ts"), importer])).toEqual([
      "src/z.d.ts",
      "src/z.ts",
      "src/a.ts",
    ]);
  });
});
