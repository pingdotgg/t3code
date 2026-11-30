import assert from "node:assert/strict";
import { test } from "node:test";
import { parseFacts } from "../lean/frontends/facts.ts";
import { type Decl, type Facts, FORMAT_VERSION, type Outside, SUPPORTED_LEAN } from "../lean/ir.ts";
import { budgetLemmas } from "../lean/passes/budget.ts";
import { checkAxioms } from "../lean/passes/check.ts";
import { contract } from "../lean/passes/contract.ts";
import { reduceLemmas } from "../lean/passes/reduce.ts";
import { analyzeTrust } from "../lean/passes/trust.ts";
import { compileLean } from "../lean/pipeline.ts";
import { assertSupportedLean, miseLeanTool, parseLeanToolchain } from "../lean/toolchain.ts";

const makeDecl = (name: string, overrides: Partial<Decl> = {}): Decl => ({
  name,
  userName: name,
  kind: "theorem",
  visible: true,
  isUserDef: false,
  module: "M",
  line: 1,
  doc: undefined,
  statement: "True",
  group: [name],
  uses: [],
  sorries: [],
  ...overrides,
});

const makeFacts = (input: {
  target: string;
  axioms?: string[];
  decls: Decl[];
  outside?: Outside[];
}): Facts => ({
  format: FORMAT_VERSION,
  lean: SUPPORTED_LEAN,
  file: "M.lean",
  module: "M",
  package: "pkg",
  target: input.target,
  targetSpan: { line: 1, column: 0, endLine: 1, endColumn: 10 },
  axioms: input.axioms ?? [],
  decls: input.decls,
  outside: input.outside ?? [],
  script: undefined,
  messages: [],
});

test("contract bridges compiler auxiliaries solidly and user defs with dotted edges", () => {
  const facts = makeFacts({
    target: "M.top",
    axioms: ["Classical.choice", "propext"],
    decls: [
      makeDecl("M.top", { uses: ["M.top._proof_1", "M.myDef"] }),
      makeDecl("M.top._proof_1", {
        visible: false,
        isUserDef: false,
        uses: ["M.fromProof", "Classical.propDecidable"],
      }),
      makeDecl("M.myDef", {
        kind: "def",
        visible: false,
        isUserDef: true,
        uses: ["M.fromDef"],
      }),
      makeDecl("M.fromProof"),
      makeDecl("M.fromDef"),
    ],
    outside: [
      {
        name: "Classical.propDecidable",
        kind: "def",
        home: "Init.Classical",
        axioms: ["Classical.choice", "propext"],
      },
    ],
  });

  const graph = contract(facts);
  checkAxioms({ facts, graph });
  const top = graph.lemmas.get("M.top");
  assert.ok(top);
  assert.deepEqual(top.to, [
    { name: "M.fromDef", through: "definition" },
    { name: "M.fromProof", through: "proof" },
  ]);
  assert.deepEqual(top.axioms, ["Classical.choice", "propext"]);
});

test("contract bridges cycles among hidden inductives and constructors without looping", () => {
  const facts = makeFacts({
    target: "M.top",
    decls: [
      makeDecl("M.top", { uses: ["M.Tree"] }),
      makeDecl("M.Tree", {
        kind: "inductive",
        visible: false,
        isUserDef: true,
        uses: ["M.Tree.node"],
      }),
      makeDecl("M.Tree.node", {
        kind: "constructor",
        visible: false,
        isUserDef: false,
        uses: ["M.Tree", "M.leafLemma"],
      }),
      makeDecl("M.leafLemma"),
    ],
  });

  const graph = contract(facts);
  assert.deepEqual(graph.lemmas.get("M.top")?.to, [{ name: "M.leafLemma", through: "definition" }]);
});

test("contract rejects theorem-to-theorem cycles", () => {
  const facts = makeFacts({
    target: "M.a",
    decls: [makeDecl("M.a", { uses: ["M.b"] }), makeDecl("M.b", { uses: ["M.a"] })],
  });
  assert.throws(() => contract(facts), /Cycle in visible lemma graph/);
});

test("trust distinguishes sorry, synthetic error, native axioms, custom axioms, and standard axioms", () => {
  const facts = makeFacts({
    target: "M.top",
    axioms: ["propext", "sorryAx", "Lean.ofReduceBool", "M.top._native.decide.ax_1", "M.customAx"],
    decls: [
      makeDecl("M.top", {
        uses: ["M.hasSorry", "M.hasErr", "M.top._native.decide.ax_1", "M.customAx", "propext"],
      }),
      makeDecl("M.hasSorry", {
        uses: ["sorryAx"],
        sorries: [{ synthetic: false, at: { line: 12, column: 4 } }],
      }),
      makeDecl("M.hasErr", {
        uses: ["sorryAx"],
        sorries: [{ synthetic: true, at: { line: 20, column: 2 } }],
      }),
      makeDecl("M.top._native.decide.ax_1", {
        kind: "axiom",
        uses: ["Lean.ofReduceBool"],
      }),
      makeDecl("M.customAx", { kind: "axiom" }),
    ],
    outside: [
      { name: "propext", kind: "axiom", home: "Init.Core", axioms: ["propext"] },
      { name: "sorryAx", kind: "axiom", home: "Init.Prelude", axioms: ["sorryAx"] },
      {
        name: "Lean.ofReduceBool",
        kind: "axiom",
        home: "Init.Data.Bool",
        axioms: ["Lean.ofReduceBool"],
      },
    ],
  });

  const graph = contract(facts);
  checkAxioms({ facts, graph });
  const trust = analyzeTrust(graph);
  const kinds = trust.paths.map((p) => p.doubt.kind).sort();
  assert.deepEqual(kinds, ["axiom", "error", "native", "native", "sorry"]);
  assert.equal(
    trust.paths.some((p) => p.doubt.kind === "axiom" && p.doubt.name === "propext"),
    false,
  );
});

test("reduce removes same-through transitive edges while preserving doubt paths and cross-kind edges", () => {
  const facts = makeFacts({
    target: "M.top",
    axioms: ["M.badAx"],
    decls: [
      makeDecl("M.top", { uses: ["M.a", "M.b", "M.bad", "M.dDef", "M.mid"] }),
      makeDecl("M.a", { uses: ["M.b"] }),
      makeDecl("M.b", { uses: ["M.c"] }),
      makeDecl("M.c"),
      makeDecl("M.dDef", { kind: "def", visible: false, isUserDef: true, uses: ["M.c"] }),
      makeDecl("M.mid", { uses: ["M.bad"] }),
      makeDecl("M.bad", { uses: ["M.badAx"] }),
      makeDecl("M.badAx", { kind: "axiom" }),
    ],
  });

  const graph = contract(facts);
  const trust = analyzeTrust(graph);
  const reduced = reduceLemmas({ graph, trust });

  assert.equal(reduced.reducedEdges, 1);
  const topEdges = reduced.lemmas.get("M.top")?.to ?? [];
  assert.equal(
    topEdges.some((e) => e.name === "M.b"),
    false,
  );
  assert.equal(
    topEdges.some((e) => e.name === "M.bad"),
    true,
  );
  assert.equal(
    topEdges.some((e) => e.name === "M.c" && e.through === "definition"),
    true,
  );
});

test("budgetLemmas keeps target and all doubt paths even past the limit and counts cut children", () => {
  const decls: Decl[] = [
    makeDecl("M.top", { uses: ["M.d1", "M.c1", "M.c2", "M.c3", "M.c4"] }),
    makeDecl("M.d1", { uses: ["M.d2"] }),
    makeDecl("M.d2", { uses: ["M.badAx"] }),
    makeDecl("M.badAx", { kind: "axiom" }),
    makeDecl("M.c1"),
    makeDecl("M.c2"),
    makeDecl("M.c3"),
    makeDecl("M.c4"),
  ];
  const facts = makeFacts({ target: "M.top", axioms: ["M.badAx"], decls });
  const graph = contract(facts);
  const trust = analyzeTrust(graph);
  const budgeted = budgetLemmas({ graph, trust, limit: 5 });

  assert.ok(budgeted.kept.has("M.top"));
  assert.ok(budgeted.kept.has("M.d1"));
  assert.ok(budgeted.kept.has("M.d2"));
  assert.ok(budgeted.kept.has("M.badAx"));
  assert.equal(budgeted.kept.size, 5);
  assert.equal(budgeted.cut, 3);
  assert.equal(budgeted.hidden.get("M.top"), 3);

  const sharedDoubtDecls: Decl[] = [
    makeDecl("M.top", { uses: ["M.s1", "M.c1", "M.c2", "M.c3", "M.z1"] }),
    makeDecl("M.s1", {
      uses: ["sorryAx"],
      sorries: [{ synthetic: false, at: { line: 10, column: 2 } }],
    }),
    makeDecl("M.z1", { uses: ["M.s2"] }),
    makeDecl("M.s2", {
      uses: ["sorryAx"],
      sorries: [{ synthetic: false, at: { line: 10, column: 2 } }],
    }),
    makeDecl("M.c1"),
    makeDecl("M.c2"),
    makeDecl("M.c3"),
  ];
  const sharedFacts = makeFacts({
    target: "M.top",
    axioms: ["sorryAx"],
    decls: sharedDoubtDecls,
    outside: [{ name: "sorryAx", kind: "axiom", home: "Init.Prelude", axioms: ["sorryAx"] }],
  });
  const sharedGraph = contract(sharedFacts);
  const sharedTrust = analyzeTrust(sharedGraph);
  const sharedBudget = budgetLemmas({ graph: sharedGraph, trust: sharedTrust, limit: 3 });
  assert.ok(sharedBudget.kept.has("M.s1"));
  assert.ok(sharedBudget.kept.has("M.s2"));
  assert.ok(sharedBudget.kept.has("M.z1"));
});

test("checkAxioms fails loudly on missing or extra axioms", () => {
  const facts = makeFacts({
    target: "M.top",
    axioms: ["propext", "Classical.choice"],
    decls: [makeDecl("M.top", { uses: ["propext"] })],
    outside: [{ name: "propext", kind: "axiom", home: "Init.Core", axioms: ["propext"] }],
  });
  const graph = contract(facts);
  assert.throws(() => checkAxioms({ facts, graph }), /missing \[Classical\.choice\]/);
});

test("compileLean produces clean output with exit 0 and doubt output with exit 1", () => {
  const clean = makeFacts({
    target: "Demo.main",
    axioms: ["propext"],
    decls: [
      makeDecl("Demo.main", {
        doc: "Main result. Extra details.",
        uses: ["Demo.helper", "propext"],
      }),
      makeDecl("Demo.helper"),
    ],
    outside: [{ name: "propext", kind: "axiom", home: "Init.Core", axioms: ["propext"] }],
  });
  const outClean = compileLean(clean);
  assert.equal(outClean.exit, 0);
  assert.deepEqual([...outClean.files.keys()].sort(), ["facts.json", "lemmas.mmd", "report.md"]);
  assert.match(outClean.report, /Clean\. Closed proof/);

  const dirty = makeFacts({
    target: "Demo.main",
    axioms: ["sorryAx"],
    decls: [
      makeDecl("Demo.main", { uses: ["Demo.helper"] }),
      makeDecl("Demo.helper", {
        uses: ["sorryAx"],
        sorries: [{ synthetic: false, at: { line: 5, column: 2 } }],
      }),
    ],
    outside: [{ name: "sorryAx", kind: "axiom", home: "Init.Prelude", axioms: ["sorryAx"] }],
  });
  const outDirty = compileLean(dirty);
  assert.equal(outDirty.exit, 1);
  assert.match(outDirty.report, /## Doubt paths/);
  assert.match(outDirty.files.get("lemmas.mmd") ?? "", /n0 ==> n1/);
  assert.match(outDirty.files.get("lemmas.mmd") ?? "", /class n1 sorry/);
});

test("parseFacts rejects wrong format version and malformed fields", () => {
  assert.throws(() => parseFacts("{"), /Cannot parse facts JSON/);
  assert.throws(() => parseFacts(JSON.stringify({ format: 2 })), /at format: expected 1/);
  assert.throws(
    () => parseFacts(JSON.stringify({ format: 1, lean: 123 })),
    /at lean: expected a string/,
  );
});

test("toolchain parser accepts v4.34.1 and rejects unsupported pins", () => {
  assert.equal(parseLeanToolchain("leanprover/lean4:v4.34.1\n"), "v4.34.1");
  assert.equal(parseLeanToolchain("4.34.1\n"), "v4.34.1");
  assert.equal(assertSupportedLean("v4.34.1"), "v4.34.1");
  assert.throws(() => assertSupportedLean("v4.32.2"), /Unsupported Lean toolchain/);
  const tool = miseLeanTool({ version: "v4.34.1", platform: "linux_x86_64" });
  assert.ok(
    tool && tool.includes("3013aba02bb8bf31b1cf8c9d956d60fb95bb1c10920dfe91abcaa59cb461ddac"),
  );
});
