// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { expect, it } from "vite-plus/test";

const auditCli = NodePath.join(import.meta.dirname, "..", "mobile-audit.ts");

function writeCapture(root: string, screen: string) {
  const dir = NodePath.join(root, "ios");
  NodeFS.mkdirSync(dir, { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(dir, `${screen}.audit.json`),
    JSON.stringify({
      platform: "ios",
      screen,
      pixelDensity: 3,
      findings: [],
    }),
  );
}

it("fails regression checks when the candidate omits a baseline screen", () => {
  const root = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mobile-audit-compare-")),
  );
  try {
    const before = NodePath.join(root, "before");
    const after = NodePath.join(root, "after");
    writeCapture(before, "settings");
    writeCapture(before, "threads");
    writeCapture(after, "settings");

    const compare = (out: string, extraArgs: ReadonlyArray<string>) =>
      NodeChildProcess.spawnSync(
        process.execPath,
        [
          auditCli,
          "compare",
          "--before",
          before,
          "--after",
          after,
          "--out",
          NodePath.join(root, out),
          ...extraArgs,
        ],
        { encoding: "utf8" },
      );

    const failing = compare("out-fail", ["--fail-on-regression"]);
    expect(failing.status, failing.stderr).toBe(1);
    expect(failing.stdout + failing.stderr).toContain("ios/threads");

    const passing = compare("out-pass", []);
    expect(passing.status, passing.stderr).toBe(0);

    writeCapture(after, "threads");
    const complete = compare("out-complete", ["--fail-on-regression"]);
    expect(complete.status, complete.stderr).toBe(0);
  } finally {
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
});
