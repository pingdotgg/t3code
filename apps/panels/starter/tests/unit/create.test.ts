// Covers scripts/create.ts, so it stays in the starter and is not copied into new panels.
import { describe, expect, test } from "bun:test";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

const create = NodePath.join(import.meta.dir, "../../scripts/create.ts");
const NAME = `Bob's "Quoted" $& <Panel> \\ 🙂`;

function run(cmd: string[], cwd: string) {
  const out = Bun.spawnSync(cmd, { cwd, stdout: "pipe", stderr: "pipe" });
  return { code: out.exitCode, stdout: out.stdout.toString(), stderr: out.stderr.toString() };
}

describe("create.ts", () => {
  test("keeps a display name literal in every file and quotes printed paths", () => {
    const parent = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "conn panel "));
    try {
      const created = run(["bun", create, "My Notes 'v2'", "--name", NAME], parent);
      expect(created.stderr).toBe("");
      expect(created.code).toBe(0);
      expect(created.stdout).toContain(`cd 'My Notes '\\''v2'\\'''\n`);
      expect(created.stdout).toContain("CONN_WEB_PANEL_MY_NOTES_V2_URL=http://127.0.0.1:5190");

      const dir = NodePath.join(parent, "My Notes 'v2'");
      const read = (file: string) => NodeFS.readFileSync(NodePath.join(dir, file), "utf8");
      const manifest = JSON.parse(read("conn-panel.json"));
      expect([manifest.id, manifest.name]).toEqual(["my-notes-v2", NAME]);
      expect(JSON.parse(read("package.json")).name).toBe("my-notes-v2");
      expect(read("bun.lock")).toContain('"name": "my-notes-v2"');
      expect(read("index.html")).toContain(
        "<title>Bob&#39;s &#34;Quoted&#34; $&#38; &#60;Panel&#62; \\ 🙂</title>",
      );
      expect(read("README.md")).toStartWith(`# ${NAME}\n`);
      expect(read("README.md")).toContain("CONN_WEB_PANEL_MY_NOTES_V2_URL=");
      expect(read("README.md")).not.toContain("starter-panel");
      expect(NodeFS.existsSync(NodePath.join(dir, "scripts/create.ts"))).toBe(false);
      expect(NodeFS.existsSync(NodePath.join(dir, "tests/unit/create.test.ts"))).toBe(false);

      const loaded = run(
        ["bun", "-e", 'import { panel } from "./src/panel"; console.log(panel.definition.name)'],
        dir,
      );
      expect(loaded.stdout.trim()).toBe(NAME);
    } finally {
      NodeFS.rmSync(parent, { recursive: true, force: true });
    }
  });

  test("refuses a folder name that gives no valid id", () => {
    const parent = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "conn-panel-"));
    try {
      const created = run(["bun", create, "!!!"], parent);
      expect(created.code).toBe(1);
      expect(created.stderr).toContain("is not a valid panel id");
    } finally {
      NodeFS.rmSync(parent, { recursive: true, force: true });
    }
  });
});
