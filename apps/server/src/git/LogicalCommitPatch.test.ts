import { describe, expect, it } from "vite-plus/test";

import {
  buildPatchForLogicalChangeUnits,
  formatLogicalChangeUnitsForModel,
  parseLogicalChangeUnits,
  summarizeLogicalChangeUnits,
} from "./LogicalCommitPatch.ts";

const TWO_HUNK_PATCH = `diff --git a/src/example.ts b/src/example.ts
index 1111111111111111111111111111111111111111..2222222222222222222222222222222222222222 100644
--- a/src/example.ts
+++ b/src/example.ts
@@ -1,4 +1,4 @@
-const first = 1;
+const first = 2;
 const unchanged = true;
${" "}
 export { first };
@@ -20,4 +20,4 @@ export function later() {
-  return "old";
+  return "new";
 }
`;

describe("LogicalCommitPatch", () => {
  it("assigns stable IDs to independently applicable text hunks", () => {
    const units = parseLogicalChangeUnits(TWO_HUNK_PATCH);

    expect(units.map(({ id, filePath, kind }) => ({ id, filePath, kind }))).toEqual([
      { id: "H001", filePath: "src/example.ts", kind: "hunk" },
      { id: "H002", filePath: "src/example.ts", kind: "hunk" },
    ]);
    expect(summarizeLogicalChangeUnits(units)).toContain("H002\tsrc/example.ts\t@@ -20,4");
  });

  it("rebuilds a partial patch without a stale blob index", () => {
    const units = parseLogicalChangeUnits(TWO_HUNK_PATCH);
    const patch = buildPatchForLogicalChangeUnits([units[1]!]);

    expect(patch).toContain("diff --git a/src/example.ts b/src/example.ts");
    expect(patch).toContain("@@ -20,4 +20,4 @@");
    expect(patch).not.toContain("@@ -1,4 +1,4 @@");
    expect(patch).not.toContain("index 111111");
  });

  it("keeps new files and renames as indivisible units", () => {
    const patch = `diff --git a/new.txt b/new.txt
new file mode 100644
index 0000000..1111111
--- /dev/null
+++ b/new.txt
@@ -0,0 +1 @@
+new
diff --git a/old.txt b/moved.txt
similarity index 100%
rename from old.txt
rename to moved.txt
`;

    const units = parseLogicalChangeUnits(patch);
    expect(units.map((unit) => unit.kind)).toEqual(["whole-file", "whole-file"]);
    expect(units[1]?.filePath).toBe("moved.txt");
  });

  it("summarizes binary changes without sending their payload or changing the Git patch", () => {
    for (const [paths, expected] of [
      ["a/assets/mesh buffers.buf b/assets/mesh buffers.buf", "assets/mesh buffers.buf"],
      ['"a/assets/mesh\\tbuffer.buf" "b/assets/mesh\\tbuffer.buf"', "assets/mesh\tbuffer.buf"],
    ] as const) {
      const patch = `diff --git ${paths}
new file mode 100644
index 0000000..1111111
GIT binary patch
literal 1200000
${"zEncodedBinaryPayload\n".repeat(60_000)}
literal 0
HcmV?d00001
`;
      const units = parseLogicalChangeUnits(patch);
      expect(units[0]?.filePath).toBe(expected);
      const modelPatch = formatLogicalChangeUnitsForModel(units);
      expect(modelPatch).toContain("### H001");
      expect(modelPatch).toContain("literal 1200000");
      expect(modelPatch).not.toContain("zEncodedBinaryPayload");
      expect(modelPatch.length).toBeLessThan(1_000);
      expect(buildPatchForLogicalChangeUnits(units)).toBe(patch);
    }
  });

  it("preserves complete text details for the planner, including large source changes", () => {
    const patch = TWO_HUNK_PATCH.replace(
      "+const first = 2;",
      `+${"large source line".repeat(100_000)}`,
    );
    const units = parseLogicalChangeUnits(patch);
    const modelPatch = formatLogicalChangeUnitsForModel(units);
    for (const unit of units) {
      expect(modelPatch).toContain(`### ${unit.id} : ${unit.filePath}\n${unit.body}`);
    }
  });
});
