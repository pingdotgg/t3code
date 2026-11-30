import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { compileLean } from "../lean/pipeline.ts";
import { extractFacts, extractFactsBatch } from "../lean/run.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const corpus = path.join(here, "lean-corpus");
const entryTs = path.join(here, "../statechart.ts");
const read = (file: string) => fs.readFileSync(file, "utf8");
const skipLive = !process.env.LEAN_SYSROOT;

function runLiveCli(file: string, theorem: string, out: string) {
  return spawnSync(process.execPath, [entryTs, file, theorem, "--out", out], {
    encoding: "utf8",
    env: process.env,
  });
}

for (const name of fs.readdirSync(corpus).sort()) {
  const dir = path.join(corpus, name);
  if (!fs.statSync(dir).isDirectory()) continue;

  test(`live Lean v4.34.1 corpus parity: ${name}`, { skip: skipLive }, () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `statechart-live-${name}-`));
    try {
      const leanFile = path.join(tmp, `${name}.lean`);
      fs.copyFileSync(path.join(dir, `${name}.lean`), leanFile);
      const out = path.join(tmp, "out");
      const r = runLiveCli(leanFile, "main", out);
      const expectedExit = Number(read(path.join(dir, "expected.exit")).trim());
      assert.equal(r.stderr, "");
      assert.equal(r.status, expectedExit);
      assert.equal(read(path.join(out, "report.md")), read(path.join(dir, "report.md")));
      assert.equal(read(path.join(out, "lemmas.mmd")), read(path.join(dir, "lemmas.mmd")));
      const expectedProof = path.join(dir, "proof.mmd");
      if (fs.existsSync(expectedProof)) {
        const proofText = read(path.join(out, "proof.mmd"));
        assert.equal(proofText, read(expectedProof));
        if (expectedExit === 1) {
          assert.match(
            proofText,
            /^ {2}class b\d+ (?:sorry|error|open|restsOn)$/m,
            `${name}: live exit 1 proof.mmd must carry at least one marked block`,
          );
        }
      } else {
        assert.equal(fs.existsSync(path.join(out, "proof.mmd")), false);
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
}

test(
  "live extraction isolates facts from #eval and #print stdout in the Lean file",
  { skip: skipLive },
  async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "statechart-stdout-"));
    try {
      const file = path.join(tmp, "Noisy.lean");
      fs.writeFileSync(
        file,
        [
          '#eval IO.println "noisy stdout line 1"',
          "#print Nat.add_comm",
          "theorem noisy_ok (n : Nat) : n + 0 = n := by omega",
          "",
        ].join("\n"),
        "utf8",
      );
      const facts = await extractFacts({ file, theorem: "noisy_ok" });
      assert.equal(facts.target, "noisy_ok");
      const out = compileLean(facts);
      assert.equal(out.exit, 0);
      assert.ok(out.files.has("proof.mmd"));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  },
);

test(
  "live extraction ignores errors in unrelated sibling declarations in the same file",
  { skip: skipLive },
  async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "statechart-sibling-err-"));
    try {
      const file = path.join(tmp, "SiblingErr.lean");
      fs.writeFileSync(
        file,
        [
          "theorem clean_thm (n : Nat) : n + 0 = n := by",
          "  omega",
          "",
          "theorem broken_sibling (n : Nat) : n + 1 = 0 := by",
          "  rfl",
          "",
        ].join("\n"),
        "utf8",
      );
      const facts = await extractFacts({ file, theorem: "clean_thm" });
      assert.equal(facts.messages.length, 0);
      const out = compileLean(facts);
      assert.equal(out.exit, 0);
      assert.match(out.report, /Clean\. Closed proof/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  },
);

test(
  "unsound proof.mmd cases exit 1, never report Clean, and mark at least one proof block",
  { skip: skipLive },
  async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "statechart-unsound-"));
    try {
      const file = path.join(tmp, "Unsound.lean");
      fs.writeFileSync(
        file,
        [
          "mutual",
          "  theorem mF1 (n : Nat) : False := by exact mF2 (n + 1)",
          "  theorem mF2 (n : Nat) : False := by exact mF1 (n + 1)",
          "end",
          "",
          "theorem badTac (n : Nat) : n = 0 := by",
          "  have := badTac (n + 1)",
          "  omega",
          "",
          "theorem termSorry : 1 = 1 ∧ 2 = 3 := ⟨by rfl, sorry⟩",
          "",
          "theorem armSorry : ∀ n : Nat, n = 0 ∨ n = 0",
          "  | 0 => by left; rfl",
          "  | _ + 1 => sorry",
          "",
          "def helperDef : 2 = 3 := sorry",
          "theorem viaHelperDef : 2 = 3 := by exact helperDef",
          "",
          "opaque opq : { n : Nat // n = 5 } := ⟨5, by sorry⟩",
          "theorem viaOpaque : opq.val = 5 := by exact opq.2",
          "",
          "@[simp] theorem simpSorry (n : Nat) : (n = n + 1) ↔ True := by sorry",
          "theorem viaSimp : 3 = 3 + 1 := by simp",
          "",
          "@[simp] theorem simpSorryNeg2 : ¬ (5 ∣ 10) := by sorry",
          "theorem viaSimpAt (h : 5 ∣ 10) : False := by simp at h",
          "",
          "axiom myAx : 1 = 2",
          "def viaAxDef : 1 = 2 := myAx",
          "theorem viaCustomAxDef : 1 = 2 := by exact viaAxDef",
          "",
          "theorem termAx : 1 = 1 ∧ 1 = 2 := ⟨by rfl, myAx⟩",
          "",
          "theorem viaWhere (n : Nat) : n = n ∧ 1 = 2 := by",
          "  exact ⟨rfl, aux⟩",
          "where",
          "  aux : 1 = 2 := by sorry",
          "",
        ].join("\n"),
        "utf8",
      );

      const singleFileCases = [
        "mF1",
        "mF2",
        "badTac",
        "termSorry",
        "armSorry",
        "viaHelperDef",
        "viaOpaque",
        "viaSimp",
        "viaSimpAt",
        "viaCustomAxDef",
        "termAx",
        "viaWhere",
      ];

      for (const thm of singleFileCases) {
        const facts = await extractFacts({ file, theorem: thm });
        const out = compileLean(facts);
        assert.equal(out.exit, 1, `${thm} must exit 1`);
        assert.doesNotMatch(out.report, /^Clean\./m, `${thm} report must not claim Clean`);
        const proofMmd = out.files.get("proof.mmd") ?? "";
        assert.ok(proofMmd.length > 0, `${thm} should emit proof.mmd`);
        assert.match(
          proofMmd,
          /^ {2}class b\d+ (?:sorry|error|open|restsOn)$/m,
          `${thm}: proof.mmd must mark at least one block:\n${proofMmd}`,
        );
        if (thm === "mF2") {
          assert.match(out.report, /## Messages/, "mF2 must include mutual termination error");
        }
        if (thm === "termSorry" || thm === "armSorry" || thm === "termAx") {
          assert.match(proofMmd, /Partial proof: term-mode parts omitted/, `${thm} is partial`);
        }
        if (thm === "viaCustomAxDef" || thm === "termAx") {
          assert.match(proofMmd, /Depends on custom axiom/, `${thm} custom axiom badge`);
        }
      }

      const baseDir = path.join(tmp, "base-pkg");
      const extDir = path.join(tmp, "ext-pkg");
      fs.mkdirSync(baseDir, { recursive: true });
      fs.mkdirSync(extDir, { recursive: true });
      fs.writeFileSync(
        path.join(baseDir, "lakefile.lean"),
        "import Lake\nopen Lake DSL\npackage basePkg where\n@[default_target]\nlean_lib BaseLib\n",
      );
      fs.writeFileSync(path.join(baseDir, "lean-toolchain"), "leanprover/lean4:v4.34.1\n");
      fs.writeFileSync(path.join(baseDir, "BaseLib.lean"), "theorem baseBad : 1 = 2 := by sorry\n");
      fs.writeFileSync(
        path.join(extDir, "lakefile.lean"),
        'import Lake\nopen Lake DSL\npackage extPkg where\nrequire basePkg from "../base-pkg"\n@[default_target]\nlean_lib ExtLib\n',
      );
      fs.writeFileSync(path.join(extDir, "lean-toolchain"), "leanprover/lean4:v4.34.1\n");
      const extFile = path.join(extDir, "ExtLib.lean");
      fs.writeFileSync(extFile, "import BaseLib\ntheorem ext : 1 = 2 := by exact baseBad\n");

      const extFacts = await extractFacts({ file: extFile, theorem: "ext" });
      const extOut = compileLean(extFacts);
      assert.equal(extOut.exit, 1);
      assert.match(
        extOut.files.get("proof.mmd") ?? "",
        /^ {2}class b\d+ restsOn$/m,
        "cross-package sorry must mark proof.mmd block",
      );
      assert.match(
        extOut.report,
        /baseBad \(BaseLib\)/,
        "cross-package sorry must name baseBad (BaseLib)",
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  },
);

test(
  "verdict consistency, mutual/aux-name blame, CRLF slicing, and unsafe/non-theorem rejection",
  { skip: skipLive },
  async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "statechart-consistency-"));
    try {
      const genFile = path.join(tmp, "GenSorry.lean");
      fs.writeFileSync(
        genFile,
        "theorem genSorry : True := by\n  generalize (by sorry : Nat) = n\n  trivial\n",
      );
      const genOut = compileLean(await extractFacts({ file: genFile, theorem: "genSorry" }));
      assert.equal(genOut.exit, 1);
      assert.doesNotMatch(genOut.report, /^Clean\./m);
      assert.match(genOut.report, /^Audit findings:/m);

      const mutFile = path.join(tmp, "MutSorry.lean");
      fs.writeFileSync(
        mutFile,
        [
          "mutual",
          "  theorem mS1 : ∀ n : Nat, n = n",
          "    | 0 => rfl",
          "    | k + 1 => by have _ := mS2 k; rfl",
          "  theorem mS2 : ∀ n : Nat, n = n",
          "    | 0 => by sorry",
          "    | k + 1 => by have _ := mS1 k; rfl",
          "end",
        ].join("\n"),
      );
      const mutOut = compileLean(await extractFacts({ file: mutFile, theorem: "mS1" }));
      assert.equal(mutOut.exit, 1);
      assert.match(mutOut.report, /unproven gap \(sorry\) in mS2 \(6:14\): mS1$/m);
      assert.match(mutOut.files.get("lemmas.mmd") ?? "", /sorry in mS2/);

      const auxFile = path.join(tmp, "AuxNames.lean");
      fs.writeFileSync(
        auxFile,
        [
          "theorem S.foo.eq_1 : True := by sorry",
          "theorem match_1 : True := by sorry",
          "theorem proof_1 : True := by sorry",
          "theorem _under : True := by sorry",
          "theorem caller : True ∧ True ∧ True ∧ True := by",
          "  exact ⟨S.foo.eq_1, match_1, proof_1, _under⟩",
        ].join("\n"),
      );
      const auxOut = compileLean(await extractFacts({ file: auxFile, theorem: "caller" }));
      assert.equal(auxOut.exit, 1);
      const auxLemmas = auxOut.files.get("lemmas.mmd") ?? "";
      assert.match(auxLemmas, /S\.foo\.eq_1/);
      assert.match(auxLemmas, /match_1/);
      assert.match(auxLemmas, /proof_1/);
      assert.match(auxLemmas, /_under/);

      const crlfFile = path.join(tmp, "Crlf.lean");
      fs.writeFileSync(
        crlfFile,
        [
          "theorem midA : True := trivial",
          "theorem crlfThm : True ∧ True := by",
          "  constructor",
          "  · exact midA",
          "  · trivial",
          "",
        ].join("\r\n"),
      );
      const crlfOut = compileLean(await extractFacts({ file: crlfFile, theorem: "crlfThm" }), {
        tactics: true,
      });
      assert.equal(crlfOut.exit, 0);
      assert.match(crlfOut.files.get("proof.mmd") ?? "", /constructor/);
      assert.match(crlfOut.files.get("proof.mmd") ?? "", /exact midA/);

      const unsafeFile = path.join(tmp, "Unsafe.lean");
      fs.writeFileSync(
        unsafeFile,
        "unsafe def badU : False := badU\nstructure Box where\n  x : Nat\n",
      );
      await assert.rejects(
        () => extractFacts({ file: unsafeFile, theorem: "badU" }),
        /unsafe declaration/,
      );
      await assert.rejects(
        () => extractFacts({ file: unsafeFile, theorem: "Box" }),
        /not a theorem/,
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  },
);

test(
  "term-mode have/let inner by-proofs are marked partial and independent mutual siblings do not pollute diagnostics",
  { skip: skipLive },
  async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "statechart-partial-mutual-"));
    try {
      const partialFile = path.join(tmp, "Partial.lean");
      fs.writeFileSync(
        partialFile,
        [
          "theorem termWithHave : True :=",
          "  have h : 1 = 1 := by rfl",
          "  trivial",
          "",
          "theorem parenBody : True := (by trivial)",
          "",
          "theorem whereAllBy : True ∧ True where",
          "  left := by trivial",
          "  right := by trivial",
          "",
          "theorem whereMixed : True ∧ True where",
          "  left := by trivial",
          "  right := trivial",
          "",
          "theorem structAllBy : True ∧ True := { left := by trivial, right := by trivial }",
          "",
          "theorem nestedStructAllBy : (True ∧ True) ∧ True where",
          "  left := { left := by trivial, right := by trivial }",
          "  right := by trivial",
          "",
          "theorem structWithUpdate : True ∧ True := { whereAllBy with left := by trivial }",
          "",
          "theorem bodyWithWhereHelper : True := by exact h",
          "where",
          "  h : True := by trivial",
          "",
        ].join("\n"),
      );
      const [
        haveFacts,
        parenFacts,
        whereAllFacts,
        whereMixedFacts,
        structAllFacts,
        nestedStructAllFacts,
        structWithFacts,
        whereHelperFacts,
      ] = await extractFactsBatch({
        file: partialFile,
        theorems: [
          "termWithHave",
          "parenBody",
          "whereAllBy",
          "whereMixed",
          "structAllBy",
          "nestedStructAllBy",
          "structWithUpdate",
          "bodyWithWhereHelper",
        ],
      });
      for (const partialFacts of [haveFacts, whereMixedFacts, structWithFacts]) {
        const out = compileLean(partialFacts);
        assert.equal(out.exit, 0);
        assert.match(out.files.get("proof.mmd") ?? "", /class b0 subRoot/, partialFacts.target);
        assert.match(
          out.files.get("proof.mmd") ?? "",
          /Partial proof: term-mode parts omitted/,
          partialFacts.target,
        );
        assert.doesNotMatch(
          out.files.get("proof.mmd") ?? "",
          /class b0 goalRoot/,
          partialFacts.target,
        );
      }
      for (const completeFacts of [
        parenFacts,
        whereAllFacts,
        structAllFacts,
        nestedStructAllFacts,
        whereHelperFacts,
      ]) {
        const out = compileLean(completeFacts);
        assert.equal(out.exit, 0);
        assert.match(out.files.get("proof.mmd") ?? "", /class b0 goalRoot/, completeFacts.target);
        assert.doesNotMatch(
          out.files.get("proof.mmd") ?? "",
          /Partial proof/,
          completeFacts.target,
        );
      }

      const mutualFile = path.join(tmp, "MutualIso.lean");
      fs.writeFileSync(
        mutualFile,
        [
          "mutual",
          "theorem mClean : True := by trivial",
          "theorem mWarn (x : Nat) : True := by trivial",
          "end",
          "",
          "mutual",
          "theorem mClean2 : True := by trivial",
          "theorem mErr : False := by exact 1",
          "end",
          "",
          "mutual",
          "theorem mClean3 : True := by trivial",
          "theorem mErrMentions : False := by exact mClean3",
          "end",
          "",
          "mutual",
          "theorem mF1 (n : Nat) : True := by exact mF2 n",
          "theorem mF2 (n : Nat) : True := by exact mF1 n",
          "end",
          "",
        ].join("\n"),
      );
      const [c1, c2, c3, f1, f2] = await extractFactsBatch({
        file: mutualFile,
        theorems: ["mClean", "mClean2", "mClean3", "mF1", "mF2"],
      });
      for (const cleanFacts of [c1, c2, c3]) {
        const out = compileLean(cleanFacts);
        assert.equal(
          out.exit,
          0,
          `${cleanFacts.target} polluted by mutual sibling:\n${out.report}`,
        );
        assert.match(out.report, /Clean\. Closed proof/);
        assert.doesNotMatch(out.report, /## Messages/);
      }
      for (const failFacts of [f1, f2]) {
        const out = compileLean(failFacts);
        assert.equal(out.exit, 1);
        assert.match(out.report, /fail to show termination/);
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  },
);

test(
  "no invented edges or cycles on mutual sorries, multi-arg where helpers, or cross-file line collisions",
  { skip: skipLive },
  async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "statechart-mutual-edges-"));
    try {
      const r1File = path.join(tmp, "MutualEdges.lean");
      const pBlocks = Array.from({ length: 10 }, (_, i) =>
        [
          `theorem p${i} (n m : Nat) : True := by`,
          "  exact go n m",
          "where",
          "  go (a b : Nat) : True :=",
          "    match a with",
          "    | 0 => by sorry",
          "    | k + 1 => go k b",
          "  termination_by a",
          "",
        ].join("\n"),
      ).join("\n");
      fs.writeFileSync(
        r1File,
        [
          "mutual",
          "theorem c1 (n : Nat) : n = n ∧ True := by",
          "  match n with",
          "  | 0 => sorry",
          "  | k + 1 => exact ⟨rfl, (c2 k).2⟩",
          "termination_by n",
          "theorem c2 (n : Nat) : n = n ∧ True := by",
          "  match n with",
          "  | 0 => sorry",
          "  | k + 1 => exact ⟨rfl, (c1 k).2⟩",
          "termination_by n",
          "end",
          "theorem useC (n : Nat) : n = n := by exact (c1 n).1",
          "",
          "mutual",
          "theorem a1 (n : Nat) : n = n ∧ True := by",
          "  match n with",
          "  | 0 => sorry",
          "  | k + 1 => exact ⟨rfl, (a2 k).2⟩",
          "termination_by n",
          "theorem a2 (n : Nat) : n = n ∧ True := by",
          "  match n with",
          "  | 0 => sorry",
          "  | k + 1 => exact ⟨rfl, (a3 k).2⟩",
          "termination_by n",
          "theorem a3 (n : Nat) : n = n ∧ True := by",
          "  match n with",
          "  | 0 => exact ⟨rfl, trivial⟩",
          "  | k + 1 => exact ⟨rfl, (a1 k).2⟩",
          "termination_by n",
          "end",
          "theorem useA (n : Nat) : n = n := by exact (a3 n).1",
          "",
          "mutual",
          "theorem b1 : ∀ n : Nat, n = n ∧ True",
          "  | 0 => by sorry",
          "  | k + 1 => by exact ⟨rfl, (b2 k).2⟩",
          "theorem b2 : ∀ n : Nat, n = n ∧ True",
          "  | 0 => by sorry",
          "  | k + 1 => by exact ⟨rfl, (b3 k).2⟩",
          "theorem b3 : ∀ n : Nat, n = n ∧ True",
          "  | 0 => by exact ⟨rfl, trivial⟩",
          "  | k + 1 => by exact ⟨rfl, (b1 k).2⟩",
          "end",
          "theorem useB (n : Nat) : n = n := by exact (b3 n).1",
          "",
          pBlocks,
        ].join("\n"),
      );

      const pNames = Array.from({ length: 10 }, (_, i) => `p${i}`);
      const batch = await extractFactsBatch({
        file: r1File,
        theorems: ["c1", "c2", "useC", "a1", "a3", "useA", "b1", "b3", "useB", ...pNames],
      });
      const byTarget = new Map(batch.map((f) => [f.target, compileLean(f)]));

      for (const name of ["c1", "c2", "useC", "a1", "a3", "useA", "b1", "b3", "useB"]) {
        const out = byTarget.get(name)!;
        assert.equal(out.exit, 1, `${name} must exit 1`);
        const doubtLines = [...out.report.matchAll(/^\d+\. unproven gap/gm)];
        assert.equal(doubtLines.length, 2, `${name} should report 2 distinct gaps:\n${out.report}`);
      }
      assert.match(byTarget.get("c1")!.report, /in c1 \(4:9\)/);
      assert.match(byTarget.get("c1")!.report, /in c2 \(9:9\)/);
      assert.match(byTarget.get("a3")!.files.get("proof.mmd") ?? "", /Depends on unproven gap/);
      assert.match(byTarget.get("b3")!.files.get("proof.mmd") ?? "", /Depends on unproven gap/);

      for (const pName of pNames) {
        const out = byTarget.get(pName)!;
        assert.equal(out.exit, 1, `${pName} must exit 1`);
        assert.match(
          out.report,
          new RegExp(`in ${pName}\\.go \\(\\d+:\\d+\\): ${pName} -> ${pName}\\.go`),
        );
      }

      const pkgDir = path.join(tmp, "CrossPkg");
      fs.mkdirSync(path.join(pkgDir, "CrossPkg"), { recursive: true });
      fs.writeFileSync(
        path.join(pkgDir, "lakefile.lean"),
        "import Lake\nopen Lake DSL\npackage «CrossPkg»\n@[default_target]\nlean_lib «CrossPkg»\n",
      );
      fs.writeFileSync(
        path.join(pkgDir, "CrossPkg", "Base.lean"),
        [
          "namespace CrossPkg",
          "",
          "",
          "",
          "",
          "",
          "mutual",
          "theorem imp (n : Nat) : True := by",
          "  match n with | 0 => sorry | k + 1 => exact imp2 k",
          "termination_by n",
          "theorem imp2 (n : Nat) : True := by",
          "  match n with | 0 => trivial | k + 1 => exact imp k",
          "termination_by n",
          "end",
          "end CrossPkg",
          "",
        ].join("\n"),
      );
      fs.writeFileSync(
        path.join(pkgDir, "CrossPkg", "Top.lean"),
        [
          "import CrossPkg.Base",
          "namespace CrossPkg",
          "",
          "",
          "",
          "",
          "",
          "",
          "theorem innocent : True := by trivial",
          "theorem top : True ∧ True := by exact ⟨imp 0, innocent⟩",
          "end CrossPkg",
          "",
        ].join("\n"),
      );
      fs.writeFileSync(
        path.join(pkgDir, "CrossPkg", "User.lean"),
        [
          "import CrossPkg.Base",
          "namespace CrossPkg",
          "",
          "",
          "",
          "",
          "",
          "",
          "theorem user : True := by exact imp 0",
          "end CrossPkg",
          "",
        ].join("\n"),
      );
      const topBatch = await extractFactsBatch({
        file: path.join(pkgDir, "CrossPkg", "Top.lean"),
        theorems: ["CrossPkg.innocent", "CrossPkg.top"],
      });
      const innocentOut = compileLean(topBatch[0]);
      assert.equal(innocentOut.exit, 0);
      assert.match(innocentOut.report, /Clean\. Closed proof/);

      const topOut = compileLean(topBatch[1]);
      assert.equal(topOut.exit, 1);
      assert.doesNotMatch(topOut.report, /in CrossPkg\.innocent/);
      assert.doesNotMatch(topOut.files.get("lemmas.mmd") ?? "", /innocent<br\/>Unproven/);
      assert.match(topOut.report, /in CrossPkg\.imp/);

      const userOut = compileLean(
        await extractFacts({
          file: path.join(pkgDir, "CrossPkg", "User.lean"),
          theorem: "CrossPkg.user",
        }),
      );
      assert.equal(userOut.exit, 1);
      assert.match(userOut.report, /CrossPkg\.user -> CrossPkg\.imp/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  },
);

test(
  "mutual termination never shows Proven, local hyp shadowing, decreasing_by, or-patterns, default fields, and doubt-specific badges/legends",
  { skip: skipLive },
  async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "statechart-badges-"));
    try {
      const fPath = path.join(tmp, "Badges.lean");
      fs.writeFileSync(
        fPath,
        [
          "mutual",
          "theorem q1 (n : Nat) : False ∧ True := by",
          "  constructor",
          "  · exact (q2 (n + 1)).1",
          "  · sorry",
          "theorem q2 (n : Nat) : False ∧ 1 = 2 := by",
          "  constructor",
          "  · exact (q1 (n + 1)).1",
          "  · exact False.elim (q1 (n + 1)).1",
          "end",
          "",
          "mutual",
          "theorem s1 (n : Nat) : False ∧ True := by",
          "  constructor",
          "  · exact (s2 (n + 1)).1",
          "  · exact 1",
          "theorem s2 (n : Nat) : False ∧ True := by",
          "  constructor",
          "  · exact (s1 (n + 1)).1",
          "  · trivial",
          "end",
          "",
          "theorem key : 5 = 5 := by sorry",
          "theorem shadow (key : 5 = 5) : 5 = 5 := by exact key",
          "",
          "theorem t1term (n : Nat) : n = n := by",
          "  match n with",
          "  | 0 => rfl",
          "  | k + 1 => have _ := t1term k; rfl",
          "decreasing_by",
          "  exact Nat.lt_succ_self k",
          "",
          "theorem multiMask : Nat → Nat → True",
          "  | 0, _ | _, 0 => by trivial",
          "  | _ + 1, _ + 1 => trivial",
          "",
          "structure SDef where",
          "  a : True := by trivial",
          "  b : True",
          "theorem y10 : SDef where",
          "  b := by trivial",
          "",
          "theorem fieldEqns : (Nat → True) ∧ True where",
          "  left",
          "    | 0 => by trivial",
          "    | _ + 1 => by trivial",
          "  right := by trivial",
          "",
          "theorem brokenLeaf : False := by exact 1",
          "theorem midD : False := brokenLeaf",
          "theorem useD : False := by exact midD",
          "",
          "axiom myAx : True",
          "theorem midAx : True := myAx",
          "theorem useAx : True := by exact midAx",
          "",
          "theorem natLeaf : 1 + 1 = 2 := by native_decide",
          "theorem midNat : 1 + 1 = 2 := natLeaf",
          "theorem useNat : 1 + 1 = 2 := by exact midNat",
          "",
        ].join("\n"),
      );

      const batch = await extractFactsBatch({
        file: fPath,
        theorems: [
          "q1",
          "q2",
          "s1",
          "s2",
          "shadow",
          "t1term",
          "multiMask",
          "y10",
          "fieldEqns",
          "useD",
          "useAx",
          "useNat",
        ],
      });
      const byTarget = new Map(batch.map((f) => [f.target, compileLean(f)]));

      for (const name of ["q1", "q2", "s1", "s2"]) {
        const out = byTarget.get(name)!;
        assert.equal(out.exit, 1, `${name} must exit 1`);
        const mmd = out.files.get("proof.mmd") ?? "";
        assert.doesNotMatch(mmd, /\bProven\b/, `${name} drew Proven:\n${mmd}`);
        assert.doesNotMatch(mmd, /class b\d+ closed/, `${name} drew closed:\n${mmd}`);
      }

      const shadowOut = byTarget.get("shadow")!;
      assert.equal(shadowOut.exit, 0);
      assert.doesNotMatch(shadowOut.files.get("proof.mmd") ?? "", /uses key|Depends on/);

      const t1Out = byTarget.get("t1term")!;
      assert.equal(t1Out.exit, 0);
      assert.match(t1Out.files.get("proof.mmd") ?? "", /class b0 goalRoot/);
      assert.match(t1Out.files.get("proof.mmd") ?? "", /class b3 termRoot/);
      assert.match(t1Out.files.get("proof.mmd") ?? "", /Termination goal/);
      assert.doesNotMatch(t1Out.files.get("proof.mmd") ?? "", /subRoot|Partial proof/);

      for (const name of ["multiMask", "y10"]) {
        const out = byTarget.get(name)!;
        assert.equal(out.exit, 0);
        assert.match(out.files.get("proof.mmd") ?? "", /class b0 subRoot/, name);
        assert.match(
          out.files.get("proof.mmd") ?? "",
          /Partial proof: term-mode parts omitted/,
          name,
        );
      }

      const feOut = byTarget.get("fieldEqns")!;
      assert.equal(feOut.exit, 0);
      assert.match(feOut.files.get("proof.mmd") ?? "", /class b0 goalRoot/);
      assert.doesNotMatch(feOut.files.get("proof.mmd") ?? "", /subRoot|Partial proof/);

      const useDOut = byTarget.get("useD")!;
      assert.equal(useDOut.exit, 1);
      assert.match(useDOut.files.get("proof.mmd") ?? "", /Depends on failing step/);
      assert.doesNotMatch(useDOut.files.get("proof.mmd") ?? "", /Depends on unproven gap/);
      assert.match(useDOut.files.get("lemmas.mmd") ?? "", /Depends on failing step/);
      assert.doesNotMatch(useDOut.files.get("lemmas.mmd") ?? "", /Depends on unproven gap/);

      const useAxOut = byTarget.get("useAx")!;
      assert.equal(useAxOut.exit, 1);
      assert.match(useAxOut.files.get("proof.mmd") ?? "", /Depends on custom axiom/);
      assert.match(useAxOut.files.get("lemmas.mmd") ?? "", /Depends on custom axiom/);
      assert.doesNotMatch(useAxOut.files.get("lemmas.mmd") ?? "", /Depends on unproven gap/);

      const useNatOut = byTarget.get("useNat")!;
      assert.equal(useNatOut.exit, 1);
      assert.match(useNatOut.files.get("proof.mmd") ?? "", /Depends on native_decide/);
      assert.match(useNatOut.files.get("lemmas.mmd") ?? "", /Depends on native_decide/);
      assert.doesNotMatch(useNatOut.files.get("lemmas.mmd") ?? "", /Depends on unproven gap/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  },
);

test(
  "cross-file same-line gaps, where-helper targets, per-doubt coverage, mid-box hyps, tainted ancestors, term errors, clean mutuals, nested/dotted structs, and mixed legends",
  { skip: skipLive },
  async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "statechart-coverage-"));
    try {
      const pkgDir = path.join(tmp, "CrossFilePkg");
      fs.mkdirSync(path.join(pkgDir, "CrossFilePkg"), { recursive: true });
      fs.writeFileSync(
        path.join(pkgDir, "lakefile.lean"),
        "import Lake\nopen Lake DSL\npackage «CrossFilePkg»\n@[default_target]\nlean_lib «CrossFilePkg»\n",
      );
      fs.writeFileSync(
        path.join(pkgDir, "CrossFilePkg", "BaseA.lean"),
        "def valA : { n : Nat // n = 5 } := ⟨5, by sorry⟩\n",
      );
      fs.writeFileSync(
        path.join(pkgDir, "CrossFilePkg", "BaseB.lean"),
        "def valB : { n : Nat // n = 6 } := ⟨6, by sorry⟩\n",
      );
      fs.writeFileSync(
        path.join(pkgDir, "CrossFilePkg", "Top.lean"),
        [
          "import CrossFilePkg.BaseA",
          "import CrossFilePkg.BaseB",
          "theorem usesBoth : valA.1 = 5 ∧ valB.1 = 6 := by",
          "  constructor",
          "  · exact valA.2",
          "  · exact valB.2",
          "",
        ].join("\n"),
      );
      const n1Out = compileLean(
        await extractFacts({
          file: path.join(pkgDir, "CrossFilePkg", "Top.lean"),
          theorem: "usesBoth",
        }),
      );
      assert.equal(n1Out.exit, 1);
      assert.match(n1Out.report, /2 unproven paths/);
      assert.match(n1Out.report, /in valA/);
      assert.match(n1Out.report, /in valB/);

      const allFile = path.join(tmp, "Coverage.lean");
      fs.writeFileSync(
        allFile,
        [
          "theorem host (n : Nat) : 1 = 2 ∧ 2 = 3 := by",
          "  exact ⟨one n, (two n).1⟩",
          "where",
          "  one (a : Nat) : 1 = 2 := by",
          "    match a with",
          "    | 0 => sorry",
          "    | k + 1 => exact one k",
          "  two (a : Nat) : 2 = 3 ∧ 1 = 2 := by",
          "    constructor",
          "    · exact three a",
          "    · sorry",
          "  three (a : Nat) : 2 = 3 := by",
          "    sorry",
          "",
          "theorem gap12 : 1 = 2 := by sorry",
          "theorem gap23 : 2 = 3 := by sorry",
          "theorem badD : 1 = 2 := by sorry",
          "theorem tm : 1 = 2 ∧ 2 = 3 :=",
          "  have h : 1 = 2 := gap12",
          "  ⟨by exact h, by exact gap23⟩",
          "theorem tmSorry : 1 = 2 ∧ 2 = 3 :=",
          "  have h : 1 = 2 := sorry",
          "  ⟨by exact h, by exact gap23⟩",
          "theorem tmLambda : 1 = 2 ∧ 1 = 2 :=",
          "  (fun h => ⟨by exact h, by exact badD⟩) badD",
          "",
          "theorem gapU : 1 = 2 := by sorry",
          "theorem n4Chain : 1 = 2 ∧ 1 = 2 := by",
          "  have h : 1 = 2 := gapU",
          "  constructor",
          "  · exact h",
          "  · exact gapU",
          "",
          "theorem n4Clean : 1 = 1 ∧ 2 = 2 := by",
          "  have midFact : 3 = 3 := rfl",
          "  constructor",
          "  · exact rfl",
          "  · exact rfl",
          "",
          "theorem p1Case : 1 = 2 ∧ True ∧ 4 = 4 :=",
          "  ⟨by sorry, nopeTerm, by rfl⟩",
          "",
          "mutual",
          "theorem mcA : True := by",
          "  have _ := mcB",
          "  sorry",
          "theorem mcB : True := by trivial",
          "end",
          "",
          "structure Inner where",
          "  p : True",
          "  q : True := by trivial",
          "structure Outer extends Inner where",
          "  r : True",
          "theorem p4NestedAnd : True ∧ Inner where",
          "  left := by trivial",
          "  right := { p := by trivial }",
          "theorem p4NestedParent : Outer where",
          "  toInner := { p := by trivial }",
          "  r := by trivial",
          "theorem p4DottedComplete : True ∧ (True ∧ True) where",
          "  left := by trivial",
          "  right.left := by trivial",
          "  right.right := by trivial",
          "theorem p4DottedMissing : True ∧ Inner where",
          "  left := by trivial",
          "  right.p := by trivial",
          "",
          "axiom p5Ax : True",
          "theorem p5MidAx : True := p5Ax",
          "theorem p5NatLeaf : 1 + 1 = 2 := by native_decide",
          "theorem p5MidNat : 1 + 1 = 2 := p5NatLeaf",
          "theorem p5Mix : True ∧ 1 + 1 = 2 := by exact ⟨p5MidAx, p5MidNat⟩",
          "",
        ].join("\n"),
      );

      const batch = await extractFactsBatch({
        file: allFile,
        theorems: [
          "host.two",
          "tm",
          "tmSorry",
          "tmLambda",
          "n4Chain",
          "n4Clean",
          "p1Case",
          "mcA",
          "mcB",
          "p4NestedAnd",
          "p4NestedParent",
          "p4DottedComplete",
          "p4DottedMissing",
          "p5Mix",
        ],
      });
      const byTarget = new Map(batch.map((f) => [f.target, compileLean(f)]));

      const n2 = byTarget.get("host.two")!;
      assert.equal(n2.exit, 1);
      assert.match(n2.files.get("proof.mmd") ?? "", /uses three|uses host\.three/);
      assert.match(n2.files.get("proof.mmd") ?? "", /Depends on unproven gap/);
      assert.doesNotMatch(n2.files.get("proof.mmd") ?? "", /\bProven\b/);

      for (const name of ["tm", "tmSorry", "tmLambda"]) {
        const out = byTarget.get(name)!;
        assert.equal(out.exit, 1);
        assert.doesNotMatch(out.files.get("proof.mmd") ?? "", /\bProven\b/, name);
        assert.doesNotMatch(out.files.get("proof.mmd") ?? "", /class b\d+ closed/, name);
      }

      const n4Chain = byTarget.get("n4Chain")!;
      assert.equal(n4Chain.exit, 1);
      assert.match(n4Chain.files.get("proof.mmd") ?? "", /\+ h : 1 = 2/);
      assert.doesNotMatch(n4Chain.files.get("proof.mmd") ?? "", /\bProven\b/);
      assert.doesNotMatch(n4Chain.files.get("proof.mmd") ?? "", /class b\d+ closed/);

      const n4Clean = byTarget.get("n4Clean")!;
      assert.equal(n4Clean.exit, 0);
      assert.match(n4Clean.files.get("proof.mmd") ?? "", /\+ midFact : 3 = 3/);

      const p1 = byTarget.get("p1Case")!;
      assert.equal(p1.exit, 1);
      assert.match(p1.files.get("proof.mmd") ?? "", /Unproven gap \(sorry\)/);
      assert.doesNotMatch(p1.files.get("proof.mmd") ?? "", /Failing step: Unknown identifier/);
      assert.doesNotMatch(p1.files.get("proof.mmd") ?? "", /\bProven\b/);

      const mcA = byTarget.get("mcA")!;
      const mcB = byTarget.get("mcB")!;
      assert.equal(mcB.exit, 0);
      assert.equal(mcA.exit, 1);
      assert.doesNotMatch(mcA.files.get("proof.mmd") ?? "", /Depends on unproven gap/);

      for (const name of ["p4NestedAnd", "p4NestedParent", "p4DottedMissing"]) {
        const out = byTarget.get(name)!;
        assert.equal(out.exit, 0);
        assert.match(out.files.get("proof.mmd") ?? "", /class b0 subRoot/, name);
        assert.match(
          out.files.get("proof.mmd") ?? "",
          /Partial proof: term-mode parts omitted/,
          name,
        );
      }
      const p4Dot = byTarget.get("p4DottedComplete")!;
      assert.equal(p4Dot.exit, 0);
      assert.match(p4Dot.files.get("proof.mmd") ?? "", /class b0 goalRoot/);
      assert.doesNotMatch(p4Dot.files.get("proof.mmd") ?? "", /subRoot|Partial proof/);

      const p5 = byTarget.get("p5Mix")!;
      assert.equal(p5.exit, 1);
      assert.match(p5.files.get("lemmas.mmd") ?? "", /Depends on custom axiom \/ native_decide/);
      assert.match(p5.files.get("proof.mmd") ?? "", /Depends on custom axiom \/ native_decide/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  },
);
