// oxlint-disable effecttsgo/node-builtin-import -- Pack inspection is synchronous and independent of the server runtime.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { describe, expect, it } from "vite-plus/test";
import { checkPack } from "./check.ts";
import { packFiles } from "./files.ts";
import {
  pstackContentHash,
  pstackPackEntries,
  PSTACK_PACKAGED_PRUNED_DIR,
  PSTACK_SKILL_PREFIX,
  PSTACK_LAYOUT_VERSION,
} from "./index.ts";

const packageDir = NodeURL.fileURLToPath(new URL("..", import.meta.url));

function fixture() {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "pstack-check-"));
  const write = (path: string, text: string) => {
    NodeFS.mkdirSync(NodePath.dirname(NodePath.join(root, path)), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(root, path), text);
  };
  write(
    "pack.json",
    JSON.stringify({ schemaVersion: 1, version: "1.0.0", executables: ["helper.sh"] }),
  );
  write(
    "content/roles.json",
    NodeFS.readFileSync(NodePath.join(packageDir, "content/roles.json"), "utf8"),
  );
  write(
    "content/skills/setup-pstack/SKILL.md",
    "---\nname: setup-pstack\n---\n# Setup\nRead roles.json.\n",
  );
  write("content/README.md", "# Native T3 Code pack\n");
  write("content/helper.sh", "#!/bin/sh\nexit 0\n");
  NodeFS.chmodSync(NodePath.join(root, "content/helper.sh"), 0o755);
  return {
    root,
    write,
    [Symbol.dispose]: () => NodeFS.rmSync(root, { recursive: true, force: true }),
  };
}

describe("checkPack", () => {
  it("validates the shipped native pack", () => {
    expect(checkPack(packageDir)).toEqual([]);
  });

  it("accepts native edits and additions without an external snapshot inventory", () => {
    using pack = fixture();
    pack.write("content/README.md", "# Updated in T3\n");
    pack.write("content/skills/new-skill/SKILL.md", "---\nname: new-skill\n---\n# New skill\n");
    expect(checkPack(pack.root)).toEqual([]);
  });

  it.each([
    "missing",
    "invalid JSON",
    "invalid metadata",
    "invalid executable",
    "duplicate executable",
  ])("reports a manifest with %s", (kind) => {
    using pack = fixture();
    if (kind === "missing") NodeFS.rmSync(NodePath.join(pack.root, "pack.json"));
    else if (kind === "invalid JSON") pack.write("pack.json", "{");
    else if (kind === "invalid metadata") pack.write("pack.json", "{}");
    else
      pack.write(
        "pack.json",
        JSON.stringify({
          schemaVersion: 1,
          version: "1.0.0",
          executables:
            kind === "invalid executable" ? ["../helper.sh"] : ["helper.sh", "helper.sh"],
        }),
      );
    expect(checkPack(pack.root).some((problem) => problem.startsWith("pack.json:"))).toBe(true);
  });

  it("requires declared runtime executables to be present", () => {
    using pack = fixture();
    NodeFS.rmSync(NodePath.join(pack.root, "content/helper.sh"));
    expect(checkPack(pack.root)).toContain("pack entries: Missing pstack executable: helper.sh");
  });

  it("reports missing content and structured roles without throwing", () => {
    using pack = fixture();
    NodeFS.rmSync(NodePath.join(pack.root, "content"), { recursive: true });
    const problems = checkPack(pack.root);
    expect(problems.some((problem) => problem.startsWith("content:"))).toBe(true);
    expect(problems.some((problem) => problem.startsWith("roles.json:"))).toBe(true);
  });

  it("rejects content that shadows the native manifest", () => {
    using pack = fixture();
    pack.write("content/pack.json", "{}");
    expect(checkPack(pack.root)).toContain(
      "pack entries: content/pack.json is reserved for pack metadata",
    );
  });

  it("requires skill frontmatter names to match their folders", () => {
    using pack = fixture();
    pack.write("content/skills/wrong/SKILL.md", "---\nname: other\n---\n# Wrong\n");
    expect(checkPack(pack.root)).toEqual([
      'Frontmatter name mismatch: skills/wrong/SKILL.md has "other", expected wrong',
    ]);
  });

  it.each([
    "`Task`",
    "AskQuestion",
    "todo list",
    "generalPurpose",
    "readonly: true",
    'environment: "cloud"',
    "cloud_base_branch",
    "run_in_background",
    "`resume`",
    "file_attachments",
    "pstack-models.mdc",
    ".cursor/skills/",
    "~/.cursor/plugins/",
    ".cursor/rules/",
    "agent-transcripts",
    "Bugbot",
    "/loop",
    "update_state",
    "watch-pr",
    "bootstrap",
    "Custom Mode",
    "create-skill",
    "cursor-team-kit",
    "docs/harness/t3-code.md",
    "gpt-6-astra",
    "grok-4.7",
    "claude-opus-5-5",
    "grok-4.7-fast",
  ])("rejects non-native pack instructions %s", (term) => {
    using pack = fixture();
    pack.write("content/guide.md", `Use ${term}.\n`);
    expect(checkPack(pack.root)).toEqual(
      expect.arrayContaining([expect.stringMatching(/^Non-native term .+: guide\.md:1$/)]),
    );
  });

  it("permits native personas, structured defaults, and status-only verdicts", () => {
    using pack = fixture();
    pack.write(
      "content/README.md",
      "poteto-agent comment-sicko inherit-parent\nwatch-pr --status-only\n",
    );
    pack.write("content/skills/poteto-mode/scripts/watch-pr/github.ts", "function isBugbot() {}\n");
    pack.write("content/helper.ts", 'import { check } from "./passes/loop-check.ts";\n');
    expect(checkPack(pack.root)).toEqual([]);
  });

  it("keeps role definitions independent of setup prose and section order", () => {
    using pack = fixture();
    pack.write(
      "content/skills/setup-pstack/SKILL.md",
      "---\nname: setup-pstack\n---\n# Rewritten setup\n### 9. Choices\nRead roles.json.\n",
    );
    expect(checkPack(pack.root)).toEqual([]);
    pack.write("content/roles.json", "{}");
    expect(checkPack(pack.root).some((problem) => problem.startsWith("roles.json:"))).toBe(true);
  });

  it("treats structured model IDs literally instead of inferring host or speed instructions", () => {
    using pack = fixture();
    const rolesPath = NodePath.join(pack.root, "content/roles.json");
    const manifest = JSON.parse(NodeFS.readFileSync(rolesPath, "utf8"));
    manifest.roles[0].defaults = [{ kind: "model", model: "provider/custom-fast" }];
    pack.write("content/roles.json", JSON.stringify(manifest));
    expect(checkPack(pack.root)).toEqual([]);
  });
});

describe("native pack delivery", () => {
  it("discovers new skills and removes deleted files without pin updates", () => {
    using pack = fixture();
    const initial = pstackContentHash(pack.root);
    pack.write("content/skills/new-skill/SKILL.md", "---\nname: new-skill\n---\n# New skill\n");
    const added = pstackContentHash(pack.root);
    expect(added).not.toBe(initial);
    expect(pstackPackEntries(pack.root).map(({ packPath }) => packPath)).toContain(
      "skills/new-skill/SKILL.md",
    );
    NodeFS.rmSync(NodePath.join(pack.root, "content/skills/new-skill"), { recursive: true });
    expect(pstackContentHash(pack.root)).toBe(initial);
  });

  it("invalidates a delivery stamp when authored bytes change", () => {
    using pack = fixture();
    const initial = pstackContentHash(pack.root);
    pack.write("content/README.md", "# Edited directly in T3\n");
    expect(pstackContentHash(pack.root)).not.toBe(initial);
    expect(pstackContentHash(pack.root)).toMatch(/^[a-f0-9]{16}$/);
    expect(pstackContentHash(pack.root, PSTACK_LAYOUT_VERSION + 1)).not.toBe(
      pstackContentHash(pack.root),
    );
  });

  it("excludes installed dependencies, logs, and pruned fixtures from delivery and identity", () => {
    using pack = fixture();
    const initial = pstackContentHash(pack.root);
    pack.write("content/.gitignore", "node_modules/\n");
    pack.write("content/skills/.gitignore", "local/\n");
    pack.write("content/skills/helper/node_modules/dependency/index.js", "export default 1;\n");
    pack.write("content/skills/helper/build.log", "local output\n");
    pack.write(`content/${PSTACK_PACKAGED_PRUNED_DIR}/corpus/Counter/chart.mmd`, "chart\n");
    expect(pstackContentHash(pack.root)).toBe(initial);
    const paths = pstackPackEntries(pack.root).map(({ packPath }) => packPath);
    expect(
      paths.some(
        (path) =>
          path.includes("node_modules") || path.endsWith(".gitignore") || path.endsWith(".log"),
      ),
    ).toBe(false);
    expect(paths.some((path) => path.startsWith(`${PSTACK_PACKAGED_PRUNED_DIR}/`))).toBe(false);
  });

  it("keeps locked helper dependencies and runtime entrypoints", () => {
    using pack = fixture();
    pack.write("content/skills/helper/bun.lock", "lockfile\n");
    pack.write("content/skills/statechart/scripts/statechart.ts", "export {};\n");
    expect(pstackPackEntries(pack.root).map(({ packPath }) => packPath)).toEqual(
      expect.arrayContaining(["skills/helper/bun.lock", "skills/statechart/scripts/statechart.ts"]),
    );
  });

  it("uses explicit executable metadata when archives lose file modes", () => {
    using pack = fixture();
    const initial = pstackContentHash(pack.root);
    NodeFS.chmodSync(NodePath.join(pack.root, "content/helper.sh"), 0o644);
    NodeFS.chmodSync(NodePath.join(pack.root, "pack.json"), 0o755);
    expect(pstackContentHash(pack.root)).toBe(initial);
    expect(pstackPackEntries(pack.root)).toEqual(
      expect.arrayContaining([
        {
          packPath: "helper.sh",
          sourcePath: NodePath.join(pack.root, "content/helper.sh"),
          executable: true,
        },
        {
          packPath: "pack.json",
          sourcePath: NodePath.join(pack.root, "pack.json"),
          executable: false,
        },
      ]),
    );
    pack.write(
      "pack.json",
      JSON.stringify({ schemaVersion: 1, version: "1.0.0", executables: [] }),
    );
    expect(pstackContentHash(pack.root)).not.toBe(initial);
    expect(PSTACK_SKILL_PREFIX).toBe("pstack:");
  });

  it("has identical identity after packaging prunes source-only test executables", () => {
    using pack = fixture();
    const testPath = `${PSTACK_PACKAGED_PRUNED_DIR}/java.ts`;
    pack.write(`content/${testPath}`, "export {};\n");
    pack.write(
      "pack.json",
      JSON.stringify({ schemaVersion: 1, version: "1.0.0", executables: ["helper.sh", testPath] }),
    );
    const initial = pstackContentHash(pack.root);
    NodeFS.rmSync(NodePath.join(pack.root, "content", PSTACK_PACKAGED_PRUNED_DIR), {
      recursive: true,
    });
    expect(pstackContentHash(pack.root)).toBe(initial);
    expect(
      pstackPackEntries(pack.root).filter(({ sourcePath }) => !NodeFS.existsSync(sourcePath)),
    ).toEqual([]);
  });

  it("retains the upstream test corpus in source while omitting it from delivery", () => {
    const pruned = (packPath: string) => packPath.startsWith(`${PSTACK_PACKAGED_PRUNED_DIR}/`);
    expect(packFiles(NodePath.join(packageDir, "content")).some(pruned)).toBe(true);
    expect(pstackPackEntries(packageDir).some(({ packPath }) => pruned(packPath))).toBe(false);
  });
});
